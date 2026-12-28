import { useEffect, useRef, useState } from 'react';
import { CircleAlert, CircleCheck, Download, FileArchive, FolderDown, Info, LoaderCircle, Package, RefreshCw, ShieldCheck, X } from 'lucide-react';
import { gitApi } from '../api';
import { useApp } from '../context/AppContext';
import type { LfsAction, LfsFile, LfsStatus, TaskSnapshot } from '../types';
import { cn } from '../lib/format';
import { pollTask, taskFailureMessage } from '../lib/tasks';
import { capabilityOf, combined, when } from '../lib/capabilities';
import { PageHeader } from '../components/PageHeader';

function formatBytes(size: number | null): string {
  if (size === null || !Number.isFinite(size)) return '大小未知';
  if (size < 1024) return size + ' B';
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = size;
  let index = -1;
  do { value /= 1024; index += 1; } while (value >= 1024 && index < units.length - 1);
  const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return value.toFixed(digits) + ' ' + units[index];
}

function shortOid(oid: string): string {
  return oid.slice(0, 12);
}

function progressPercent(text: string | null | undefined): number | null {
  if (!text) return null;
  const match = text.match(/(\d{1,3})%/);
  if (!match) return null;
  return Math.max(0, Math.min(100, Number(match[1])));
}

function LfsFileRow({ file, missing = false }: { file: LfsFile; missing?: boolean }) {
  return (
    <li className={cn('lfs-row', missing && 'is-missing')}>
      <span className="lfs-row__main">
        <FileArchive size={15} aria-hidden="true" />
        <code className="lfs-row__path" title={file.path}>{file.path}</code>
      </span>
      <span className="lfs-row__meta">
        <span className="lfs-row__size">{formatBytes(file.size)}</span>
        <code className="lfs-row__oid" title={file.oid}>{shortOid(file.oid)}</code>
        {file.downloaded ? (
          <span className="lfs-pill lfs-pill--ok"><CircleCheck size={12} aria-hidden="true" />已下载</span>
        ) : (
          <span className="lfs-pill lfs-pill--missing"><CircleAlert size={12} aria-hidden="true" />缺失</span>
        )}
      </span>
    </li>
  );
}

export function LfsPage() {
  const { repo, version, toast, confirm } = useApp();
  const [data, setData] = useState<LfsStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [remote, setRemote] = useState('');
  const [task, setTask] = useState<TaskSnapshot | null>(null);
  const [actionBusy, setActionBusy] = useState<LfsAction | null>(null);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  const repoPathRef = useRef(repo.path);
  repoPathRef.current = repo.path;

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    gitApi.lfsStatus(repo.path).then((result) => {
      if (!alive) return;
      setData(result);
      setLoading(false);
    }).catch((caught) => {
      if (!alive) return;
      setData(null);
      setError(caught instanceof Error ? caught.message : '读取 Git LFS 状态失败');
      setLoading(false);
    });
    return () => { alive = false; };
  }, [repo.path, version, tick]);

  useEffect(() => {
    if (remote && data && !data.remotes.includes(remote)) setRemote('');
  }, [data, remote]);

  async function cancelTask() {
    const current = task;
    if (!current || current.status !== 'running') return;
    try {
      const result = await gitApi.cancelTask(current.id);
      if (mountedRef.current) setTask(result.task);
    } catch (caught) {
      if (mountedRef.current) toast(caught instanceof Error ? caught.message : '取消任务失败', 'error');
    }
  }

  async function startTask(action: LfsAction, remoteName = remote) {
    if (busyRef.current) return;
    const currentPath = repo.path;
    busyRef.current = true;
    setActionBusy(action);
    try {
      const started = await gitApi.startLfs(currentPath, action, remoteName || undefined);
      if (!mountedRef.current || repoPathRef.current !== currentPath) return;
      setTask(started.task);
      const finished = await pollTask(started.taskId, started.task, (next) => {
        if (mountedRef.current && repoPathRef.current === currentPath) setTask(next);
      });
      if (!mountedRef.current || repoPathRef.current !== currentPath) return;
      if (finished.status === 'succeeded') {
        const result = finished.result as { checkedOut?: unknown; unresolved?: unknown } | null;
        if (action === 'fetch') {
          toast('Git LFS 对象获取完成。', 'success');
        } else {
          const checkedOut = typeof result?.checkedOut === 'number' ? result.checkedOut : 0;
          const unresolved = typeof result?.unresolved === 'number' ? result.unresolved : 0;
          toast('Git LFS 拉取完成，已检出 ' + checkedOut + ' 个文件' + (unresolved > 0 ? '，仍有 ' + unresolved + ' 个缺失对象未能获取。' : '。'), unresolved > 0 ? 'info' : 'success');
        }
      } else if (finished.status === 'cancelled') {
        toast('已取消 Git LFS ' + (action === 'fetch' ? '获取' : '拉取') + '。', 'info');
      } else {
        toast(taskFailureMessage(finished), 'error');
      }
    } catch (caught) {
      if (mountedRef.current && repoPathRef.current === currentPath) {
        toast(caught instanceof Error ? caught.message : 'Git LFS 操作失败', 'error');
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) {
        setActionBusy(null);
        setTask(null);
        setTick((value) => value + 1);
      }
    }
  }

  const available = Boolean(data?.available);
  const missingCount = data?.summary.missing ?? 0;
  const fileCount = data?.summary.files ?? 0;
  const fetchCap = capabilityOf(repo, 'fetch');
  const warning = data?.warnings?.find((item) => item.code === 'LFS_CUSTOM_TRANSFER_CONFIGURED') || null;
  const baseGate = combined(
    fetchCap,
    when(available, data?.message || '未检测到 Git LFS。'),
    when(!warning, warning ? warning.message : '当前仓库的自定义 LFS 传输代理已被禁用。'),
    when(!actionBusy, 'Git LFS 任务进行中，请等待完成或取消。'),
  );
  const fetchBlockedReason = !baseGate.enabled
    ? (baseGate.reason || '当前状态下不可用。')
    : (missingCount === 0 ? '当前检出的 LFS 对象都已存在，无需获取。' : null);
  const pullBlockedReason = !baseGate.enabled
    ? (baseGate.reason || '当前状态下不可用。')
    : (!when(!repo.operation, '当前有未完成的操作，请先继续或中止它。').enabled
      ? '当前有未完成的操作，请先继续或中止它。'
      : (fileCount === 0 ? '当前检出中没有 LFS 文件。' : null));

  function requestPull() {
    const remoteLabel = remote || '当前分支上游（自动）';
    confirm({
      title: '拉取并检出 LFS 文件？',
      description: '将从 ' + remoteLabel + ' 获取缺失的 Git LFS 对象，并把工作区中仍为 LFS 指针的已跟踪文件替换为实际内容。',
      details: (
        <ul className="lfs-confirm-list">
          <li>只替换内容仍为 LFS 指针的文件；本地修改过的文件会跳过，不会被覆盖。</li>
          <li>不会上传对象、迁移文件或修改跟踪规则，也不会自动安装 git-lfs。</li>
        </ul>
      ),
      confirmLabel: '拉取并检出',
      action: async () => { void startTask('pull'); },
    });
  }

  const percent = progressPercent(task?.progress);
  return (
    <div className="page lfs-page">
      <PageHeader
        eyebrow="GIT LFS / 大文件存储"
        title="Git LFS"
        description="查看当前仓库的 LFS 跟踪规则、已跟踪文件与缺失对象；只执行安全的状态查看和对象获取。"
        actions={<button type="button" className="btn btn--ghost btn--small" onClick={() => setTick((value) => value + 1)} disabled={loading}><RefreshCw size={15} className={loading ? 'spin' : ''} aria-hidden="true" />刷新</button>}
      />
      {loading && !data ? (
        <div className="lfs-skeleton" aria-busy="true" aria-label="正在读取 Git LFS 状态">
          <span className="skeleton lfs-skeleton__summary" />
          <span className="skeleton lfs-skeleton__panel" />
          <span className="skeleton lfs-skeleton__panel" />
        </div>
      ) : error ? (
        <div className="state-block state-block--error" role="alert">
          <CircleAlert size={26} aria-hidden="true" />
          <strong>无法读取 Git LFS 状态</strong>
          <span>{error}</span>
          <button type="button" className="btn btn--secondary btn--small" onClick={() => setTick((value) => value + 1)}>重新加载</button>
        </div>
      ) : data && !data.available ? (
        <div className="state-block lfs-missing" role="status">
          <span className="state-block__icon"><Package size={28} aria-hidden="true" /></span>
          <strong>尚未检测到 Git LFS</strong>
          <span>{data.message || '请先在本机安装 git-lfs 并确保它在 PATH 中，然后重新检测。'}</span>
          <div className="lfs-missing__hint">
            <strong>需要你在 Gitrail 之外手动安装</strong>
            <span>Windows 可使用 <code>winget install GitHub.GitLFS</code>；macOS 可使用 <code>brew install git-lfs</code>；Linux 请使用系统包管理器。安装后重新打开终端并点击“重新检测”；Gitrail 不会自动下载或安装依赖。</span>
          </div>
          <button type="button" className="btn btn--secondary btn--small" onClick={() => setTick((value) => value + 1)}><RefreshCw size={15} aria-hidden="true" />重新检测</button>
        </div>
      ) : data ? (
        <>
          {warning ? (
            <div className="lfs-warning" role="alert">
              <CircleAlert size={18} aria-hidden="true" />
              <div><strong>已禁用 LFS 获取与拉取</strong><span>{warning.message}</span></div>
            </div>
          ) : null}
          <section className="paper-panel lfs-overview" aria-labelledby="lfs-overview-title">
            <div className="lfs-overview__copy">
              <span className={cn('lfs-overview__mark', missingCount > 0 && 'is-warning')}>{missingCount > 0 ? <CircleAlert size={24} aria-hidden="true" /> : <ShieldCheck size={24} aria-hidden="true" />}</span>
              <div>
                <span className="section-label">STATUS / 当前检出</span>
                <h2 id="lfs-overview-title">{missingCount > 0 ? '缺少 ' + missingCount + ' 个 LFS 对象' : '所有 LFS 对象都已在本地'}</h2>
                <p>{missingCount > 0 ? '获取缺失对象只把对象下载到本机 LFS 缓存，不会修改工作区文件。' : '本地缓存已包含当前检出引用所需的全部 LFS 对象；仍可在需要时重新拉取并检出指针文件。'}</p>
              </div>
            </div>
            <dl className="lfs-stats">
              <div><dt>git-lfs</dt><dd>{data.version || '已安装'}</dd></div>
              <div><dt>跟踪规则</dt><dd>{data.summary.patterns}</dd></div>
              <div><dt>LFS 文件</dt><dd>{data.summary.files}</dd></div>
              <div className={cn(missingCount > 0 && 'is-warning')}><dt>缺失对象</dt><dd>{missingCount}</dd></div>
            </dl>
          </section>
          <section className="paper-panel lfs-actions" aria-labelledby="lfs-actions-title">
            <header className="panel-head">
              <div><span className="section-label">FETCH / PULL</span><h2 id="lfs-actions-title">获取 LFS 对象</h2></div>
              <span className="panel-head__hint">远程获取 · 不上传、不迁移、不修改跟踪规则</span>
            </header>
            <div className="lfs-actions__row">
              <div className="field lfs-remote">
                <label htmlFor="lfs-remote">远程仓库</label>
                <select id="lfs-remote" value={remote} onChange={(event) => setRemote(event.target.value)} disabled={Boolean(actionBusy) || !available}>
                  <option value="">当前分支上游（自动）</option>
                  {data.remotes.map((name) => <option key={name} value={name}>{name}</option>)}
                </select>
              </div>
              <div className="lfs-actions__buttons">
                <button type="button" className="btn btn--primary btn--small" onClick={() => { void startTask('fetch'); }} disabled={Boolean(fetchBlockedReason)} title={fetchBlockedReason || '仅下载当前检出的缺失 LFS 对象，不修改工作区'}><Download size={15} aria-hidden="true" />{actionBusy === 'fetch' ? '正在获取…' : '获取缺失对象'}</button>
                <button type="button" className="btn btn--secondary btn--small" onClick={requestPull} disabled={Boolean(pullBlockedReason)} title={pullBlockedReason || '获取对象并把未修改的 LFS 指针文件检出为实际内容'}><FolderDown size={15} aria-hidden="true" />{actionBusy === 'pull' ? '正在拉取…' : '拉取并检出'}</button>
              </div>
            </div>
            <p className="lfs-actions__note"><Info size={14} aria-hidden="true" /><span>“获取缺失对象”只下载到本机缓存；“拉取并检出”会在下载后只替换工作区中未修改的 LFS 指针文件，本地已修改的文件会被跳过。</span></p>
            {actionBusy && task ? (
              <div className="lfs-task" role="status" aria-live="polite">
                <div className="lfs-task__head">
                  <LoaderCircle size={16} className="spin" aria-hidden="true" />
                  <div className="lfs-task__copy">
                    <strong>{task.label || (actionBusy === 'fetch' ? '获取 Git LFS 对象' : '拉取并检出 Git LFS 文件')}</strong>
                    <span>{task.cancelRequested ? '正在取消并清理进程…' : (task.progress || '正在准备…')}</span>
                  </div>
                  <button type="button" className="btn btn--secondary btn--small lfs-task__cancel" onClick={() => { void cancelTask(); }} disabled={task.cancelRequested}><X size={14} aria-hidden="true" />{task.cancelRequested ? '正在取消…' : '取消任务'}</button>
                </div>
                <div className={cn('lfs-progress', percent === null && 'is-indeterminate')} role="progressbar" aria-label="Git LFS 任务进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent ?? undefined} aria-valuetext={task.progress || '正在准备'}>
                  <span style={{ width: percent === null ? '38%' : percent + '%' }} />
                </div>
              </div>
            ) : null}
          </section>
          <div className="lfs-panels">
            <section className="paper-panel lfs-panel" aria-labelledby="lfs-missing-title">
              <header className="panel-head">
                <div><span className="section-label">MISSING OBJECTS</span><h2 id="lfs-missing-title">缺失对象 <span>{missingCount}</span></h2></div>
                <span className="panel-head__hint">当前检出引用所需、本地缓存中尚不存在的对象</span>
              </header>
              {data.missing.length === 0 ? (
                <div className="lfs-empty"><CircleCheck size={22} aria-hidden="true" /><div><strong>没有缺失的 LFS 对象</strong><span>当前检出的 LFS 文件对象都已经在本地缓存中。</span></div></div>
              ) : (
                <>
                  <ul className="lfs-list" aria-label="缺失的 LFS 对象">{data.missing.map((file) => <LfsFileRow key={file.oid + ':' + file.path} file={file} missing />)}</ul>
                  {data.missingTruncated ? <p className="lfs-truncated">仅显示前 {data.limit} 个缺失对象，共 {missingCount} 个。完整列表请使用命令行查看。</p> : null}
                </>
              )}
            </section>
            <section className="paper-panel lfs-panel" aria-labelledby="lfs-patterns-title">
              <header className="panel-head">
                <div><span className="section-label">TRACKING PATTERNS</span><h2 id="lfs-patterns-title">跟踪规则 <span>{data.summary.patterns}</span></h2></div>
                <span className="panel-head__hint">来自 .gitattributes 等属性源</span>
              </header>
              {data.patterns.length === 0 ? (
                <div className="lfs-empty"><Info size={22} aria-hidden="true" /><div><strong>还没有 LFS 跟踪规则</strong><span>此仓库没有声明 LFS 跟踪模式；Gitrail 不会自动执行 git lfs track 或 migrate。</span></div></div>
              ) : (
                <>
                  <ul className="lfs-list lfs-list--patterns" aria-label="Git LFS 跟踪规则">{data.patterns.map((item) => (
                    <li className="lfs-pattern" key={item.pattern + ':' + item.source}>
                      <code>{item.pattern}</code>
                      <span className="lfs-pattern__source">{item.source}</span>
                      {item.lockable ? <span className="lfs-pill">可锁定</span> : null}
                    </li>
                  ))}</ul>
                  {data.patternsTruncated ? <p className="lfs-truncated">仅显示前 {data.patterns.length} 条规则，共 {data.summary.patterns} 条。</p> : null}
                </>
              )}
            </section>
          </div>
          <section className="paper-panel lfs-panel" aria-labelledby="lfs-files-title">
            <header className="panel-head">
              <div><span className="section-label">TRACKED FILES</span><h2 id="lfs-files-title">LFS 文件 <span>{data.summary.files}</span></h2></div>
              <span className="panel-head__hint">当前检出引用中的已跟踪文件，缺失项排在最前</span>
            </header>
            {data.files.length === 0 ? (
              <div className="lfs-empty"><Package size={22} aria-hidden="true" /><div><strong>当前检出中没有 LFS 文件</strong><span>添加并提交受 LFS 跟踪的文件后，它们会出现在这里。</span></div></div>
            ) : (
              <>
                <ul className="lfs-list" aria-label="Git LFS 跟踪文件">{data.files.map((file) => <LfsFileRow key={file.oid + ':' + file.path} file={file} missing={!file.downloaded} />)}</ul>
                {data.truncated ? <p className="lfs-truncated">仅显示前 {data.limit} 个文件，共 {fileCount} 个。完整列表请使用命令行查看。</p> : null}
              </>
            )}
          </section>
          <p className="lfs-footnote"><ShieldCheck size={14} aria-hidden="true" /><span>Gitrail 只通过参数数组调用 Git / git-lfs；不会自动下载安装 git-lfs，不会上传对象、托管凭据或自动迁移文件，也会拒绝仓库本地配置的自定义 LFS 传输代理。</span></p>
        </>
      ) : null}
    </div>
  );
}
