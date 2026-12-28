import assert from 'node:assert/strict';
import { build } from 'esbuild';

let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function eq(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }

async function loadBisectApi(caseName) {
  const result = await build({ entryPoints: ['src/lib/bisectApi.ts'], bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent' });
  const code = result.outputFiles[0].text + '\n// bisect-auth-case=' + caseName;
  return import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
}

const calls = [];
let bootstrapBody = {};
let postResponder = null;
function jsonResponse(data, status = 200) {
  const response = {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
    clone: () => jsonResponse(data, status),
  };
  return response;
}
globalThis.fetch = async (url, init = {}) => {
  const headers = new Headers(init.headers || {});
  calls.push({ url: String(url), method: init.method || 'GET', headers, body: init.body ? JSON.parse(String(init.body)) : null });
  if (String(url) === '/api/bootstrap') return jsonResponse(Array.isArray(bootstrapBody) ? bootstrapBody.shift() : bootstrapBody);
  if (postResponder) {
    const custom = await postResponder(String(url), init, headers);
    if (custom) return custom;
  }
  return jsonResponse({ ok: true, state: { active: false, phase: 'idle' } });
};
function headerOf(call, name) { return call.headers.get(name); }
function posts() { return calls.filter((item) => item.method === 'POST'); }

bootstrapBody = { sessionToken: 'w2-token-value' };
const guarded = await loadBisectApi('token');
await guarded.bisectApi.state('C:/repo');
await guarded.bisectApi.start('C:/repo', { bad: 'bad-rev', good: 'good-rev' });
await guarded.bisectApi.mark('C:/repo', 'good', 'abc1234');
await guarded.bisectApi.reset('C:/repo');
await guarded.bisectApi.dismiss('C:/repo');
const bootstrapCalls = calls.filter((item) => item.url === '/api/bootstrap');
const postCalls = posts();
eq(bootstrapCalls.length, 1, 'bootstrap token is fetched once for all bisect writes');
eq(postCalls.length, 4, 'start, mark, reset and dismiss all use POST');
ok(postCalls.every((item) => headerOf(item, 'X-Gitrail-Token') === 'w2-token-value'), 'every bisect write carries X-Gitrail-Token');
ok(postCalls.every((item) => headerOf(item, 'Content-Type') === 'application/json'), 'bisect writes send JSON content type');
ok(postCalls.every((item) => item.body && item.body.path === 'C:/repo'), 'bisect writes include the repository path');
eq(postCalls[0].body.bad, 'bad-rev', 'start sends explicit bad revision');
eq(postCalls[0].body.good, 'good-rev', 'start sends explicit good revision');
eq(postCalls[1].body.verdict, 'good', 'mark sends explicit verdict');
eq(postCalls[1].body.rev, 'abc1234', 'mark sends explicit revision');
eq(postCalls[2].body.verdict, undefined, 'reset sends no verdict');
const stateCall = calls.find((item) => item.url.startsWith('/api/bisect?'));
ok(stateCall && stateCall.url.includes('path=C%3A%2Frepo'), 'state GET encodes the repository path');
eq(headerOf(stateCall, 'X-Gitrail-Token'), null, 'state GET does not force a token fetch');

calls.length = 0;
bootstrapBody = [{ sessionToken: 'old-token' }, { sessionToken: 'new-token' }];
let markAttempts = 0;
postResponder = (url, init, headers) => {
  if (!url.startsWith('/api/bisect/mark')) return null;
  markAttempts += 1;
  if (markAttempts === 1) return jsonResponse({ error: '缺少或无效的本地会话令牌，请刷新 Gitrail 页面后重试。', code: 'SESSION_TOKEN_INVALID', detail: null }, 403);
  return null;
};
const retry = await loadBisectApi('retry');
await retry.bisectApi.mark('C:/repo', 'bad', 'def5678');
const retryBootstrap = calls.filter((item) => item.url === '/api/bootstrap');
const retryPosts = posts();
eq(retryBootstrap.length, 2, '403 SESSION_TOKEN_INVALID refreshes the token once');
eq(retryPosts.length, 2, 'the rejected bisect write is retried once');
eq(headerOf(retryPosts[0], 'X-Gitrail-Token'), 'old-token', 'first attempt uses the cached token');
eq(headerOf(retryPosts[1], 'X-Gitrail-Token'), 'new-token', 'retry uses the refreshed token');
postResponder = null;

calls.length = 0;
bootstrapBody = { version: '1.4.0', recents: [] };
const legacy = await loadBisectApi('legacy');
await legacy.bisectApi.start('C:/repo', { bad: 'bad-rev', good: 'good-rev' });
const legacyPosts = posts();
ok(legacyPosts.every((item) => headerOf(item, 'X-Gitrail-Token') === null), 'legacy tokenless servers receive no stray token header');

calls.length = 0;
bootstrapBody = { sessionToken: 'w2-token-value' };
postResponder = (url) => {
  if (!url.startsWith('/api/bisect/mark')) return null;
  return jsonResponse({ error: '要标记的版本与当前待测版本不一致', code: 'BISECT_REV_MISMATCH', detail: 'head=aaa; supplied=bbb' }, 409);
};
const failing = await loadBisectApi('error');
let caught = null;
try { await failing.bisectApi.mark('C:/repo', 'bad', 'bbb'); } catch (error) { caught = error; }
ok(caught, 'bisect API errors reject');
eq(caught.status, 409, 'server status is preserved');
eq(caught.code, 'BISECT_REV_MISMATCH', 'server code is preserved');
eq(caught.message, '要标记的版本与当前待测版本不一致', 'server message is preserved');
eq(caught.detail, 'head=aaa; supplied=bbb', 'server detail is preserved');
console.log('BISECT_API_AUTH_OK checks=' + checks);
