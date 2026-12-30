import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2, CircleAlert, ArrowLeft, Copy, FileText, GitCommitHorizontal, LoaderCircle, MoreHorizontal,
  Minus, Plus, RefreshCw, Trash2, TriangleAlert, WrapText,
} from 'lucide-react';
import { ApiError, gitApi } from '../api';
import { useApp } from '../context/AppContext';
import type { DiffResponse, StatusFile, StatusResponse } from '../types';
import { basename, cn, dirname, fileStatusCode, fileStatusLabel } from '../lib/format';
import { parsePatch } from '../lib/diff';
import { applyPatchSelection, getConflictWorkbench, type ConflictKind, type HunkLineSelection, type PatchAction, type PatchScope } from '../lib/patchOps';
import { capabilityOf } from '../lib/capabilities';
import { draftKey } from '../lib/commitDraft';
import { copyText } from '../lib/hooks';
import { CommitForm } from '../components/CommitForm';
import { Dropdown } from '../components/Dropdown';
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
  const { repo, version, refresh, toast, confirm, stale, refreshingRepo } = app;
  const container = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState<'wide' | 'split' | 'single'>('wide');
  const [showDiff, setShowDiff] = useState(false);
  const previousStep = useRef(false);
  useLayoutEffect(() => {
    const viewingDiff = mode === 'single' && showDiff;
    if (mode === 'single' && viewingDiff !== previousStep.current) {
      const target = container.current?.querySelector<HTMLElement>(viewingDiff ? '.back-files' : '.file-row[aria-pressed="true"]');
      target?.focus({ preventScroll: true });
    }
    previousStep.current = viewingDiff;
  }, [mode, showDiff]);
  const [drawer, setDrawer] = useState(false);
  const [writing, setWriting] = useState(false);
  const [wrap, setWrap] = useState(false);
  const closeDrawer = useCallback(() => setDrawer(false), []);
  const firstVersion = useRef(version);
  const [statusVersion, setStatusVersion] = useState(-1);
  useLayoutEffect(() => {
    const node = container.current;
    if (!node) return;
    function resize() {
      const width = node?.clientWidth;
      if (!width) return;
      setMode(width >= 1004 ? 'wide' : width >= 672 ? 'split' : 'single');
      if (width >= 1004) setDrawer(false);
    }
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selection, setSelection] = useState<ChangeSelection | null>(null);
  const [response, setResponse] = useState<{ key: string; value: DiffResponse } | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [diffTick, setDiffTick] = useState(0);
  const [pending, setPending] = useState<string | null>(null);
  const [selectedLines, setSelectedLines] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    setError(null);
    if (repo.status && firstVersion.current !== version) {
      setStatus(repo.status);
      setStatusVersion(version);
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    gitApi.status(repo.path, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      setStatus(result);
      setStatusVersion(version);
      setLoading(false);
    }).catch((caught) => {
      if (controller.signal.aborted) return;
      setError(caught instanceof Error ? caught.message : '读取工作区状态失败');
      setLoading(false);
    });
    return () => controller.abort();
  }, [repo.path, version]);
  function chooseFile(item: ChangeSelection) {
    setSelection(item);
    setShowDiff(true);
  }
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
    if (selection && validKeys.has(selection.key)) {
      if (selection.group === 'unstaged') {
        const file = unstagedFiles.find((item) => item.path === selection.path);
        if (file && file.untracked !== selection.untracked) setSelection(makeSelection(file, 'unstaged'));
      }
      return;
    }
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
  const sourceKey = [repo.path, repo.branch, repo.head?.hash, selection?.key, selection?.untracked].join('\0');
  const diffKey = [sourceKey, statusVersion, diffTick].join('\0');
  const diff = response?.key === diffKey ? response.value : null;
  const validSelection = selection && validKeys.has(selection.key);
  const readDiff = statusVersion === version && validSelection && selection.group !== 'conflict' && (mode !== 'single' || showDiff);
  useEffect(() => {
    if (!selection || !readDiff || response?.key === diffKey) {
      setDiffLoading(false);
      setDiffError(null);
      return;
    }
    const controller = new AbortController();
    const staged = selection.group === 'staged';
    setDiffLoading(true);
    setDiffError(null);
    gitApi.diff(repo.path, selection.path, staged, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      if (result.file !== selection.path || result.staged !== staged) throw new Error('文件路径或暂存状态已变化，请重新读取差异。');
      setResponse({ key: diffKey, value: result });
      setDiffLoading(false);
    }).catch((caught) => {
      if (controller.signal.aborted) return;
      setResponse(null);
      setDiffLoading(false);
      setDiffError(caught instanceof Error ? caught.message : '读取差异失败');
    });
    return () => controller.abort();
  }, [diffKey, repo.path, readDiff]);
  const writeCap = capabilityOf(repo, 'write');
  const locked = pending !== null || writing || stale || refreshingRepo || loading || Boolean(error) || statusVersion !== version || !writeCap.enabled;
  const parsedDiff = useMemo(() => (diff ? parsePatch(diff.patch) : null), [diff]);
  const parsedFile = parsedDiff && parsedDiff.files.length === 1 ? parsedDiff.files[0] : null;
  const selectableLines = useMemo(() => {
    const keys = new Set<string>();
    parsedFile?.hunks.forEach((hunk, hunkIndex) => hunk.lines.forEach((line, lineIndex) => {
      if (line.kind === 'add' || line.kind === 'del') keys.add(diffLineKey(hunkIndex, lineIndex));
    }));
    return keys;
  }, [parsedFile]);
  const totalChangeLines = selectableLines.size;
  const validSelectedLines = useMemo(() => new Set([...selectedLines].filter((key) => selectableLines.has(key))), [selectableLines, selectedLines]);
  const canSelectChanges = Boolean(parsedFile && diff && validSelection && selection && selection.group !== 'conflict' && !diff.truncated && totalChangeLines > 0 && !diff.binary);
  const selectedSpanCount = useMemo(() => new Set(Array.from(validSelectedLines).map((key) => key.split(':')[0])).size, [validSelectedLines]);

  const previousPatch = useRef<{ key: string; patch: string } | null>(null);
  useLayoutEffect(() => {
    if (previousPatch.current && previousPatch.current.key !== sourceKey) {
      previousPatch.current = null;
      if (selectedLines.size) setSelectedLines(new Set());
    }
    if (!diff || !selection) return;
    if (previousPatch.current && previousPatch.current.patch !== diff.patch && selectedLines.size) {
      setSelectedLines(new Set());
      toast('文件差异已变化，请重新选择要操作的行。', 'info');
    }
    previousPatch.current = { key: sourceKey, patch: diff.patch };
  }, [sourceKey, diff]);
  const stagedCount = stagedFiles.length;
  const partial = stagedFiles.filter((file) => file.unstaged).length;

  async function stage(paths: string[], message: string) {
    const key = 'stage:' + (paths[0] || '*');
    setPending(key);
    try { await gitApi.stage(repo.path, paths); toast(message, 'success'); await refresh('worktree'); }
    catch (caught) { toast(caught instanceof Error ? caught.message : '暂存失败', 'error'); }
    finally { setPending(null); }
  }
  async function unstage(paths: string[], message: string) {
    const key = 'unstage:' + (paths[0] || '*');
    setPending(key);
    try { await gitApi.unstage(repo.path, paths); toast(message, 'success'); await refresh('worktree'); }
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
      action: async () => { await gitApi.discard(repo.path, selectionValue.path); toast(isUntracked ? '已删除未跟踪文件' : '已丢弃未暂存的更改', 'info'); await refresh('worktree'); },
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
    setSelectedLines(new Set(selectableLines));
  }

  async function executePatchAction(action: PatchAction, source: PatchSource, rethrow = false) {
    if (!selection || !canSelectChanges || locked || diffLoading || selection.group === 'conflict' || !diff) return;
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
      await refresh('worktree');
    } catch (caught) {
      if (caught instanceof ApiError && (caught.code === 'PATCH_STALE' || caught.code === 'PATCH_APPLY_FAILED')) setDiffTick((value) => value + 1);
      if (rethrow) throw caught;
      toast(caught instanceof Error ? caught.message : '按块操作失败', 'error');
    } finally {
      setPending(null);
    }
  }
  function runPatchAction(action: PatchAction, source: PatchSource) {
    if (!selection || !canSelectChanges || locked || diffLoading) return;
    if (action === 'discard') {
      const count = source === 'selected' ? validSelectedLines.size : getHunkChangeLines(source).length;
      confirm({
        title: source === 'selected' ? '丢弃所选未暂存改动？' : '丢弃此块的未暂存改动？',
        description: '将丢弃 ' + selection.path + ' 中的 ' + count + ' 行未暂存改动。已暂存的改动和其他未暂存改动不会改变。',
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
    disabled: locked || diffLoading,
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
        chooseFile(makeSelection(file, 'conflict'));
        return;
      }
      // blockCount also covers files too large (or not UTF-8) to return as
      // preview blocks; blocks may be empty in that case while conflict
      // markers still exist on disk.
      const unresolvedBlocks = typeof workbench.blockCount === 'number' ? workbench.blockCount : workbench.blocks.length;
      if (unresolvedBlocks > 0) {
        toast('仍有 ' + unresolvedBlocks + ' 个冲突块没有选择解决方式。', 'error');
        chooseFile(makeSelection(file, 'conflict'));
        return;
      }
      if (workbench.canMarkResolved === false) {
        toast('无法确认该冲突文件已没有残留标记，请先在冲突工作台查看并处理，再重试。', 'error');
        chooseFile(makeSelection(file, 'conflict'));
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

  const descriptionText = loading && !status ? '正在读取工作区…' : files.length ?
    files.length + ' 个文件有更改 · ' + stagedCount + ' 个已暂存' + (conflicts.length ? ' · ' + conflicts.length + ' 个冲突' : '') : '工作区干净';
  const selectedFile = selection ? files.find((file) => file.path === selection.path) || null : null;
  const groupLabel = selection ? (selection.group === 'conflict' ? '冲突中' : selection.group === 'staged' ? '已暂存' : selection.untracked ? '未跟踪' : '未暂存') : '';
  return (
    <div ref={container} className="page changes-page" data-layout={mode}>
      <PageHeader
        title="变更"
        description={descriptionText}
        actions={<button type="button" className="btn btn--ghost btn--small" onClick={() => void refresh()} aria-busy={loading || refreshingRepo} disabled={loading || refreshingRepo || writing}><RefreshCw size={15} className={loading || refreshingRepo ? 'spin' : ''} />刷新</button>}
      />
      {error && status ? (
        <div className="inline-warning changes-stale-warning" role="alert">
          <CircleAlert size={16} aria-hidden="true" />
          <span>刷新工作区状态失败，下方显示的是上次读取的结果。{error}</span>
          <button type="button" className="btn btn--secondary btn--tiny" onClick={() => void refresh()} disabled={loading}>重新读取</button>
        </div>
      ) : null}
      {error && !status ? (
        <div className="state-block state-block--error"><CircleAlert size={26} /><strong>无法读取工作区状态</strong><span>{error}</span><button type="button" className="btn btn--secondary btn--small" onClick={() => void refresh()}>重新加载</button></div>
      ) : !status && loading ? <ChangesSkeleton /> : status ? (
        <div className="changes-layout" data-step={showDiff ? 'diff' : 'files'}>
          <section className="paper-panel file-panel" aria-label="变更文件列表">
            <header className="file-panel__head">
              <h2>文件</h2>
              <button type="button" className="btn btn--secondary btn--tiny" onClick={() => { void stage([], '已暂存全部更改'); }} disabled={unstagedFiles.length === 0 || locked} title={writeCap.reason || '暂存所有未暂存的更改'}><Plus size={14} />全部暂存</button>
            </header>
            {files.length === 0 ? (
              <div className="file-panel__clean"><span className="clean-mark"><CheckCircle2 size={25} /></span><strong>工作区干净</strong><span>没有待处理的更改。把想记录的改动留到下一次吧。</span></div>
            ) : (
              <div className="file-sections">
                {conflicts.length > 0 ? (
                  <div className="file-section">
                    <div className="file-section__head"><span className="file-section__title file-section__title--danger"><TriangleAlert size={13} />冲突<span>{conflicts.length}</span></span></div>
                    {conflicts.map((file) => { const selectionItem = makeSelection(file, 'conflict'); return <FileRow key={selectionItem.key} file={file} group="conflict" selected={selection?.key === selectionItem.key} onSelect={() => chooseFile(selectionItem)} onAction={() => { void markConflictResolved(file); }} pending={pending === 'stage:' + file.path} blocked={locked} blockedReason={writeCap.reason || undefined} actionLabel="标记已解决" actionIcon="check" />; })}

                  </div>
                ) : null}
                <div className="file-section">
                  <div className="file-section__head"><span className="file-section__title"><span className="file-section__dot file-section__dot--staged" />已暂存<span>{stagedFiles.length}</span></span>{stagedFiles.length > 0 ? <button type="button" className="text-link file-section__link" onClick={() => { void unstage([], '已取消暂存全部更改'); }} disabled={locked} title={writeCap.reason || '取消暂存所有文件'}>全部取消</button> : null}</div>
                  {stagedFiles.length === 0 ? <p className="file-section__empty">还没有暂存的文件。点击文件右侧的 + 将它放入暂存区。</p> : stagedFiles.map((file) => { const selectionItem = makeSelection(file, 'staged'); return <FileRow key={selectionItem.key} file={file} group="staged" selected={selection?.key === selectionItem.key} onSelect={() => chooseFile(selectionItem)} onAction={() => { void unstage([file.path], '已取消暂存 ' + basename(file.path)); }} pending={pending === 'unstage:' + file.path} blocked={locked} blockedReason={writeCap.reason || undefined} actionLabel="取消暂存" actionIcon="minus" />; })}
                </div>
                <div className="file-section">
                  <div className="file-section__head"><span className="file-section__title"><span className="file-section__dot file-section__dot--unstaged" />未暂存<span>{unstagedFiles.length}</span></span></div>
                  {unstagedFiles.length === 0 ? <p className="file-section__empty">没有未暂存的改动。</p> : unstagedFiles.map((file) => { const selectionItem = makeSelection(file, 'unstaged'); return <FileRow key={selectionItem.key} file={file} group="unstaged" selected={selection?.key === selectionItem.key} onSelect={() => chooseFile(selectionItem)} onAction={() => { void stage([file.path], '已暂存 ' + basename(file.path)); }} pending={pending === 'stage:' + file.path} blocked={locked} blockedReason={writeCap.reason || undefined} actionLabel={file.untracked ? '暂存新文件' : '暂存更改'} />; })}
                </div>
              </div>
            )}
            {files.length > 0 && <footer className="file-summary">{files.length} 个文件有更改{partial > 0 && <span>其中 {partial} 个文件仅部分暂存</span>}</footer>}
          </section>
          <section className={cn('paper-panel diff-panel', wrap && 'is-wrapped')} aria-label="差异查看">
            {mode === 'single' && <button type="button" className="text-link back-files" onClick={() => setShowDiff(false)}><ArrowLeft size={15} />返回文件列表</button>}
            {selection ? (
              <>
                <header className="diff-panel__head">
                  <div className="diff-panel__path"><FileText size={17} aria-hidden="true" /><div><strong title={selection.path}>{selection.path}</strong></div></div>
                  <span className={'diff-group-badge diff-group-badge--' + selection.group}>{groupLabel}</span>
                  <div className="diff-panel__actions">
                    {selection.group === 'staged' ? <button type="button" className="btn btn--secondary btn--tiny" onClick={() => { void unstage([selection.path], '已取消暂存 ' + basename(selection.path)); }} disabled={locked} title={writeCap.reason || '取消暂存此文件'}><Minus size={14} />取消暂存</button> : null}
                    {selection.group === 'unstaged' ? (<><button type="button" className="btn btn--secondary btn--tiny" onClick={() => { void stage([selection.path], '已暂存 ' + basename(selection.path)); }} disabled={locked} title={writeCap.reason || '暂存此文件'}><Plus size={14} />暂存文件</button></>) : null}
                    <Dropdown label="文件操作" className="icon-btn file-options" trigger={<MoreHorizontal size={17} />} items={[
                      { label: '复制文件路径', icon: Copy, onClick: async () => { const copied = await copyText(selection.path); toast(copied ? '已复制文件路径' : '无法复制文件路径', copied ? 'success' : 'error'); } },
                      ...(selection.group === 'unstaged' ? [{ label: selection.untracked ? '删除未跟踪文件' : '丢弃此文件的未暂存更改', icon: Trash2, disabled: locked, danger: true, separatorBefore: true, onClick: () => discard(selection) }] : []),
                    ]} />
                  </div>
                </header>
                {selection.group === 'conflict' ? (
                  <div className="conflict-banner">
                    <div className="conflict-banner__copy"><TriangleAlert size={17} /><span><strong>需要解决冲突</strong> 文件里保留了冲突标记。可在下方工作台对照 base / ours / theirs 逐块选择，或采用整侧版本；手动编辑后请重新检查残留标记。</span></div>
                    <div className="conflict-banner__actions">
                      <button type="button" className="btn btn--secondary btn--small" onClick={() => resolve('ours')} disabled={locked} title={writeCap.reason || '采用当前分支版本'}>采用当前分支版本 <small>ours</small></button>
                      <button type="button" className="btn btn--secondary btn--small" onClick={() => resolve('theirs')} disabled={locked} title={writeCap.reason || '采用传入版本'}>采用传入版本 <small>theirs</small></button>
                    </div>
                    {repo.operation?.type === 'rebase' ? <p className="conflict-banner__note">变基时，ours 指正在变基到的分支，theirs 指被重放的提交。</p> : null}
                  </div>
                ) : null}
                <div className="diff-panel__meta">
                  <span>{selectedFile?.origPath ? '重命名自 ' + selectedFile.origPath : diff?.binary ? '二进制文件' : '统一差异'}</span>
                  {diff && !diff.binary && <button type="button" className="text-link wrap-toggle" aria-pressed={wrap} onClick={() => setWrap(!wrap)}><WrapText size={14} />自动换行</button>}
                  {selection.group === 'conflict' ? <span>冲突工作台 · {selectedFile?.code}</span> : parsedDiff ? <span className="diff-totals"><b className="diff-stat-add">+{parsedDiff.additions}</b><b className="diff-stat-del">−{parsedDiff.deletions}</b></span> : null}
                </div>
                {selection.group === 'conflict' ? (
                  <div className="diff-panel__body diff-panel__body--conflict" role="region" aria-label="冲突工作台" tabIndex={0}>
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
                          {totalChangeLines > 0 ? <button type="button" className="btn btn--ghost btn--tiny" onClick={toggleAllSelection} disabled={locked || diffLoading}>{validSelectedLines.size === totalChangeLines ? '取消全选' : '全选改动'}</button> : null}
                          {validSelectedLines.size > 0 ? <button type="button" className="btn btn--ghost btn--tiny" onClick={() => setSelectedLines(new Set())} disabled={locked}>清除</button> : null}
                          {selection.group === 'staged' ? (
                            <button type="button" className="btn btn--secondary btn--tiny" onClick={() => runPatchAction('unstage', 'selected')} disabled={locked || diffLoading || validSelectedLines.size === 0}><Minus size={14} />取消暂存所选{validSelectedLines.size > 0 && ' ' + validSelectedLines.size + ' 行'}</button>
                          ) : (
                            <>
                              <button type="button" className="btn btn--secondary btn--tiny" onClick={() => runPatchAction('stage', 'selected')} disabled={locked || diffLoading || validSelectedLines.size === 0}><Plus size={14} />暂存所选{validSelectedLines.size > 0 && ' ' + validSelectedLines.size + ' 行'}</button>
                              <button type="button" className="btn btn--ghost btn--tiny diff-discard" onClick={() => runPatchAction('discard', 'selected')} disabled={locked || diffLoading || validSelectedLines.size === 0}>丢弃所选</button>
                            </>
                          )}
                        </div>
                      </div>
                    ) : null}
                    <div className="diff-panel__body" role="region" aria-label={selection.path + ' 的差异'} aria-busy={diffLoading} tabIndex={0}>
                      {diffLoading ? <div className="diff-loading"><LoaderCircle size={21} className="spin" /><span>正在读取差异…</span></div> : diffError ? <div className="state-block state-block--error"><CircleAlert size={24} /><strong>无法读取差异</strong><span>{diffError}</span><button type="button" className="btn btn--secondary btn--small" onClick={() => setDiffTick((value) => value + 1)}>重试</button></div> : diff ? <DiffView patch={diff.patch} parsedPatch={parsedDiff ?? undefined} hideFileHeader truncated={diff.truncated} emptyMessage="没有可显示的文本差异。" selection={selectionApi} /> : null}
                    </div>
                  </>
                )}
              </>
            ) : (
              <div className="diff-empty-state"><span className="diff-empty-state__icon"><CheckCircle2 size={29} /></span><h2>没有需要处理的更改</h2><p>工作区很干净。修改任意文件后，差异会出现在这里。</p></div>
            )}
          </section>
          {mode !== 'wide' && (
            <div className="commit-launch">
              <button type="button" className="btn btn--primary" onClick={() => setDrawer(true)} aria-haspopup="dialog" aria-expanded={drawer}>
                <GitCommitHorizontal size={18} />准备提交 · {stagedCount} 个文件
              </button>
            </div>
          )}
          {mode !== 'wide' && drawer && <button type="button" className="commit-backdrop" tabIndex={-1} onClick={closeDrawer} aria-label="关闭提交面板" />}
          <CommitForm key={draftKey(repo) + ':' + repo.head?.hash} stagedCount={stagedCount} conflicts={conflicts.length}
            drawer={mode !== 'wide'} open={drawer} onClose={closeDrawer} onBusy={setWriting} blocked={locked} statusError={Boolean(error)} />
        </div>
      ) : null}
    </div>
  );
}
