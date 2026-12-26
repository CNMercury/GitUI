import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  CheckCircle2, CircleAlert, FileDiff, FileText, GitBranch, GitCommitHorizontal, Layers, LoaderCircle,
  Minus, Plus, RefreshCw, ShieldCheck, TriangleAlert, Undo2, X,
} from 'lucide-react';
import { ApiError, gitApi } from '../api';
import { useApp } from '../context/AppContext';
import type { DiffResponse, StatusFile, StatusResponse } from '../types';
import { basename, cn, dirname, fileStatusCode, fileStatusLabel, relativeTime } from '../lib/format';
import { parsePatch } from '../lib/diff';
import { capabilityOf } from '../lib/capabilities';
import { Avatar } from '../components/Avatar';
import { DiffView } from '../components/DiffView';
import { PageHeader } from '../components/PageHeader';

type ChangeGroup = 'conflict' | 'staged' | 'unstaged';
interface ChangeSelection { key: string; path: string; group: ChangeGroup; untracked: boolean; }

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
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [amend, setAmend] = useState(false);
  const [commitBusy, setCommitBusy] = useState(false);
  const [commitError, setCommitError] = useState<string | null>(null);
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
  function resolve(side: 'ours' | 'theirs') {
    if (!selection) return;
    const sideLabel = side === 'ours' ? '当前分支版本 (ours)' : '传入版本 (theirs)';
    confirm({
      title: '采用' + (side === 'ours' ? '当前分支' : '传入') + '版本？',
      description: '冲突文件 ' + selection.path + ' 将被 ' + sideLabel + ' 的完整内容替换，并自动暂存为已解决。',
      details: <p className="confirm-note">冲突标记会被移除，另一侧的版本将不会保留在文件里。{repo.operation?.type === 'rebase' ? ' 变基时 ours 指正在变基到的分支，theirs 指被重放的提交。' : ''}</p>,
      confirmLabel: '采用并标记已解决',
      action: async () => { await gitApi.resolveConflict(repo.path, selection.path, side); toast('已采用' + (side === 'ours' ? '当前分支' : '传入') + '版本并标记为已解决', 'success'); await refresh(); },
    });
  }
  async function submitCommit(event: FormEvent) {
    event.preventDefault();
    setCommitError(null);
    if (!amend && stagedCount === 0) { setCommitError('暂存区为空，请先从左侧暂存要提交的文件。'); return; }
    if (!title.trim() && !amend) { setCommitError('请填写提交标题。'); return; }
    setCommitBusy(true);
    const message = title.trim() + (description.trim() ? '\n\n' + description.trim() : '');
    try {
      const result = await gitApi.commitChanges(repo.path, message, amend);
      const short = typeof result.short === 'string' ? result.short : '';
      toast('已创建提交 ' + short + ' · 写入 ' + branchLabel, 'success');
      setTitle(''); setDescription(''); setAmend(false);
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
                    {conflicts.map((file) => { const selectionItem = makeSelection(file, 'conflict'); return <FileRow key={selectionItem.key} file={file} group="conflict" selected={selection?.key === selectionItem.key} onSelect={() => setSelection(selectionItem)} onAction={() => { void stage([file.path], '已标记为已解决：' + basename(file.path)); }} pending={pending === 'stage:' + file.path} blocked={!writeCap.enabled} blockedReason={writeCap.reason || undefined} actionLabel="标记已解决" actionIcon="check" />; })}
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
                    <div className="conflict-banner__copy"><TriangleAlert size={17} /><span><strong>需要解决冲突</strong> 文件里保留了冲突标记。采用一侧，或手动编辑并确认无误后，点击文件右侧的「标记已解决」。</span></div>
                    <div className="conflict-banner__actions">
                      <button type="button" className="btn btn--secondary btn--small" onClick={() => resolve('ours')} disabled={pending !== null || !writeCap.enabled} title={writeCap.reason || '采用当前分支版本'}>采用当前分支版本 <small>ours</small></button>
                      <button type="button" className="btn btn--secondary btn--small" onClick={() => resolve('theirs')} disabled={pending !== null || !writeCap.enabled} title={writeCap.reason || '采用传入版本'}>采用传入版本 <small>theirs</small></button>
                    </div>
                    {repo.operation?.type === 'rebase' ? <p className="conflict-banner__note">变基时，ours 指正在变基到的分支，theirs 指被重放的提交。</p> : null}
                  </div>
                ) : null}
                <div className="diff-panel__meta">
                  <span>{selectedFile?.origPath ? '重命名自 ' + selectedFile.origPath : selection.path}</span>
                  {parsedDiff ? <span className="diff-totals"><b className="diff-stat-add">+{parsedDiff.additions}</b><b className="diff-stat-del">−{parsedDiff.deletions}</b></span> : null}
                </div>
                <div className="diff-panel__body">
                  {diffLoading ? <div className="diff-loading"><LoaderCircle size={21} className="spin" /><span>正在读取差异…</span></div> : diffError ? <div className="state-block state-block--error"><CircleAlert size={24} /><strong>无法读取差异</strong><span>{diffError}</span><button type="button" className="btn btn--secondary btn--small" onClick={() => setDiffTick((value) => value + 1)}>重试</button></div> : diff ? <DiffView patch={diff.patch} truncated={diff.truncated} emptyMessage="没有可显示的文本差异。" /> : null}
                </div>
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
