import assert from 'node:assert/strict';
import { build } from 'esbuild';

let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function eq(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }

async function loadRecoveryApi(caseName) {
  const result = await build({ entryPoints: ['src/lib/recoveryApi.ts'], bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent' });
  const code = result.outputFiles[0].text + '\n// recovery-auth-case=' + caseName;
  return import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
}

const calls = [];
let bootstrapBody = {};
globalThis.fetch = async (url, init = {}) => {
  calls.push({ url: String(url), method: init.method || 'GET', headers: init.headers || {} });
  if (String(url) === '/api/bootstrap') return { ok: true, status: 200, json: async () => bootstrapBody };
  return { ok: true, status: 200, json: async () => ({ ok: true, deleted: true, backupRef: 'refs/gitrail/backups/x', keptAutoStashRef: null, warnings: [] }) };
};

bootstrapBody = { sessionToken: 'w1-token-value' };
const guarded = await loadRecoveryApi('token');
await guarded.recoveryApi.restoreBackup('C:/repo', 'refs/gitrail/backups/x');
await guarded.recoveryApi.deleteBackup('C:/repo', 'refs/gitrail/backups/x');
const bootstrapCalls = calls.filter((item) => item.url === '/api/bootstrap');
const posts = calls.filter((item) => item.method === 'POST');
eq(bootstrapCalls.length, 1, 'bootstrap token is fetched once');
eq(posts.length, 2, 'both mutating recovery calls posted');
ok(posts.every((item) => item.headers['X-Gitrail-Token'] === 'w1-token-value'), 'every mutating recovery call carries X-Gitrail-Token');
ok(posts.every((item) => item.headers['Content-Type'] === 'application/json'), 'content type is preserved');

calls.length = 0;
bootstrapBody = { version: '1.4.0', recents: [] };
const legacy = await loadRecoveryApi('tokenless');
await legacy.recoveryApi.restoreBackup('C:/repo', 'refs/gitrail/backups/x');
await legacy.recoveryApi.deleteBackup('C:/repo', 'refs/gitrail/backups/x');
const legacyBootstrap = calls.filter((item) => item.url === '/api/bootstrap');
const legacyPosts = calls.filter((item) => item.method === 'POST');
eq(legacyBootstrap.length, 1, 'tokenless server is probed only once');
eq(legacyPosts.length, 2, 'tokenless mutating calls still post');
ok(legacyPosts.every((item) => !('X-Gitrail-Token' in item.headers)), 'tokenless server receives no stray token header');

console.log('RECOVERY_API_AUTH_OK checks=' + checks);
