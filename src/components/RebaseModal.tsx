import { useEffect, useMemo, useState, type DragEvent as ReactDragEvent } from 'react';
import {
  AlertTriangle, ArrowDown, ArrowRight, ArrowUp, CheckCircle2, CircleAlert, GripVertical, ListOrdered,
  LoaderCircle, ShieldCheck, Undo2, Wand2,
} from 'lucide-react';
import { ApiError, gitApi } from '../api';
import { useApp } from '../context/AppContext';
import type {
  Commit, RebaseAction, RebaseCommitInfo, RebaseCompletion, RebasePreview, RebaseRange, RebaseResultCommit,
  RebaseStartResponse, RebaseSummary, RebaseTodoItem,
} from '../types';
import { cn, relativeTime } from '../lib/format';
import { ModalShell } from './Modal';

type Phase = 'choose' | 'loading' | 'todo' | 'preview' | 'done' | 'blocked' | 'error';

interface TodoDraft { hash: string; action: RebaseAction; }
interface TodoGroup { leaderHash: string; lastHash: string; hashes: string[]; hasSquash: boolean; }

const ACTION_OPTIONS: Array<{ value: RebaseAction; label: string }> = [
  { value: 'pick', label: 'pick · 保留提交' },
  { value: 'reword', label: 'reword · 改写提交信息' },
  { value: 'squash', label: 'squash · 压缩到上一个提交' },
  { value: 'fixup', label: 'fixup · 并入上一个提交并丢弃信息' },
  { value: 'drop', label: 'drop · 删除提交' },
];

function asError(value: unknown): Error {
  if (value instanceof Error) return value;
  return new Error('操作失败，请稍后重试。');
}

function groupTodos(todos: TodoDraft[]): TodoGroup[] {
  const actionByHash = new Map(todos.map((todo) => [todo.hash, todo.action]));
  const kept = todos.filter((todo) => todo.action !== 'drop');
  const groups: TodoGroup[] = [];
  let index = 0;
  while (index < kept.length) {
    const hashes = [kept[index].hash];
    index += 1;
    while (index < kept.length && (kept[index].action === 'squash' || kept[index].action === 'fixup')) {
      hashes.push(kept[index].hash);
      index += 1;
    }
    groups.push({
      leaderHash: hashes[0],
      lastHash: hashes[hashes.length - 1],
      hashes,
      hasSquash: hashes.some((hash) => actionByHash.get(hash) === 'squash'),
    });
  }
  return groups;
}

function defaultGroupMessage(
  group: TodoGroup,
  commitByHash: Map<string, RebaseCommitInfo>,
  actionByHash: Map<string, RebaseAction>,
  rewords: Record<string, string>,
): string {
  const leader = commitByHash.get(group.leaderHash);
  if (!leader) return '';
  const leaderAction = actionByHash.get(group.leaderHash) ?? 'pick';
  const leaderMessage = leaderAction === 'reword' ? (rewords[group.leaderHash] ?? leader.message) : leader.message;
  const parts = [leaderMessage];
  for (const hash of group.hashes.slice(1)) {
    if (actionByHash.get(hash) !== 'squash') continue;
    const commit = commitByHash.get(hash);
    if (commit) parts.push(commit.message);
  }
  return parts.join('\n\n');
}

function ErrorNotice({ error }: { error: Error | null }) {
  if (!error) return null;
  return (
    <div className="form-error" role="alert">
      <CircleAlert size={18} aria-hidden="true" />
      <div className="form-error__copy"><strong>{error.message}</strong></div>
    </div>
  );
}

function SummaryStats({ summary }: { summary: RebaseSummary }) {
  return (
    <div className="rebase-summary" aria-label="变基摘要">
      <div><strong>{summary.result}</strong><span>结果提交</span></div>
      <div><strong>{summary.reword}</strong><span>改词</span></div>
      <div><strong>{summary.squash}</strong><span>压缩</span></div>
      <div><strong>{summary.fixup}</strong><span>fixup</span></div>
      <div><strong>{summary.drop}</strong><span>删除</span></div>
      <div className={cn(summary.reordered && 'is-reordered')}><strong>{summary.reordered ? '已重排' : '原顺序'}</strong><span>顺序</span></div>
    </div>
  );
}

function ResultList({ result, label }: { result: RebaseResultCommit[]; label: string }) {
  return (
    <div className="rebase-result-list" aria-label={label}>
      {result.map((item, index) => (
        <div className="rebase-result-row" data-kind={item.kind} key={item.sources[0] + '-' + index}>
          <span className="rebase-result-row__index" aria-hidden="true">{index + 1}</span>
          <span className={cn('rebase-kind-pill', 'rebase-kind-pill--' + item.kind)}>{item.kind}</span>
          <div className="rebase-result-row__copy">
            <strong>{item.subject}</strong>
            <small>
              {item.sources.length > 1
                ? '合并自 ' + item.sourceShorts.join(' · ')
                : <><code>{item.sourceShorts[0]}</code>{item.kind === 'reword' ? ' · 已改写提交信息' : ''}</>}
            </small>
            {(item.kind === 'reword' || item.kind === 'squash') && item.originalSubject !== item.subject
              ? <small className="rebase-result-row__before">原题：{item.originalSubject}</small>
              : null}
          </div>
        </div>
      ))}
    </div>
  );
}

export function RebaseModal({ base, startHash, onClose }: { base?: string; startHash?: string; onClose: () => void }) {
  const { repo, refresh, toast, navigate } = useApp();
  const [phase, setPhase] = useState<Phase>(base ? 'loading' : 'choose');
  const [history, setHistory] = useState<Commit[]>([]);
  const [historyLoading, setHistoryLoading] = useState(!base);
  const [historyError, setHistoryError] = useState<Error | null>(null);
  const [chosenHash, setChosenHash] = useState<string | null>(null);
  const [range, setRange] = useState<RebaseRange | null>(null);
  const [todos, setTodos] = useState<TodoDraft[]>([]);
  const [rewords, setRewords] = useState<Record<string, string>>({});
  const [groupMessages, setGroupMessages] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState<RebasePreview | null>(null);
  const [doneResult, setDoneResult] = useState<RebaseStartResponse | null>(null);
  const [confirmRecover, setConfirmRecover] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);
  const [draggingHash, setDraggingHash] = useState<string | null>(null);
  const [dropTargetHash, setDropTargetHash] = useState<string | null>(null);
  const [moveAnnouncement, setMoveAnnouncement] = useState('');

  const commitByHash = useMemo(() => new Map((range?.commits ?? []).map((commit) => [commit.hash, commit] as const)), [range]);
  const actionByHash = useMemo(() => new Map(todos.map((todo) => [todo.hash, todo.action] as const)), [todos]);
  const groups = useMemo(() => groupTodos(todos), [todos]);
  const groupByHash = useMemo(() => {
    const map = new Map<string, TodoGroup>();
    for (const group of groups) for (const hash of group.hashes) map.set(hash, group);
    return map;
  }, [groups]);

  useEffect(() => {
    if (base) void loadRange(base);
    else void loadChooserHistory();
    // Only load once when the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function loadChooserHistory() {
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const result = await gitApi.history(repo.path, { limit: 60, scope: 'current' });
      setHistory(result.commits);
    } catch (caught) {
      setHistoryError(asError(caught));
    } finally {
      setHistoryLoading(false);
    }
  }

  async function loadRange(baseHash: string) {
    setPhase('loading');
    setError(null);
    setPreview(null);
    setDoneResult(null);
    setConfirmRecover(false);
    try {
      const result = await gitApi.rebaseRange(repo.path, baseHash);
      if (startHash && !result.commits.some((commit) => commit.hash === startHash)) {
        setRange(result);
        setError(new Error('所选提交不在当前 HEAD 的历史中，无法从它开始交互式变基。请从“当前分支”时间线重新选择。'));
        setPhase('error');
        return;
      }
      setRange(result);
      setTodos(result.commits.map((commit) => ({ hash: commit.hash, action: 'pick' as RebaseAction })));
      setRewords({});
      setGroupMessages({});
      setPhase(result.blockers.length > 0 ? 'blocked' : 'todo');
    } catch (caught) {
      setError(asError(caught));
      setPhase('error');
    }
  }

  function buildTodoItems(): RebaseTodoItem[] {
    const squashMessages = new Map<string, string>();
    for (const group of groups) {
      if (!group.hasSquash) continue;
      squashMessages.set(group.lastHash, groupMessages[group.lastHash] ?? defaultGroupMessage(group, commitByHash, actionByHash, rewords));
    }
    return todos.map((todo) => {
      const item: RebaseTodoItem = { action: todo.action, hash: todo.hash };
      if (todo.action === 'reword') item.message = rewords[todo.hash] ?? commitByHash.get(todo.hash)?.message ?? '';
      const merged = squashMessages.get(todo.hash);
      if (merged !== undefined) item.message = merged;
      return item;
    });
  }

  function updateAction(hash: string, action: RebaseAction) {
    setTodos((current) => current.map((todo) => todo.hash === hash ? { ...todo, action } : todo));
    setPreview(null);
    setError(null);
  }

  function changeReword(hash: string, value: string) {
    setRewords((current) => ({ ...current, [hash]: value }));
  }

  function changeGroupMessage(hash: string, value: string) {
    setGroupMessages((current) => ({ ...current, [hash]: value }));
  }

  function moveTodo(hash: string, direction: -1 | 1) {
    const index = todos.findIndex((todo) => todo.hash === hash);
    const target = index + direction;
    if (index < 0 || target < 0 || target >= todos.length) return;
    const next = todos.slice();
    const temp = next[index];
    next[index] = next[target];
    next[target] = temp;
    setTodos(next);
    setMoveAnnouncement('已将 ' + (commitByHash.get(hash)?.short ?? hash.slice(0, 7)) + ' 移动到第 ' + (target + 1) + ' 位。');
    setPreview(null);
    setError(null);
  }

  function reorderTodo(sourceHash: string, targetHash: string) {
    const sourceIndex = todos.findIndex((todo) => todo.hash === sourceHash);
    const targetIndex = todos.findIndex((todo) => todo.hash === targetHash);
    if (sourceIndex < 0 || targetIndex < 0 || sourceIndex === targetIndex) return;
    const next = todos.slice();
    const [moved] = next.splice(sourceIndex, 1);
    next.splice(targetIndex, 0, moved);
    setTodos(next);
    setMoveAnnouncement('已将 ' + (commitByHash.get(sourceHash)?.short ?? sourceHash.slice(0, 7)) + ' 移动到第 ' + (targetIndex + 1) + ' 位。');
    setPreview(null);
    setError(null);
  }

  function handleDragStart(event: ReactDragEvent<HTMLElement>, hash: string) {
    if (busy) { event.preventDefault(); return; }
    setDraggingHash(hash);
    setDropTargetHash(null);
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', hash);
    }
  }

  function handleDragOver(event: ReactDragEvent<HTMLDivElement>, hash: string) {
    if (busy || !draggingHash || draggingHash === hash) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    if (dropTargetHash !== hash) setDropTargetHash(hash);
  }

  function handleDrop(event: ReactDragEvent<HTMLDivElement>, targetHash: string) {
    if (busy) return;
    event.preventDefault();
    const sourceHash = draggingHash || event.dataTransfer?.getData('text/plain') || '';
    setDraggingHash(null);
    setDropTargetHash(null);
    if (!sourceHash || sourceHash === targetHash) return;
    reorderTodo(sourceHash, targetHash);
  }

  function handleDragEnd() {
    setDraggingHash(null);
    setDropTargetHash(null);
  }

  function resetTodos() {
    if (!range) return;
    setTodos(range.commits.map((commit) => ({ hash: commit.hash, action: 'pick' as RebaseAction })));
    setRewords({});
    setGroupMessages({});
    setPreview(null);
    setError(null);
    setDraggingHash(null);
    setDropTargetHash(null);
    setMoveAnnouncement('');
  }

  function handleChooseNext() {
    const commit = history.find((item) => item.hash === chosenHash);
    if (!commit) return;
    if (commit.parents.length !== 1) {
      setError(new Error('只能从线性历史中的非合并、非根提交开始交互式变基。'));
      return;
    }
    void loadRange(commit.parents[0]);
  }

  async function handlePreview() {
    if (!range) return;
    setBusy(true);
    setError(null);
    try {
      const result = await gitApi.previewRebase(repo.path, range.base.hash, buildTodoItems());
      setPreview(result);
      setPhase('preview');
    } catch (caught) {
      setError(asError(caught));
    } finally {
      setBusy(false);
    }
  }

  async function handleStart() {
    if (!range || !preview) return;
    setBusy(true);
    setError(null);
    try {
      const result = await gitApi.startRebase(repo.path, range.base.hash, buildTodoItems());
      setDoneResult(result);
      setPreview(null);
      setConfirmRecover(false);
      setPhase('done');
      await refresh();
      toast('交互式变基完成：' + result.summary.result + ' 个提交已重写。原 HEAD ' + result.oldShort + ' 已备份。', 'success');
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === 'CONFLICT') {
        await refresh();
        toast('变基在冲突处暂停。解决冲突后可继续、跳过或中止。', 'info');
        onClose();
        navigate('changes');
        return;
      }
      setError(asError(caught));
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  async function handleRecover() {
    if (!doneResult) return;
    setBusy(true);
    setError(null);
    try {
      await gitApi.recoverRebase(repo.path, {
        backupRef: doneResult.backupRef,
        expectedHead: doneResult.head,
        previousBranch: doneResult.previousBranch,
      });
      await refresh();
      toast('已恢复到变基前的版本 ' + doneResult.oldShort, 'success');
      onClose();
    } catch (caught) {
      setError(asError(caught));
      setConfirmRecover(false);
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  if (phase === 'loading') {
    return (
      <ModalShell title="交互式变基" description="正在读取可改写的提交范围…" icon={<ListOrdered size={19} />} onClose={onClose} size="lg">
        <div className="rebase-loading" role="status"><LoaderCircle size={18} className="spin" /><span>正在读取提交范围…</span></div>
      </ModalShell>
    );
  }

  if (phase === 'choose') {
    return (
      <ModalShell
        title="交互式变基"
        description="选择要改写的最早提交。它和之后的提交会进入待办列表；更早的历史保持不变。"
        icon={<ListOrdered size={19} />}
        onClose={() => { if (!busy) onClose(); }}
        size="lg"
      >
        <div className="modal-form rebase-wizard">
          {historyLoading ? (
            <div className="rebase-loading" role="status"><LoaderCircle size={18} className="spin" /><span>正在读取当前分支的提交…</span></div>
          ) : historyError ? (
            <>
              <ErrorNotice error={historyError} />
              <div className="modal__actions">
                <button type="button" className="btn btn--ghost" onClick={onClose}>取消</button>
                <button type="button" className="btn btn--secondary" onClick={() => { void loadChooserHistory(); }}>重新加载</button>
              </div>
            </>
          ) : (
            <>
              {history.length > 0 ? (
                <div className="rebase-choose-list" aria-label="选择起始提交">
                  {history.map((commit) => {
                    const eligible = commit.parents.length === 1;
                    return (
                      <button
                        type="button"
                        key={commit.hash}
                        className={cn('rebase-choose-row', chosenHash === commit.hash && 'is-selected')}
                        aria-pressed={chosenHash === commit.hash}
                        disabled={!eligible}
                        title={eligible ? '从“' + commit.subject + '”开始改写' : '仅支持线性历史中的非合并、非根提交'}
                        onClick={() => { setChosenHash(commit.hash); setError(null); }}
                      >
                        <span className="rebase-choose-row__dot" aria-hidden="true" />
                        <span className="rebase-choose-row__copy">
                          <strong>{commit.subject}</strong>
                          <small><code>{commit.short}</code> · {commit.author} · {relativeTime(commit.date)}
                            {!eligible ? ' · 合并提交或根提交暂不支持' : ''}</small>
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="modal-info"><CircleAlert size={16} /><span>当前分支还没有可改写的提交。</span></div>
              )}
              <p className="confirm-note">所选提交及其之后的提交会出现在待办列表中；更早的提交保持不变。此操作只支持线性历史。</p>
              <ErrorNotice error={error} />
              <div className="modal__actions">
                <button type="button" className="btn btn--ghost" onClick={onClose}>取消</button>
                <button type="button" className="btn btn--primary" onClick={handleChooseNext} disabled={!chosenHash || busy}>编辑待办列表 <ArrowRight size={15} /></button>
              </div>
            </>
          )}
        </div>
      </ModalShell>
    );
  }

  if (phase === 'blocked' && range) {
    return (
      <ModalShell
        title="暂时无法交互式变基"
        description="当前仓库的状态限制了这一步。处理下面的问题后可以重新检测。"
        icon={<AlertTriangle size={19} />}
        onClose={onClose}
        size="md"
      >
        <div className="modal-form rebase-wizard">
          <div className="rebase-blockers">
            {range.blockers.map((blocker, index) => (
              <div className="inline-warning" key={blocker.code + '-' + index}><AlertTriangle size={16} /><span>{blocker.message}</span></div>
            ))}
          </div>
          <p className="confirm-note">所选范围：<code>{range.base.short}</code> → <code>{range.head.short}</code>，共 {range.commits.length} 个提交。</p>
          <div className="modal__actions">
            <button type="button" className="btn btn--ghost" onClick={onClose}>关闭</button>
            <button type="button" className="btn btn--secondary" onClick={() => { void loadRange(range.base.hash); }}>重新检测</button>
          </div>
        </div>
      </ModalShell>
    );
  }

  if (phase === 'error') {
    return (
      <ModalShell
        title="无法开始交互式变基"
        description="没有改动仓库。请检查所选提交或重新尝试。"
        icon={<CircleAlert size={19} />}
        onClose={onClose}
        size="md"
      >
        <div className="modal-form rebase-wizard">
          <ErrorNotice error={error ?? new Error('读取提交范围失败。')} />
          <div className="modal__actions">
            <button type="button" className="btn btn--ghost" onClick={onClose}>关闭</button>
            {base
              ? <button type="button" className="btn btn--secondary" onClick={() => { void loadRange(base); }}>重试</button>
              : <button type="button" className="btn btn--secondary" onClick={() => { setPhase('choose'); setRange(null); setError(null); setChosenHash(null); }}>重新选择提交</button>}
          </div>
        </div>
      </ModalShell>
    );
  }

  if (phase === 'todo' && range) {
    return (
      <ModalShell
        title="交互式变基 · 待办列表"
        description={'将改写基准 ' + range.base.short + ' 之后的 ' + range.commits.length + ' 个提交。按执行顺序（旧 → 新）排列，可改动作、拖动左侧手柄或用上下按钮调整顺序。'}
        icon={<ListOrdered size={19} />}
        onClose={() => { if (!busy) onClose(); }}
        size="lg"
      >
        <div className="modal-form rebase-wizard">
          <div className="rebase-context">
            <span><span className="rebase-context__label">分支</span><strong>{range.branch ?? '分离 HEAD'}</strong></span>
            <span><span className="rebase-context__label">基准</span><code>{range.base.short}</code> {range.base.subject}</span>
            <span><span className="rebase-context__label">HEAD</span><code>{range.head.short}</code> {range.head.subject}</span>
          </div>
          {range.warnings.length > 0 ? (
            <div className="rebase-warning-list">
              {range.warnings.map((warning, index) => (
                <div className="inline-warning" key={warning.code + '-' + index}><AlertTriangle size={15} /><span>{warning.message}</span></div>
              ))}
            </div>
          ) : null}
          <div className="rebase-todo" aria-label="交互式变基待办列表">
            {todos.map((todo, index) => {
              const commit = commitByHash.get(todo.hash);
              if (!commit) return null;
              const group = groupByHash.get(todo.hash);
              const showReword = todo.action === 'reword' && !(group && group.hasSquash);
              const showSquashMessage = Boolean(group && group.hasSquash && group.lastHash === todo.hash);
              const hasEarlierKept = todos.slice(0, index).some((item) => item.action !== 'drop');
              return (
                <div
                  key={todo.hash}
                  className={cn('rebase-todo-row', todo.action === 'drop' && 'is-dropped', draggingHash === todo.hash && 'is-dragging', dropTargetHash === todo.hash && 'is-drop-target')}
                  data-rebase-hash={todo.hash}
                  data-rebase-action={todo.action}
                  onDragOver={(event) => handleDragOver(event, todo.hash)}
                  onDrop={(event) => handleDrop(event, todo.hash)}
                >
                  <div className="rebase-todo-row__line">
                    <span
                      className="rebase-todo-row__drag"
                      draggable={!busy}
                      aria-hidden="true"
                      title="拖动此行调整顺序；键盘可使用上移 / 下移按钮"
                      onDragStart={(event) => handleDragStart(event, todo.hash)}
                      onDragEnd={handleDragEnd}
                    ><GripVertical size={14} /></span>
                    <span className="rebase-todo-row__index" aria-hidden="true">{index + 1}</span>
                    <select
                      className="rebase-todo-row__action"
                      aria-label={'提交 ' + commit.short + ' 的动作'}
                      value={todo.action}
                      onChange={(event) => updateAction(todo.hash, event.target.value as RebaseAction)}
                      disabled={busy}
                    >
                      {ACTION_OPTIONS.map((option) => (
                        <option key={option.value} value={option.value} disabled={!hasEarlierKept && (option.value === 'squash' || option.value === 'fixup')}>{option.label}</option>
                      ))}
                    </select>
                    <code className="rebase-todo-row__hash">{commit.short}</code>
                    <span className="rebase-todo-row__subject">{commit.subject}</span>
                    <span className="rebase-todo-row__moves">
                      <button type="button" className="icon-btn rebase-todo-row__move" aria-label={'上移 ' + commit.short} title="上移" disabled={index === 0 || busy} onClick={() => moveTodo(todo.hash, -1)}><ArrowUp size={14} /></button>
                      <button type="button" className="icon-btn rebase-todo-row__move" aria-label={'下移 ' + commit.short} title="下移" disabled={index === todos.length - 1 || busy} onClick={() => moveTodo(todo.hash, 1)}><ArrowDown size={14} /></button>
                    </span>
                  </div>
                  {todo.action === 'drop' ? <p className="rebase-todo-row__note">这个提交会从新历史中删除，它的改动不会保留。</p> : null}
                  {todo.action === 'squash' ? <p className="rebase-todo-row__note">会与上一个保留提交压缩为一个提交。</p> : null}
                  {todo.action === 'fixup' ? <p className="rebase-todo-row__note">会并入上一个保留提交，并丢弃这个提交的信息。</p> : null}
                  {showReword ? (
                    <label className="rebase-message-field">
                      <span>新的提交信息</span>
                      <textarea
                        aria-label={commit.short + ' 的新提交信息'}
                        data-rebase-field="reword"
                        rows={3}
                        value={rewords[todo.hash] ?? commit.message}
                        onChange={(event) => changeReword(todo.hash, event.target.value)}
                        disabled={busy}
                      />
                    </label>
                  ) : null}
                  {showSquashMessage && group ? (
                    <label className="rebase-message-field">
                      <span>合并后的提交信息 <small>共 {group.hashes.length} 个提交</small></span>
                      <textarea
                        aria-label={commit.short + ' 合并后的提交信息'}
                        data-rebase-field="squash-message"
                        rows={4}
                        value={groupMessages[todo.hash] ?? defaultGroupMessage(group, commitByHash, actionByHash, rewords)}
                        onChange={(event) => changeGroupMessage(todo.hash, event.target.value)}
                        disabled={busy}
                      />
                    </label>
                  ) : null}
                </div>
              );
            })}
          </div>
          <span className="sr-only" role="status" aria-live="polite">{moveAnnouncement}</span>
          <ErrorNotice error={error} />
          <div className="modal__actions rebase-actions">
            <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>取消</button>
            <button type="button" className="btn btn--secondary" onClick={resetTodos} disabled={busy}>重置为全部 pick</button>
            {!base ? <button type="button" className="btn btn--ghost" onClick={() => { setPhase('choose'); setRange(null); setPreview(null); setError(null); setChosenHash(null); }} disabled={busy}>重新选择起点</button> : null}
            <button type="button" className="btn btn--primary" onClick={() => { void handlePreview(); }} disabled={busy}>
              {busy ? <LoaderCircle size={15} className="spin" /> : <Wand2 size={15} />}{busy ? '生成预览…' : '预览变更'}
            </button>
          </div>
        </div>
      </ModalShell>
    );
  }

  if (phase === 'preview' && range && preview) {
    return (
      <ModalShell
        title="执行前预览"
        description="确认将要生成的提交历史。这个步骤只生成预览，不会修改仓库。"
        icon={<Wand2 size={19} />}
        onClose={() => { if (!busy) onClose(); }}
        size="lg"
      >
        <div className="modal-form rebase-wizard rebase-preview">
          {preview.summary ? (
            <>
              <p className="rebase-preview__lede">
                {preview.summary.changed
                  ? '将把 ' + preview.summary.original + ' 个提交重写为 ' + preview.summary.result + ' 个提交。'
                  : '待办列表与原始历史一致，将原样重放这 ' + preview.summary.result + ' 个提交。'}
              </p>
              <SummaryStats summary={preview.summary} />
            </>
          ) : null}
          {preview.errors.length > 0 ? (
            <div className="form-error" role="alert">
              <CircleAlert size={18} aria-hidden="true" />
              <div className="form-error__copy">
                <strong>待办列表需要调整</strong>
                {preview.errors.map((item, index) => <span key={item.code + '-' + index}>{item.message}</span>)}
              </div>
            </div>
          ) : null}
          {preview.blockers.length > 0 ? (
            <div className="rebase-blockers">
              {preview.blockers.map((blocker, index) => (
                <div className="inline-warning" key={blocker.code + '-' + index}><AlertTriangle size={16} /><span>{blocker.message}</span></div>
              ))}
            </div>
          ) : null}
          {preview.result.length > 0 ? (
            <>
              <div className="rebase-section-head"><span>变基后的历史（预计）</span><small>{preview.result.length} 个提交 · 旧 → 新</small></div>
              <ResultList result={preview.result} label="变基后的历史（预计）" />
            </>
          ) : null}
          {preview.steps.length > 0 ? (
            <details className="rebase-steps">
              <summary>查看 Todo 执行顺序（{preview.steps.length} 步）</summary>
              <ol>
                {preview.steps.map((step) => (
                  <li key={step.hash}><code>{step.action}</code> <code>{step.short}</code> {step.subject}{step.dropped ? ' · 删除' : ''}</li>
                ))}
              </ol>
            </details>
          ) : null}
          {preview.warnings.length > 0 ? (
            <div className="rebase-warning-list">
              {preview.warnings.map((warning, index) => (
                <div className="inline-warning" key={warning.code + '-' + index}><AlertTriangle size={15} /><span>{warning.message}</span></div>
              ))}
            </div>
          ) : null}
          <div className="modal-info">
            <ShieldCheck size={16} aria-hidden="true" />
            <span>开始前会把当前 HEAD <code>{range.head.short}</code> 备份到内部引用。如果发生冲突，变基会暂停；可在顶部横幅继续、跳过或中止，中止会恢复原 HEAD。</span>
          </div>
          <ErrorNotice error={error} />
          <div className="modal__actions">
            <button type="button" className="btn btn--ghost" onClick={() => { setPhase('todo'); setError(null); }} disabled={busy}>返回调整</button>
            <button type="button" className="btn btn--primary" onClick={() => { void handleStart(); }} disabled={busy || !preview.valid}>
              {busy ? <LoaderCircle size={15} className="spin" /> : <ListOrdered size={15} />}{busy ? '正在变基…' : '开始变基'}
            </button>
          </div>
        </div>
      </ModalShell>
    );
  }

  if (phase === 'done' && doneResult) {
    const summary = doneResult.summary;
    return (
      <ModalShell
        title="变基完成"
        description="新的提交历史已经生效，时间线也已刷新。"
        icon={<CheckCircle2 size={19} />}
        onClose={() => { if (!busy) onClose(); }}
        size="lg"
      >
        <div className="modal-form rebase-wizard rebase-done">
          <div className="rebase-done__head">
            <span className="rebase-done__icon"><CheckCircle2 size={22} /></span>
            <div>
              <strong>{doneResult.short} 现在是 {doneResult.previousBranch ?? 'HEAD'} 的 HEAD</strong>
              <span>共 {summary.result} 个提交 · 改词 {summary.reword} · 压缩 {summary.squash} · fixup {summary.fixup} · 删除 {summary.drop}</span>
            </div>
          </div>
          <SummaryStats summary={summary} />
          <div className="rebase-section-head"><span>新的提交历史</span><small>旧 → 新</small></div>
          <ResultList result={doneResult.result} label="新的提交历史" />
          <div className="modal-info">
            <ShieldCheck size={16} aria-hidden="true" />
            <span>变基前的 HEAD <code>{doneResult.oldShort}</code> 已备份到内部引用。确认结果无误后可以关闭；如果需要回退，也可以恢复到变基前状态。</span>
          </div>
          {confirmRecover ? (
            <div className="inline-warning">
              <AlertTriangle size={16} aria-hidden="true" />
              <span>恢复会把 {doneResult.previousBranch ?? 'HEAD'} 移回 <code>{doneResult.oldShort}</code>，并丢弃本次变基产生的新历史。此操作只应在确认变基结果不符合预期时使用。</span>
            </div>
          ) : null}
          <ErrorNotice error={error} />
          <div className="modal__actions">
            {confirmRecover ? (
              <>
                <button type="button" className="btn btn--ghost" onClick={() => setConfirmRecover(false)} disabled={busy}>取消恢复</button>
                <button type="button" className="btn btn--danger" onClick={() => { void handleRecover(); }} disabled={busy}>{busy ? '恢复中…' : '确认恢复'}</button>
              </>
            ) : (
              <>
                <button type="button" className="btn btn--ghost" onClick={() => setConfirmRecover(true)} disabled={busy}><Undo2 size={15} />恢复变基前状态</button>
                <button type="button" className="btn btn--primary" onClick={onClose} disabled={busy}>完成</button>
              </>
            )}
          </div>
        </div>
      </ModalShell>
    );
  }

  return null;
}

// Shown when an interactive rebase that went through the operation banner
// (conflict continue/skip) finishes, so its backup ref stays reachable.
export function RebaseRecoveryModal({ completion, onClose }: { completion: RebaseCompletion; onClose: () => void }) {
  const { repo, refresh, toast } = useApp();
  const [busy, setBusy] = useState(false);
  const [confirmRecover, setConfirmRecover] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  async function handleRecover() {
    setBusy(true);
    setError(null);
    try {
      await gitApi.recoverRebase(repo.path, {
        backupRef: completion.backupRef,
        expectedHead: completion.head,
        previousBranch: completion.previousBranch,
      });
      await refresh();
      toast('已恢复到变基前的版本 ' + completion.oldShort, 'success');
      onClose();
    } catch (caught) {
      setError(asError(caught));
      setConfirmRecover(false);
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <ModalShell title="变基完成" description="新的提交历史已经生效，原始 HEAD 仍可通过备份恢复。" icon={<CheckCircle2 size={19} />} onClose={() => { if (!busy) onClose(); }} size="lg">
      <div className="modal-form rebase-wizard rebase-done rebase-recovery">
        <div className="rebase-done__head">
          <span className="rebase-done__icon"><CheckCircle2 size={22} /></span>
          <div>
            <strong>{completion.short} 现在是 {completion.previousBranch ?? 'HEAD'} 的 HEAD</strong>
            <span>变基前的 HEAD <code>{completion.oldShort}</code> 已备份，确认结果有误时可以恢复。</span>
          </div>
        </div>
        <div className="modal-info">
          <ShieldCheck size={16} aria-hidden="true" />
          <span>备份引用 <code>{completion.backupRef}</code>。恢复会把 {completion.previousBranch ?? 'HEAD'} 移回 <code>{completion.oldShort}</code>，并丢弃本次变基产生的新历史。</span>
        </div>
        {confirmRecover ? (
          <div className="inline-warning">
            <AlertTriangle size={16} aria-hidden="true" />
            <span>恢复会丢弃本次变基产生的新历史。此操作只应在确认变基结果不符合预期时使用。</span>
          </div>
        ) : null}
        <ErrorNotice error={error} />
        <div className="modal__actions">
          {confirmRecover ? (
            <>
              <button type="button" className="btn btn--ghost" onClick={() => setConfirmRecover(false)} disabled={busy}>取消恢复</button>
              <button type="button" className="btn btn--danger" onClick={() => { void handleRecover(); }} disabled={busy}>{busy ? '恢复中…' : '确认恢复'}</button>
            </>
          ) : (
            <>
              <button type="button" className="btn btn--ghost" onClick={() => setConfirmRecover(true)} disabled={busy}><Undo2 size={15} />恢复变基前状态</button>
              <button type="button" className="btn btn--primary" onClick={onClose} disabled={busy}>完成</button>
            </>
          )}
        </div>
      </div>
    </ModalShell>
  );
}
