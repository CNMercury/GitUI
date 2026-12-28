import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  CheckCircle2, CircleAlert, FileText, GitBranch, GitCommitHorizontal, Layers, LoaderCircle,
  Minus, Plus, RefreshCw, ShieldAlert, ShieldCheck, TriangleAlert, X,
} from 'lucide-react';
import { ApiError, gitApi } from '../api';
import { useApp } from '../context/AppContext';
import type { DiffResponse, SigningConfig, StatusFile, StatusResponse } from '../types';
import { basename, cn, dirname, fileStatusCode, fileStatusLabel } from '../lib/format';
import { parsePatch } from '../lib/diff';
import { applyPatchSelection, getConflictWorkbench, type ConflictKind, type HunkLineSelection, type PatchAction, type PatchScope } from '../lib/patchOps';
import { capabilityOf } from '../lib/capabilities';
import { describeSigningConfig } from '../lib/signing';

import { Avatar } from '../components/Avatar';
import { ConflictWorkbench } from '../components/ConflictWorkbench';
import { DiffView, diffLineKey, type DiffViewSelection } from '../components/DiffView';
import { PageHeader } from '../components/PageHeader';

type ChangeGroup = 'conflict' | 'staged' | 'unstaged';
interface ChangeSelection { key: string; path: string; group: ChangeGroup; untracked: boolean; }
type PatchSource = number | 'selected';

function makeSelection(file: StatusFile, group: ChangeGroup): ChangeSelection {
  return { key: group + ':' + file.path, path: file.path, group, untracked: group === 'unstaged' && file.untracked };
}

function FileRow({
  file, group, selected, onSelect, onAction, pending, actionLabel, actionIcon, blocked, blockedReason,
}: {
  file: StatusFile; group: ChangeGroup; selected: boolean; onSelect: () => void; onAction?: () => void; pending?: boolean; actionLabel?: string; actionIcon?: 'plus' | 'minus' | 'check'; blocked?: boolean; blockedReason?: string;
}) {
  const code = fileStatusCode(file);
  const label = fileStatusLabel(file);
  const ActionIcon = actionIcon === 'minus' ? Minus : actionIcon === 'check' ? CheckCircle2 : Plus;
  const secondary = file.origPath ? '来自 ' + file.origPath : (dirname(file.path) || '仓库根目录');
  return (
    <div className={cn('file-row-wrap', selected && 'is-selected')}>
      <button type="button" className="file-row" onClick={onSelect} aria-pressed={selected} title={file.path}>
        <span className={'file-code file-code--' + group + (group === 'unstaged' && file.untracked ? ' file-code--untracked' : '')}>{code}</span>
        <span className="file-row__copy"><strong>{basename(file.path)}</strong><small>{secondary}</small></span>
        <span className="file-row__label">{label}</span>
      </button>
      {onAction ? (
        <button type="button" className="file-row__action" onClick={(event) => { event.stopPropagation(); onAction(); }} aria-label={(actionLabel || '暂存文件') + ' ' + file.path} title={blocked ? blockedReason : actionLabel} disabled={pending || blocked}>
          {pending ? <LoaderCircle size={14} className="spin" /> : <ActionIcon size={15} />}
        </button>
      ) : null}
    </div>
  );
}

function ChangesSkeleton() {
  return (
    <div className="changes-layout changes-skeleton" aria-label="正在加载工作区状态">
      <span className="skeleton skeleton--panel skeleton--files" /><span className="skeleton skeleton--panel skeleton--diff" /><span className="skeleton skeleton--panel skeleton--commit" />
    </div>
  );
}

export function ChangesPage() {
  const app = useApp();
  const { repo, version, navigate, refresh, toast, confirm } = app;
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [selection, setSelection] = useState<ChangeSelection | null>(null);
  const [diff, setDiff] = useState<DiffResponse | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [diffTick, setDiffTick] = useState(0);
  const [pending, setPending] = useState<string | null>(null);
  const [selectedLines, setSelectedLines] = useState<Set<string>>(() => new Set());
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [amend, setAmend] = useState(false);
  const [commitBusy, setCommitBusy] = useState(false);
  const [commitError, setCommitError] = useState<string | null>(null);
  const [signing, setSigning] = useState<SigningConfig | null>(null);
  const [signingError, setSigningError] = useState<string | null>(null);
  const [signChecked, setSignChecked] = useState(false);
  useEffect(() => {
    let alive = true;
    gitApi.signingConfig(repo.path).then((result) => {
      if (!alive) return;
      setSigning(result.signing);
      setSigningError(null);
    }).catch((caught) => {
      if (!alive) return;
      setSigning(null);
      setSigningError(caught instanceof Error ? caught.message : '读取签名配置失败');
    });
    return () => { alive = false; };
  }, [repo.path, version, tick]);
  const signingAvailable = Boolean(signing?.available);
  const signingDefault = signing?.available ? signing.defaultSign : false;
  useEffect(() => { setSignChecked(signingDefault); }, [repo.path, signingAvailable, signingDefault]);
  const signingView = signing ? describeSigningConfig(signing) : null;
  useEffect(() => {
    let alive = true;
    setLoading(true); setError(null);
    gitApi.status(repo.path).then((result) => { if (!alive) return; setStatus(result); setLoading(false); }).catch((caught) => { if (!alive) return; setError(caught instanceof Error ? caught.message : '读取工作区状态失败'); setLoading(false); });
    return () => { alive = false; };
  }, [repo.path, version, tick]);
  const files = status?.files ?? [];
  const conflicts = useMemo(() => files.filter((file) => file.conflicted), [files]);
  const stagedFiles = useMemo(() => files.filter((file) => file.staged), [files]);
  const unstagedFiles = useMemo(() => files.filter((file) => !file.conflicted && (file.unstaged || file.untracked)), [files]);
  const validKeys = useMemo(() => {
    const set = new Set<string>();
    for (const file of conflicts) set.add('conflict:' + file.path);
    for (const file of stagedFiles) set.add('staged:' + file.path);
    for (const file of unstagedFiles) set.add('unstaged:' + file.path);
    return set;
  }, [conflicts, stagedFiles, unstagedFiles]);
  useEffect(() => {
    if (!status) return;
    if (selection && validKeys.has(selection.key)) return;
    if (selection) {
      const candidates: Array<ChangeGroup> = ['conflict', 'staged', 'unstaged'];
      for (const group of candidates) {
        const key = group + ':' + selection.path;
        if (!validKeys.has(key)) continue;
        const pool = group === 'conflict' ? conflicts : group === 'staged' ? stagedFiles : unstagedFiles;
        const found = pool.find((file) => file.path === selection.path);
        if (found) { setSelection(makeSelection(found, group)); return; }
      }
    }
    const pick = conflicts[0] ? makeSelection(conflicts[0], 'conflict') : unstagedFiles[0] ? makeSelection(unstagedFiles[0], 'unstaged') : stagedFiles[0] ? makeSelection(stagedFiles[0], 'staged') : null;
    setSelection(pick);
  }, [status, validKeys, selection, conflicts, unstagedFiles, stagedFiles]);
  useEffect(() => {
    if (!selection) { setDiff(null); setDiffError(null); setDiffLoading(false); return; }
    let alive = true;
    setDiffLoading(true); setDiffError(null);
    gitApi.diff(repo.path, selection.path, selection.group === 'staged').then((result) => { if (!alive) return; setDiff(result); setDiffLoading(false); }).catch((caught) => { if (!alive) return; setDiff(null); setDiffLoading(false); setDiffError(caught instanceof Error ? caught.message : '读取差异失败'); });
    return () => { alive = false; };
  }, [selection?.key, repo.path, version, diffTick]);
  const parsedDiff = useMemo(() => (diff ? parsePatch(diff.patch) : null), [diff]);
  const parsedFile = parsedDiff && parsedDiff.files.length === 1 ? parsedDiff.files[0] : null;
  const totalChangeLines = useMemo(() => {
    if (!parsedFile) return 0;
    let total = 0;
    for (const hunk of parsedFile.hunks) for (const line of hunk.lines) if (line.kind === 'add' || line.kind === 'del') total += 1;
    return total;
  }, [parsedFile]);
  const validSelectedLines = useMemo(() => {
    const valid = new Set<string>();
    if (!parsedFile) return valid;
    const keys = new Set<string>();
    parsedFile.hunks.forEach((hunk, hunkIndex) => hunk.lines.forEach((line, lineIndex) => {
      if (line.kind === 'add' || line.kind === 'del') keys.add(diffLineKey(hunkIndex, lineIndex));
    }));
    for (const key of selectedLines) if (keys.has(key)) valid.add(key);
    return valid;
  }, [parsedFile, selectedLines]);
  const canSelectChanges = Boolean(parsedFile && diff && selection && selection.group !== 'conflict' && !diff.truncated && totalChangeLines > 0 && !diff.binary);
  const selectedSpanCount = useMemo(() => new Set(Array.from(validSelectedLines).map((key) => key.split(':')[0])).size, [validSelectedLines]);

  useEffect(() => { setSelectedLines(new Set()); }, [repo.path, selection?.key, diff?.patch]);

  const stagedCount = stagedFiles.length;
  const unstagedCount = unstagedFiles.length;
  const branchLabel = repo.detached ? 'HEAD 分离' : (repo.branch || '未命名分支');
  const writeCap = capabilityOf(repo, 'write');
  const commitCap = capabilityOf(repo, amend ? 'amend' : 'commit');
  const composeValid = amend ? (stagedCount > 0 || title.trim().length > 0) : (stagedCount > 0 && title.trim().length > 0);
  const canCommit = composeValid && commitCap.enabled;
  const commitReason = !commitCap.enabled ? (commitCap.reason || '当前不能提交。') : !composeValid ? (amend ? '请暂存更改或填写新的提交信息。' : stagedCount === 0 ? '暂存区为空，请先暂存要提交的更改。' : '请填写提交标题。') : null;

  async function stage(paths: string[], message: string) {
    const key = 'stage:' + (paths[0] || '*');
    setPending(key);
    try { await gitApi.stage(repo.path, paths); toast(message, 'success'); await refresh(); }
    catch (caught) { toast(caught instanceof Error ? caught.message : '暂存失败', 'error'); }
    finally { setPending(null); }
  }
  async function unstage(paths: string[], message: string) {
    const key = 'unstage:' + (paths[0] || '*');
    setPending(key);
    try { await gitApi.unstage(repo.path, paths); toast(message, 'success'); await refresh(); }
    catch (caught) { toast(caught instanceof Error ? caught.message : '取消暂存失败', 'error'); }
    finally { setPending(null); }
  }
  function discard(selectionValue: ChangeSelection) {
    const isUntracked = selectionValue.untracked;
    confirm({
      title: isUntracked ? '删除未跟踪文件？' : '丢弃未暂存的更改？',
      description: isUntracked ? '文件 ' + selectionValue.path + ' 会从磁盘上删除，且无法恢复。' : '文件 ' + selectionValue.path + ' 的未暂存改动会被还原到暂存区的版本，且无法恢复。',
      details: <p className="confirm-note">已暂存的内容不会受到影响。</p>,
      tone: 'danger',
      confirmLabel: isUntracked ? '删除文件' : '丢弃更改',
      action: async () => { await gitApi.discard(repo.path, selectionValue.path); toast(isUntracked ? '已删除未跟踪文件' : '已丢弃未暂存的更改', 'info'); await refresh(); },
    });
  }

  function getHunkChangeLines(hunkIndex: number): number[] {
    if (!parsedFile) return [];
    const hunk = parsedFile.hunks[hunkIndex];
    if (!hunk) return [];
    const lines: number[] = [];
    hunk.lines.forEach((line, lineIndex) => { if (line.kind === 'add' || line.kind === 'del') lines.push(lineIndex); });
    return lines;
  }
  function selectedPayload(): HunkLineSelection[] {
    const grouped = new Map<number, number[]>();
    for (const key of validSelectedLines) {
      const parts = key.split(':');
      const hunkIndex = Number(parts[0]);
      const lineIndex = Number(parts[1]);
      if (!Number.isInteger(hunkIndex) || !Number.isInteger(lineIndex)) continue;
      let bucket = grouped.get(hunkIndex);
      if (!bucket) { bucket = []; grouped.set(hunkIndex, bucket); }
      bucket.push(lineIndex);
    }
    return Array.from(grouped.entries()).sort((a, b) => a[0] - b[0]).map(([hunk, lines]) => ({ hunk, lines: lines.sort((a, b) => a - b) }));
  }
  function hunkPayload(hunkIndex: number): HunkLineSelection[] {
    const lines = getHunkChangeLines(hunkIndex);
    return lines.length ? [{ hunk: hunkIndex, lines }] : [];
  }
  function toggleSelectedLine(hunkIndex: number, lineIndex: number) {
    const key = diffLineKey(hunkIndex, lineIndex);
    setSelectedLines((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  }
  function toggleSelectedHunk(hunkIndex: number) {
    const lines = getHunkChangeLines(hunkIndex);
    if (lines.length === 0) return;
    setSelectedLines((current) => {
      const next = new Set(current);
      const allSelected = lines.every((lineIndex) => next.has(diffLineKey(hunkIndex, lineIndex)));
      for (const lineIndex of lines) {
        const key = diffLineKey(hunkIndex, lineIndex);
        if (allSelected) next.delete(key); else next.add(key);
      }
      return next;
    });
  }
  function toggleAllSelection() {
    if (!parsedFile) return;
    if (validSelectedLines.size === totalChangeLines) { setSelectedLines(new Set()); return; }
    const all = new Set<string>();
    parsedFile.hunks.forEach((hunk, hunkIndex) => hunk.lines.forEach((line, lineIndex) => {
      if (line.kind === 'add' || line.kind === 'del') all.add(diffLineKey(hunkIndex, lineIndex));
    }));
    setSelectedLines(all);
  }

  async function executePatchAction(action: PatchAction, source: PatchSource, rethrow = false) {
    if (!selection || selection.group === 'conflict' || !diff) return;
    const currentSelection = selection;
    const currentDiff = diff;
    const scope: PatchScope = currentSelection.group === 'staged' ? 'staged' : 'unstaged';
    const payload = source === 'selected' ? selectedPayload() : hunkPayload(source);
    if (payload.length === 0) { toast('请先选择要操作的改动行或整块。', 'info'); return; }
    setPending('patch:' + action);
    try {
      const result = await applyPatchSelection(repo.path, { file: currentSelection.path, scope, action, selections: payload, patch: currentDiff.patch });
      const tone = action === 'discard' ? 'info' : 'success';
      const verb = action === 'stage' ? '已暂存' : action === 'unstage' ? '已取消暂存' : '已丢弃';
      toast(verb + '所选 ' + result.applied.lines + ' 行改动（' + result.applied.hunks + ' 个差异块）', tone);
      setSelectedLines(new Set());
      await refresh();
      setDiffTick((value) => value + 1);
    } catch (caught) {
      if (rethrow) throw caught;
      toast(caught instanceof Error ? caught.message : '按块操作失败', 'error');
      if (caught instanceof ApiError && (caught.code === 'PATCH_STALE' || caught.code === 'PATCH_APPLY_FAILED')) setDiffTick((value) => value + 1);
    } finally {
      setPending(null);
    }
  }
  function runPatchAction(action: PatchAction, source: PatchSource) {
    if (action === 'discard') {
      const count = source === 'selected' ? validSelectedLines.size : getHunkChangeLines(source).length;
      confirm({
        title: source === 'selected' ? '丢弃所选未暂存改动？' : '丢弃此块的未暂存改动？',
        description: '将丢弃 ' + count + ' 行未暂存改动，只影响所选内容；已暂存的改动和其他未暂存改动不会改变。',
        details: <p className="confirm-note">丢弃后无法恢复：被选中的新增行会从工作区移除，被选中的删除行会恢复。{selection?.untracked ? ' 未跟踪文件若没有剩余内容，文件会被删除。' : ''}</p>,
        tone: 'danger',
        confirmLabel: '丢弃所选改动',
        action: async () => { await executePatchAction('discard', source, true); },
      });
    } else {
      void executePatchAction(action, source);
    }
  }

  const selectionApi: DiffViewSelection | undefined = canSelectChanges && selection ? {
    selected: validSelectedLines,
    disabled: pending !== null,
    primaryLabel: selection.group === 'staged' ? '取消暂存此块' : '暂存此块',
    dangerLabel: selection.group === 'unstaged' ? '丢弃此块' : undefined,
    onToggleLine: toggleSelectedLine,
    onToggleHunk: toggleSelectedHunk,
    onApplyHunk: (hunkIndex, quick) => {
      if (quick === 'danger') runPatchAction('discard', hunkIndex);
      else runPatchAction(selection.group === 'staged' ? 'unstage' : 'stage', hunkIndex);
    },
  } : undefined;

  async function markConflictResolved(file: StatusFile) {
    try {
      const workbench = await getConflictWorkbench(repo.path, file.path);
      if (workbench.residualMarkers.length > 0) {
        toast('仍有 ' + workbench.residualMarkers.length + ' 处残留冲突标记，请先在冲突工作台中选择或修正。', 'error');
        setSelection(makeSelection(file, 'conflict'));
        return;
      }
      // blockCount also covers files too large (or not UTF-8) to return as
      // preview blocks; blocks may be empty in that case while conflict
      // markers still exist on disk.
      const unresolvedBlocks = typeof workbench.blockCount === 'number' ? workbench.blockCount : workbench.blocks.length;
      if (unresolvedBlocks > 0) {
        toast('仍有 ' + unresolvedBlocks + ' 个冲突块没有选择解决方式。', 'error');
        setSelection(makeSelection(file, 'conflict'));
        return;
      }
      if (workbench.canMarkResolved === false) {
        toast('无法确认该冲突文件已没有残留标记，请先在冲突工作台查看并处理，再重试。', 'error');
        setSelection(makeSelection(file, 'conflict'));
        return;
      }
    } catch (caught) {
      toast(caught instanceof Error ? caught.message : '无法检查冲突标记', 'error');
      return;
    }
    await stage([file.path], '已标记为已解决：' + basename(file.path));
  }

  function resolve(side: 'ours' | 'theirs', kind?: ConflictKind) {
    if (!selection) return;
    const sideLabel = side === 'ours' ? '当前分支版本 (ours)' : '传入版本 (theirs)';
    let title = '采用' + (side === 'ours' ? '当前分支' : '传入') + '版本？';
    let description = '冲突文件 ' + selection.path + ' 将被 ' + sideLabel + ' 的完整内容替换，并自动暂存为已解决。';
    let details = '冲突标记会被移除，另一侧的版本将不会保留在文件里。';
    let confirmLabel = '采用并标记已解决';
    let successful = '已采用' + (side === 'ours' ? '当前分支' : '传入') + '版本并标记为已解决';
    if (kind === 'modify-delete' || kind === 'delete-modify') {
      const deletes = (kind === 'modify-delete' && side === 'theirs') || (kind === 'delete-modify' && side === 'ours');
      if (deletes) {
        title = '接受删除并标记已解决？';
        description = '冲突文件 ' + selection.path + ' 将从工作区删除，并在 Git 中暂存为已解决。';
        details = '文件当前可见的版本将被移除，另一侧的修改不会保留。';
        confirmLabel = '删除并标记已解决';
        successful = '已接受删除并标记为已解决';
      } else {
        title = '保留修改后的文件？';
        description = '将保留' + sideLabel + '的文件内容，并自动暂存为已解决。';
        details = '冲突阶段记录会被清理；被删除的一侧不会保留文件。';
        successful = '已保留修改后的文件并标记为已解决';
      }
    }
    confirm({
      title,
      description,
      details: <p className="confirm-note">{details}{repo.operation?.type === 'rebase' ? ' 变基时 ours 指正在变基到的分支，theirs 指被重放的提交。' : ''}</p>,
      confirmLabel,
      action: async () => { await gitApi.resolveConflict(repo.path, selection.path, side); toast(successful, 'success'); await refresh(); },
    });
  }

  async function submitCommit(event: FormEvent) {
    event.preventDefault();
    setCommitError(null);
    if (!amend && stagedCount === 0) { setCommitError('暂存区为空，请先从左侧暂存要提交的文件。'); return; }
    if (!title.trim() && !amend) { setCommitError('请填写提交标题。'); return; }
    setCommitBusy(true);
    const message = title.trim() + (description.trim() ? '\n\n' + description.trim() : '');
    // Only send an explicit signing choice when Gitrail can offer one; otherwise
    // omit the field so ordinary commits keep following the repository's own Git
    // configuration, exactly like before signing support existed.
    const sign = signing?.available ? signChecked : undefined;
    try {
      const result = await gitApi.commitChanges(repo.path, message, amend, sign);
      const short = typeof result.short === 'string' ? result.short : '';
      toast('已创建' + (sign === true ? '签名' : '') + '提交 ' + short + ' · 写入 ' + branchLabel, 'success');
      setTitle(''); setDescription(''); setAmend(false);
      if (signing?.available) setSignChecked(signing.defaultSign);
      await refresh();
      navigate('timeline');
    } catch (caught) { setCommitError(caught instanceof Error ? caught.message : '提交失败'); }
    finally { setCommitBusy(false); }
  }
  const descriptionText = loading && !status ? '正在读取工作区…' : (status?.files.length ? '工作区有 ' + stagedCount + ' 个已暂存文件、' + unstagedFiles.length + ' 个未暂存文件' + (conflicts.length ? '，以及 ' + conflicts.length + ' 个冲突文件' : '') + '。' : '工作区干净，可以安心开始下一段改动。');
  const selectedFile = selection ? files.find((file) => file.path === selection.path) || null : null;
  const groupLabel = selection ? (selection.group === 'conflict' ? '冲突中' : selection.group === 'staged' ? '已暂存' : selection.untracked ? '未跟踪' : '未暂存') : '';
  return (
    <div className="page changes-page">
      <PageHeader
        eyebrow="CHANGES / 工作区"
        title="变更"
        description={descriptionText}
        actions={<button type="button" className="btn btn--ghost btn--small" onClick={() => { setTick((value) => value + 1); void refresh(); }} disabled={loading}><RefreshCw size={15} className={loading ? 'spin' : ''} />刷新</button>}
      />
      {error && status ? (
        <div className="inline-warning changes-stale-warning" role="alert">
          <CircleAlert size={16} aria-hidden="true" />
          <span>刷新工作区状态失败，下方显示的是上次读取的结果。{error}</span>
          <button type="button" className="btn btn--secondary btn--tiny" onClick={() => setTick((value) => value + 1)} disabled={loading}>重新读取</button>
        </div>
      ) : null}
      {error && !status ? (
        <div className="state-block state-block--error"><CircleAlert size={26} /><strong>无法读取工作区状态</strong><span>{error}</span><button type="button" className="btn btn--secondary btn--small" onClick={() => setTick((value) => value + 1)}>重新加载</button></div>
      ) : !status && loading ? <ChangesSkeleton /> : status ? (
        <div className="changes-layout">
          <section className="paper-panel file-panel" aria-label="变更文件列表">
            <header className="file-panel__head">
              <div><span className="section-label">WORKTREE</span><h2>工作区变更</h2></div>
              <button type="button" className="btn btn--secondary btn--tiny" onClick={() => { void stage([], '已暂存全部更改'); }} disabled={unstagedFiles.length === 0 || pending !== null || !writeCap.enabled} title={writeCap.reason || '暂存所有未暂存的更改'}>全部暂存</button>
            </header>
            {files.length === 0 ? (
              <div className="file-panel__clean"><span className="clean-mark"><CheckCircle2 size={25} /></span><strong>工作区干净</strong><span>没有待处理的更改。把想记录的改动留到下一次吧。</span></div>
            ) : (
              <div className="file-sections">
                {conflicts.length > 0 ? (
                  <div className="file-section">
                    <div className="file-section__head"><span className="file-section__title file-section__title--danger"><TriangleAlert size={13} />冲突<span>{conflicts.length}</span></span></div>
                    {conflicts.map((file) => { const selectionItem = makeSelection(file, 'conflict'); return <FileRow key={selectionItem.key} file={file} group="conflict" selected={selection?.key === selectionItem.key} onSelect={() => setSelection(selectionItem)} onAction={() => { void markConflictResolved(file); }} pending={pending === 'stage:' + file.path} blocked={!writeCap.enabled} blockedReason={writeCap.reason || undefined} actionLabel="标记已解决" actionIcon="check" />; })}

                  </div>
                ) : null}
                <div className="file-section">
                  <div className="file-section__head"><span className="file-section__title"><span className="file-section__dot file-section__dot--staged" />已暂存<span>{stagedFiles.length}</span></span>{stagedFiles.length > 0 ? <button type="button" className="text-link file-section__link" onClick={() => { void unstage([], '已取消暂存全部更改'); }} disabled={pending !== null || !writeCap.enabled} title={writeCap.reason || '取消暂存所有文件'}>全部取消</button> : null}</div>
                  {stagedFiles.length === 0 ? <p className="file-section__empty">还没有暂存的文件。点击文件右侧的 + 将它放入暂存区。</p> : stagedFiles.map((file) => { const selectionItem = makeSelection(file, 'staged'); return <FileRow key={selectionItem.key} file={file} group="staged" selected={selection?.key === selectionItem.key} onSelect={() => setSelection(selectionItem)} onAction={() => { void unstage([file.path], '已取消暂存 ' + basename(file.path)); }} pending={pending === 'unstage:' + file.path} blocked={!writeCap.enabled} blockedReason={writeCap.reason || undefined} actionLabel="取消暂存" actionIcon="minus" />; })}
                </div>
                <div className="file-section">
                  <div className="file-section__head"><span className="file-section__title"><span className="file-section__dot file-section__dot--unstaged" />未暂存<span>{unstagedFiles.length}</span></span></div>
                  {unstagedFiles.length === 0 ? <p className="file-section__empty">没有未暂存的改动。</p> : unstagedFiles.map((file) => { const selectionItem = makeSelection(file, 'unstaged'); return <FileRow key={selectionItem.key} file={file} group="unstaged" selected={selection?.key === selectionItem.key} onSelect={() => setSelection(selectionItem)} onAction={() => { void stage([file.path], '已暂存 ' + basename(file.path)); }} pending={pending === 'stage:' + file.path} blocked={!writeCap.enabled} blockedReason={writeCap.reason || undefined} actionLabel={file.untracked ? '暂存新文件' : '暂存更改'} />; })}
                </div>
              </div>
            )}
          </section>
          <section className="paper-panel diff-panel" aria-label="差异查看">
            {selection ? (
              <>
                <header className="diff-panel__head">
                  <div className="diff-panel__path"><FileText size={17} aria-hidden="true" /><div><strong title={selection.path}>{basename(selection.path)}</strong><small>{dirname(selection.path) || '仓库根目录'}</small></div></div>
                  <span className={'diff-group-badge diff-group-badge--' + selection.group}>{groupLabel}</span>
                  <div className="diff-panel__actions">
                    {selection.group === 'staged' ? <button type="button" className="btn btn--secondary btn--tiny" onClick={() => { void unstage([selection.path], '已取消暂存 ' + basename(selection.path)); }} disabled={pending !== null || !writeCap.enabled} title={writeCap.reason || '取消暂存此文件'}><Minus size={14} />取消暂存</button> : null}
                    {selection.group === 'unstaged' ? (<><button type="button" className="btn btn--secondary btn--tiny" onClick={() => { void stage([selection.path], '已暂存 ' + basename(selection.path)); }} disabled={pending !== null || !writeCap.enabled} title={writeCap.reason || '暂存此文件'}><Plus size={14} />暂存文件</button><button type="button" className="btn btn--ghost btn--tiny diff-discard" onClick={() => discard(selection)} disabled={pending !== null || !writeCap.enabled} title={writeCap.reason || '丢弃此文件的未暂存更改'}>丢弃</button></>) : null}
                  </div>
                </header>
                {selection.group === 'conflict' ? (
                  <div className="conflict-banner">
                    <div className="conflict-banner__copy"><TriangleAlert size={17} /><span><strong>需要解决冲突</strong> 文件里保留了冲突标记。可在下方工作台对照 base / ours / theirs 逐块选择，或采用整侧版本；手动编辑后请重新检查残留标记。</span></div>
                    <div className="conflict-banner__actions">
                      <button type="button" className="btn btn--secondary btn--small" onClick={() => resolve('ours')} disabled={pending !== null || !writeCap.enabled} title={writeCap.reason || '采用当前分支版本'}>采用当前分支版本 <small>ours</small></button>
                      <button type="button" className="btn btn--secondary btn--small" onClick={() => resolve('theirs')} disabled={pending !== null || !writeCap.enabled} title={writeCap.reason || '采用传入版本'}>采用传入版本 <small>theirs</small></button>
                    </div>
                    {repo.operation?.type === 'rebase' ? <p className="conflict-banner__note">变基时，ours 指正在变基到的分支，theirs 指被重放的提交。</p> : null}
                  </div>
                ) : null}
                <div className="diff-panel__meta">
                  <span>{selectedFile?.origPath ? '重命名自 ' + selectedFile.origPath : selection.path}</span>
                  {selection.group === 'conflict' ? <span>冲突工作台 · {selectedFile?.code}</span> : parsedDiff ? <span className="diff-totals"><b className="diff-stat-add">+{parsedDiff.additions}</b><b className="diff-stat-del">−{parsedDiff.deletions}</b></span> : null}
                </div>
                {selection.group === 'conflict' ? (
                  <div className="diff-panel__body diff-panel__body--conflict">
                    <ConflictWorkbench repoPath={repo.path} file={selection.path} refreshKey={version} onResolveWhole={(side, kind) => resolve(side, kind)} />
                  </div>
                ) : (
                  <>
                    {selectionApi ? (
                      <div className="hunk-selection-bar" aria-label="按块或按行选择改动">
                        <div className="hunk-selection-bar__copy">
                          <strong>{validSelectedLines.size > 0 ? validSelectedLines.size + ' 行已选' : '按块或按行选择'}</strong>
                          <span>{validSelectedLines.size > 0 ? '涉及 ' + selectedSpanCount + ' 个差异块。操作只影响勾选的改动。' : '勾选改动行可精确选择，也可使用块标题上的整块操作。'}</span>
                        </div>
                        <div className="hunk-selection-bar__actions">
                          {totalChangeLines > 0 ? <button type="button" className="btn btn--ghost btn--tiny" onClick={toggleAllSelection} disabled={pending !== null}>{validSelectedLines.size === totalChangeLines ? '取消全选' : '全选改动'}</button> : null}
                          {validSelectedLines.size > 0 ? <button type="button" className="btn btn--ghost btn--tiny" onClick={() => setSelectedLines(new Set())} disabled={pending !== null}>清除</button> : null}
                          {selection.group === 'staged' ? (
                            <button type="button" className="btn btn--secondary btn--tiny" onClick={() => runPatchAction('unstage', 'selected')} disabled={pending !== null || validSelectedLines.size === 0}><Minus size={14} />取消暂存所选</button>
                          ) : (
                            <>
                              <button type="button" className="btn btn--secondary btn--tiny" onClick={() => runPatchAction('stage', 'selected')} disabled={pending !== null || validSelectedLines.size === 0}><Plus size={14} />暂存所选</button>
                              <button type="button" className="btn btn--ghost btn--tiny diff-discard" onClick={() => runPatchAction('discard', 'selected')} disabled={pending !== null || validSelectedLines.size === 0}>丢弃所选</button>
                            </>
                          )}
                        </div>
                      </div>
                    ) : null}
                    <div className="diff-panel__body">
                      {diffLoading ? <div className="diff-loading"><LoaderCircle size={21} className="spin" /><span>正在读取差异…</span></div> : diffError ? <div className="state-block state-block--error"><CircleAlert size={24} /><strong>无法读取差异</strong><span>{diffError}</span><button type="button" className="btn btn--secondary btn--small" onClick={() => setDiffTick((value) => value + 1)}>重试</button></div> : diff ? <DiffView patch={diff.patch} truncated={diff.truncated} emptyMessage="没有可显示的文本差异。" selection={selectionApi} /> : null}
                    </div>
                  </>
                )}
              </>
            ) : (
              <div className="diff-empty-state"><span className="diff-empty-state__icon"><CheckCircle2 size={29} /></span><h2>没有需要处理的更改</h2><p>工作区很干净。修改任意文件后，差异会出现在这里。</p></div>
            )}
          </section>
          <aside className="paper-panel commit-panel" aria-label="创建提交">
            <div className="commit-panel__head"><span className="section-label">COMMIT</span><h2>创建提交</h2><div className="commit-target"><GitBranch size={14} /><span>提交到</span><strong>{branchLabel}</strong></div></div>
            <div className={cn('commit-staged-summary', stagedCount > 0 && 'has-files')}><span className="commit-staged-summary__icon"><Layers size={17} /></span><div><strong>{stagedCount} 个文件已暂存</strong><small>{stagedCount > 0 ? '已准备好写入版本历史' : '先在左侧把要记录的改动放入暂存区'}</small></div></div>
            {repo.operation ? <div className="inline-warning"><TriangleAlert size={16} /><span>{repo.operation.label}。解决完冲突后，可以在页面顶部继续操作。</span></div> : null}
            {!repo.user.name || !repo.user.email ? <div className="inline-warning"><TriangleAlert size={16} /><span>尚未设置 Git 用户名或邮箱，请先运行 git config 完成身份配置。</span></div> : (
              <div className="commit-author"><Avatar name={repo.user.name} size={28} /><div><strong>{repo.user.name}</strong><small>{repo.user.email}</small></div></div>
            )}
            <form className="commit-form" onSubmit={(event) => { void submitCommit(event); }} onKeyDown={(event) => { if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') { event.preventDefault(); event.currentTarget.requestSubmit(); } }}>
              <div className="field"><label htmlFor="commit-title">提交标题 <span>必填</span></label><input id="commit-title" value={title} onChange={(event) => { setTitle(event.target.value); setCommitError(null); }} placeholder={amend ? '留空则沿用上一次提交信息' : '简要描述这次改动'} maxLength={120} disabled={commitBusy} autoComplete="off" /></div>
              <div className="field"><label htmlFor="commit-description">详细描述 <span>可选</span></label><textarea id="commit-description" rows={4} value={description} onChange={(event) => setDescription(event.target.value)} placeholder="为什么做这次改动？补充背景、取舍或后续计划…" disabled={commitBusy} /></div>
              <label className="checkbox-row commit-amend"><input type="checkbox" checked={amend} onChange={(event) => setAmend(event.target.checked)} disabled={commitBusy} /><span><strong>修补上一次提交（amend）</strong><small>会改写最近一次提交并产生新的哈希，请谨慎使用。</small></span></label>
              {signing && signing.available && signingView ? (
                <label className="checkbox-row commit-amend commit-signing__option" htmlFor="commit-sign" title={signingView.title}>
                  <input id="commit-sign" type="checkbox" checked={signChecked} onChange={(event) => setSignChecked(event.target.checked)} disabled={commitBusy} aria-describedby="commit-signing-hint" />
                  <span><strong>{signingView.toggleLabel}</strong><small id="commit-signing-hint">{signingView.detail}</small></span>
                </label>
              ) : signing && signingView ? (
                <div className="commit-signing commit-signing--note" role="note" data-signing-state="unavailable">
                  <ShieldAlert size={16} aria-hidden="true" />
                  <div><strong>{signingView.title}</strong><small>{signingView.detail}</small></div>
                </div>
              ) : signingError ? (
                <div className="commit-signing commit-signing--note" role="note" data-signing-state="error">
                  <ShieldAlert size={16} aria-hidden="true" />
                  <div><strong>无法读取签名配置</strong><small>{signingError} 普通提交不受影响。</small></div>
                </div>
              ) : null}
              {commitError ? <div className="form-error form-error--inline" role="alert"><CircleAlert size={16} /><div className="form-error__copy"><strong>{commitError}</strong></div></div> : null}
              <button type="submit" className="btn btn--primary commit-submit" disabled={commitBusy || !canCommit} title={commitReason || '创建一次新的提交'}><GitCommitHorizontal size={17} />{commitBusy ? '正在提交…' : '提交到 ' + branchLabel}<span className="commit-shortcut">Ctrl ↵</span></button>
            </form>
            <div className="commit-footnote"><ShieldCheck size={14} /><span>提交只发生在你的本地仓库，确认无误后再推送到远程。</span></div>
          </aside>
        </div>
      ) : null}
    </div>
  );
}
