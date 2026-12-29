import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { DATA_DIR } from './paths.mjs';

// GitHub access tokens are stored outside state.json: state.json is returned
// field-by-field to the browser, while this file never leaves the server.
export const GITHUB_CREDENTIAL_FILENAME = 'github-credentials.json';
const TOKEN_PATTERN = /^\S{8,512}$/;

/** Validate a persisted credential before it is written or accepted back. */
export function normalizeGitHubCredential(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const token = typeof raw.token === 'string' ? raw.token.trim() : '';
  if (!TOKEN_PATTERN.test(token)) return null;
  if (raw.source !== 'oauth' && raw.source !== 'session') return null;
  const login = typeof raw.login === 'string' && raw.login.trim() ? raw.login.trim().slice(0, 100) : null;
  const savedAtMs = typeof raw.savedAt === 'string' ? Date.parse(raw.savedAt) : NaN;
  const savedAt = Number.isFinite(savedAtMs) ? new Date(savedAtMs).toISOString() : null;
  return { token, source: raw.source, login, savedAt };
}

/**
 * Create a synchronous credential store. Account authorization and PAT login
 * are rare, user-initiated events, so synchronous atomic writes keep the
 * service logic race-free and guarantee the credential exists before the
 * HTTP response reports a successful connection.
 */
export function createGitHubCredentialStore(options = {}) {
  const file = path.resolve(options.file || path.join(DATA_DIR, GITHUB_CREDENTIAL_FILENAME));

  function load() {
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); }
    catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
    let parsed;
    try { parsed = JSON.parse(raw); } catch { return null; }
    return normalizeGitHubCredential(parsed);
  }

  function save(credential) {
    const normalized = normalizeGitHubCredential(credential);
    if (!normalized) {
      const error = new Error('GitHub 凭据数据无效。');
      error.code = 'INVALID_GITHUB_CREDENTIAL';
      throw error;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const payload = { version: 1, ...normalized, savedAt: new Date().toISOString() };
    const temp = file + '.' + process.pid + '.' + randomBytes(6).toString('hex') + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    try {
      try { fs.chmodSync(temp, 0o600); } catch { /* Windows uses inherited ACLs */ }
      fs.renameSync(temp, file);
    } catch (error) {
      try { fs.unlinkSync(temp); } catch {}
      throw error;
    }
    try { fs.chmodSync(file, 0o600); } catch {}
    return { ...normalized, savedAt: payload.savedAt };
  }

  function clear() {
    try { fs.unlinkSync(file); }
    catch (error) { if (error?.code !== 'ENOENT') throw error; }
  }

  return { file, load, save, clear };
}
