import { useEffect, useState } from 'react';
import { Boxes, CircleAlert, Download, FolderGit2, GitBranch, Info, Link2, LoaderCircle, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react';
import { ApiError, gitApi } from '../api';
import { useApp } from '../context/AppContext';
import type { SubmoduleActionResult, SubmoduleEntry, SubmodulesOverview } from '../types';
import { cn } from '../lib/format';
import { capabilityOf } from '../lib/capabilities';
import { PageHeader } from '../components/PageHeader';

type BusyKey = string | null;

function statePill(entry: SubmoduleEntry): { text: string; tone: 'ok' | 'warn' | 'danger' | 'muted' } {
  if (entry.state === 'conflict') return { text: '冲突', tone: 'danger' };
  if (entry.state === 'config-only') return { text: '仅有配置', tone: 'muted' };
  if (entry.state === 'removed') return { text: '已暂存移除', tone: 'muted' };
  if (entry.dirty.dirty) return { text: '有本地修改', tone: 'danger' };
  if (entry.commitMismatch) return { text: '提交偏差', tone: 'warn' };
  if (entry.state === 'initialized') return { text: '已就绪', tone: 'ok' };
  if (entry.state === 'pending') return { text: '已初始化 · 待检出', tone: 'warn' };
  if (entry.configured) return { text: '未初始化', tone: 'warn' };
  return { text: '缺少配置', tone: 'danger' };
}

function entryExplanation(entry: SubmoduleEntry): string | null {
  if (entry.state === 'uninitialized' && !entry.configured) {
    return '缺少 .gitmodules 配置：这个 gitlink 在 .gitmodules 中没有对应的 path/url。Gitrail 不会猜测或自动改写配置，请先补全 .gitmodules 再初始化。';
  }
  if (entry.state === 'uninitialized') {
    return '尚未初始化：.git/config 中还没有这个子模块的地址配置。先点击“初始化”写入配置，再点击“更新”检出 gitlink 记录的提交。';
  }
  if (entry.state === 'pending') {
    return '已初始化，等待检出：地址配置已写入 .git/config，工作区仍是空的。点击“更新”检出 gitlink 记录的提交。';
  }
  if (entry.state === 'config-only') {
    return '只有 .gitmodules 配置，没有对应的 gitlink；无法初始化、更新或移除。';
  }
  if (entry.state === 'removed') {
    return 'gitlink 删除已暂存，等待提交。';
  }
  if (entry.state === 'conflict') {
    return '父仓库中这个 gitlink 存在未解决的冲突，请先到“变更”页解决。';
  }
  if (entry.dirty.dirty) {
    return entry.dirty.unknown
      ? '无法确认子模块工作区是否干净，已阻止更新和移除。请检查子模块仓库后重试。'
      : '子模块工作区有未提交的本地修改或未跟踪文件；Gitrail 不会覆盖或丢弃这些修改。请先在子模块内提交、储藏或清理，再更新。';
  }
  if (entry.commitMismatch) {
    return entry.expectedCommitPresent === false
      ? '提交偏差：已检出的提交与 gitlink 记录不同，且记录的目标提交尚未出现在子模块对象库中。点击“更新”获取并检出记录提交。'
      : '提交偏差：已检出的提交与 gitlink 记录不同。点击“更新”检出记录的提交。';
  }
  if (!entry.configured) {
    return '这个 gitlink 在 .gitmodules 中没有对应配置，无法初始化、更新或同步。';
  }
  if (!entry.registered && entry.checkedOut) {
    return '子模块工作区已有检出，但 .git/config 中没有地址配置；请先执行“初始化”，再更新或同步。';
  }
  if (entry.urlMismatch) {
    return '.gitmodules 中的地址与本地配置或子模块远程地址不一致；点击“同步地址”后重试更新。';
  }
  if (!entry.urlValid) {
    return '子模块地址缺失或不受支持（仅接受 HTTPS、HTTP、SSH、Git、file 地址、SCP 形式或 ./ ../ 相对地址）；Gitrail 不会执行 remote helper 或自定义 update 命令。';
  }
  return null;
}

export function SubmodulesPage() {
  const { repo, version, refresh, toast, confirm } = useApp();
  const [data, setData] = useState<SubmodulesOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<BusyKey>(null);
  const [recursive, setRecursive] = useState(false);
  const [actionError, setActionError] = useState<{ message: string; detail: string | null } | null>(null);
  const writeCap = capabilityOf(repo, 'write');

  useEffect(() => {
    let alive = true;
    setLoading(true); setError(null);
    gitApi.submodules(repo.path).then((result) => {
      if (!alive) return;
      setData(result); setLoading(false);
    }).catch((caught) => {
      if (!alive) return;
      setError(caught instanceof Error ? caught.message : '读取子模块状态失败');
      setData(null); setLoading(false);
    });
    return () => { alive = false; };
  }, [repo.path, version]);

  async function runAction(key: string, action: () => Promise<SubmoduleActionResult>, successMessage: (result: SubmoduleActionResult) => string) {
    if (busy !== null) return;
    setBusy(key); setActionError(null);
    try {
      const result = await action();
      setData(result.overview);
      toast(successMessage(result), 'success');
      await refresh();
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : '子模块操作失败，请稍后重试。';
      const detail = caught instanceof ApiError ? caught.detail : null;
      setActionError({ message, detail });
      toast(message, 'error');
      try { setData(await gitApi.submodules(repo.path)); } catch { /* keep the previous scene */ }
      await refresh();
    } finally { setBusy(null); }
  }

  function initOne(entry: SubmoduleEntry) {
    void runAction('init:' + entry.path, () => gitApi.initSubmodules(repo.path, [entry.path]), () => '已初始化 ' + entry.path + ' 的地址配置');
  }
  function updateOne(entry: SubmoduleEntry) {
    void runAction('update:' + entry.path, () => gitApi.updateSubmodules(repo.path, [entry.path], recursive), () => '已更新子模块 ' + entry.path + (recursive ? '（含已初始化的嵌套子模块）' : ''));
  }
  function syncOne(entry: SubmoduleEntry) {
    void runAction('sync:' + entry.path, () => gitApi.syncSubmodules(repo.path, [entry.path]), () => '已同步子模块 ' + entry.path + ' 的地址配置');
  }
  function removeOne(entry: SubmoduleEntry) {
    const dirty = entry.dirty.dirty;
    const listed = entry.dirty.files.slice(0, 8);
    confirm({
      title: '移除子模块 ' + entry.path + '？',
      description: dirty
        ? '子模块内有未提交的本地修改或未跟踪文件。强制移除会丢弃工作区中的这些内容，并把 gitlink 删除与 .gitmodules 变更放入暂存区。'
        : '将取消初始化并删除子模块工作区，把 gitlink 删除与 .gitmodules 变更放入暂存区，并清理对应的 .git/modules 元数据目录。',
      details: dirty ? (
        <div className="confirm-note submodule-remove-warning">
          <strong>将丢弃的本地改动：</strong>
          <ul>{listed.map((file) => <li key={file.path}><code>{file.code}</code> {file.path}</li>)}</ul>
          {entry.dirty.truncated || entry.dirty.files.length > listed.length ? <span>还有更多未列出的更改。</span> : null}
        </div>
      ) : <p className="confirm-note">此操作只暂存删除，不会自动提交；需要时可在“变更”页审阅后再提交。</p>,
      tone: 'danger',
      confirmLabel: dirty ? '强制移除子模块' : '移除子模块',
      action: async () => {
        const result = await gitApi.removeSubmodule(repo.path, entry.path, dirty);
        setData(result.overview);
        setActionError(null);
        toast('已移除子模块 ' + entry.path + '（删除已暂存）', 'info');
        await refresh();
      },
    });
  }

  function refreshAll() { void refresh(); }
  function priority(entry: SubmoduleEntry) {
    if (entry.state === 'conflict') return 0;
    if (!entry.configured || entry.issues.length) return 1;
    if (entry.dirty.dirty || entry.commitMismatch) return 2;
    return entry.state === 'initialized' ? 4 : 3;
  }
  const entries = [...(data?.entries ?? [])].sort((a, b) => priority(a) - priority(b));
  const summary = data?.summary;
  const locked = busy !== null;

  return (
    <div className="page submodules-page">
      <PageHeader
        title="子模块"
        description={entries.length ? '优先显示需要处理的子模块。更新默认只作用于选中的模块。' : undefined}
        actions={<>
          {entries.length > 0 && <label className="submodule-recursive" title="默认关闭；启用后只递归更新已经初始化的嵌套子模块，不会自动初始化它们。">
            <input type="checkbox" checked={recursive} onChange={(event) => setRecursive(event.target.checked)} disabled={!data?.recursion.supported} />
            <span>递归更新嵌套子模块</span>
          </label>}
          <button type="button" className="btn btn--ghost btn--small" onClick={refreshAll} disabled={loading}><RefreshCw size={15} className={loading ? 'spin' : ''} />刷新</button>
        </>}
      />

      {actionError ? (
        <div className="form-error submodule-action-error" role="alert">
          <CircleAlert size={18} aria-hidden="true" />
          <div className="form-error__copy">
            <strong>{actionError.message}</strong>
            {actionError.detail ? <pre className="submodule-action-error__detail">{actionError.detail}</pre> : null}
            <span>现场已保留，修复问题后可以直接重试。</span>
            <button type="button" className="text-link" onClick={() => setActionError(null)}>关闭提示</button>
          </div>
        </div>
      ) : null}

      {loading && !data ? (
        <div className="submodules-skeleton"><span className="skeleton skeleton--submodule" /><span className="skeleton skeleton--submodule" /></div>
      ) : error ? (
        <div className="state-block state-block--error"><CircleAlert size={26} /><strong>无法读取子模块状态</strong><span>{error}</span><button type="button" className="btn btn--secondary btn--small" onClick={refreshAll}>重新加载</button></div>
      ) : data ? (
        <>
          {summary && entries.length > 0 ? (
            <div className="submodule-summary" aria-label="子模块状态汇总">
              <span className="submodule-stat"><small>子模块</small><strong>{summary.total}</strong></span>
              <span className="submodule-stat submodule-stat--ok"><small>已就绪</small><strong>{summary.initialized}</strong></span>
              <span className="submodule-stat submodule-stat--warn"><small>待检出</small><strong>{summary.pending}</strong></span>
              <span className="submodule-stat submodule-stat--warn"><small>未初始化</small><strong>{summary.uninitialized}</strong></span>
              <span className="submodule-stat submodule-stat--danger"><small>本地修改</small><strong>{summary.dirty}</strong></span>
              <span className="submodule-stat submodule-stat--danger"><small>提交偏差</small><strong>{summary.mismatched}</strong></span>
              <span className="submodule-stat"><small>缺少配置</small><strong>{summary.unconfigured}</strong></span>
              <span className="submodule-stat"><small>仅有配置</small><strong>{summary.configOnly}</strong></span>
            </div>
          ) : null}

          {entries.length === 0 ? (
            <div className="state-block submodules-empty">
              <span className="state-block__icon"><Boxes size={27} /></span>
              <strong>当前仓库没有子模块</strong>
              <span>在父仓库添加子模块并提交 .gitmodules 后，可在这里检查配置和检出的提交。</span>
            </div>
          ) : (
            <div className="submodule-card-list">
              {entries.map((entry) => {
                const pill = statePill(entry);
                const explanation = entryExplanation(entry);
                const baseReason = !writeCap.enabled ? (writeCap.reason || '当前仓库为只读，无法执行写操作。') : null;
                const configuredReason = entry.configured ? null : '缺少 .gitmodules 配置，无法执行此操作。';
                const invalidConfigReason = entry.issues.includes('invalid-update') ? '.gitmodules 中的 update 配置无效，Gitrail 不会执行自定义 update 命令。' : entry.issues.includes('invalid-url') ? '子模块地址缺失或无效，请先修复 .gitmodules。' : null;
                const gitlinkReason = !entry.gitlinkInIndex ? (entry.gitlinkInHead ? 'gitlink 删除已暂存，无需重复操作。' : '没有对应的 gitlink，无法执行此操作。') : null;
                const lockReason = entry.submoduleLocked || entry.parentLocked ? '仓库或子模块正被另一个 Git 进程使用（.lock 文件已存在）。' : null;
                const conflictReason = entry.state === 'conflict' ? '存在未解决的冲突，请先到“变更”页解决。' : null;
                const operationReason = locked ? '另一个子模块操作正在进行中。' : null;
                const initReason = baseReason || configuredReason || invalidConfigReason || gitlinkReason || conflictReason || lockReason || operationReason || (entry.registered ? '地址配置已写入，可直接更新或同步。' : null);
                const updateReason = baseReason || configuredReason || invalidConfigReason || gitlinkReason || conflictReason || operationReason || (!entry.registered ? '尚未初始化，请先执行“初始化”写入地址配置。' : null) || lockReason || (entry.dirty.dirty ? '子模块有未提交的本地修改或未跟踪文件，请先提交、储藏或清理。' : null);
                const syncReason = baseReason || configuredReason || invalidConfigReason || gitlinkReason || conflictReason || operationReason || (!entry.registered ? '尚未初始化，请先执行“初始化”写入地址配置。' : null) || lockReason;
                const removeReason = baseReason || gitlinkReason || conflictReason || operationReason || lockReason;
                const initDisabled = Boolean(initReason);
                const updateDisabled = Boolean(updateReason);
                const syncDisabled = Boolean(syncReason);
                const removeDisabled = Boolean(removeReason);
                return (
                  <article className={cn('paper-panel submodule-card', entry.state === 'conflict' && 'is-danger', entry.dirty.dirty && 'is-dirty')} key={entry.path} data-submodule={entry.path}>
                    <header className="submodule-card__head">
                      <span className="submodule-card__icon"><FolderGit2 size={20} aria-hidden="true" /></span>
                      <div className="submodule-card__title">
                        <span className="section-label">GITLINK · 160000</span>
                        <h2>{entry.path}</h2>
                        <div className="submodule-pills">
                          <span className={cn('submodule-pill', 'submodule-pill--' + pill.tone)}>{pill.text}</span>
                          {entry.name !== entry.path ? <span className="submodule-pill submodule-pill--muted">名称 {entry.name}</span> : null}
                          {entry.dirty.dirty && !entry.dirty.unknown ? <span className="submodule-pill submodule-pill--danger">本地修改 {entry.dirty.staged + entry.dirty.unstaged + entry.dirty.untracked + entry.dirty.conflicted}</span> : null}
                          {entry.commitMismatch ? <span className="submodule-pill submodule-pill--warn">提交偏差</span> : null}
                          {entry.ahead !== null && entry.ahead > 0 ? <span className="submodule-pill submodule-pill--warn">领先 {entry.ahead}</span> : null}
                          {entry.behind !== null && entry.behind > 0 ? <span className="submodule-pill submodule-pill--warn">落后 {entry.behind}</span> : null}
                          {entry.urlMismatch ? <span className="submodule-pill submodule-pill--warn">地址待同步</span> : null}
                          {entry.parentStatus.staged ? <span className="submodule-pill submodule-pill--muted">gitlink 变更已暂存</span> : null}
                          {entry.submoduleLocked || entry.parentLocked ? <span className="submodule-pill submodule-pill--danger">操作锁</span> : null}
                        </div>
                      </div>
                      <div className="submodule-card__actions">
                        <button type="button" className="btn btn--secondary btn--small" data-action="init" onClick={() => initOne(entry)} disabled={initDisabled} title={initReason || '写入 .git/config 地址配置（不检出工作区）'}>
                          {busy === 'init:' + entry.path ? <LoaderCircle size={14} className="spin" /> : <Link2 size={14} />}初始化
                        </button>
                        <button type="button" className="btn btn--primary btn--small" data-action="update" onClick={() => updateOne(entry)} disabled={updateDisabled} title={updateReason || (recursive ? '检出 gitlink 记录提交，并递归更新已初始化的嵌套子模块' : '检出 gitlink 记录的提交（默认不递归）')}>
                          {busy === 'update:' + entry.path ? <LoaderCircle size={14} className="spin" /> : <Download size={14} />}更新
                        </button>
                        <button type="button" className="btn btn--secondary btn--small" data-action="sync" onClick={() => syncOne(entry)} disabled={syncDisabled} title={syncReason || '把 .gitmodules 中的地址同步到 .git/config 与子模块远程（不访问网络）'}>
                          {busy === 'sync:' + entry.path ? <LoaderCircle size={14} className="spin" /> : <RefreshCw size={14} />}同步地址
                        </button>
                        <button type="button" className="icon-btn icon-btn--bordered" data-action="remove" aria-label={'移除子模块 ' + entry.path} title={removeReason || '移除子模块（删除会暂存，可在变更页审阅）'} onClick={() => removeOne(entry)} disabled={removeDisabled}>
                          <Trash2 size={16} />
                        </button>
                      </div>
                    </header>

                    <dl className="submodule-card__info">
                      <div><dt>地址</dt><dd>{entry.url ? <code title={entry.url}>{entry.url}</code> : <span className="muted">未配置</span>}</dd></div>
                      <div><dt>GITLINK</dt><dd>{entry.indexSha ? <code title={entry.indexSha}>{entry.indexSha.slice(0, 7)}</code> : <span className="muted">不在暂存区</span>}{entry.headSha && entry.headSha !== entry.indexSha ? <span className="submodule-note">HEAD {entry.headSha.slice(0, 7)}</span> : null}</dd></div>
                      <div><dt>检出</dt><dd>{entry.checkedOutSha ? <><code title={entry.checkedOutSha}>{entry.checkedOutSha.slice(0, 7)}</code>{entry.submoduleBranch ? <span className="submodule-note"><GitBranch size={11} />{entry.submoduleBranch}</span> : entry.detached ? <span className="submodule-note">分离 HEAD</span> : null}</> : <span className="muted">{entry.state === 'pending' ? '等待检出' : '未检出'}</span>}</dd></div>
                      {entry.configuredUrl && entry.urlMismatch ? <div><dt>本地配置</dt><dd><code title={entry.configuredUrl}>{entry.configuredUrl}</code></dd></div> : null}
                      {entry.actualRemoteUrl && entry.urlMismatch ? <div><dt>子模块远程</dt><dd><code title={entry.actualRemoteUrl}>{entry.actualRemoteUrl}</code></dd></div> : null}
                      {entry.branch ? <div><dt>跟踪分支</dt><dd><code>{entry.branch}</code></dd></div> : null}
                      {entry.update ? <div><dt>update</dt><dd><code>{entry.update}</code></dd></div> : null}
                    </dl>

                    {explanation ? (
                      <p className={cn('submodule-explanation', entry.dirty.dirty && 'is-warning', entry.state === 'conflict' && 'is-danger')}>
                        <Info size={14} aria-hidden="true" />
                        <span>{explanation}</span>
                      </p>
                    ) : null}

                    {entry.dirty.dirty && !entry.dirty.unknown ? (
                      <div className="submodule-dirty">
                        <div className="submodule-dirty__head"><strong>本地修改</strong><span>已暂存 {entry.dirty.staged} · 未暂存 {entry.dirty.unstaged} · 未跟踪 {entry.dirty.untracked}{entry.dirty.conflicted > 0 ? ' · 冲突 ' + entry.dirty.conflicted : ''}</span></div>
                        {entry.dirty.files.length > 0 ? <ul>{entry.dirty.files.map((file) => <li key={file.path}><code>{file.code || '??'}</code><span>{file.path}</span></li>)}</ul> : null}
                        {entry.dirty.truncated ? <small>还有更多未列出的文件。</small> : null}
                      </div>
                    ) : null}

                    {entry.issues.includes('invalid-url') || entry.issues.includes('invalid-update') ? (
                      <p className="submodule-explanation is-danger"><CircleAlert size={14} aria-hidden="true" /><span>{entry.urlError || '配置无效'} Gitrail 不会执行自定义 update 命令或 remote helper。</span></p>
                    ) : null}
                  </article>
                );
              })}
            </div>
          )}

          {(entries.length > 0 || data.gitmodules.exists || data.gitmodules.unsafe || data.issues.length > 0) && <section className="paper-panel submodule-config" aria-labelledby="submodule-config-heading">
            <header className="panel-head">
              <div><span className="section-label">GITMODULES</span><h2 id="submodule-config-heading">.gitmodules 配置</h2></div>
              <span className="panel-head__hint">{data.gitmodules.unsafe ? '不安全文件，已拒绝读取' : data.gitmodules.exists ? (data.gitmodules.truncated ? '仅展示前 32 KB' : '只读展示') : '文件不存在'}</span>
            </header>
            {data.gitmodules.exists ? (
              <pre className="submodule-config__code">{data.gitmodules.content || '（文件为空）'}</pre>
            ) : (
              <p className="panel-empty">当前仓库没有 .gitmodules。只存在 gitlink 的子模块仍会列出，但无法初始化或同步，直到补全配置；也不会被当作普通文件处理。</p>
            )}
            {data.issues.length > 0 ? (
              <ul className="submodule-issues">{data.issues.map((issue, index) => <li key={issue.code + ':' + index}><code>{issue.code}</code><span>{issue.message}</span></li>)}</ul>
            ) : null}
          </section>}

          <div className="submodules-note">
            <ShieldCheck size={15} aria-hidden="true" />
            <span><strong>安全边界：</strong>Git 只通过参数数组执行，不经过 shell；仓库 hooks、fsmonitor 与属性过滤器在父仓库和子模块内都不会运行，更新固定使用 <code>--checkout</code> 策略，不会执行 <code>.gitmodules</code> 或 <code>.git/config</code> 里的自定义 update 命令。失败时保留现场，修复后可重试。</span>
          </div>
        </>
      ) : null}
    </div>
  );
}
