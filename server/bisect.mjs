import fs from 'node:fs/promises';
import path from 'node:path';
import {
  GitrailError, getGitDir, getOperationState, getStatus, gitErrorFromResult, resolveCommit, runGit,
} from './git.mjs';

const STATE_DIR = 'gitrail-bisect';
const STATE_FILE = 'state.json';
const DEFAULT_TERMS = { bad: 'bad', good: 'good' };
const MAX_LOG_LENGTH = 64000;
const MAX_LIST = 64;
const HASH_RE = /^[0-9a-f]{7,64}$/i;

function redactRepoPath(repo, value) {
  if (value === null || value === undefined) return value;
  let text = String(value);
  const repoText = String(repo || '');
  if (!repoText) return text;
  const backslash = String.fromCharCode(92);
  const variants = new Set([
    repoText,
    repoText.split(backslash).join('/'),
    repoText.split('/').join(backslash),
  ]);
  for (const variant of variants) {
    if (variant && variant.length > 2) text = text.split(variant).join('<repo>');
  }
  return text;
}

function redactedGitError(repo, error, prefix = '') {
  const message = redactRepoPath(repo, error?.message || 'Git 操作失败');
  const detail = error?.detail == null ? null : redactRepoPath(repo, error.detail);
  return new GitrailError(prefix + message, { status: error?.status ?? 400, code: error?.code ?? 'GIT_ERROR', detail });
}

function summarizeStatus(files) {
  return {
    staged: files.filter((file) => file.staged).length,
    unstaged: files.filter((file) => file.unstaged).length,
    untracked: files.filter((file) => file.untracked).length,
    conflicted: files.filter((file) => file.conflicted).length,
    changed: files.length,
  };
}

function sanitizeCommit(value) {
  if (!value || typeof value !== 'object') return null;
  const hash = typeof value.hash === 'string' && HASH_RE.test(value.hash) ? value.hash : null;
  if (!hash) return null;
  return {
    hash,
    short: typeof value.short === 'string' && value.short ? value.short.slice(0, 16) : hash.slice(0, 7),
    subject: typeof value.subject === 'string' ? value.subject.slice(0, 500) : '',
    author: typeof value.author === 'string' ? value.author.slice(0, 200) : '',
    email: typeof value.email === 'string' ? value.email.slice(0, 320) : '',
    date: typeof value.date === 'string' ? value.date : '',
  };
}

function sanitizeResult(value) {
  if (!value || typeof value !== 'object') return null;
  const firstBad = sanitizeCommit(value.firstBad);
  const firstBadHash = typeof value.firstBadHash === 'string' && HASH_RE.test(value.firstBadHash)
    ? value.firstBadHash
    : (firstBad ? firstBad.hash : null);
  const possibleFirstBad = Array.isArray(value.possibleFirstBad)
    ? value.possibleFirstBad.slice(0, MAX_LIST).map(sanitizeCommit).filter(Boolean)
    : [];
  const ambiguous = Boolean(value.ambiguous);
  if (!firstBadHash && possibleFirstBad.length === 0 && !ambiguous) return null;
  return {
    firstBad: firstBad || (firstBadHash ? { hash: firstBadHash, short: firstBadHash.slice(0, 7), subject: '', author: '', email: '', date: '' } : null),
    firstBadHash,
    possibleFirstBad,
    ambiguous,
    log: typeof value.log === 'string' ? value.log.slice(0, MAX_LOG_LENGTH) : '',
    finishedAt: typeof value.finishedAt === 'string' ? value.finishedAt : null,
  };
}

function sanitizeSaved(value) {
  if (!value || typeof value !== 'object' || value.version !== 1) return null;
  const originalHead = typeof value.originalHead === 'string' && HASH_RE.test(value.originalHead) ? value.originalHead : null;
  const originalBranch = typeof value.originalBranch === 'string' && value.originalBranch ? value.originalBranch.slice(0, 300) : null;
  const terms = {
    bad: typeof value.terms?.bad === 'string' && value.terms.bad ? value.terms.bad.slice(0, 40) : DEFAULT_TERMS.bad,
    good: typeof value.terms?.good === 'string' && value.terms.good ? value.terms.good.slice(0, 40) : DEFAULT_TERMS.good,
  };
  return {
    originalHead,
    originalBranch,
    originalDetached: Boolean(value.originalDetached) || !originalBranch,
    bad: sanitizeCommit(value.bad),
    good: sanitizeCommit(value.good),
    terms,
    decisions: Number.isFinite(Number(value.decisions)) ? Math.max(0, Math.trunc(Number(value.decisions))) : 0,
    startedAt: typeof value.startedAt === 'string' ? value.startedAt : null,
    finishedAt: typeof value.finishedAt === 'string' ? value.finishedAt : null,
    restoredAt: typeof value.restoredAt === 'string' ? value.restoredAt : null,
    startedByGitrail: value.startedByGitrail !== false,
    result: sanitizeResult(value.result),
  };
}

async function readSavedState(gitDir) {
  let raw = '';
  try { raw = await fs.readFile(path.join(gitDir, STATE_DIR, STATE_FILE), 'utf8'); } catch { return null; }
  try { return sanitizeSaved(JSON.parse(raw)); } catch { return null; }
}

async function writeSavedState(gitDir, state) {
  const dir = path.join(gitDir, STATE_DIR);
  await fs.mkdir(dir, { recursive: true });
  const target = path.join(dir, STATE_FILE);
  const tmp = path.join(dir, '.state-' + process.pid + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8) + '.tmp');
  const payload = { version: 1, ...state };
  await fs.writeFile(tmp, JSON.stringify(payload, null, 2), 'utf8');
  try { await fs.rename(tmp, target); }
  catch (error) { try { await fs.unlink(tmp); } catch { /* best effort */ } throw error; }
}

async function clearSavedState(gitDir) {
  const dir = path.join(gitDir, STATE_DIR);
  await fs.rm(path.join(dir, STATE_FILE), { force: true });
  try { await fs.rmdir(dir); } catch { /* directory not empty or missing */ }
}

async function readOptionalText(file) {
  try { return await fs.readFile(file, 'utf8'); } catch { return ''; }
}

async function pathExists(file) {
  try { await fs.access(file); return true; } catch { return false; }
}

async function readBisectLive(repo, gitDir) {
  const logFile = path.join(gitDir, 'BISECT_LOG');
  const startFile = path.join(gitDir, 'BISECT_START');
  const [hasLog, hasStart] = await Promise.all([pathExists(logFile), pathExists(startFile)]);
  if (!hasLog && !hasStart) return { active: false };
  const [startText, termsText, namesText, logResult, refsResult] = await Promise.all([
    readOptionalText(startFile),
    readOptionalText(path.join(gitDir, 'BISECT_TERMS')),
    readOptionalText(path.join(gitDir, 'BISECT_NAMES')),
    runGit(repo, ['bisect', 'log']),
    runGit(repo, ['for-each-ref', '--format=%(refname)%00%(objectname)', 'refs/bisect']),
  ]);
  let logMtime = null;
  try { logMtime = (await fs.stat(logFile)).mtime.toISOString(); } catch { /* optional */ }
  const log = (logResult.ok ? logResult.stdout : await readOptionalText(logFile)).slice(0, MAX_LOG_LENGTH);
  const termLines = termsText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const terms = { bad: termLines[0] || DEFAULT_TERMS.bad, good: termLines[1] || DEFAULT_TERMS.good };
  const badRefs = [];
  const goodRefs = [];
  const skipRefs = [];
  if (refsResult.ok) {
    for (const line of refsResult.stdout.split(/\r?\n/)) {
      if (!line) continue;
      const index = line.indexOf('\0');
      const name = index >= 0 ? line.slice(0, index) : line;
      const hash = index >= 0 ? line.slice(index + 1).trim() : '';
      if (!hash || !HASH_RE.test(hash)) continue;
      if (name === 'refs/bisect/bad') badRefs.push(hash);
      else if (name.startsWith('refs/bisect/good-')) goodRefs.push(hash);
      else if (name.startsWith('refs/bisect/skip-')) skipRefs.push(hash);
    }
  }
  const firstBadMatch = log.match(/^# first bad commit:\s*\[([0-9a-fA-F]{7,64})\]\s*(.*)$/m);
  const skippedOnly = /^# only skipped commits left to test\s*$/m.test(log);
  const possibleFirstBad = [];
  for (const match of log.matchAll(/^# possible first bad commit:\s*\[([0-9a-fA-F]{7,64})\]\s*(.*)$/gm)) {
    possibleFirstBad.push({ hash: match[1], subject: (match[2] || '').trim() });
  }
  const badHeader = log.match(/^# bad:\s*\[([0-9a-fA-F]{7,64})\]\s*(.*)$/m);
  const goodHeader = log.match(/^# good:\s*\[([0-9a-fA-F]{7,64})\]\s*(.*)$/m);
  return {
    active: true,
    log,
    logMtime,
    startRef: startText.trim(),
    terms,
    pathLimited: namesText.trim().length > 0,
    badRef: badRefs[0] || null,
    goodRefs,
    skipRefs,
    badHeader: badHeader ? { hash: badHeader[1], subject: (badHeader[2] || '').trim() } : null,
    goodHeader: goodHeader ? { hash: goodHeader[1], subject: (goodHeader[2] || '').trim() } : null,
    firstBadHash: firstBadMatch ? firstBadMatch[1] : null,
    firstBadSubject: firstBadMatch ? (firstBadMatch[2] || '').trim() : '',
    skippedOnly,
    possibleFirstBad,
    finished: Boolean(firstBadMatch) || skippedOnly,
  };
}

async function commitSummary(repo, rev) {
  const result = await runGit(repo, ['show', '-s', '--no-show-signature', '--format=%H%x1f%h%x1f%s%x1f%an%x1f%ae%x1f%I%x1f%cI', rev]);
  if (!result.ok) return null;
  const fields = result.stdout.replace(/\r?\n$/, '').split('\x1f');
  if (!fields[0] || !HASH_RE.test(fields[0])) return null;
  return {
    hash: fields[0],
    short: fields[1] || fields[0].slice(0, 7),
    subject: fields[2] || '',
    author: fields[3] || '',
    email: fields[4] || '',
    date: fields[5] || fields[6] || '',
  };
}

async function resolveSummary(repo, hash, fallbackSubject = '') {
  const summary = await commitSummary(repo, hash);
  if (summary) return summary;
  return { hash, short: hash.slice(0, 7), subject: fallbackSubject || '', author: '', email: '', date: '' };
}

async function parseOriginalStart(repo, startRef) {
  if (!startRef) return { originalHead: null, originalBranch: null, originalDetached: false };
  const branchRef = 'refs/heads/' + startRef;
  const branchResult = await runGit(repo, ['show-ref', '--verify', '--quiet', branchRef]);
  if (branchResult.ok) {
    const headResult = await runGit(repo, ['rev-parse', '--verify', '--quiet', branchRef + '^{commit}']);
    return {
      originalHead: headResult.ok && HASH_RE.test(headResult.stdout.trim()) ? headResult.stdout.trim() : null,
      originalBranch: startRef,
      originalDetached: false,
    };
  }
  const commitResult = await runGit(repo, ['rev-parse', '--verify', '--quiet', '--end-of-options', startRef + '^{commit}']);
  const commitHash = commitResult.stdout.trim();
  if (commitResult.ok && HASH_RE.test(commitHash)) {
    return { originalHead: commitHash, originalBranch: null, originalDetached: true };
  }
  return { originalHead: null, originalBranch: null, originalDetached: false };
}

async function currentHead(repo) {
  const result = await runGit(repo, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (!result.ok || !HASH_RE.test(result.stdout.trim())) return null;
  return commitSummary(repo, result.stdout.trim());
}

async function estimateRemaining(repo, live) {
  try {
    if (!live.badRef || live.pathLimited) return { remaining: null, estimatedSteps: null };
    const excludes = [...live.goodRefs, ...live.skipRefs];
    const args = ['rev-list', '--bisect-vars', live.badRef];
    if (excludes.length > 0) args.push('--not', ...excludes);
    const result = await runGit(repo, args);
    if (!result.ok) return { remaining: null, estimatedSteps: null };
    const nr = result.stdout.match(/^bisect_nr=(-?\d+)\s*$/m);
    const steps = result.stdout.match(/^bisect_steps=(-?\d+)\s*$/m);
    return {
      remaining: nr ? Math.max(0, Number(nr[1])) : null,
      estimatedSteps: steps ? Math.max(0, Number(steps[1])) : null,
    };
  } catch {
    return { remaining: null, estimatedSteps: null };
  }
}

function countDecisions(log) {
  return (String(log || '').match(/^git bisect (?:good|bad|skip)\b/gm) || []).length;
}

async function buildResult(repo, live, saved) {
  let result = null;
  if (live.firstBadHash) {
    const firstBad = await resolveSummary(repo, live.firstBadHash, live.firstBadSubject);
    result = {
      firstBad,
      firstBadHash: firstBad.hash,
      possibleFirstBad: [],
      ambiguous: false,
      log: live.log,
      finishedAt: saved?.result?.finishedAt || saved?.finishedAt || live.logMtime || null,
    };
  } else if (live.finished) {
    const possible = [];
    for (const item of live.possibleFirstBad.slice(0, MAX_LIST)) {
      possible.push(await resolveSummary(repo, item.hash, item.subject));
    }
    result = {
      firstBad: null,
      firstBadHash: null,
      possibleFirstBad: possible,
      ambiguous: true,
      log: live.log,
      finishedAt: saved?.result?.finishedAt || saved?.finishedAt || live.logMtime || null,
    };
  }
  return result;
}

async function recordLiveCompletion(repo, gitDir, live, saved) {
  if (!live.active || !live.finished) return null;
  const result = await buildResult(repo, live, saved);
  if (!result) return null;
  const parsed = saved ? null : await parseOriginalStart(repo, live.startRef);
  let bad = saved?.bad || null;
  let good = saved?.good || null;
  if (!bad && live.badRef) bad = await resolveSummary(repo, live.badRef);
  else if (!bad && live.badHeader) bad = await resolveSummary(repo, live.badHeader.hash, live.badHeader.subject);
  if (!good && live.goodRefs[0]) good = await resolveSummary(repo, live.goodRefs[0]);
  else if (!good && live.goodHeader) good = await resolveSummary(repo, live.goodHeader.hash, live.goodHeader.subject);
  const finishedAt = result.finishedAt || new Date().toISOString();
  const record = {
    originalHead: saved ? saved.originalHead : (parsed?.originalHead ?? null),
    originalBranch: saved ? saved.originalBranch : (parsed?.originalBranch ?? null),
    originalDetached: saved ? saved.originalDetached : Boolean(parsed?.originalDetached),
    bad,
    good,
    terms: live.terms,
    decisions: countDecisions(live.log),
    startedAt: saved?.startedAt ?? null,
    finishedAt,
    restoredAt: saved?.restoredAt ?? null,
    startedByGitrail: saved ? saved.startedByGitrail : false,
    result: { ...result, finishedAt },
  };
  await writeSavedState(gitDir, record);
  return record;
}

async function recordExternalProgress(repo, gitDir, live) {
  if (!live.active) return null;
  const parsed = await parseOriginalStart(repo, live.startRef);
  let bad = live.badRef ? await resolveSummary(repo, live.badRef) : null;
  if (!bad && live.badHeader) bad = await resolveSummary(repo, live.badHeader.hash, live.badHeader.subject);
  let good = live.goodRefs[0] ? await resolveSummary(repo, live.goodRefs[0]) : null;
  if (!good && live.goodHeader) good = await resolveSummary(repo, live.goodHeader.hash, live.goodHeader.subject);
  const record = {
    originalHead: parsed.originalHead,
    originalBranch: parsed.originalBranch,
    originalDetached: parsed.originalDetached,
    bad,
    good,
    terms: live.terms,
    decisions: countDecisions(live.log),
    startedAt: null,
    finishedAt: null,
    restoredAt: null,
    startedByGitrail: false,
    result: null,
  };
  await writeSavedState(gitDir, record);
  return record;
}

export async function getBisectState(repo) {
  const gitDir = await getGitDir(repo);
  const saved = await readSavedState(gitDir);
  const live = await readBisectLive(repo, gitDir);
  const active = Boolean(live.active);
  const status = await getStatus(repo);
  const counts = summarizeStatus(status.files);
  let originalHead = saved ? saved.originalHead : null;
  let originalBranch = saved ? saved.originalBranch : null;
  let originalDetached = saved ? saved.originalDetached : false;
  if (!saved && active) {
    const parsed = await parseOriginalStart(repo, live.startRef);
    originalHead = parsed.originalHead;
    originalBranch = parsed.originalBranch;
    originalDetached = parsed.originalDetached;
  }
  const terms = active ? live.terms : (saved?.terms || DEFAULT_TERMS);
  const supported = terms.bad === DEFAULT_TERMS.bad && terms.good === DEFAULT_TERMS.good;
  const current = await currentHead(repo);
  let bad = saved?.bad || null;
  let good = saved?.good || null;
  if (active) {
    if (live.badRef) bad = await resolveSummary(repo, live.badRef);
    else if (!bad && live.badHeader) bad = await resolveSummary(repo, live.badHeader.hash, live.badHeader.subject);
    if (live.goodRefs[0]) good = await resolveSummary(repo, live.goodRefs[0]);
    else if (!good && live.goodHeader) good = await resolveSummary(repo, live.goodHeader.hash, live.goodHeader.subject);
  }
  let result = null;
  if (active && live.finished) result = await buildResult(repo, live, saved);
  else if (!active && saved?.result) result = saved.result;
  let remaining = null;
  let estimatedSteps = null;
  if (active && !live.finished) {
    if (supported && !live.pathLimited && live.badRef) {
      const estimate = await estimateRemaining(repo, live);
      remaining = estimate.remaining;
      estimatedSteps = estimate.estimatedSteps;
    }
  } else if (active && live.finished) {
    remaining = 0;
    estimatedSteps = 0;
  }
  const phase = active ? (live.finished ? 'completed' : 'running') : (result ? 'completed' : 'idle');
  const log = active ? live.log : (result?.log || '');
  return {
    active,
    phase,
    startedByGitrail: saved ? saved.startedByGitrail : false,
    originalHead,
    originalBranch,
    originalDetached,
    bad,
    good,
    current,
    remaining,
    estimatedSteps,
    decisions: active ? countDecisions(live.log) : (saved?.decisions ?? 0),
    terms: { bad: terms.bad, good: terms.good },
    supported,
    unsupportedReason: supported
      ? null
      : '当前二分查找使用自定义术语（' + terms.bad + ' / ' + terms.good + '）。Gitrail 向导仅支持标准 good / bad；可在此结束并恢复原分支，或改用 Git 终端继续。',
    pathLimited: active ? live.pathLimited : false,
    log,
    result,
    restored: Boolean(saved?.restoredAt) && !active,
    restoredAt: saved?.restoredAt || null,
    workspace: { clean: status.files.length === 0, counts },
  };
}

export async function startBisect(repo, payload = {}) {
  const { bad, good } = payload || {};
  if (typeof bad !== 'string' || !bad.trim()) {
    throw new GitrailError('请明确选择要作为 bad（坏版本）的提交。', { status: 400, code: 'BISECT_BAD_REQUIRED' });
  }
  if (typeof good !== 'string' || !good.trim()) {
    throw new GitrailError('请明确选择要作为 good（好版本）的提交。', { status: 400, code: 'BISECT_GOOD_REQUIRED' });
  }
  const badHash = await resolveCommit(repo, bad);
  const goodHash = await resolveCommit(repo, good);
  if (badHash === goodHash) {
    throw new GitrailError('好提交和坏提交不能是同一个版本，请重新选择。', { status: 400, code: 'BISECT_SAME_COMMIT' });
  }
  const ancestor = await runGit(repo, ['merge-base', '--is-ancestor', goodHash, badHash]);
  if (!ancestor.ok) {
    if (ancestor.code === 1) {
      throw new GitrailError('好提交必须是坏提交的祖先提交，请确认两个版本的选择是否正确。', { status: 400, code: 'BISECT_NOT_ANCESTOR' });
    }
    throw redactedGitError(repo, gitErrorFromResult(ancestor));
  }
  const gitDir = await getGitDir(repo);
  const live = await readBisectLive(repo, gitDir);
  if (live.active) {
    throw new GitrailError('已有进行中的二分查找，请先继续完成，或结束并恢复原分支后再开始新的二分。', { status: 409, code: 'BISECT_IN_PROGRESS' });
  }
  const operation = await getOperationState(repo);
  if (operation) {
    throw new GitrailError('当前有未完成的' + String(operation.label || '操作').replace('进行中', '') + '，请先继续或中止它，再开始二分查找。', { status: 409, code: 'OPERATION_IN_PROGRESS' });
  }
  const status = await getStatus(repo);
  if (status.files.length > 0) {
    const conflicts = status.files.filter((file) => file.conflicted).length;
    throw new GitrailError(
      conflicts > 0
        ? '开始二分查找前需要干净的工作区：请先解决并提交、储藏或丢弃未解决的冲突文件。'
        : '开始二分查找前需要干净的工作区：请先提交、储藏或丢弃未提交的更改。',
      { status: 409, code: 'BISECT_DIRTY_WORKTREE', detail: 'changed=' + status.files.length + '; conflicted=' + conflicts },
    );
  }
  const sym = await runGit(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const originalBranch = sym.ok && sym.stdout.trim() ? sym.stdout.trim() : null;
  const headResult = await runGit(repo, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (!headResult.ok || !HASH_RE.test(headResult.stdout.trim())) {
    throw new GitrailError('当前仓库还没有可供二分的提交。', { status: 409, code: 'BISECT_NO_COMMITS' });
  }
  const originalHead = headResult.stdout.trim();
  const badCommit = await commitSummary(repo, badHash);
  const goodCommit = await commitSummary(repo, goodHash);
  const baseRecord = {
    originalHead,
    originalBranch,
    originalDetached: !originalBranch,
    bad: badCommit,
    good: goodCommit,
    terms: { ...DEFAULT_TERMS },
    decisions: 0,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    restoredAt: null,
    result: null,
    startedByGitrail: true,
  };
  // Save the original HEAD/branch before any Git bisect command runs.
  await writeSavedState(gitDir, baseRecord);
  const started = await runGit(repo, ['bisect', 'start', badHash, goodHash], { timeout: 60000 });
  if (!started.ok) {
    const after = await readBisectLive(repo, gitDir);
    let cleaned = false;
    if (after.active) {
      const reset = await runGit(repo, ['bisect', 'reset'], { timeout: 60000 });
      cleaned = reset.ok;
    }
    if (cleaned || !after.active) await clearSavedState(gitDir);
    const mapped = redactedGitError(repo, gitErrorFromResult(started));
    throw new GitrailError('无法开始二分查找：' + mapped.message, { status: mapped.status === 500 ? 400 : mapped.status, code: mapped.code, detail: mapped.detail });
  }
  await recordLiveCompletion(repo, gitDir, await readBisectLive(repo, gitDir), await readSavedState(gitDir));
  return getBisectState(repo);
}

export async function markBisect(repo, payload = {}) {
  const { verdict, rev } = payload || {};
  const kind = typeof verdict === 'string' ? verdict.trim().toLowerCase() : '';
  if (!['good', 'bad', 'skip'].includes(kind)) {
    throw new GitrailError('未知的标记类型，只支持 good、bad 或 skip。', { status: 400, code: 'BISECT_INVALID_VERDICT' });
  }
  const gitDir = await getGitDir(repo);
  const before = await readBisectLive(repo, gitDir);
  const savedBeforeMark = await readSavedState(gitDir);
  if (!before.active) throw new GitrailError('当前没有进行中的二分查找。', { status: 409, code: 'BISECT_NOT_ACTIVE' });
  if (before.terms.bad !== DEFAULT_TERMS.bad || before.terms.good !== DEFAULT_TERMS.good) {
    throw new GitrailError('当前二分查找使用了自定义术语，Gitrail 向导仅支持标准 good / bad；可在此结束并恢复原分支。', { status: 409, code: 'BISECT_UNSUPPORTED_TERMS' });
  }
  if (before.finished) {
    throw new GitrailError('二分查找已经完成，请结束并恢复原分支，或开始新的二分。', { status: 409, code: 'BISECT_ALREADY_FINISHED' });
  }
  const headResult = await runGit(repo, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (!headResult.ok || !HASH_RE.test(headResult.stdout.trim())) {
    throw new GitrailError('当前没有可标记的待测提交。', { status: 409, code: 'BISECT_NO_CANDIDATE' });
  }
  const headHash = headResult.stdout.trim();
  let targetHash = headHash;
  const revProvided = rev !== undefined && rev !== null && !(typeof rev === 'string' && !rev.trim());
  if (kind !== 'skip' || revProvided) {
    if (typeof rev !== 'string' || !rev.trim()) {
      throw new GitrailError('请明确指定要标记的版本（当前检出的提交哈希），不要只发送 good / bad。', { status: 400, code: 'BISECT_REV_REQUIRED' });
    }
    targetHash = await resolveCommit(repo, rev);
    if (targetHash !== headHash) {
      throw new GitrailError('要标记的版本与当前待测版本不一致：当前 HEAD 是 ' + headHash.slice(0, 7) + '。请刷新并确认版本后再标记。', { status: 409, code: 'BISECT_REV_MISMATCH', detail: 'head=' + headHash + '; supplied=' + targetHash });
    }
  }
  const status = await getStatus(repo);
  if (status.files.length > 0) {
    const conflicts = status.files.filter((file) => file.conflicted).length;
    if (conflicts > 0) {
      throw new GitrailError('当前有未解决的冲突文件。请先在“变更”页解决冲突并清理工作区；二分进度已完整保留。', { status: 409, code: 'BISECT_CONFLICT', detail: 'conflicted=' + conflicts });
    }
    throw new GitrailError('标记前需要干净的工作区，避免切换待测版本时覆盖未提交的更改；当前二分进度已保留。请先提交、储藏或丢弃这些更改。', { status: 409, code: 'BISECT_DIRTY_WORKTREE', detail: 'changed=' + status.files.length });
  }
  const step = await runGit(repo, ['bisect', kind, targetHash], { timeout: 60000 });
  const after = await readBisectLive(repo, gitDir);
  if (after.active && after.finished) {
    await recordLiveCompletion(repo, gitDir, after, await readSavedState(gitDir));
    return getBisectState(repo);
  }
  if (!step.ok) {
    if (after.active) {
      const mapped = redactedGitError(repo, gitErrorFromResult(step));
      throw new GitrailError('标记没有完成，二分状态已保留：' + mapped.message, { status: mapped.status === 400 ? 409 : mapped.status, code: 'BISECT_STEP_FAILED', detail: mapped.detail });
    }
    throw redactedGitError(repo, gitErrorFromResult(step));
  }
  if (!savedBeforeMark && after.active) await recordExternalProgress(repo, gitDir, after);
  return getBisectState(repo);
}

export async function resetBisect(repo) {
  const gitDir = await getGitDir(repo);
  const beforeLive = await readBisectLive(repo, gitDir);
  const beforeSaved = await readSavedState(gitDir);
  if (!beforeLive.active) return getBisectState(repo);
  const result = beforeLive.finished ? await buildResult(repo, beforeLive, beforeSaved) : null;
  const parsed = beforeSaved ? null : await parseOriginalStart(repo, beforeLive.startRef);
  const originalHead = beforeSaved ? beforeSaved.originalHead : (parsed?.originalHead ?? null);
  const originalBranch = beforeSaved ? beforeSaved.originalBranch : (parsed?.originalBranch ?? null);
  const originalDetached = beforeSaved ? beforeSaved.originalDetached : Boolean(parsed?.originalDetached);
  const reset = await runGit(repo, ['bisect', 'reset'], { timeout: 60000 });
  if (!reset.ok) {
    const still = await readBisectLive(repo, gitDir);
    if (still.active) {
      const detail = [reset.stdout, reset.stderr].filter(Boolean).join('\n').trim().slice(0, 4000);
      throw new GitrailError('无法结束二分查找并恢复原分支：请先清理可能被覆盖的未提交更改后重试。二分状态已完整保留。', { status: 409, code: 'BISECT_RESET_BLOCKED', detail: redactRepoPath(repo, detail) || null });
    }
  }
  if (originalBranch) {
    const sym = await runGit(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    if (!sym.ok || sym.stdout.trim() !== originalBranch) {
      const branchCheck = await runGit(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/' + originalBranch]);
      if (branchCheck.ok) {
        const checkout = await runGit(repo, ['checkout', originalBranch], { timeout: 60000 });
        if (!checkout.ok) {
          const mapped = redactedGitError(repo, gitErrorFromResult(checkout));
          throw new GitrailError('二分状态已结束，但恢复原分支 ' + originalBranch + ' 失败：' + mapped.message + ' 请清理工作区后手动切回该分支。', { status: 409, code: 'BISECT_RESTORE_INCOMPLETE', detail: mapped.detail });
        }
      }
    }
  } else if (originalHead && originalDetached) {
    const current = await runGit(repo, ['rev-parse', '--verify', '--quiet', 'HEAD']);
    const sym = await runGit(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    if (sym.ok || !current.ok || current.stdout.trim() !== originalHead) {
      const checkout = await runGit(repo, ['checkout', '--detach', originalHead], { timeout: 60000 });
      if (!checkout.ok) {
        const mapped = redactedGitError(repo, gitErrorFromResult(checkout));
        throw new GitrailError('二分状态已结束，但恢复原 HEAD 失败：' + mapped.message + ' 请清理工作区后手动检出原提交。', { status: 409, code: 'BISECT_RESTORE_INCOMPLETE', detail: mapped.detail });
      }
    }
  }
  let bad = beforeSaved?.bad || null;
  let good = beforeSaved?.good || null;
  if (!bad) {
    if (beforeLive.badRef) bad = await resolveSummary(repo, beforeLive.badRef);
    else if (beforeLive.badHeader) bad = await resolveSummary(repo, beforeLive.badHeader.hash, beforeLive.badHeader.subject);
  }
  if (!good) {
    if (beforeLive.goodRefs[0]) good = await resolveSummary(repo, beforeLive.goodRefs[0]);
    else if (beforeLive.goodHeader) good = await resolveSummary(repo, beforeLive.goodHeader.hash, beforeLive.goodHeader.subject);
  }
  const finishedAt = result?.finishedAt || beforeSaved?.finishedAt || null;
  const record = {
    originalHead,
    originalBranch,
    originalDetached,
    bad,
    good,
    terms: beforeLive.terms,
    decisions: countDecisions(beforeLive.log),
    startedAt: beforeSaved?.startedAt ?? null,
    finishedAt,
    restoredAt: new Date().toISOString(),
    startedByGitrail: beforeSaved ? beforeSaved.startedByGitrail : false,
    result: result ? { ...result, finishedAt } : (beforeSaved?.result || null),
  };
  await writeSavedState(gitDir, record);
  return getBisectState(repo);
}

export async function dismissBisect(repo) {
  const gitDir = await getGitDir(repo);
  const live = await readBisectLive(repo, gitDir);
  if (live.active) {
    throw new GitrailError('二分查找仍在进行中，不能清除记录；请先结束并恢复原分支。', { status: 409, code: 'BISECT_IN_PROGRESS' });
  }
  await clearSavedState(gitDir);
  return getBisectState(repo);
}

export function registerBisectRoutes(app, { wrap, mutate, rootOf }) {
  app.get('/api/bisect', wrap(async (req, res) => {
    const root = await rootOf(req);
    res.json(await getBisectState(root));
  }));
  app.post('/api/bisect/start', wrap(async (req, res) => {
    const state = await mutate(req, (root) => startBisect(root, { bad: req.body?.bad, good: req.body?.good }));
    res.json({ ok: true, state });
  }));
  app.post('/api/bisect/mark', wrap(async (req, res) => {
    const state = await mutate(req, (root) => markBisect(root, { verdict: req.body?.verdict, rev: req.body?.rev }));
    res.json({ ok: true, state });
  }));
  app.post('/api/bisect/reset', wrap(async (req, res) => {
    const state = await mutate(req, (root) => resetBisect(root));
    res.json({ ok: true, state });
  }));
  app.post('/api/bisect/dismiss', wrap(async (req, res) => {
    const state = await mutate(req, (root) => dismissBisect(root));
    res.json({ ok: true, state });
  }));
}
