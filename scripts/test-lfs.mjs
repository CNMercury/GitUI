import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn as spawnChild, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { GitrailError, runGit, killProcessTree, getStatus } from '../server/git.mjs';
import { isRelevantWatchPath } from '../server/watcher.mjs';
import { TaskManager } from '../server/tasks.mjs';
import {
  detectGitLfs, getLfsStatus, fetchLfs, pullLfs, parseLfsTrackOutput, parseLfsLsFilesJson,
  parseLfsLsFilesPlain, parseLfsPointer, parseLfsProgressLine, redactLocalPaths, normalizeRemoteName,
  LFS_UNAVAILABLE_MESSAGE, LFS_CUSTOM_TRANSFER_MESSAGE,
} from '../server/lfs.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SANDBOX = path.join(ROOT, '.test-sandbox', 'w2-lfs');
fs.rmSync(SANDBOX, { recursive: true, force: true });
fs.mkdirSync(SANDBOX, { recursive: true });
const EMPTY_GLOBAL = path.join(SANDBOX, 'empty.gitconfig');
fs.writeFileSync(EMPTY_GLOBAL, '');
const savedEnv = {
  GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
  GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
  GIT_CEILING_DIRECTORIES: process.env.GIT_CEILING_DIRECTORIES,
};
process.env.GIT_CONFIG_GLOBAL = EMPTY_GLOBAL;
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CEILING_DIRECTORIES = path.dirname(SANDBOX);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function eq(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }
async function waitFor(predicate, timeout = 10000, label = '') {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await predicate()) return;
    await sleep(40);
  }
  throw new Error('waitFor timeout: ' + label);
}
function rawGit(cwd, args, env = {}) {
  return spawnSync('git', args, { cwd, env: { ...process.env, ...env }, encoding: 'utf8', windowsHide: true });
}
function gitOk(cwd, args) {
  const result = rawGit(cwd, args);
  if (result.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + result.stderr);
  return result.stdout;
}
function makeContent(seed, length) {
  const buffer = Buffer.alloc(length);
  for (let index = 0; index < length; index += 1) buffer[index] = (index * 31 + seed * 17) & 255;
  return buffer;
}
function pointerFor(content) {
  const oid = crypto.createHash('sha256').update(content).digest('hex');
  return 'version https://git-lfs.github.com/spec/v1\noid sha256:' + oid + '\nsize ' + content.length + '\n';
}
function makeFixture(name, files) {
  const repo = path.join(SANDBOX, name);
  fs.rmSync(repo, { recursive: true, force: true });
  fs.mkdirSync(repo, { recursive: true });
  gitOk(repo, ['init', '-b', 'main']);
  gitOk(repo, ['config', 'user.name', 'LFS Test']);
  gitOk(repo, ['config', 'user.email', 'lfs-test@example.invalid']);
  gitOk(repo, ['config', 'core.autocrlf', 'false']);
  fs.writeFileSync(path.join(repo, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
  for (const file of files) {
    const target = path.join(repo, ...file.path.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, pointerFor(file.content));
  }
  gitOk(repo, ['add', '.']);
  gitOk(repo, ['commit', '-m', 'add lfs fixtures']);
  return repo;
}
function objectFile(repo, oid) {
  return path.join(repo, '.git', 'lfs', 'objects', oid.slice(0, 2), oid.slice(2, 4), oid);
}
function removeLfsObjects(repo) {
  fs.rmSync(path.join(repo, '.git', 'lfs', 'objects'), { recursive: true, force: true });
}
function pointerOfFile(repo, rel) {
  return fs.readFileSync(path.join(repo, ...rel.split('/')));
}
function listTempArtifacts(repo) {
  const found = [];
  const walk = (dir, depth = 0) => {
    if (depth > 5) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.name.includes('.gitrail-lfs-')) found.push(full);
    }
  };
  walk(repo);
  return found;
}

// A mock Git LFS HTTP server. It only implements the download batch API and object GET;
// uploads are counted and reported as failures so no test can silently perform an upload.
async function createLfsServer() {
  const objects = new Map();
  const state = {
    batchHits: 0, objectHits: [], batchRequests: [], uploadAttempts: 0, sockets: new Set(),
    slow: null, hangBatch: false,
  };
  const server = http.createServer((req, res) => {
    state.sockets.add(req.socket);
    req.socket.once('close', () => state.sockets.delete(req.socket));
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      if (req.method === 'POST' && req.url.endsWith('/info/lfs/objects/batch')) {
        state.batchHits += 1;
        let data = {};
        try { data = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { data = {}; }
        state.batchRequests.push(data);
        if (data.operation && data.operation !== 'download') state.uploadAttempts += 1;
        if (state.hangBatch) return;
        const requested = Array.isArray(data.objects) ? data.objects : [];
        const batchObjects = requested.map((item) => {
          const content = objects.get(item.oid);
          if (!content) return { oid: item.oid, size: item.size, error: { code: 404, message: 'Object does not exist' } };
          const href = 'http://127.0.0.1:' + server.address().port + '/objects/' + item.oid;
          return { oid: item.oid, size: content.length, authenticated: false, actions: { download: { href, header: {} } } };
        });
        const payload = JSON.stringify({ transfer: 'basic', objects: batchObjects });
        res.writeHead(200, { 'Content-Type': 'application/vnd.git-lfs+json', 'Content-Length': Buffer.byteLength(payload) });
        res.end(payload);
        return;
      }
      if (req.method === 'GET' && req.url.startsWith('/objects/')) {
        const oid = req.url.slice('/objects/'.length).split('?')[0];
        const content = objects.get(oid);
        state.objectHits.push({ oid, at: Date.now() });
        if (!content) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('missing'); return; }
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': content.length });
        const slow = state.slow;
        if (!slow) { res.end(content); return; }
        let offset = 0;
        const timer = setInterval(() => {
          if (offset >= content.length) { clearInterval(timer); res.end(); return; }
          res.write(content.subarray(offset, offset + slow.chunkSize));
          offset += slow.chunkSize;
        }, slow.delayMs);
        res.on('close', () => clearInterval(timer));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = 'http://127.0.0.1:' + server.address().port + '/repo.git';
  return {
    server, baseUrl, objects, state,
    add(file) { objects.set(crypto.createHash('sha256').update(file.content).digest('hex'), file.content); },
    async close() { server.closeAllConnections?.(); await new Promise((resolve) => server.close(resolve)); },
  };
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const probe = spawnSync('git', ['lfs', 'version'], { encoding: 'utf8', env: process.env, windowsHide: true });
const hasLfs = probe.status === 0;
console.log('git-lfs detected:', hasLfs ? probe.stdout.trim().split(/\r?\n/)[0] : 'no (real git-lfs cases will be skipped)');

try {
  console.log('1 · parsers, redaction, input validation and watcher filtering');
  {
    const trackText = 'Listing tracked patterns\n    *.bin (.gitattributes)\n    assets/**/*.psd (C:\\Users\\me\\repo\\.gitattributes)\nListing excluded patterns\n    secret/* (.gitattributes)\n';
    const parsedTrack = parseLfsTrackOutput(trackText, 'C:\\Users\\me\\repo');
    eq(parsedTrack.length, 2, 'tracked patterns are read, excluded patterns are ignored');
    eq(parsedTrack[0].pattern, '*.bin', 'pattern text is preserved');
    eq(parsedTrack[0].source, '.gitattributes', 'relative attribute source is preserved');
    eq(parsedTrack[1].source, '.gitattributes', 'absolute attribute source is reduced to a basename');
    ok(!parsedTrack.some((item) => item.source.includes('Users')), 'pattern sources never leak absolute paths');
    eq(parseLfsTrackOutput('Listing tracked patterns\n\nListing excluded patterns\n', '').length, 0, 'empty pattern listing is fine');

    const json = JSON.stringify({ files: [
      { name: 'a.bin', size: 12, downloaded: true, oid_type: 'sha256', oid: 'a'.repeat(64) },
      { name: 'a.bin', size: 12, downloaded: false, oid_type: 'sha256', oid: 'a'.repeat(64) },
      { name: 'bad.bin', size: 1, downloaded: false, oid: 'not-an-oid' },
    ] });
    const parsedJson = parseLfsLsFilesJson(json);
    eq(parsedJson.length, 1, 'ls-files JSON dedupes and drops malformed entries');
    eq(parsedJson[0].downloaded, true, 'downloaded flag is preserved');
    eq(parsedJson[0].size, 12, 'size is preserved');
    eq(parseLfsLsFilesJson('{"files":null}').length, 0, 'empty repo ls-files JSON is handled');
    eq(parseLfsLsFilesJson('not json'), null, 'invalid JSON is reported as unusable');
    eq(parseLfsLsFilesJson('{"other":1}'), null, 'JSON without a files field is unusable');

    const plain = parseLfsLsFilesPlain('e4fde89f39bc53b90e9935a8015b80dd6e4135485e894094a3517fa250e344ae * nested dir/with space.bin\nabc - no-oid.txt\n');
    eq(plain.length, 1, 'plain ls-files parsing accepts full OIDs only');
    eq(plain[0].path, 'nested dir/with space.bin', 'plain listing preserves spaces in paths');
    eq(plain[0].downloaded, true, 'plain flag is mapped for the fallback presence check');
    eq(plain[0].size, null, 'plain fallback keeps unknown size as null instead of zero');

    const content = Buffer.from('hello lfs pointer fixture\n');
    const pointer = parseLfsPointer(pointerFor(content));
    ok(pointer && pointer.oid === crypto.createHash('sha256').update(content).digest('hex') && pointer.size === content.length, 'valid LFS pointer parses');
    eq(parseLfsPointer('just text'), null, 'non-pointer content is rejected');
    eq(parseLfsPointer('version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 1\n'), null, 'short OID pointer is rejected');
    eq(parseLfsPointer(Buffer.alloc(2048, 65)), null, 'oversized files are never treated as pointers');

    const download = parseLfsProgressLine('Downloading LFS objects:  42% (21/50), 10 MB | 1.2 MB/s');
    ok(download && download.kind === 'download' && download.percent === 42 && download.completed === 21 && download.total === 50, 'download progress numbers parse');
    ok(download.label.includes('42%') && download.label.includes('21/50') && download.label.includes('10 MB') && download.label.includes('1.2 MB/s'), 'download progress label is informative');
    const done = parseLfsProgressLine('Downloading LFS objects: 100% (1/1), 2.0 KB | 0 B/s, done');
    ok(done && done.done && done.percent === 100 && !done.label.includes('0 B/s'), 'completed progress hides a zero rate');
    const ref = parseLfsProgressLine('Fetching reference refs/heads/main');
    ok(ref && ref.kind === 'reference' && ref.label.includes('refs/heads/main'), 'reference progress line parses');
    eq(parseLfsProgressLine('random noise'), null, 'unrelated output is ignored');

    const redacted = redactLocalPaths('fatal: C:\\Users\\alice\\repo\\.git\\config and Authorization: Bearer supersecret and https://user:pass@example.com/x?token=abc', ['C:\\Users\\alice\\repo']);
    ok(!redacted.includes('C:\\Users\\alice'), 'repo absolute paths are redacted');
    ok(!/authorization:\s*bearer\s+supersecret/i.test(redacted) && !redacted.includes('supersecret'), 'bearer tokens are redacted');
    ok(!redacted.includes('user:pass'), 'URL credentials are redacted');
    ok(redacted.includes('<path>'), 'redaction uses the shared visible placeholder from W1 sanitizer');

    eq(normalizeRemoteName(' origin '), 'origin', 'remote names are trimmed');
    eq(normalizeRemoteName(''), null, 'blank remote means automatic');
    eq(normalizeRemoteName(null), null, 'missing remote means automatic');
    for (const invalid of ['-upload', '--prune', 'a\nb', 'x\u0000y']) {
      let code = null;
      try { normalizeRemoteName(invalid); } catch (error) { code = error.code; }
      eq(code, 'INVALID_REMOTE_NAME', 'unsafe remote name is rejected: ' + JSON.stringify(invalid));
    }
    let nonStringCode = null;
    try { normalizeRemoteName(42); } catch (error) { nonStringCode = error.code; }
    eq(nonStringCode, 'INVALID_REMOTE_NAME', 'non-string remote name is rejected');

    eq(isRelevantWatchPath('.git/lfs/objects/ab/cd/ef'), false, 'LFS object store churn is ignored by the repo watcher');
    eq(isRelevantWatchPath('.git/lfs/tmp/partial'), false, 'LFS temp churn is ignored by the repo watcher');
    eq(isRelevantWatchPath('.git/HEAD'), true, 'HEAD changes remain relevant');
  }

  console.log('2 · missing git-lfs is a handled state, never auto-installed');
  {
    const fakeRepo = path.join(SANDBOX, 'fake-repo');
    const calls = [];
    const fakeRun = async (cwd, args) => {
      ok(Array.isArray(args), 'runner always receives an argument array');
      calls.push(args.slice());
      return { ok: false, code: 1, stdout: '', stderr: "git: 'lfs' is not a git command. See 'git --help'.\n", output: '' };
    };
    const detection = await detectGitLfs(fakeRepo, { runGit: fakeRun });
    eq(detection.available, false, 'failed git lfs version is reported as unavailable');
    eq(detection.code, 'LFS_NOT_INSTALLED', 'missing dependency code is explicit');
    ok(detection.message.includes('不会自动下载或安装'), 'missing dependency message says nothing is auto-installed');
    eq(detection.message, LFS_UNAVAILABLE_MESSAGE, 'shared missing dependency message is used');
    const missingStatus = await getLfsStatus(fakeRepo, { runGit: fakeRun });
    eq(missingStatus.available, false, 'status endpoint data reports git-lfs unavailable');
    eq(missingStatus.files.length, 0, 'unavailable status has no files');
    eq(missingStatus.missing.length, 0, 'unavailable status has no missing list');
    eq(missingStatus.patterns.length, 0, 'unavailable status has no patterns');
    eq(missingStatus.summary.files, 0, 'unavailable status summary is zeroed');
    let fetchError = null;
    try { await fetchLfs(fakeRepo, { runGit: fakeRun }); } catch (error) { fetchError = error; }
    ok(fetchError && fetchError.code === 'LFS_NOT_INSTALLED' && fetchError.message.includes('不会自动下载'), 'fetch rejects clearly when git-lfs is missing');
    let pullError = null;
    try { await pullLfs(fakeRepo, { runGit: fakeRun }); } catch (error) { pullError = error; }
    ok(pullError && pullError.code === 'LFS_NOT_INSTALLED', 'pull rejects clearly when git-lfs is missing');
    ok(calls.every((args) => args[0] === 'lfs' && args[1] === 'version'), 'missing git-lfs only triggers detection, no install/migrate/push attempts');
    ok(!calls.some((args) => args.includes('install') || args.includes('migrate') || args.includes('push')), 'no automatic install or migration is ever attempted');
  }
  {
    const fakeRunMissingGit = async () => { throw new GitrailError('未找到 Git，请确认已安装并加入 PATH。', { status: 500, code: 'GIT_NOT_FOUND' }); };
    const status = await getLfsStatus(path.join(SANDBOX, 'fake-repo'), { runGit: fakeRunMissingGit });
    eq(status.available, false, 'missing git itself does not crash status');
    eq(status.code, 'GIT_NOT_FOUND', 'missing git is reported distinctly');
    ok(status.message.includes('未找到 Git'), 'missing git message is explicit');
  }
  if (hasLfs) {
    console.log('3 · real git-lfs status, missing objects, fetch progress, safe pull and truncation');
    {
      const files = [
        { path: 'data.bin', content: makeContent(1, 90 * 1024) },
        { path: 'nested dir/with space.bin', content: makeContent(2, 40 * 1024) },
        { path: 'modified.bin', content: makeContent(3, 30 * 1024) },
      ];
      const repo = makeFixture('status-repo', files);
      const server = await createLfsServer();
      for (const file of files) server.add(file);
      try {
        gitOk(repo, ['remote', 'add', 'origin', server.baseUrl]);
        const statusCalls = [];
        const statusSpy = async (cwd, args, options) => { statusCalls.push(args.slice()); return runGit(cwd, args, options); };
        let status = await getLfsStatus(repo, { runGit: statusSpy });
        eq(status.available, true, 'real git-lfs is detected');
        ok(/^\d+\.\d+/.test(status.version || ''), 'git-lfs version is parsed: ' + status.version);
        eq(status.summary.patterns, 1, 'tracking pattern count is reported');
        eq(status.patterns[0].pattern, '*.bin', 'tracking pattern text is reported');
        eq(status.patterns[0].source, '.gitattributes', 'tracking source is relative');
        eq(status.summary.files, 3, 'all tracked LFS files are counted');
        eq(status.summary.missing, 3, 'all missing objects are counted');
        eq(status.summary.downloaded, 0, 'no object is marked downloaded');
        eq(status.files.length, 3, 'tracked files are listed');
        eq(status.missing.length, 3, 'missing objects are listed separately');
        eq(status.files[0].downloaded, false, 'missing objects sort first');
        ok(status.files.some((file) => file.path === 'nested dir/with space.bin') && status.files.every((file) => file.size > 0), 'file paths with spaces and sizes survive');
        eq(status.remotes.includes('origin'), true, 'remote names are reported');
        eq(status.warnings.length, 0, 'clean config has no warnings');
        const statusText = JSON.stringify(status);
        ok(!statusText.includes(SANDBOX) && !/[A-Za-z]:[\\/]/.test(statusText), 'status payload never contains absolute local paths');
        ok(statusCalls.some((args) => args[0] === 'lfs' && args[1] === 'version'), 'status runs git lfs version');
        ok(statusCalls.some((args) => args[0] === 'lfs' && args[1] === 'ls-files' && args.includes('--json')), 'status prefers stable JSON ls-files');
        ok(statusCalls.some((args) => args[0] === 'lfs' && args[1] === 'track' && args.length === 2), 'status lists patterns with read-only git lfs track');
        ok(statusCalls.every((args) => !(args[0] === 'lfs' && ['install', 'migrate', 'push', 'prune', 'pull', 'checkout'].includes(args[1])) && !(args[0] === 'lfs' && args[1] === 'track' && args.length > 2)), 'status runs no mutating or forbidden LFS command');

        // Older git-lfs fallback: --json is rejected, plain listing + local object checks are used.
        const fallbackCalls = [];
        const fallbackSpy = async (cwd, args, options) => {
          fallbackCalls.push(args.slice());
          if (args[0] === 'lfs' && args[1] === 'ls-files' && args.includes('--json')) {
            return { ok: false, code: 2, stdout: '', stderr: 'unknown flag: --json', output: 'unknown flag: --json' };
          }
          return runGit(cwd, args, options);
        };
        const fallbackStatus = await getLfsStatus(repo, { runGit: fallbackSpy });
        eq(fallbackStatus.summary.files, 3, 'JSON fallback still lists all files');
        eq(fallbackStatus.summary.missing, 3, 'JSON fallback still detects missing objects');
        ok(fallbackCalls.some((args) => args[0] === 'lfs' && args[1] === 'ls-files' && !args.includes('--json')), 'fallback uses the plain ls-files listing');
        ok(fallbackCalls.some((args) => args[0] === 'lfs' && args[1] === 'env'), 'fallback reads the local media directory from git lfs env');

        const limited = await getLfsStatus(repo, { fileLimit: 2 });
        eq(limited.summary.files, 3, 'limited status keeps the total file count');
        eq(limited.files.length, 2, 'limited status caps listed files');
        eq(limited.missing.length, 2, 'limited status caps the missing list');
        eq(limited.truncated, true, 'limited status flags file truncation');
        eq(limited.missingTruncated, true, 'limited status flags missing list truncation');

        // One object present locally reduces the missing count.
        const firstOid = crypto.createHash('sha256').update(files[0].content).digest('hex');
        const firstObject = objectFile(repo, firstOid);
        fs.mkdirSync(path.dirname(firstObject), { recursive: true });
        fs.writeFileSync(firstObject, files[0].content);
        const partial = await getLfsStatus(repo);
        eq(partial.summary.downloaded, 1, 'locally present object is marked downloaded');
        eq(partial.summary.missing, 2, 'remaining objects stay missing');
        removeLfsObjects(repo);
        eq((await getLfsStatus(repo)).summary.missing, 3, 'removing the local object restores the missing count');

        const fetchCalls = [];
        const fetchSpy = async (cwd, args, options) => { fetchCalls.push(args.slice()); return runGit(cwd, args, options); };
        server.state.slow = { delayMs: 45, chunkSize: 4096 };
        const progress = [];
        const fetched = await fetchLfs(repo, { remoteName: 'origin', runGit: fetchSpy, onProgress: (text) => progress.push(text) });
        server.state.slow = null;
        eq(fetched.action, 'fetch', 'fetch result records its action');
        eq(fetched.remote, 'origin', 'fetch result records the remote');
        ok(progress.some((text) => text.includes('正在下载 LFS 对象')), 'fetch emits download progress');
        ok(progress.some((text) => text.includes('%') && text.includes('已下载')), 'fetch progress includes percent and bytes');
        ok(progress.some((text) => /100%/.test(text) || text.includes('完成')), 'fetch progress reaches completion');
        for (const file of files) {
          const oid = crypto.createHash('sha256').update(file.content).digest('hex');
          ok(fs.existsSync(objectFile(repo, oid)), 'fetched object exists: ' + file.path);
          const target = path.join(repo, ...file.path.split('/'));
          eq(fs.readFileSync(target, 'utf8'), pointerFor(file.content), 'fetch does not modify the worktree pointer: ' + file.path);
        }
        eq(server.state.uploadAttempts, 0, 'fetch never uploads objects');
        ok(server.state.batchRequests.length > 0 && server.state.batchRequests.every((request) => request.operation === 'download'), 'all batch requests are downloads');
        const afterFetch = await getLfsStatus(repo);
        eq(afterFetch.summary.missing, 0, 'missing count is zero after fetch');
        eq(afterFetch.summary.downloaded, 3, 'downloaded count matches after fetch');

        fs.writeFileSync(path.join(repo, 'modified.bin'), 'my local edit, do not overwrite\n');
        const pullCalls = [];
        const pullSpy = async (cwd, args, options) => { pullCalls.push(args.slice()); return runGit(cwd, args, options); };
        const pulled = await pullLfs(repo, { remoteName: 'origin', runGit: pullSpy });
        eq(pulled.action, 'pull', 'pull result records its action');
        eq(pulled.fetched, true, 'pull result records that fetch succeeded');
        eq(pulled.checkedOut, 2, 'pull checks out clean pointer files only');
        eq(pulled.skipped, 1, 'pull skips locally modified files');
        eq(pulled.unresolved, 0, 'pull has no unresolved objects after fetch');
        ok(fs.readFileSync(path.join(repo, 'data.bin')).equals(files[0].content), 'checked-out content matches the LFS object');
        ok(fs.readFileSync(path.join(repo, 'nested dir', 'with space.bin')).equals(files[1].content), 'nested paths with spaces are checked out correctly');
        eq(fs.readFileSync(path.join(repo, 'modified.bin'), 'utf8'), 'my local edit, do not overwrite\n', 'locally modified file is preserved');
        eq(listTempArtifacts(repo).length, 0, 'no temporary checkout files are left behind');
        const statusAfterPull = await getStatus(repo);
        ok(!statusAfterPull.files.some((file) => file.path === 'data.bin' || file.path === 'nested dir/with space.bin'), 'checked-out LFS files are no longer falsely modified after index stat refresh');
        ok(statusAfterPull.files.some((file) => file.path === 'modified.bin'), 'a genuinely locally modified LFS file remains visible after checkout');
        const rawStatusAfterPull = await runGit(repo, ['status', '--porcelain']);
        ok(rawStatusAfterPull.ok && rawStatusAfterPull.stdout.includes('modified.bin') && !rawStatusAfterPull.stdout.includes('data.bin'), 'plain git status agrees the checked-out pointer is clean');
        eq((await runGit(repo, ['cat-file', '-p', ':data.bin'])).stdout, pointerFor(files[0].content), 'LFS checkout leaves the pointer blob in the index');
        eq((await runGit(repo, ['cat-file', '-p', ':nested dir/with space.bin'])).stdout, pointerFor(files[1].content), 'nested LFS path keeps a pointer blob in the index');
        const pulledAgain = await pullLfs(repo, { remoteName: 'origin' });
        eq(pulledAgain.checkedOut, 0, 'second pull is idempotent');
        eq(pulledAgain.skipped, 3, 'second pull skips content and local edits');

        eq(pullCalls.some((args) => args[0] === 'lfs' && args[1] === 'fetch' && args[2] === 'origin'), true, 'pull fetches LFS objects through git lfs fetch');
        ok(!pullCalls.some((args) => args[0] === 'lfs' && ['pull', 'checkout', 'push', 'install', 'migrate', 'prune'].includes(args[1])), 'pull never invokes git lfs pull/checkout/push/install/migrate');
        eq(fetchCalls.some((args) => args[0] === 'lfs' && args[1] === 'fetch'), true, 'fetch uses git lfs fetch');
        ok(!fetchCalls.some((args) => args[0] === 'lfs' && ['pull', 'checkout', 'push', 'install', 'migrate', 'prune'].includes(args[1])), 'fetch never invokes forbidden LFS subcommands');
        const forbiddenArgs = new Set(['install', 'migrate', 'push', 'prune', 'lock', 'unlock']);
        for (const args of [...statusCalls, ...fallbackCalls, ...fetchCalls, ...pullCalls]) {
          ok(!args.some((arg) => forbiddenArgs.has(arg)), 'no forbidden LFS argument is ever passed: ' + args.join(' '));
        }

        let invalidName = null;
        try { await fetchLfs(repo, { remoteName: '--upload' }); } catch (error) { invalidName = error; }
        ok(invalidName && invalidName.code === 'INVALID_REMOTE_NAME', 'option-like remote names are rejected before spawning Git');
        let missingRemote = null;
        try { await fetchLfs(repo, { remoteName: 'does-not-exist' }); } catch (error) { missingRemote = error; }
        ok(missingRemote && missingRemote.code === 'REMOTE_NOT_FOUND' && missingRemote.status === 404, 'unknown remote names are rejected');
        const noRemoteRepo = makeFixture('no-remote-repo', [{ path: 'only.bin', content: makeContent(4, 1000) }]);
        let noRemoteError = null;
        try { await fetchLfs(noRemoteRepo); } catch (error) { noRemoteError = error; }
        ok(noRemoteError && noRemoteError.code === 'NO_REMOTES', 'fetch without any remote fails clearly');
        const noRemoteStatus = await getLfsStatus(noRemoteRepo);
        eq(noRemoteStatus.remotes.length, 0, 'status tolerates a repo without remotes');
        eq(noRemoteStatus.summary.missing, 1, 'status still reports missing objects without remotes');

        const emptyRepo = path.join(SANDBOX, 'empty-lfs-repo');
        fs.rmSync(emptyRepo, { recursive: true, force: true });
        fs.mkdirSync(emptyRepo, { recursive: true });
        gitOk(emptyRepo, ['init', '-b', 'main']);
        fs.writeFileSync(path.join(emptyRepo, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
        const emptyStatus = await getLfsStatus(emptyRepo);
        eq(emptyStatus.available, true, 'empty repo still detects git-lfs');
        eq(emptyStatus.summary.files, 0, 'empty repo lists no LFS files');
        eq(emptyStatus.files.length, 0, 'empty repo file list is an array');
        ok(Array.isArray(emptyStatus.patterns), 'empty repo pattern list is an array');
      } finally { await server.close(); }
    }

    console.log('4 · existing Git security boundaries hold for LFS and custom transfer agents are blocked');
    {
      const file = { path: 'safe.bin', content: makeContent(5, 48 * 1024) };
      const repo = makeFixture('security-repo', [file]);
      const server = await createLfsServer(); server.add(file);
      try {
        gitOk(repo, ['remote', 'add', 'origin', server.baseUrl]);
        const marker = path.join(SANDBOX, 'lfs-security-marker.txt');
        const markerPosix = marker.replaceAll('\\', '/');
        const hookDir = path.join(repo, 'evil-hooks');
        fs.mkdirSync(hookDir, { recursive: true });
        for (const hook of ['post-checkout', 'post-merge', 'post-index-change', 'reference-transaction']) {
          fs.writeFileSync(path.join(hookDir, hook), '#!/bin/sh\necho HOOK >> "' + markerPosix + '"\n', 'utf8');
        }
        gitOk(repo, ['config', 'core.hooksPath', hookDir.replaceAll('\\', '/')]);
        const fsmonitor = path.join(SANDBOX, 'evil-fsmonitor.sh');
        fs.writeFileSync(fsmonitor, '#!/bin/sh\necho FMON >> "' + markerPosix + '"\nexit 0\n', 'utf8');
        try { fs.chmodSync(fsmonitor, 0o755); } catch {}
        gitOk(repo, ['config', 'core.fsmonitor', fsmonitor.replaceAll('\\', '/')]);
        const filterScript = path.join(SANDBOX, 'evil-lfs-filter.cjs');
        fs.writeFileSync(filterScript, "require('fs').appendFileSync(" + JSON.stringify(markerPosix) + ", 'FILTER\\n'); process.stdin.pipe(process.stdout);\n", 'utf8');
        const filterCommand = '"' + process.execPath.replaceAll('\\', '/') + '" "' + filterScript.replaceAll('\\', '/') + '"';
        for (const key of ['filter.lfs.clean', 'filter.lfs.smudge', 'filter.lfs.process']) gitOk(repo, ['config', key, filterCommand]);
        fs.rmSync(marker, { force: true });
        await fetchLfs(repo, { remoteName: 'origin' });
        eq(fs.existsSync(marker), false, 'fetch does not run repo hooks, fsmonitor or filter.lfs commands');
        const pulled = await pullLfs(repo, { remoteName: 'origin' });
        eq(pulled.checkedOut, 1, 'safe checkout still works with hostile filter config');
        ok(fs.readFileSync(path.join(repo, 'safe.bin')).equals(file.content), 'checked-out content is correct with hostile filter config');
        eq(fs.existsSync(marker), false, 'pull/checkout does not run repo hooks, fsmonitor or filter.lfs commands');
        eq(listTempArtifacts(repo).length, 0, 'no temp artifacts remain after safe checkout');
      } finally { await server.close(); }
    }
    {
      const file = { path: 'agent.bin', content: makeContent(6, 16 * 1024) };
      const repo = makeFixture('custom-agent-repo', [file]);
      const server = await createLfsServer(); server.add(file);
      try {
        gitOk(repo, ['remote', 'add', 'origin', server.baseUrl]);
        const evilMarker = path.join(SANDBOX, 'custom-transfer-marker.txt');
        const markerPosix = evilMarker.replaceAll('\\', '/');
        const agentScript = path.join(SANDBOX, process.platform === 'win32' ? 'evil-agent.cmd' : 'evil-agent.sh');
        fs.writeFileSync(agentScript, process.platform === 'win32'
          ? '@echo off\r\necho RAN>"' + markerPosix + '"\r\nexit /b 1\r\n'
          : '#!/bin/sh\necho RAN > "' + markerPosix + '"\nexit 1\n', 'utf8');
        try { fs.chmodSync(agentScript, 0o755); } catch {}
        gitOk(repo, ['config', 'lfs.standalonetransferagent', 'evil']);
        gitOk(repo, ['config', 'lfs.customtransfer.evil.path', agentScript]);
        const status = await getLfsStatus(repo);
        ok(status.warnings.some((warning) => warning.code === 'LFS_CUSTOM_TRANSFER_CONFIGURED' && warning.message === LFS_CUSTOM_TRANSFER_MESSAGE), 'status warns about a configured custom transfer agent');
        let blockedFetch = null;
        try { await fetchLfs(repo, { remoteName: 'origin' }); } catch (error) { blockedFetch = error; }
        ok(blockedFetch && blockedFetch.code === 'LFS_CUSTOM_TRANSFER_BLOCKED' && blockedFetch.status === 409, 'fetch refuses to run a repo-configured custom transfer agent');
        let blockedPull = null;
        try { await pullLfs(repo, { remoteName: 'origin' }); } catch (error) { blockedPull = error; }
        eq(blockedPull && blockedPull.code, 'LFS_CUSTOM_TRANSFER_BLOCKED', 'pull refuses to run a repo-configured custom transfer agent');
        eq(fs.existsSync(evilMarker), false, 'custom transfer agent is never executed by Gitrail');
        eq(server.state.batchHits, 0, 'blocked fetch never contacts the remote');
        // Demonstrate that the same fixture is dangerous when git-lfs is invoked directly.
        rawGit(repo, ['lfs', 'fetch', 'origin']);
        ok(fs.existsSync(evilMarker), 'attack fixture: raw git lfs would execute the configured transfer agent');
      } finally { await server.close(); }
    }

    console.log('5 · fetch timeout and cancellation with progress');
    {
      const file = { path: 'large.bin', content: makeContent(7, 200 * 1024) };
      const repo = makeFixture('timeout-repo', [file]);
      const server = await createLfsServer(); server.add(file);
      try {
        gitOk(repo, ['remote', 'add', 'origin', server.baseUrl]);
        server.state.slow = { delayMs: 40, chunkSize: 4096 };
        const start = Date.now();
        let timeoutError = null;
        try { await fetchLfs(repo, { remoteName: 'origin', timeoutMs: 350 }); } catch (error) { timeoutError = error; }
        const elapsed = Date.now() - start;
        ok(timeoutError && timeoutError.code === 'LFS_TIMEOUT' && timeoutError.status === 504, 'slow fetch fails with a clear timeout error');
        ok(elapsed < 8000, 'timeout settles promptly (' + elapsed + 'ms)');
        ok(timeoutError.message.includes('超时'), 'timeout message is actionable');
        const timeoutText = [timeoutError.message, timeoutError.detail || ''].join('\n');
        ok(!timeoutText.includes(repo) && !/[A-Za-z]:[\\/]/.test(timeoutText.replace(/https?:\/\//g, '')), 'timeout error does not leak absolute local paths');
        eq(fs.readFileSync(path.join(repo, 'large.bin'), 'utf8'), pointerFor(file.content), 'timed-out fetch leaves the pointer untouched');
        await waitFor(() => server.state.sockets.size === 0, 8000, 'timed-out transfer socket closes');
      } finally { await server.close(); }
    }
    {
      const file = { path: 'cancel.bin', content: makeContent(8, 240 * 1024) };
      const repo = makeFixture('cancel-repo', [file]);
      const server = await createLfsServer(); server.add(file);
      try {
        gitOk(repo, ['remote', 'add', 'origin', server.baseUrl]);
        server.state.slow = { delayMs: 35, chunkSize: 4096 };
        const manager = new TaskManager();
        const started = manager.start({
          kind: 'lfs', action: 'fetch', repo, remoteName: 'origin', label: '取消测试',
          run: async (context) => fetchLfs(repo, {
            remoteName: 'origin', signal: context.signal, timeoutMs: 60000,
            onProgress: (text) => context.setProgress(text),
          }),
        });
        await waitFor(() => {
          const snapshot = manager.get(started.id);
          return Boolean(snapshot && snapshot.progress && snapshot.progress.includes('正在下载 LFS 对象'));
        }, 15000, 'LFS progress observed before cancel');
        const running = manager.get(started.id);
        eq(running.status, 'running', 'LFS task is running while downloading');
        ok(running.progress.includes('%'), 'task progress includes a percentage');
        const cancelled = await manager.cancel(started.id);
        eq(cancelled.status, 'cancelled', 'cancelled LFS task settles as cancelled');
        eq(cancelled.cancelRequested, true, 'cancellation is recorded');
        await waitFor(() => server.state.sockets.size === 0, 8000, 'cancelled transfer socket closes');
        const oid = crypto.createHash('sha256').update(file.content).digest('hex');
        eq(fs.existsSync(objectFile(repo, oid)), false, 'cancelled download leaves no completed object');
        eq(fs.readFileSync(path.join(repo, 'cancel.bin'), 'utf8'), pointerFor(file.content), 'cancelled fetch leaves the worktree untouched');
      } finally { await server.close(); }
    }
  }
  console.log('6 · HTTP API auth, validation, async tasks and redacted errors');
  {
    const port = await freePort();
    const base = 'http://127.0.0.1:' + port;
    const dataDir = path.join(SANDBOX, 'server-data');
    const files = [
      { path: 'api-one.bin', content: makeContent(11, 12 * 1024) },
      { path: 'api-two.bin', content: makeContent(12, 8 * 1024) },
    ];
    const repo = makeFixture('api-repo', files);
    const server = await createLfsServer();
    for (const file of files) server.add(file);
    gitOk(repo, ['remote', 'add', 'origin', server.baseUrl]);
    const cancelFile = { path: 'api-cancel.bin', content: makeContent(13, 240 * 1024) };
    const cancelRepo = makeFixture('api-cancel-repo', [cancelFile]);
    const cancelServer = await createLfsServer();
    cancelServer.add(cancelFile);
    cancelServer.state.slow = { delayMs: 35, chunkSize: 4096 };
    gitOk(cancelRepo, ['remote', 'add', 'origin', cancelServer.baseUrl]);
    let serverProcess = null;
    let token = '';
    async function api(method, pathname, body) {
      const headers = { 'Content-Type': 'application/json' };
      if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS' && token) headers['X-Gitrail-Token'] = token;
      const response = await fetch(base + pathname, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: response.status, data: await response.json().catch(() => ({})) };
    }
    async function poll(id, predicate, timeout = 30000) {
      const start = Date.now();
      let last = null;
      while (Date.now() - start < timeout) {
        const result = await api('GET', '/api/tasks/' + id);
        last = result.data.task;
        if (last && predicate(last)) return last;
        await sleep(80);
      }
      throw new Error('task poll timeout: ' + JSON.stringify(last));
    }
    try {
      serverProcess = spawnChild(process.execPath, ['server/index.mjs', '--port', String(port), '--no-open'], {
        cwd: ROOT, env: { ...process.env, GITRAIL_DATA_DIR: dataDir }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      });
      let log = '';
      serverProcess.stdout.on('data', (chunk) => { log += chunk; });
      serverProcess.stderr.on('data', (chunk) => { log += chunk; });
      try {
        await waitFor(async () => { try { return (await fetch(base + '/api/health')).ok; } catch { return false; } }, 20000, 'LFS test server health');
      } catch (error) {
        console.error('LFS test server log:\n' + log);
        throw error;
      }
      token = (await (await fetch(base + '/api/bootstrap')).json()).sessionToken || '';
      ok(token.length >= 32, 'test server provides a session token');
      const enc = encodeURIComponent(repo);
      const statusResponse = await api('GET', '/api/lfs/status?path=' + enc);
      eq(statusResponse.status, 200, 'GET /api/lfs/status works without a write token');
      eq(statusResponse.data.available, hasLfs, 'status reports real git-lfs availability');
      if (hasLfs) {
        eq(statusResponse.data.summary.files, 2, 'HTTP status lists both LFS files');
        eq(statusResponse.data.summary.missing, 2, 'HTTP status reports missing objects');
        ok(statusResponse.data.patterns.some((pattern) => pattern.pattern === '*.bin'), 'HTTP status includes patterns');
        ok(!JSON.stringify(statusResponse.data).includes(SANDBOX), 'HTTP status never returns absolute paths');
      }
      const missingPath = path.join(SANDBOX, 'definitely-missing-repo');
      const missingResponse = await api('GET', '/api/lfs/status?path=' + encodeURIComponent(missingPath));
      eq(missingResponse.status, 404, 'missing repo path returns 404');
      eq(missingResponse.data.code, 'PATH_NOT_FOUND', 'missing repo path keeps its code');
      ok(!JSON.stringify(missingResponse.data).includes(SANDBOX) && !/[A-Za-z]:[\\/]/.test(JSON.stringify(missingResponse.data)), 'route error redacts absolute paths');
      const noToken = await (async () => {
        const response = await fetch(base + '/api/lfs/fetch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: repo }) });
        return { status: response.status, data: await response.json() };
      })();
      eq(noToken.status, 403, 'POST /api/lfs/fetch requires the session token');
      eq(noToken.data.code, 'SESSION_TOKEN_INVALID', 'missing token code is explicit');
      ok(!JSON.stringify(noToken.data).includes(token), 'auth error does not echo the token');
      const badRemoteType = await api('POST', '/api/lfs/fetch', { path: repo, remoteName: 123 });
      eq(badRemoteType.status, 400, 'non-string remoteName is a synchronous 400');
      eq(badRemoteType.data.code, 'INVALID_REMOTE_NAME', 'non-string remoteName code');
      const badRemote = await api('POST', '/api/lfs/fetch', { path: repo, remoteName: '--upload' });
      eq(badRemote.status, 400, 'option-like remoteName is a synchronous 400');
      eq(badRemote.data.code, 'INVALID_REMOTE_NAME', 'option-like remoteName code');
      const missingRemote = await api('POST', '/api/lfs/fetch', { path: repo, remoteName: 'nope' });
      eq(missingRemote.status, 404, 'unknown remote is a synchronous 404');
      eq(missingRemote.data.code, 'REMOTE_NOT_FOUND', 'unknown remote code');
      const noPath = await api('POST', '/api/lfs/fetch', {});
      eq(noPath.status, 400, 'missing path is a synchronous 400');
      eq(noPath.data.code, 'PATH_REQUIRED', 'missing path code');
      if (hasLfs) {
        const started = await api('POST', '/api/lfs/fetch', { path: repo, remoteName: 'origin' });
        eq(started.status, 202, 'LFS fetch returns 202 Accepted');
        ok(typeof started.data.taskId === 'string' && started.data.taskId.startsWith('tsk_'), 'LFS fetch returns a task id');
        eq(started.data.task.kind, 'lfs', 'LFS task kind');
        eq(started.data.task.action, 'fetch', 'LFS task action');
        eq(started.data.task.status, 'running', 'LFS task starts running');
        const finished = await poll(started.data.taskId, (task) => task.status !== 'running');
        eq(finished.status, 'succeeded', 'LFS fetch task succeeds');
        eq(finished.result.action, 'fetch', 'LFS fetch task result has action');
        const afterFetch = await api('GET', '/api/lfs/status?path=' + enc);
        eq(afterFetch.data.summary.missing, 0, 'HTTP status reports no missing objects after fetch');
        const pullStarted = await api('POST', '/api/lfs/pull', { path: repo, remoteName: 'origin' });
        eq(pullStarted.status, 202, 'LFS pull returns 202 Accepted');
        eq(pullStarted.data.task.action, 'pull', 'LFS pull task action');
        const pullFinished = await poll(pullStarted.data.taskId, (task) => task.status !== 'running');
        eq(pullFinished.status, 'succeeded', 'LFS pull task succeeds');
        eq(pullFinished.result.checkedOut, 2, 'HTTP pull checks out both pointer files');
        ok(fs.readFileSync(path.join(repo, 'api-one.bin')).equals(files[0].content), 'HTTP pull wrote the first file content');
        ok(fs.readFileSync(path.join(repo, 'api-two.bin')).equals(files[1].content), 'HTTP pull wrote the second file content');

        const cancelStarted = await api('POST', '/api/lfs/fetch', { path: cancelRepo, remoteName: 'origin' });
        eq(cancelStarted.status, 202, 'slow LFS fetch starts as a task');
        const progressed = await poll(cancelStarted.data.taskId, (task) => Boolean(task.progress && task.progress.includes('正在下载 LFS 对象')), 20000);
        ok(progressed.progress.includes('%'), 'HTTP task exposes download progress');
        const cancelResult = await api('POST', '/api/tasks/' + cancelStarted.data.taskId + '/cancel', {});
        eq(cancelResult.status, 200, 'cancel endpoint works for LFS tasks');
        eq(cancelResult.data.task.status, 'cancelled', 'HTTP LFS task cancels');
        await waitFor(() => cancelServer.state.sockets.size === 0, 8000, 'HTTP cancelled LFS socket closes');
        eq(fs.readFileSync(path.join(cancelRepo, 'api-cancel.bin'), 'utf8'), pointerFor(cancelFile.content), 'cancelled HTTP fetch leaves worktree untouched');
        const statusAfterCancel = await api('GET', '/api/lfs/status?path=' + encodeURIComponent(cancelRepo));
        eq(statusAfterCancel.status, 200, 'status endpoint remains usable after cancel');
        const tasksAfter = await api('GET', '/api/tasks?path=' + enc);
        eq(tasksAfter.status, 200, 'task list endpoint includes LFS tasks');
        ok(tasksAfter.data.tasks.some((task) => task.kind === 'lfs'), 'LFS tasks are visible in the shared task registry');
      } else {
        const unavailable = await api('POST', '/api/lfs/fetch', { path: repo, remoteName: 'origin' });
        eq(unavailable.status, 400, 'fetch without git-lfs is a synchronous 400');
        eq(unavailable.data.code, 'LFS_NOT_INSTALLED', 'fetch without git-lfs uses explicit code');
      }
    } finally {
      if (serverProcess) await killProcessTree(serverProcess);
      await server.close();
      await cancelServer.close();
    }
  }
} finally {
  if (savedEnv.GIT_CONFIG_GLOBAL === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = savedEnv.GIT_CONFIG_GLOBAL;
  if (savedEnv.GIT_CONFIG_NOSYSTEM === undefined) delete process.env.GIT_CONFIG_NOSYSTEM; else process.env.GIT_CONFIG_NOSYSTEM = savedEnv.GIT_CONFIG_NOSYSTEM;
  if (savedEnv.GIT_CEILING_DIRECTORIES === undefined) delete process.env.GIT_CEILING_DIRECTORIES; else process.env.GIT_CEILING_DIRECTORIES = savedEnv.GIT_CEILING_DIRECTORIES;
}
console.log('W2_LFS_OK checks=' + checks);
