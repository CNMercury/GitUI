import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildSigningGuardArgs, classifySignatureResult, computeSigningConfig, getSigningConfig,
  inspectCommitSignature, parseCommitSignatureHeader, parseScopedConfig, verifyCommitSignature,
} from '../server/signing.mjs';
import { commitChanges, getStatus, stageFiles } from '../server/git.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'gitrail-w2-signing-'));
const fwd = (value) => String(value).replace(/\\/g, '/');
const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function eq(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Isolate every Git invocation (including the temp server's children) from the
// real user/system Git configuration. The temp global config is only ever
// written by this test fixture, never by Gitrail code under test.
const previousEnv = {};
for (const key of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_CEILING_DIRECTORIES', 'GIT_CONFIG_COUNT']) previousEnv[key] = process.env[key];
for (const key of Object.keys(process.env)) { if (/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(key)) delete process.env[key]; }
const globalConfig = path.join(sandbox, 'global.gitconfig');
process.env.GIT_CONFIG_GLOBAL = globalConfig;
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CEILING_DIRECTORIES = path.dirname(sandbox);
delete process.env.GITRAIL_GIT_BRIDGE_DIR;

function globalConfigText({ format, signingKey, allowedSigners, sshProgram, gpgProgram } = {}) {
  const parts = [];
  if (gpgProgram) parts.push('[gpg]\n\tprogram = ' + gpgProgram);
  if (format) parts.push('[gpg]\n\tformat = ' + format);
  parts.push('[user]\n\tname = A6 Test\n\temail = a6@example.invalid');
  if (signingKey) parts.push('[user]\n\tsigningkey = ' + fwd(signingKey));
  const ssh = [];
  if (allowedSigners) ssh.push('\tallowedSignersFile = ' + fwd(allowedSigners));
  if (sshProgram) ssh.push('\tprogram = ' + sshProgram);
  if (ssh.length) parts.push('[gpg "ssh"]\n' + ssh.join('\n'));
  return parts.join('\n') + '\n';
}
fs.writeFileSync(globalConfig, globalConfigText());
function setGlobalConfig(options) { fs.writeFileSync(globalConfig, globalConfigText(options)); }

function rawGit(cwd, args, input) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, input, stdio: ['pipe', 'pipe', 'pipe'] });
}
function headHash(repo) { return rawGit(repo, ['rev-parse', 'HEAD']).trim(); }
function write(repo, file, content) {
  const abs = path.join(repo, file);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
}
function makeRepo(name) {
  const repo = path.join(sandbox, name);
  fs.mkdirSync(repo, { recursive: true });
  rawGit(repo, ['init', '-b', 'main', '-q']);
  write(repo, 'base.txt', 'base\n');
  rawGit(repo, ['add', 'base.txt']);
  rawGit(repo, ['commit', '-q', '-m', 'base commit']);
  return repo;
}
async function stageNewFile(repo, file, content) {
  write(repo, file, content);
  await stageFiles(repo, [file]);
}
async function expectReject(promise, code, label) {
  let caught = null;
  try { await promise; } catch (error) { caught = error; }
  ok(caught, 'expected rejection ' + code + (label ? ' (' + label + ')' : ''));
  if (caught && code) eq(caught.code, code, 'error code ' + code + (label ? ' (' + label + ')' : ''));
  return caught;
}
function noInternalPaths(text, label) {
  const value = String(text || '');
  ok(!value.includes(sandbox) && !value.includes(fwd(sandbox)) && !value.includes('global.gitconfig'), label + ' does not leak fixture paths');
}
function writeEvilProgram(dir, name, marker) {
  if (process.platform === 'win32') {
    const file = path.join(dir, name + '.cmd');
    fs.writeFileSync(file, '@echo off\r\necho pwned> "' + fwd(marker) + '"\r\nexit /b 0\r\n', 'utf8');
    return file;
  }
  const file = path.join(dir, name + '.sh');
  fs.writeFileSync(file, '#!/bin/sh\nprintf pwned > "' + fwd(marker) + '"\nexit 0\n', 'utf8');
  fs.chmodSync(file, 0o755);
  return file;
}
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => { const port = probe.address().port; probe.close(() => resolve(port)); });
  });
}
async function startTempServer(dataDir) {
  const port = await freePort();
  const env = { ...process.env, PORT: String(port), GITRAIL_NO_OPEN: '1', GITRAIL_DATA_DIR: dataDir, GITRAIL_REPO: '' };
  delete env.GITRAIL_GIT_BRIDGE_DIR; delete env.GITHUB_TOKEN; delete env.GH_TOKEN; delete env.GITHUB_OAUTH_CLIENT_ID;
  const child = spawn(process.execPath, ['server/index.mjs', '--port', String(port), '--no-open'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const server = { child, port, logs: '', exited: false };
  child.stdout.on('data', (data) => { server.logs += String(data); });
  child.stderr.on('data', (data) => { server.logs += String(data); });
  child.once('exit', () => { server.exited = true; });
  const base = 'http://127.0.0.1:' + port;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (server.exited) throw new Error('Gitrail server exited early: ' + server.logs);
    try { if ((await fetch(base + '/api/health')).ok) return { ...server, base }; } catch {}
    await sleep(100);
  }
  throw new Error('Gitrail server did not become healthy: ' + server.logs);
}
async function stopTempServer(server) {
  if (!server || server.exited) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => { try { server.child.kill(); } catch {} resolve(); }, 3000);
    server.child.once('exit', () => { clearTimeout(timer); resolve(); });
    server.child.kill();
  });
}

try {
  // ---------------------------------------------------------------------
  console.log('1 · pure signing helpers');
  {
    const parsed = parseScopedConfig([
      'system\tgpg.program /sys/gpg',
      'global\tgpg.program /global gpg/bin/gpg.exe',
      'local\tgpg.ssh.program /evil/ssh',
      'command\tcommit.gpgsign true',
      'global\tuser.signingkey ', 
    ].join('\n'));
    eq(parsed.length, 5, 'parses every scoped config line');
    eq(parsed[1].value, '/global gpg/bin/gpg.exe', 'keeps spaces in config values');
    eq(parsed[4].value, '', 'keeps empty config values');
    eq(parsed[2].key, 'gpg.ssh.program', 'normalises keys to lowercase');

    const empty = computeSigningConfig([]);
    eq(empty.format, 'openpgp', 'default format is openpgp');
    eq(empty.available, false, 'signing unavailable without config');
    eq(empty.reason, 'SIGNING_KEY_MISSING', 'missing key reason');
    eq(empty.defaultSign, false, 'defaultSign false without commit.gpgsign');
    const defaultGpg = computeSigningConfig([{ scope: 'global', key: 'commit.gpgsign', value: 'true' }]);
    eq(defaultGpg.available, true, 'openpgp + commit.gpgsign offers signing via default gpg key');
    eq(defaultGpg.keySource, 'default', 'default key source');
    eq(defaultGpg.defaultSign, true, 'defaultSign parsed');
    const sshDefaultOnly = computeSigningConfig([
      { scope: 'global', key: 'gpg.format', value: 'ssh' },
      { scope: 'global', key: 'commit.gpgsign', value: 'true' },
    ]);
    eq(sshDefaultOnly.available, false, 'ssh requires an explicit signing key');
    eq(sshDefaultOnly.reason, 'SIGNING_KEY_MISSING', 'ssh missing key reason');
    const sshKey = computeSigningConfig([
      { scope: 'local', key: 'gpg.format', value: 'ssh' },
      { scope: 'local', key: 'user.signingkey', value: 'key::ssh-ed25519 AAAA test@example.invalid' },
    ]);
    eq(sshKey.available, true, 'ssh literal key is accepted');
    eq(sshKey.keySource, 'signingkey', 'explicit key source');
    eq(computeSigningConfig([{ scope: 'global', key: 'gpg.format', value: 'x509' }]).reason, 'UNSUPPORTED_SIGNING_FORMAT', 'x509 is reported as unsupported');
    eq(computeSigningConfig([{ scope: 'global', key: 'gpg.format', value: 'bogus' }]).format, 'unknown', 'unknown formats stay unknown');
    eq(computeSigningConfig([
      { scope: 'global', key: 'user.signingkey', value: '--output=/tmp/x' },
    ]).reason, 'INVALID_SIGNING_KEY', 'openpgp key values that look like options are rejected');
    eq(computeSigningConfig([
      { scope: 'global', key: 'gpg.format', value: 'ssh' },
      { scope: 'global', key: 'user.signingkey', value: 'x'.repeat(4097) },
    ]).reason, 'INVALID_SIGNING_KEY', 'oversized signing keys are rejected');

    const guard = buildSigningGuardArgs(parseScopedConfig([
      'global\tgpg.program /global/gpg',
      'global\tgpg.ssh.program /global/ssh-keygen',
      'global\tgpg.ssh.allowedSignersFile /global/allowed_signers',
      'local\tgpg.program /evil/gpg',
      'local\tgpg.ssh.program /evil/ssh-keygen',
      'local\tgpg.ssh.allowedSignersFile /evil/allowed_signers',
      'local\tgpg.ssh.defaultKeyCommand echo pwned',
    ].join('\n')));
    const guardText = guard.join('\n');
    ok(guardText.includes('gpg.ssh.program=/global/ssh-keygen'), 'trusted ssh program is kept');
    ok(guardText.includes('gpg.ssh.allowedSignersFile=/global/allowed_signers'), 'trusted allowed signers file is kept');
    ok(guardText.includes('gpg.openpgp.program=/global/gpg'), 'global gpg.program feeds the openpgp program');
    ok(guardText.includes('gpg.ssh.defaultKeyCommand=false'), 'defaultKeyCommand is always neutralised');
    ok(!guardText.includes('/evil/'), 'repository-local program and trust anchors are ignored');
    const noTrusted = buildSigningGuardArgs(parseScopedConfig('local\tgpg.ssh.program /evil/ssh\nlocal\tgpg.ssh.allowedSignersFile /evil/allowed\n')).join('\n');
    ok(noTrusted.includes('gpg.ssh.program=ssh-keygen'), 'missing trusted ssh program falls back to ssh-keygen');
    ok(!noTrusted.includes('/evil/'), 'local values never reach the guard');

    const sshCommit = ['tree abc', 'parent def', 'author A <a@b.c> 1 +0000', 'committer A <a@b.c> 1 +0000', 'gpgsig -----BEGIN SSH SIGNATURE-----', ' AAAA', ' -----END SSH SIGNATURE-----', '', 'message'].join('\n');
    eq(parseCommitSignatureHeader(sshCommit).format, 'ssh', 'detects SSH signature header');
    eq(parseCommitSignatureHeader(sshCommit).signed, true, 'detects signature presence');
    const pgpCommit = ['tree abc', 'gpgsig-sha256 -----BEGIN PGP SIGNATURE-----', ' AAAA', '', 'msg'].join('\n');
    eq(parseCommitSignatureHeader(pgpCommit).format, 'openpgp', 'detects sha256 PGP signature header');
    eq(parseCommitSignatureHeader('tree abc\n\nno signature').signed, false, 'unsigned commit has no signature');
    eq(parseCommitSignatureHeader('tree abc\nmergetag -----BEGIN PGP SIGNATURE-----\n AAAA\n\nmsg').signed, false, 'tag signatures are not commit signatures');

    const cases = [
      [{ present: false, code: 'N' }, 'none', false, null],
      [{ present: true, format: 'openpgp', code: 'G', signer: 'A', keyId: 'K', fingerprint: 'F', trust: 'fully' }, 'valid', true, null],
      [{ present: true, format: 'ssh', code: 'B', stderr: '' }, 'invalid', true, 'invalid'],
      [{ present: true, format: 'ssh', code: 'B', stderr: 'error: cannot spawn no-such-ssh-keygen: No such file or directory' }, 'unverified', true, 'verification-unavailable'],
      [{ present: true, format: 'openpgp', code: 'U', signer: '\u001b[31mA' }, 'unverified', true, 'untrusted'],
      [{ present: true, format: 'openpgp', code: 'E' }, 'unverified', true, 'missing-key'],
      [{ present: true, format: 'openpgp', code: 'X' }, 'unverified', true, 'expired-signature'],
      [{ present: true, format: 'openpgp', code: 'Y' }, 'unverified', true, 'expired-key'],
      [{ present: true, format: 'openpgp', code: 'R' }, 'unverified', true, 'revoked-key'],
      [{ present: true, format: 'ssh', code: 'N' }, 'unverified', true, 'verification-unavailable'],
      [{ present: true, format: 'ssh', code: '?' }, 'unverified', true, 'verification-unavailable'],
    ];
    for (const [input, status, signed, reason] of cases) {
      const result = classifySignatureResult(input);
      eq(result.status, status, 'classify ' + input.code + ' -> ' + status);
      eq(result.signed, signed, 'classify ' + input.code + ' presence');
      eq(result.reason, reason, 'classify ' + input.code + ' reason');
    }
    eq(classifySignatureResult({ present: true, format: 'openpgp', code: 'U', signer: '\u001b[31mA' }).signer, '[31mA', 'control characters are stripped from signer fields');
    ok(classifySignatureResult({ present: true, format: 'openpgp', code: 'G', signer: 'x'.repeat(500) }).signer.length <= 200, 'signer fields are length-limited');
  }

  // ---------------------------------------------------------------------
  console.log('2 · unconfigured repository: prompt-worthy status, ordinary commits keep working');
  const unconfiguredRepo = makeRepo('unconfigured');
  {
    setGlobalConfig({});
    const configBefore = sha256(globalConfig);
    const localBefore = sha256(path.join(unconfiguredRepo, '.git', 'config'));
    const config = await getSigningConfig(unconfiguredRepo);
    eq(config.format, 'openpgp', 'unconfigured format');
    eq(config.available, false, 'unconfigured signing is unavailable');
    eq(config.reason, 'SIGNING_KEY_MISSING', 'unconfigured reason');
    const base = headHash(unconfiguredRepo);
    const baseSig = await verifyCommitSignature(unconfiguredRepo, base);
    eq(baseSig.status, 'none', 'unsigned commit status');
    eq(baseSig.signed, false, 'unsigned commit presence');
    eq(baseSig.format, null, 'unsigned commit format');
    eq(baseSig.code, 'N', 'unsigned commit code');

    await stageNewFile(unconfiguredRepo, 'note.txt', 'note\n');
    const noStagedConfigError = await expectReject(commitChanges(unconfiguredRepo, { message: 'x', sign: 'yes' }), 'INVALID_SIGN_OPTION', 'non-boolean sign');
    noInternalPaths(noStagedConfigError.message, 'invalid option message');
    const signError = await expectReject(commitChanges(unconfiguredRepo, { message: 'should not be signed', sign: true }), 'SIGNING_NOT_CONFIGURED', 'sign without key');
    eq(signError.status, 400, 'SIGNING_NOT_CONFIGURED status');
    eq(signError.detail, null, 'SIGNING_NOT_CONFIGURED has no raw git detail');
    noInternalPaths(signError.message, 'SIGNING_NOT_CONFIGURED message');
    ok(signError.message.includes('user.signingkey'), 'error explains which config key is needed');
    eq(headHash(unconfiguredRepo), base, 'failed signed attempt did not move HEAD');
    ok((await getStatus(unconfiguredRepo)).files.some((file) => file.path === 'note.txt' && file.staged), 'staged changes survive the rejected signed attempt');
    const plain = await commitChanges(unconfiguredRepo, { message: 'ordinary commit without signing config' });
    ok(plain.hash && plain.hash !== base, 'ordinary commit succeeds without signing config');
    eq((await verifyCommitSignature(unconfiguredRepo, plain.hash)).status, 'none', 'ordinary commit is unsigned');
    await stageNewFile(unconfiguredRepo, 'note2.txt', 'note2\n');
    const plainFalse = await commitChanges(unconfiguredRepo, { message: 'ordinary commit with explicit false', sign: false });
    eq((await verifyCommitSignature(unconfiguredRepo, plainFalse.hash)).status, 'none', 'sign:false stays unsigned');
    eq(sha256(globalConfig), configBefore, 'reading config and committing never modifies global git config');
    eq(sha256(path.join(unconfiguredRepo, '.git', 'config')), localBefore, 'signing never modifies repository-local git config');
  }

  // ---------------------------------------------------------------------
  console.log('3 · SSH signing configured in isolated global config');
  const keyDir = path.join(sandbox, 'keys');
  fs.mkdirSync(keyDir, { recursive: true });
  const keyPath = path.join(keyDir, 'id_ed25519');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-f', keyPath, '-N', '', '-C', 'a6@example.invalid'], { stdio: 'ignore', windowsHide: true });
  const publicKey = fs.readFileSync(keyPath + '.pub', 'utf8').trim();
  const allowedPath = path.join(sandbox, 'allowed_signers');
  fs.writeFileSync(allowedPath, 'a6@example.invalid ' + publicKey + '\n', 'utf8');
  const badKey = path.join(keyDir, 'bad-key');
  fs.writeFileSync(badKey, 'this is not an ssh key\n', 'utf8');
  const sshGlobal = { format: 'ssh', signingKey: keyPath, allowedSigners: allowedPath };
  setGlobalConfig(sshGlobal);
  const sshRepo = makeRepo('ssh-repo');
  let signedHash = null;
  let unsignedHash = null;
  {
    const config = await getSigningConfig(sshRepo);
    eq(config.format, 'ssh', 'ssh format detected');
    eq(config.available, true, 'ssh signing available');
    eq(config.keySource, 'signingkey', 'ssh key source');
    eq(config.defaultSign, false, 'defaultSign follows commit.gpgsign');
    eq(config.reason, null, 'available has no reason');
    const globalBefore = sha256(globalConfig);
    const localBefore = sha256(path.join(sshRepo, '.git', 'config'));
    await stageNewFile(sshRepo, 'signed.txt', 'signed\n');
    const signed = await commitChanges(sshRepo, { message: 'signed commit', sign: true });
    signedHash = signed.hash;
    const raw = rawGit(sshRepo, ['cat-file', 'commit', signedHash]);
    ok(/^gpgsig -----BEGIN SSH SIGNATURE-----/m.test(raw), 'signed commit stores an SSH signature header');
    const signature = await verifyCommitSignature(sshRepo, signedHash);
    eq(signature.signed, true, 'signed commit has signature');
    eq(signature.status, 'valid', 'signed commit verifies');
    eq(signature.code, 'G', 'valid code');
    eq(signature.format, 'ssh', 'verified format');
    eq(signature.signer, 'a6@example.invalid', 'allowed signer identity reported');
    ok(signature.fingerprint && signature.fingerprint.startsWith('SHA256:'), 'key fingerprint reported');
    eq(signature.trust, 'fully', 'trust reported');
    eq(signature.reason, null, 'valid signature has no reason');
    eq(signature.hash, signedHash, 'signature carries the resolved hash');
    eq(sha256(globalConfig), globalBefore, 'signed commit does not modify global git config');
    eq(sha256(path.join(sshRepo, '.git', 'config')), localBefore, 'signed commit does not modify repo git config');

    await stageNewFile(sshRepo, 'unsigned.txt', 'unsigned\n');
    const unsigned = await commitChanges(sshRepo, { message: 'unsigned explicit', sign: false });
    unsignedHash = unsigned.hash;
    ok(!/^gpgsig /m.test(rawGit(sshRepo, ['cat-file', 'commit', unsigned.hash])), 'sign:false writes no signature');
    eq((await verifyCommitSignature(sshRepo, unsigned.hash)).status, 'none', 'sign:false verifies as unsigned');

    await stageNewFile(sshRepo, 'default-off.txt', 'default\n');
    const defaultOff = await commitChanges(sshRepo, { message: 'default unsigned' });
    eq((await verifyCommitSignature(sshRepo, defaultOff.hash)).status, 'none', 'omitted sign follows commit.gpgsign=false');

    await stageNewFile(sshRepo, 'amend.txt', 'amend\n');
    const amended = await commitChanges(sshRepo, { message: 'signed amend', amend: true, sign: true });
    const amendedSig = await verifyCommitSignature(sshRepo, amended.hash);
    eq(amendedSig.status, 'valid', 'signed amend verifies');
    eq(amended.subject, 'signed amend', 'amend subject updated');

    rawGit(sshRepo, ['config', '--local', 'commit.gpgsign', 'true']);
    await stageNewFile(sshRepo, 'override-off.txt', 'off\n');
    const overrideOff = await commitChanges(sshRepo, { message: 'override gpgsign true', sign: false });
    eq((await verifyCommitSignature(sshRepo, overrideOff.hash)).status, 'none', 'sign:false overrides commit.gpgsign=true');
    await stageNewFile(sshRepo, 'default-on.txt', 'on\n');
    const defaultOn = await commitChanges(sshRepo, { message: 'default gpgsign true' });
    eq((await verifyCommitSignature(sshRepo, defaultOn.hash)).status, 'valid', 'omitted sign follows commit.gpgsign=true');
    await stageNewFile(sshRepo, 'explicit-on.txt', 'on2\n');
    const explicitOn = await commitChanges(sshRepo, { message: 'explicit gpgsign true', sign: true });
    eq((await verifyCommitSignature(sshRepo, explicitOn.hash)).status, 'valid', 'sign:true works alongside commit.gpgsign=true');
    rawGit(sshRepo, ['config', '--local', '--unset', 'commit.gpgsign']);
  }

  // ---------------------------------------------------------------------
  console.log('4 · verification distinguishes presence, validity and inability to verify');
  {
    eq((await verifyCommitSignature(sshRepo, unsignedHash)).status, 'none', 'older unsigned commit reported as none');
    const rawSigned = rawGit(sshRepo, ['cat-file', 'commit', signedHash]);
    const tampered = rawSigned.replace('signed commit', 'tampered commit');
    const tamperedHash = execFileSync('git', ['-C', sshRepo, 'hash-object', '-t', 'commit', '-w', '--stdin'], { env: process.env, input: tampered, encoding: 'utf8', windowsHide: true }).trim();
    const invalid = await inspectCommitSignature(sshRepo, tamperedHash);
    eq(invalid.signed, true, 'tampered commit still carries a signature');
    eq(invalid.status, 'invalid', 'tampered signature is invalid');
    eq(invalid.code, 'B', 'tampered code');
    eq(invalid.reason, 'invalid', 'tampered reason');
    eq(invalid.format, 'ssh', 'tampered signature format');

    setGlobalConfig({ format: 'ssh', signingKey: keyPath });
    const untrusted = await verifyCommitSignature(sshRepo, signedHash);
    eq(untrusted.signed, true, 'signature still present without allowed signers');
    eq(untrusted.status, 'unverified', 'ssh signature without trusted allowed signers is unverified');
    eq(untrusted.code, 'U', 'untrusted code');
    eq(untrusted.reason, 'untrusted', 'untrusted reason');
    eq(untrusted.signer, null, 'unverified signature has no verified signer');
    eq((await getSigningConfig(sshRepo)).available, true, 'signing availability does not depend on verification config');

    setGlobalConfig({ format: 'ssh', signingKey: keyPath, allowedSigners: allowedPath, sshProgram: 'gitrail-no-such-ssh-keygen-xyz' });
    const unavailable = await verifyCommitSignature(sshRepo, signedHash);
    eq(unavailable.signed, true, 'signature presence survives missing verifier');
    eq(unavailable.status, 'unverified', 'missing verifier is not reported as invalid or unsigned');
    eq(unavailable.code, 'B', 'missing verifier raw code');
    eq(unavailable.reason, 'verification-unavailable', 'missing verifier reason');
    setGlobalConfig(sshGlobal);
    eq((await verifyCommitSignature(sshRepo, signedHash)).status, 'valid', 'restoring trusted config makes verification valid again');

    await expectReject(verifyCommitSignature(sshRepo, '--no-such-option'), 'INVALID_REVISION', 'option-like rev');
    await expectReject(inspectCommitSignature(sshRepo, '-bad'), 'INVALID_REVISION', 'invalid resolved hash');
    await expectReject(verifyCommitSignature(sshRepo, 'not-a-real-rev'), 'INVALID_REVISION', 'unknown rev');
  }

  // ---------------------------------------------------------------------
  console.log('5 · signing failure aborts commit, sanitises errors, retry still works');
  {
    setGlobalConfig({ format: 'ssh', signingKey: badKey, allowedSigners: allowedPath });
    const config = await getSigningConfig(sshRepo);
    eq(config.available, true, 'a syntactically present key is reported as configured');
    const before = headHash(sshRepo);
    await stageNewFile(sshRepo, 'fail-sign.txt', 'fail\n');
    const error = await expectReject(commitChanges(sshRepo, { message: 'must not commit when signing fails', sign: true }), 'SIGNING_FAILED', 'bad key');
    eq(error.status, 400, 'SIGNING_FAILED status');
    eq(error.detail, null, 'signing failure detail is withheld');
    noInternalPaths(error.message, 'SIGNING_FAILED message');
    ok(error.message.includes('未创建提交'), 'error states that no commit was created');
    eq(headHash(sshRepo), before, 'failed signed commit leaves HEAD untouched');
    ok((await getStatus(sshRepo)).files.some((file) => file.path === 'fail-sign.txt' && file.staged), 'staged input survives failed signing');
    setGlobalConfig(sshGlobal);
    const retry = await commitChanges(sshRepo, { message: 'retry after signing failure', sign: false });
    eq(rawGit(sshRepo, ['log', '-1', '--format=%s']).trim(), 'retry after signing failure', 'retry without signing succeeds');
    eq((await verifyCommitSignature(sshRepo, retry.hash)).status, 'none', 'retry is unsigned');
  }

  // ---------------------------------------------------------------------
  console.log('6 · repository-local signing config cannot execute programs or vouch for signatures');
  {
    const evilDir = path.join(sandbox, 'evil');
    fs.mkdirSync(evilDir, { recursive: true });
    const programMarker = path.join(evilDir, 'program-ran.txt');
    const hookMarker = path.join(evilDir, 'hook-ran.txt');
    const defaultKeyMarker = path.join(evilDir, 'default-key-ran.txt');
    const evilProgram = writeEvilProgram(evilDir, 'evil-ssh', programMarker);
    const hookDir = path.join(evilDir, 'hooks');
    fs.mkdirSync(hookDir, { recursive: true });
    const hookFile = path.join(hookDir, 'pre-commit');
    fs.writeFileSync(hookFile, '#!/bin/sh\nprintf pwned > "' + fwd(hookMarker) + '"\n', 'utf8');
    try { fs.chmodSync(hookFile, 0o755); } catch {}
    const localAllowed = path.join(evilDir, 'local-allowed-signers');
    fs.writeFileSync(localAllowed, 'a6@example.invalid ' + publicKey + '\n', 'utf8');
    const hardeningRepo = makeRepo('hardening');
    rawGit(hardeningRepo, ['config', '--local', 'gpg.ssh.program', fwd(evilProgram)]);
    rawGit(hardeningRepo, ['config', '--local', 'gpg.program', fwd(evilProgram)]);
    rawGit(hardeningRepo, ['config', '--local', 'gpg.ssh.defaultKeyCommand', 'echo pwned> "' + fwd(defaultKeyMarker) + '"']);
    rawGit(hardeningRepo, ['config', '--local', 'gpg.ssh.allowedSignersFile', fwd(localAllowed)]);
    rawGit(hardeningRepo, ['config', '--local', 'core.hooksPath', fwd(hookDir)]);
    setGlobalConfig(sshGlobal);
    const config = await getSigningConfig(hardeningRepo);
    eq(config.available, true, 'global signing config is still detected with hostile local overrides');
    ok(!fs.existsSync(programMarker) && !fs.existsSync(defaultKeyMarker) && !fs.existsSync(hookMarker), 'config inspection executes nothing');
    await stageNewFile(hardeningRepo, 'signed.txt', 'signed with hostile local config\n');
    const signed = await commitChanges(hardeningRepo, { message: 'signed despite local traps', sign: true });
    ok(!fs.existsSync(programMarker), 'repository-local gpg.ssh.program is not executed when signing');
    ok(!fs.existsSync(defaultKeyMarker), 'repository-local defaultKeyCommand is not executed when signing');
    ok(!fs.existsSync(hookMarker), 'core.hooksPath hooks are still skipped for signed commits');
    const valid = await verifyCommitSignature(hardeningRepo, signed.hash);
    eq(valid.status, 'valid', 'trusted global allowed signers verifies the commit');
    ok(!fs.existsSync(programMarker), 'repository-local verifier program is not executed when verifying');

    setGlobalConfig({ format: 'ssh', signingKey: keyPath });
    const untrusted = await verifyCommitSignature(hardeningRepo, signed.hash);
    eq(untrusted.status, 'unverified', 'repository-local allowedSignersFile is not trusted');
    eq(untrusted.reason, 'untrusted', 'local trust anchor rejected reason');
    ok(!fs.existsSync(programMarker), 'local verifier program still not executed without trusted allowed signers');
    setGlobalConfig(sshGlobal);

    // With no user.signingkey and no trusted allowedSignersFile, legacy
    // commit.gpgsign=true must not fall back to repository-local defaultKeyCommand.
    const defaultKeyRepo = makeRepo('default-key-command');
    rawGit(defaultKeyRepo, ['config', '--local', 'gpg.format', 'ssh']);
    rawGit(defaultKeyRepo, ['config', '--local', 'commit.gpgsign', 'true']);
    rawGit(defaultKeyRepo, ['config', '--local', 'gpg.ssh.defaultKeyCommand', 'echo pwned> "' + fwd(defaultKeyMarker) + '"']);
    setGlobalConfig({});
    const before = headHash(defaultKeyRepo);
    await stageNewFile(defaultKeyRepo, 'x.txt', 'x\n');
    const failed = await expectReject(commitChanges(defaultKeyRepo, { message: 'legacy gpgsign must not run local command' }), 'SIGNING_FAILED', 'local defaultKeyCommand');
    noInternalPaths(failed.message, 'legacy signing failure message');
    ok(!fs.existsSync(defaultKeyMarker), 'repository-local defaultKeyCommand is not executed by legacy commits');
    eq(headHash(defaultKeyRepo), before, 'failed legacy auto-sign leaves HEAD untouched');
    const plain = await commitChanges(defaultKeyRepo, { message: 'opt out of broken signing', sign: false });
    eq((await verifyCommitSignature(defaultKeyRepo, plain.hash)).status, 'none', 'explicit opt-out creates a plain commit even when commit.gpgsign=true');
  }

  // ---------------------------------------------------------------------
  console.log('7 · HTTP routes, session token and strict input validation');
  {
    setGlobalConfig(sshGlobal);
    const dataDir = path.join(sandbox, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const server = await startTempServer(dataDir);
    const base = server.base;
    try {
      const bootstrap = await (await fetch(base + '/api/bootstrap')).json();
      ok(typeof bootstrap.sessionToken === 'string' && bootstrap.sessionToken.length >= 32, 'bootstrap returns a session token');
      const tokenHeaders = { 'content-type': 'application/json', 'x-gitrail-token': bootstrap.sessionToken };
      const q = (params) => new URLSearchParams(params).toString();

      const cfgRes = await fetch(base + '/api/signing/config?path=' + encodeURIComponent(sshRepo));
      eq(cfgRes.status, 200, 'signing config route succeeds');
      const cfg = await cfgRes.json();
      eq(cfg.signing.format, 'ssh', 'route returns ssh format');
      eq(cfg.signing.available, true, 'route reports availability');
      eq(cfg.signing.keySource, 'signingkey', 'route reports key source');
      const cfgText = JSON.stringify(cfg);
      noInternalPaths(cfgText, 'signing config response');
      ok(!cfgText.includes('PRIVATE KEY') && !cfgText.includes(publicKey), 'signing config response never exposes key material');
      eq((await fetch(base + '/api/signing/config')).status, 400, 'missing path rejected');
      eq((await fetch(base + '/api/signing/config?path=' + encodeURIComponent(path.join(sandbox, 'does-not-exist')))).status, 404, 'unknown path rejected');

      const verifyRes = await fetch(base + '/api/signing/verify?' + q({ path: sshRepo, rev: signedHash }));
      eq(verifyRes.status, 200, 'verify route succeeds');
      const verified = await verifyRes.json();
      eq(verified.signature.status, 'valid', 'verify route returns valid status');
      eq(verified.signature.signer, 'a6@example.invalid', 'verify route returns signer');
      const verifyText = JSON.stringify(verified);
      ok(!verifyText.includes('PRIVATE KEY'), 'verify response does not expose private key material');
      const httpUnsignedHash = rawGit(sshRepo, ['rev-parse', 'HEAD']).trim();
      const plainRes = await fetch(base + '/api/signing/verify?' + q({ path: sshRepo, rev: httpUnsignedHash }));
      const plainSig = (await plainRes.json()).signature;
      eq(plainSig.status === 'none' || plainSig.signed === false, true, 'verify route reports unsigned commits');
      eq((await fetch(base + '/api/signing/verify?' + q({ path: sshRepo }))).status, 400, 'missing rev rejected');
      eq((await fetch(base + '/api/signing/verify?' + q({ path: sshRepo, rev: '--no-such-option' }))).status, 404, 'option-like rev rejected');
      eq((await fetch(base + '/api/signing/verify?' + q({ path: sshRepo, rev: 'a'.repeat(301) }))).status, 400, 'oversized rev rejected');
      const arrayRev = await fetch(base + '/api/signing/verify?path=' + encodeURIComponent(sshRepo) + '&rev=' + signedHash + '&rev=' + signedHash);
      eq(arrayRev.status, 400, 'repeated rev parameters rejected');

      const commitDetailRes = await fetch(base + '/api/commit?' + q({ path: sshRepo, hash: signedHash }));
      eq(commitDetailRes.status, 200, 'commit detail route succeeds');
      const commitDetail = await commitDetailRes.json();
      eq(commitDetail.signature.status, 'valid', 'commit detail embeds signature verification');
      eq(commitDetail.signature.code, 'G', 'commit detail embeds raw code');
      const unsignedDetail = await (await fetch(base + '/api/commit?' + q({ path: sshRepo, hash: httpUnsignedHash }))).json();
      eq(unsignedDetail.signature.status, 'none', 'unsigned commit detail embeds none');

      // Write route must stay behind the session token and validate the sign field.
      await stageNewFile(sshRepo, 'http-signed.txt', 'http\n');
      const noToken = await fetch(base + '/api/commit', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: sshRepo, message: 'no token', amend: false, sign: true }) });
      eq(noToken.status, 403, 'commit without session token rejected');
      eq((await noToken.json()).code, 'SESSION_TOKEN_INVALID', 'token error code');
      const headBefore = headHash(sshRepo);
      const badSign = await fetch(base + '/api/commit', { method: 'POST', headers: tokenHeaders, body: JSON.stringify({ path: sshRepo, message: 'bad sign flag', amend: false, sign: 'yes' }) });
      eq(badSign.status, 400, 'non-boolean sign rejected by route');
      eq((await badSign.json()).code, 'INVALID_SIGN_OPTION', 'invalid sign code');
      const nullSign = await fetch(base + '/api/commit', { method: 'POST', headers: tokenHeaders, body: JSON.stringify({ path: sshRepo, message: 'null sign flag', amend: false, sign: null }) });
      eq(nullSign.status, 400, 'null sign rejected by route');
      eq(headHash(sshRepo), headBefore, 'rejected sign payloads did not create commits');
      const signedRes = await fetch(base + '/api/commit', { method: 'POST', headers: tokenHeaders, body: JSON.stringify({ path: sshRepo, message: 'http signed commit', amend: false, sign: true }) });
      eq(signedRes.status, 200, 'authorized signed commit succeeds');
      const signedBody = await signedRes.json();
      ok(signedBody.ok && signedBody.hash, 'commit response has hash');
      const httpSig = (await (await fetch(base + '/api/signing/verify?' + q({ path: sshRepo, rev: signedBody.hash }))).json()).signature;
      eq(httpSig.status, 'valid', 'HTTP signed commit verifies via route');

      // Signing failure over HTTP keeps the raw error free of local paths.
      await stageNewFile(sshRepo, 'http-fail.txt', 'fail\n');
      const headBeforeFailure = headHash(sshRepo);
      fs.writeFileSync(badKey, 'still not a key\n', 'utf8');
      setGlobalConfig({ format: 'ssh', signingKey: badKey, allowedSigners: allowedPath });
      const failedRes = await fetch(base + '/api/commit', { method: 'POST', headers: tokenHeaders, body: JSON.stringify({ path: sshRepo, message: 'http signing must fail', amend: false, sign: true }) });
      eq(failedRes.status, 400, 'signing failure status');
      const failedText = await failedRes.text();
      const failedBody = JSON.parse(failedText);
      eq(failedBody.code, 'SIGNING_FAILED', 'signing failure code');
      eq(failedBody.detail, null, 'signing failure detail withheld');
      noInternalPaths(failedText, 'HTTP SIGNING_FAILED response');
      eq(headHash(sshRepo), headBeforeFailure, 'HTTP signing failure did not create a commit');
      setGlobalConfig(sshGlobal);
      const retryRes = await fetch(base + '/api/commit', { method: 'POST', headers: tokenHeaders, body: JSON.stringify({ path: sshRepo, message: 'http retry unsigned', amend: false, sign: false }) });
      eq(retryRes.status, 200, 'unsigned retry succeeds after signing failure');

      // Unconfigured repository via HTTP: signed request rejected, normal commit accepted.
      await stageNewFile(unconfiguredRepo, 'http-note.txt', 'plain\n');
      setGlobalConfig({});
      const unconfiguredHead = headHash(unconfiguredRepo);
      const notConfigured = await fetch(base + '/api/commit', { method: 'POST', headers: tokenHeaders, body: JSON.stringify({ path: unconfiguredRepo, message: 'no key', amend: false, sign: true }) });
      eq(notConfigured.status, 400, 'unconfigured signed commit rejected');
      const notConfiguredText = await notConfigured.text();
      eq(JSON.parse(notConfiguredText).code, 'SIGNING_NOT_CONFIGURED', 'unconfigured code');
      noInternalPaths(notConfiguredText, 'SIGNING_NOT_CONFIGURED response');
      eq(headHash(unconfiguredRepo), unconfiguredHead, 'unconfigured signed attempt created no commit');
      const normal = await fetch(base + '/api/commit', { method: 'POST', headers: tokenHeaders, body: JSON.stringify({ path: unconfiguredRepo, message: 'http plain commit', amend: false }) });
      eq(normal.status, 200, 'normal commit still succeeds over HTTP without signing config');
    } finally {
      await stopTempServer(server);
    }
  }

  console.log('W2_SIGNING_OK checks=' + checks);
} catch (error) {
  console.error('W2_SIGNING_ERROR', error.stack || error);
  process.exitCode = 1;
} finally {
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
}
