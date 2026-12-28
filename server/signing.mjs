import os from 'node:os';
import path from 'node:path';
import { GitrailError, resolveCommit, runGit } from './git.mjs';

// Signing configuration is read with Git commands only. Values that select an
// external program or a trust anchor are honoured only from scopes the user (or
// the machine administrator) controls: system, global and command scope.
// Repository-local (.git/config, worktree config, includes from them) values
// are never allowed to choose an executable or an allowed-signers file while
// Gitrail signs or verifies, mirroring the existing hooks/fsmonitor/filter
// boundary for untrusted repositories.
const TRUSTED_SCOPES = new Set(['system', 'global', 'command']);
const SCOPE_PRIORITY = { system: 1, global: 2, local: 3, worktree: 4, command: 5 };
const SIGNING_CONFIG_REGEXP = '^(gpg\\.|user\\.signingkey$|commit\\.gpgsign$)';
const MAX_KEY_LENGTH = { openpgp: 1024, ssh: 4096, unknown: 1024 };
// A path inside a directory that does not exist: Git cannot open it as an
// allowed-signers file, so SSH signatures can only be confirmed when the user
// configured a trusted allowedSignersFile. Merely leaving the option unset
// would let a repository-local value be used.
const DISABLED_ALLOWED_SIGNERS = path.join(
  os.tmpdir(),
  'gitrail-disabled-allowed-signers-' + process.pid + '-' + Math.random().toString(36).slice(2),
  'allowed_signers',
);
const COMMIT_SIGNATURE_FORMAT = '%G?%x1f%GS%x1f%GK%x1f%GF%x1f%GT';
const VERIFIER_UNAVAILABLE_RE = /(cannot spawn|cannot (?:run|execute)|failed to (?:run|execute|spawn)|not installed|command not found|no such file or directory)/i;
const VALID_FORMATS = new Set(['openpgp', 'ssh', 'x509']);

function cleanConfigValue(value, maxLength = 4096) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return trimmed;
}

function parseGitBool(value) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return text === 'true' || text === 'yes' || text === 'on' || text === '1';
}

function cleanField(value, maxLength) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (!text) return null;
  return text.length > maxLength ? text.slice(0, maxLength) : text;
}

/**
 * Parse `git config --show-scope --get-regexp` output. Each line is
 * "<scope>\t<key> <value>" (value may be empty or contain spaces).
 */
export function parseScopedConfig(stdout) {
  const entries = [];
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const tab = rawLine.indexOf('\t');
    if (tab <= 0) continue;
    const scope = rawLine.slice(0, tab).trim().toLowerCase();
    const rest = rawLine.slice(tab + 1);
    const space = rest.indexOf(' ');
    const key = (space < 0 ? rest : rest.slice(0, space)).trim().toLowerCase();
    if (!key) continue;
    const value = space < 0 ? '' : rest.slice(space + 1);
    entries.push({ scope, key, value });
  }
  return entries;
}

function pickScoped(entries, key, trustedOnly) {
  let best = null;
  for (const entry of entries) {
    if (entry.key !== key) continue;
    if (trustedOnly && !TRUSTED_SCOPES.has(entry.scope)) continue;
    const priority = SCOPE_PRIORITY[entry.scope] || 0;
    if (!best || priority >= best.priority) best = { priority, value: entry.value };
  }
  return best ? best.value : null;
}

export async function readSigningEntries(repo) {
  const result = await runGit(repo, ['config', '--show-scope', '--get-regexp', SIGNING_CONFIG_REGEXP], { allowFail: true, timeout: 15000 });
  if (!result.ok) return [];
  return parseScopedConfig(result.stdout);
}

function validateSigningKey(format, value) {
  if (typeof value !== 'string' || !value) return false;
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  const maxLength = MAX_KEY_LENGTH[format] || 1024;
  if (value.length > maxLength) return false;
  // For OpenPGP, user.signingkey is passed to gpg as a key id argument; refuse
  // values that gpg could interpret as an option. SSH keys are passed to
  // ssh-keygen as the value of -f and may be paths or "key::" literals.
  if (format === 'openpgp' && value.startsWith('-')) return false;
  return true;
}

/**
 * Build command-scope overrides for every signing-related Git invocation.
 * They neutralise repository-local program and trust-anchor configuration
 * while preserving the user's global/system/command-scope setup.
 */
export function buildSigningGuardArgs(entries) {
  const trusted = (key) => cleanConfigValue(pickScoped(entries, key, true));
  const gpgProgram = trusted('gpg.program');
  const openpgpProgram = trusted('gpg.openpgp.program') || gpgProgram || 'gpg';
  const x509Program = trusted('gpg.x509.program') || gpgProgram || 'gpgsm';
  const sshProgram = trusted('gpg.ssh.program') || 'ssh-keygen';
  const allowedSigners = trusted('gpg.ssh.allowedsignersfile') || DISABLED_ALLOWED_SIGNERS;
  return [
    '-c', 'gpg.program=' + (gpgProgram || 'gpg'),
    '-c', 'gpg.openpgp.program=' + openpgpProgram,
    '-c', 'gpg.x509.program=' + x509Program,
    '-c', 'gpg.ssh.program=' + sshProgram,
    // SSH signing without user.signingkey must never fall back to a shell
    // command (repository-local gpg.ssh.defaultKeyCommand is executable).
    '-c', 'gpg.ssh.defaultKeyCommand=false',
    '-c', 'gpg.ssh.allowedSignersFile=' + allowedSigners,
  ];
}

export function computeSigningConfig(entries) {
  const formatValue = (pickScoped(entries, 'gpg.format', false) || 'openpgp').trim().toLowerCase() || 'openpgp';
  const format = VALID_FORMATS.has(formatValue) ? formatValue : 'unknown';
  const defaultSign = parseGitBool(pickScoped(entries, 'commit.gpgsign', false));
  const rawKey = pickScoped(entries, 'user.signingkey', false);
  const keyValue = typeof rawKey === 'string' ? rawKey.trim() : '';
  let available = false;
  let keySource = null;
  let reason = null;
  if (format !== 'openpgp' && format !== 'ssh') {
    reason = 'UNSUPPORTED_SIGNING_FORMAT';
  } else if (keyValue && !validateSigningKey(format, keyValue)) {
    reason = 'INVALID_SIGNING_KEY';
  } else if (keyValue) {
    available = true;
    keySource = 'signingkey';
  } else if (format === 'openpgp' && defaultSign) {
    // No explicit key, but the user opted into signing through commit.gpgsign;
    // Git will use the default GPG key from their keyring.
    available = true;
    keySource = 'default';
  } else {
    reason = 'SIGNING_KEY_MISSING';
  }
  return { format, available, keySource, defaultSign, reason };
}

export async function getSigningContext(repo) {
  const entries = await readSigningEntries(repo);
  return { config: computeSigningConfig(entries), guardArgs: buildSigningGuardArgs(entries) };
}

export async function getSigningConfig(repo) {
  const entries = await readSigningEntries(repo);
  return computeSigningConfig(entries);
}

/**
 * Extract signature presence and format from a raw commit object obtained with
 * `git cat-file commit` (no repository files are read directly). Git stores
 * both OpenPGP and SSH commit signatures in the "gpgsig" header.
 */
export function parseCommitSignatureHeader(text) {
  const source = String(text || '');
  const boundary = source.search(/\r?\n\r?\n/);
  const header = boundary >= 0 ? source.slice(0, boundary) : source;
  const lines = header.split(/\r?\n/);
  const signatureLines = [];
  let collecting = false;
  for (const line of lines) {
    if (/^gpgsig(?:-sha256)? /.test(line)) {
      collecting = true;
      signatureLines.push(line.replace(/^gpgsig(?:-sha256)? /, ''));
      continue;
    }
    if (collecting && line.startsWith(' ')) {
      signatureLines.push(line.slice(1));
      continue;
    }
    collecting = false;
  }
  if (signatureLines.length === 0) return { signed: false, format: null };
  const signature = signatureLines.join('\n');
  let format = 'unknown';
  if (signature.includes('-----BEGIN SSH SIGNATURE-----')) format = 'ssh';
  else if (signature.includes('-----BEGIN PGP SIGNATURE-----')) format = 'openpgp';
  else if (/-----BEGIN (?:SIGNED MESSAGE|PKCS7|CMS)-----/.test(signature)) format = 'x509';
  return { signed: true, format };
}

/**
 * Turn the raw `%G?` result plus signature presence into the stable status
 * model shown in the UI. Presence and validity are deliberately separate:
 * a commit can carry a signature while this machine cannot verify it.
 */
export function classifySignatureResult(input = {}) {
  const present = Boolean(input.present);
  const rawFormat = typeof input.format === 'string' ? input.format : null;
  const format = present && rawFormat && ['openpgp', 'ssh', 'x509', 'unknown'].includes(rawFormat) ? rawFormat : null;
  const rawCode = String(input.code || '').trim().toUpperCase();
  const code = rawCode && 'GBUXYREN'.includes(rawCode[0]) ? rawCode[0] : 'N';
  const signer = cleanField(input.signer, 200);
  const keyId = cleanField(input.keyId, 200);
  const fingerprint = cleanField(input.fingerprint, 200);
  const trust = cleanField(input.trust, 40);
  if (!present) {
    return { signed: false, status: 'none', code: 'N', format: null, signer: null, keyId: null, fingerprint: null, trust: null, reason: null };
  }
  let status = 'unverified';
  let reason = 'verification-unavailable';
  if (code === 'G') {
    status = 'valid';
    reason = null;
  } else if (code === 'B') {
    if (input.stderr && VERIFIER_UNAVAILABLE_RE.test(String(input.stderr))) {
      status = 'unverified';
      reason = 'verification-unavailable';
    } else {
      status = 'invalid';
      reason = 'invalid';
    }
  } else if (code === 'U') {
    status = 'unverified';
    reason = 'untrusted';
  } else if (code === 'E') {
    status = 'unverified';
    reason = 'missing-key';
  } else if (code === 'X') {
    status = 'unverified';
    reason = 'expired-signature';
  } else if (code === 'Y') {
    status = 'unverified';
    reason = 'expired-key';
  } else if (code === 'R') {
    status = 'unverified';
    reason = 'revoked-key';
  }
  return { signed: true, status, code, format, signer, keyId, fingerprint, trust, reason };
}

/**
 * Verify a resolved commit hash with controlled Git commands only:
 *   1. `git cat-file commit` for signature presence/format,
 *   2. `git log -1 --no-walk --format=%G?…` for Git's own verification result.
 * No key is fetched, no keyring is modified and global/local config is never
 * written.
 */
export async function inspectCommitSignature(repo, hash) {
  if (typeof hash !== 'string' || !/^[0-9a-f]{7,64}$/i.test(hash)) {
    throw new GitrailError('无效的提交引用。', { status: 400, code: 'INVALID_REVISION' });
  }
  const { guardArgs } = await getSigningContext(repo);
  const objectResult = await runGit(repo, ['cat-file', 'commit', hash], { allowFail: true, timeout: 15000 });
  if (!objectResult.ok) {
    return {
      hash,
      ...classifySignatureResult({ present: false }),
      status: 'unverified',
      reason: 'verification-unavailable',
    };
  }
  const header = parseCommitSignatureHeader(objectResult.stdout);
  if (!header.signed) return { hash, ...classifySignatureResult({ present: false }) };
  const verifyResult = await runGit(repo, [...guardArgs, 'log', '-1', '--no-walk', '--format=' + COMMIT_SIGNATURE_FORMAT, hash], {
    allowFail: true,
    timeout: 60000,
  });
  if (!verifyResult.ok) {
    return { hash, ...classifySignatureResult({ present: true, format: header.format, code: 'N', stderr: verifyResult.stderr }) };
  }
  const line = verifyResult.stdout.split(/\r?\n/).find((item) => item.length > 0) || '';
  const parts = line.split('\x1f');
  return {
    hash,
    ...classifySignatureResult({
      present: true,
      format: header.format,
      code: parts[0],
      signer: parts[1],
      keyId: parts[2],
      fingerprint: parts[3],
      trust: parts[4],
      stderr: verifyResult.stderr,
    }),
  };
}

export async function verifyCommitSignature(repo, rev) {
  const hash = await resolveCommit(repo, rev);
  return inspectCommitSignature(repo, hash);
}
