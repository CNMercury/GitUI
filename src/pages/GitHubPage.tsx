import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import {
  ArrowDown, ArrowRight, ArrowUp, CircleAlert, CircleDot, Clock3, CloudUpload, ExternalLink, Eye, GitBranch, GitFork,
  GitPullRequest, Github, Globe2, KeyRound, LoaderCircle, Lock, LogOut, MessageSquare, PackageOpen, Plus, RefreshCw,
  Rocket, ShieldCheck, Star, Tag,
} from 'lucide-react';
import { gitApi } from '../api';
import { useApp } from '../context/AppContext';
import type {
  BranchesResponse, GitHubAuthState, GitHubIssue, GitHubOverview, GitHubPublishResponse, GitHubPullRequest,
  GitHubRelease, GitHubRemote, GitHubRepository, PageId, RepoInfo,
} from '../types';
import { absoluteTime, cn, relativeTime, timeOnly } from '../lib/format';
import { Avatar } from '../components/Avatar';
import { ModalShell } from '../components/Modal';
import { PageHeader } from '../components/PageHeader';

function formatCount(value: number): string {
  if (value >= 1000000) return (value / 1000000).toFixed(1).replace(/\.0$/, '') + 'm';
  if (value >= 1000) return (value / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
  return String(value);
}

function sourceLabel(source: GitHubAuthState['source']): string | null {
  if (source === 'session') return '本次会话';
  if (source === 'environment') return '环境变量';
  if (source === 'gh') return 'GitHub CLI';
  return null;
}

function authDescription(auth: GitHubAuthState): string {
  if (auth.authenticated) {
    if (auth.source === 'session') return '使用本次会话中的个人访问令牌。令牌只保存在内存里，关闭 Gitrail 后会自动清除。';
    if (auth.source === 'environment') return '凭据来自环境变量 GITHUB_TOKEN 或 GH_TOKEN，不保存在 Gitrail 的配置中。';
    return '已复用 GitHub CLI 的登录状态，无需在 Gitrail 中重复填写令牌。';
  }
  if (auth.invalid) return '检测到的 GitHub 凭据无效或已过期。当前以匿名方式读取公开仓库；私有仓库、创建 Pull Request 和发布新仓库需要重新连接。';
  return '当前为匿名访问。公开仓库可以直接浏览；私有仓库、创建 Pull Request、发布新仓库和更高的 API 配额需要连接 GitHub。推送仍可使用本机 Git 凭据。';
}

function ExternalAnchor({ href, children, className }: { href: string; children: ReactNode; className?: string }) {
  return <a className={className} href={href} target="_blank" rel="noopener noreferrer">{children}</a>;
}

function GitHubAccountCard({
  data, disconnecting, onConnect, onDisconnect,
}: {
  data: GitHubOverview; disconnecting: boolean; onConnect: () => void; onDisconnect: () => void;
}) {
  const { auth } = data;
  const source = sourceLabel(auth.source);
  const sessionSource = auth.source === 'session';
  const profileName = auth.authenticated && auth.name && auth.name !== auth.login ? auth.name : null;
  return (
    <section className={cn('paper-panel github-account', auth.invalid && 'is-invalid', !auth.authenticated && 'is-anonymous')} aria-label="GitHub 账号连接">
      <div className="github-account__main">
        {auth.authenticated ? <Avatar name={auth.login || auth.name || 'GitHub'} size={42} /> : <span className="github-account__icon"><Github size={24} aria-hidden="true" /></span>}
        <div className="github-account__copy">
          <div className="github-account__heading">
            <span className="section-label">GITHUB CONNECTION</span>
            {source ? <span className={cn('github-source', auth.invalid && 'github-source--invalid')}>{source}{auth.invalid ? ' · 已失效' : ''}</span> : null}
          </div>
          {auth.authenticated ? (
            <div className="github-account__name"><strong>@{auth.login}</strong>{profileName ? <span>{profileName}</span> : null}</div>
          ) : (
            <div className="github-account__name"><strong>{auth.invalid ? 'GitHub 凭据已失效' : '未连接 GitHub 账号'}</strong></div>
          )}
          <small>{authDescription(auth)}</small>
        </div>
      </div>
      <div className="github-account__actions">
        {sessionSource ? (
          <button type="button" className="btn btn--ghost btn--small" onClick={onDisconnect} disabled={disconnecting}>
            {disconnecting ? <LoaderCircle size={14} className="spin" /> : <LogOut size={14} />}{disconnecting ? '正在清除…' : (auth.invalid ? '清除凭据' : '断开连接')}
          </button>
        ) : null}
        {auth.authenticated ? (
          <button type="button" className="btn btn--secondary btn--small" onClick={onConnect}><KeyRound size={14} />{sessionSource ? '切换账号' : '使用会话令牌'}</button>
        ) : (
          <button type="button" className={cn('btn', 'btn--small', 'btn--primary')} onClick={onConnect}><Github size={14} />{auth.invalid ? '重新连接' : '连接 GitHub'}</button>
        )}
      </div>
    </section>
  );
}

function RepositoryCard({ repository }: { repository: GitHubRepository }) {
  const updated = repository.pushedAt || repository.updatedAt;
  return (
    <article className="paper-panel github-repo-card">
      <div className="github-repo__main">
        <span className="github-repo__mark"><Github size={29} aria-hidden="true" /></span>
        <div className="github-repo__copy">
          <div className="github-repo__eyebrow">
            <span className="section-label">GITHUB REPOSITORY</span>
            <span className="github-pill">{repository.private ? <Lock size={11} /> : <Globe2 size={11} />}{repository.private ? '私有' : '公开'}</span>
            {repository.fork ? <span className="github-pill">Fork</span> : null}
            {repository.archived ? <span className="github-pill github-pill--warning">已归档</span> : null}
          </div>
          <h2 className="github-repo__title"><ExternalAnchor href={repository.htmlUrl}>{repository.fullName}<ExternalLink size={15} aria-hidden="true" /></ExternalAnchor></h2>
          <p className={cn('github-repo__description', !repository.description && 'is-empty')}>{repository.description || '这个仓库还没有填写简介。'}</p>
          <div className="github-repo__meta">
            <span><GitBranch size={14} aria-hidden="true" />默认分支 <code>{repository.defaultBranch}</code></span>
            {repository.language ? <span><CircleDot size={14} aria-hidden="true" />{repository.language}</span> : null}
            <span><Clock3 size={14} aria-hidden="true" />最近推送 <time dateTime={updated || undefined} title={absoluteTime(updated)}>{relativeTime(updated)}</time></span>
          </div>
        </div>
      </div>
      <div className="github-repo__side">
        <dl className="github-repo__stats" aria-label="GitHub 仓库统计">
          <div><dt><Star size={13} aria-hidden="true" />星标</dt><dd title={repository.stars.toLocaleString('zh-CN')}>{formatCount(repository.stars)}</dd></div>
          <div><dt><GitFork size={13} aria-hidden="true" />复刻</dt><dd title={repository.forks.toLocaleString('zh-CN')}>{formatCount(repository.forks)}</dd></div>
          <div><dt><Eye size={13} aria-hidden="true" />关注</dt><dd title={repository.watchers.toLocaleString('zh-CN')}>{formatCount(repository.watchers)}</dd></div>
          <div><dt><CircleDot size={13} aria-hidden="true" />开放议题</dt><dd title={repository.openIssuesCount.toLocaleString('zh-CN')}>{formatCount(repository.openIssuesCount)}</dd></div>
        </dl>
        <ExternalAnchor className="btn btn--secondary btn--small github-repo__open" href={repository.htmlUrl}><ExternalLink size={14} />在 GitHub 查看</ExternalAnchor>
      </div>
    </article>
  );
}

function BranchPair({ head, base }: { head: string; base: string }) {
  return <span className="github-branch-pair"><code>{head}</code><ArrowRight size={11} aria-hidden="true" /><code>{base}</code></span>;
}

function PullRequestList({ pullRequests, repository }: { pullRequests: GitHubPullRequest[]; repository: GitHubRepository }) {
  return (
    <section className="paper-panel github-list-card" aria-labelledby="github-pulls-heading">
      <header className="panel-head github-list-head">
        <div><span className="section-label">PULL REQUESTS</span><h2 id="github-pulls-heading">拉取请求 <span className="github-count">{pullRequests.length}</span></h2></div>
        <span className="github-list-head__hint">开放中</span>
      </header>
      {pullRequests.length === 0 ? (
        <div className="github-list-empty">
          <span className="github-list-empty__icon"><GitPullRequest size={21} aria-hidden="true" /></span>
          <strong>目前没有开放的 Pull Request</strong>
          <span>从功能分支提交更改并推送后，就可以发起合并请求。</span>
          <ExternalAnchor className="text-link" href={repository.htmlUrl + '/pulls'}><ExternalLink size={13} />在 GitHub 查看全部</ExternalAnchor>
        </div>
      ) : (
        <div className="github-rows">
          {pullRequests.map((pr) => (
            <article className="github-row github-row--pr" key={pr.number}>
              <span className="github-row__icon"><GitPullRequest size={17} aria-hidden="true" /></span>
              <div className="github-row__copy">
                <div className="github-row__title-line">
                  <ExternalAnchor className="github-row__title" href={pr.htmlUrl}>{pr.title}</ExternalAnchor>
                  {pr.draft ? <span className="github-pill github-pill--draft">草稿</span> : null}
                </div>
                <div className="github-row__meta">
                  <code>#{pr.number}</code>
                  <span>{pr.author}</span>
                  <BranchPair head={pr.headBranch} base={pr.baseBranch} />
                  <span className="github-row__comments"><MessageSquare size={11} aria-hidden="true" />{pr.comments}</span>
                </div>
              </div>
              <time className="github-row__time" dateTime={pr.updatedAt || undefined} title={'更新于 ' + absoluteTime(pr.updatedAt)}>{relativeTime(pr.updatedAt)}</time>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

function IssueList({ issues, repository }: { issues: GitHubIssue[]; repository: GitHubRepository }) {
  return (
    <section className="paper-panel github-list-card" aria-labelledby="github-issues-heading">
      <header className="panel-head github-list-head">
        <div><span className="section-label">ISSUES</span><h2 id="github-issues-heading">议题 <span className="github-count">{issues.length}</span></h2></div>
        <span className="github-list-head__hint">开放中</span>
      </header>
      {issues.length === 0 ? (
        <div className="github-list-empty">
          <span className="github-list-empty__icon"><CircleDot size={21} aria-hidden="true" /></span>
          <strong>目前没有开放的 Issue</strong>
          <span>这里会显示仓库里等待处理的议题与讨论。</span>
          <ExternalAnchor className="text-link" href={repository.htmlUrl + '/issues'}><ExternalLink size={13} />在 GitHub 查看全部</ExternalAnchor>
        </div>
      ) : (
        <div className="github-rows">
          {issues.map((issue) => (
            <article className="github-row github-row--issue" key={issue.number}>
              <span className="github-row__icon"><CircleDot size={17} aria-hidden="true" /></span>
              <div className="github-row__copy">
                <div className="github-row__title-line"><ExternalAnchor className="github-row__title" href={issue.htmlUrl}>{issue.title}</ExternalAnchor></div>
                <div className="github-row__meta">
                  <code>#{issue.number}</code>
                  <span>{issue.author}</span>
                  {issue.labels.slice(0, 2).map((label, index) => <span className="github-label" key={label + '-' + index}>{label}</span>)}
                  <span className="github-row__comments"><MessageSquare size={11} aria-hidden="true" />{issue.comments}</span>
                </div>
              </div>
              <time className="github-row__time" dateTime={issue.updatedAt || undefined} title={'更新于 ' + absoluteTime(issue.updatedAt)}>{relativeTime(issue.updatedAt)}</time>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

function GitHubSkeleton() {
  return (
    <div className="github-skeleton" role="status" aria-label="正在读取 GitHub 数据">
      <span className="skeleton github-skeleton__account" />
      <span className="skeleton github-skeleton__hero" />
      <div className="github-grid"><span className="skeleton github-skeleton__list" /><span className="skeleton github-skeleton__list" /></div>
    </div>
  );
}

function GitHubMediaError({ message, code, onRetry }: { message: string; code?: string | null; onRetry: () => void }) {
  return (
    <div className="state-block state-block--error github-error" role="alert">
      <CircleAlert size={27} aria-hidden="true" />
      <strong>无法读取 GitHub 仓库</strong>
      <span>{message}</span>
      {code ? <small>错误代码：{code}</small> : null}
      <button type="button" className="btn btn--secondary btn--small" onClick={onRetry}><RefreshCw size={14} />重试</button>
    </div>
  );
}

function GitHubReleaseList({ releases, repository }: { releases: GitHubRelease[]; repository: GitHubRepository }) {
  const releasesUrl = repository.htmlUrl + '/releases';
  return (
    <section className="paper-panel github-list-card github-releases-card" aria-labelledby="github-releases-heading">
      <header className="panel-head github-list-head github-releases-head">
        <div>
          <span className="section-label">RELEASES</span>
          <h2 id="github-releases-heading">版本发布 <span className="github-count">{releases.length}</span></h2>
        </div>
        <ExternalAnchor className="text-link github-releases-head__link" href={releasesUrl}><ExternalLink size={13} aria-hidden="true" />在 GitHub 查看全部</ExternalAnchor>
      </header>
      {releases.length === 0 ? (
        <div className="github-list-empty">
          <span className="github-list-empty__icon"><Tag size={21} aria-hidden="true" /></span>
          <strong>还没有 GitHub 版本发布</strong>
          <span>在 GitHub 上创建 Release 后，版本号、附件和发布时间会显示在这里。</span>
          <ExternalAnchor className="text-link" href={releasesUrl + '/new'}><ExternalLink size={13} aria-hidden="true" />在 GitHub 创建版本</ExternalAnchor>
        </div>
      ) : (
        <div className="github-rows">
          {releases.map((release) => {
            const date = release.publishedAt || release.createdAt;
            const dateLabel = date ? (release.publishedAt ? '发布于 ' : '创建于 ') + absoluteTime(date) : undefined;
            return (
              <article className="github-row github-row--release" key={release.id}>
                <span className="github-row__icon"><Tag size={17} aria-hidden="true" /></span>
                <div className="github-row__copy">
                  <div className="github-row__title-line">
                    <ExternalAnchor className="github-row__title" href={release.htmlUrl}>{release.name || release.tagName}</ExternalAnchor>
                    {release.draft ? <span className="github-pill github-pill--draft">草稿</span> : null}
                    {release.prerelease ? <span className="github-pill github-pill--prerelease">预发布</span> : null}
                  </div>
                  <div className="github-row__meta">
                    <code className="github-release__tag"><Tag size={10} aria-hidden="true" />{release.tagName}</code>
                    <span>{release.author}</span>
                    {release.assetsCount > 0 ? <span><PackageOpen size={11} aria-hidden="true" />{release.assetsCount} 个附件</span> : null}
                  </div>
                </div>
                <time className="github-row__time" dateTime={date || undefined} title={dateLabel}>{date ? relativeTime(date) : '—'}</time>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}

function BranchPushPanel({
  repo, remote, authenticated, pushing, error, onPush, onNavigate,
}: {
  repo: RepoInfo; remote: GitHubRemote; authenticated: boolean; pushing: boolean; error: string | null;
  onPush: () => void; onNavigate: (page: PageId) => void;
}) {
  const branch = repo.branch;
  const target = branch ? remote.remoteName + '/' + branch : remote.remoteName + '/…';
  const sameUpstream = Boolean(branch && repo.upstream === target);
  const trackingTarget = sameUpstream && !repo.upstreamGone;
  const behind = trackingTarget ? repo.behind : 0;
  const ahead = trackingTarget ? repo.ahead : 0;
  const upToDate = trackingTarget && ahead === 0 && behind === 0;
  let label = '推送当前分支';
  let detail: string;
  let nav: { page: PageId; label: string } | null = null;
  if (!branch) {
    label = '先切换到分支';
    detail = '当前处于分离 HEAD 状态。请先切换到一个本地分支，再推送。';
    nav = { page: 'branches', label: '前往分支' };
  } else if (repo.empty) {
    label = '先提交第一个版本';
    detail = '这个仓库还没有提交。提交第一个版本后，才能推送到 GitHub。';
    nav = { page: 'changes', label: '前往变更' };
  } else if (behind > 0) {
    label = '先拉取再推送';
    detail = '本地分支落后 ' + target + ' ' + repo.behind + ' 个提交。请先获取并拉取远程更新，再推送。';
    nav = { page: 'remotes', label: '前往远程仓库' };
  } else if (upToDate) {
    label = '已是最新';
    detail = '当前分支与 ' + target + ' 保持同步。新的本地提交会出现在这里。';
  } else if (sameUpstream && repo.upstreamGone) {
    detail = '上游分支 ' + target + ' 已不存在。推送会在 GitHub 上重新创建它并恢复跟踪。';
  } else if (trackingTarget) {
    detail = '领先 ' + target + ' ' + repo.ahead + ' 个提交，准备推送。';
  } else if (repo.upstream && repo.upstream !== target) {
    detail = '当前上游是 ' + repo.upstream + '。推送后会改为跟踪 ' + target + '。';
  } else {
    detail = '尚未设置 GitHub 上游。推送后会把 ' + target + ' 设为上游。';
  }
  const disabled = pushing || !branch || repo.empty || behind > 0 || upToDate;
  const uncommitted = repo.counts.changed;
  return (
    <section className="paper-panel github-branch" aria-labelledby="github-branch-heading" aria-busy={pushing || undefined}>
      <div className="github-branch__main">
        <span className="github-branch__icon"><CloudUpload size={21} aria-hidden="true" /></span>
        <div className="github-branch__copy">
          <span className="section-label">PUSH TO GITHUB</span>
          <h2 id="github-branch-heading" className="github-branch__title">推送当前分支</h2>
          <div className="github-branch__route">
            <code>{branch || 'HEAD'}</code><ArrowRight size={12} aria-hidden="true" /><code>{target}</code>
          </div>
          <p className="github-branch__hint" aria-live="polite">{detail}</p>
          <p className="github-branch__note">
            {uncommitted > 0 ? '另有 ' + uncommitted + ' 个未提交的文件变更，只保留在本地。' : '只推送已提交的版本。'}
            {authenticated ? ' 会优先使用当前 GitHub 账号的访问权限。' : ' 会使用本机 Git 凭据。'}
          </p>
        </div>
      </div>
      <div className="github-branch__side">
        <div className="github-branch__pills">
          {trackingTarget && ahead > 0 ? <span className="tracking-pill tracking-pill--ahead"><ArrowUp size={11} aria-hidden="true" />领先 {ahead}</span> : null}
          {trackingTarget && behind > 0 ? <span className="tracking-pill tracking-pill--behind"><ArrowDown size={11} aria-hidden="true" />落后 {behind}</span> : null}
          {trackingTarget && ahead === 0 && behind === 0 ? <span className="tracking-pill tracking-pill--ok">已同步</span> : null}
          {sameUpstream && repo.upstreamGone ? <span className="github-pill github-pill--warning">上游已消失</span> : null}
        </div>
        <button type="button" className="btn btn--primary btn--small github-branch__push" onClick={onPush} disabled={disabled}>
          {pushing ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <CloudUpload size={14} aria-hidden="true" />}
          {pushing ? '正在推送…' : label}
        </button>
        {nav ? <button type="button" className="text-link github-branch__link" onClick={() => onNavigate(nav.page)}>{nav.label}</button> : null}
      </div>
      {error ? <div className="github-branch__error" role="alert"><CircleAlert size={17} aria-hidden="true" /><span>{error}</span></div> : null}
    </section>
  );
}

function sanitizeRepositoryName(input: string): string {
  const cleaned = input.trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 100);
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : 'my-repository';
}


function GitHubAuthModal({ onClose, onConnected }: { onClose: () => void; onConnected: (auth: GitHubAuthState) => void }) {
  const { toast } = useApp();
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!token.trim()) { setError('请输入 GitHub 个人访问令牌。'); return; }
    setBusy(true); setError(null);
    try {
      const result = await gitApi.connectGitHub(token.trim());
      setToken('');
      toast(result.auth.login ? '已连接 GitHub：@' + result.auth.login : '已连接 GitHub', 'success');
      onConnected(result.auth);
    } catch (caught) { setError(caught instanceof Error ? caught.message : '连接 GitHub 失败，请稍后重试。'); }
    finally { setBusy(false); }
  }
  return (
    <ModalShell
      title="连接 GitHub"
      description="连接后可以读取私有仓库、查看协作动态、创建 Pull Request，并使用当前账号推送分支或发布新仓库。"
      icon={<Github size={19} aria-hidden="true" />}
      onClose={() => { if (!busy) onClose(); }}
      size="md"
    >
      <form className="modal-form github-auth-form" onSubmit={(event) => { void submit(event); }}>
        <div className="github-auth-cli">
          <span className="github-auth-cli__icon"><ShieldCheck size={19} aria-hidden="true" /></span>
          <div><strong>已经用 GitHub CLI 登录？</strong><span>在终端运行 <code>gh auth login</code>，回到本页点击“刷新”即可自动复用登录状态。</span></div>
        </div>
        <div className="github-auth-divider"><span>或者使用个人访问令牌</span></div>
        <div className="field">
          <label htmlFor="github-token">个人访问令牌 <span>不会写入磁盘</span></label>
          <input id="github-token" type="password" autoFocus value={token} onChange={(event) => { setToken(event.target.value); setError(null); }} placeholder="github_pat_… 或 ghp_…" autoComplete="off" spellCheck={false} disabled={busy} />
          <small>令牌只保存在本次 Gitrail 进程的内存中；关闭服务后自动清除，也不会写入仓库或最近项目。</small>
        </div>
        <details className="github-auth-permissions">
          <summary>需要给令牌哪些权限？</summary>
          <ul>
            <li><strong>Fine-grained token：</strong>读取已有仓库需要 <code>Contents: Read</code>，创建 Pull Request 需要 <code>Pull requests: Read and write</code>，推送分支需要 <code>Contents: Read and write</code>；创建新仓库还需要 <code>Administration</code> 或 <code>Repository creation</code> 的写入权限。</li>
            <li><strong>Classic token：</strong>勾选 <code>repo</code>；仅公开仓库可使用 <code>public_repo</code>，推送和创建 Pull Request 仍需要写入权限。</li>
          </ul>
          <ExternalAnchor className="text-link" href="https://github.com/settings/personal-access-tokens/new">打开 GitHub Token 设置 <ExternalLink size={13} /></ExternalAnchor>
        </details>
        {error ? <div className="form-error" role="alert"><CircleAlert size={17} /><div className="form-error__copy"><strong>{error}</strong></div></div> : null}
        <div className="modal__actions">
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>取消</button>
          <button type="submit" className="btn btn--primary" disabled={busy || !token.trim()}>{busy ? <LoaderCircle size={15} className="spin" /> : <KeyRound size={15} />}{busy ? '正在验证…' : '连接 GitHub'}</button>
        </div>
      </form>
    </ModalShell>
  );
}

function PublishRepositoryModal({
  repoPath, initialName, login, branch, onClose, onPublished, onMaybeRemoteAdded,
}: {
  repoPath: string; initialName: string; login: string | null; branch: string;
  onClose: () => void; onPublished: (result: GitHubPublishResponse) => void; onMaybeRemoteAdded: () => void;
}) {
  const { toast } = useApp();
  const [name, setName] = useState(initialName);
  const [description, setDescription] = useState('');
  const [visibility, setVisibility] = useState<'private' | 'public'>('private');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trimmedName = name.trim();
  const validName = /^[A-Za-z0-9._-]{1,100}$/.test(trimmedName) && trimmedName !== '.' && trimmedName !== '..';
  const accountLabel = login ? '@' + login : '你的 GitHub 账号';
  const fullName = (login ? login + '/' : '') + (trimmedName || '…');
  const canSubmit = validName && !busy;
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!validName) { setError('请先修正仓库名称。'); return; }
    if (!canSubmit) return;
    setBusy(true); setError(null);
    try {
      const result = await gitApi.publishGitHubRepository(repoPath, {
        name: trimmedName,
        description: description.trim(),
        private: visibility === 'private',
      });
      toast('已发布到 GitHub：' + result.repository.fullName, 'success');
      onPublished(result);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '发布到 GitHub 失败，请稍后重试。');
      const code = caught && typeof caught === 'object' && 'code' in caught ? String((caught as { code?: unknown }).code || '') : '';
      if (code === 'GITHUB_PUBLISH_PUSH_FAILED' || code === 'GITHUB_PUBLISH_PARTIAL') onMaybeRemoteAdded();
    } finally { setBusy(false); }
  }
  return (
    <ModalShell
      title="发布到 GitHub"
      description="创建一个新的 GitHub 仓库，并把当前分支推送上去。"
      icon={<Rocket size={19} aria-hidden="true" />}
      onClose={() => { if (!busy) onClose(); }}
      size="lg"
    >
      <form className="modal-form github-publish-form" onSubmit={(event) => { void submit(event); }}>
        <div className="modal-info github-publish-summary">
          <Rocket size={17} aria-hidden="true" />
          <span>将创建 <strong>{fullName}</strong> 并推送当前分支 <code>{branch}</code>，同时把新远程设为上游。首次发布只包含当前分支，未提交的改动仍留在本地。</span>
        </div>
        <div className="field">
          <label htmlFor="github-publish-name">仓库名称 <span>将创建在 {accountLabel} 下</span></label>
          <input id="github-publish-name" value={name} onChange={(event) => { setName(event.target.value); setError(null); }} autoFocus maxLength={100} autoComplete="off" spellCheck={false} disabled={busy} aria-invalid={!validName} aria-describedby="github-publish-name-note" />
          <small id="github-publish-name-note" className={cn('github-publish-name-note', !validName && 'is-invalid')} aria-live="polite">
            {validName ? '仅支持 ASCII 字母、数字、点、下划线和连字符，最多 100 个字符。' : '仓库名称只能包含 ASCII 字母、数字、点、下划线和连字符，且不能是 . 或 ..。'}
          </small>
        </div>
        <fieldset className="github-visibility">
          <legend>可见性</legend>
          <div className="github-visibility__options">
            <label className={cn('github-visibility-option', visibility === 'private' && 'is-selected')}>
              <input type="radio" name="github-visibility" value="private" checked={visibility === 'private'} onChange={() => setVisibility('private')} disabled={busy} />
              <Lock size={16} aria-hidden="true" />
              <span><strong>私有</strong><small>只有你和已授权的协作者可见</small></span>
            </label>
            <label className={cn('github-visibility-option', visibility === 'public' && 'is-selected')}>
              <input type="radio" name="github-visibility" value="public" checked={visibility === 'public'} onChange={() => setVisibility('public')} disabled={busy} />
              <Globe2 size={16} aria-hidden="true" />
              <span><strong>公开</strong><small>所有人都可以查看与克隆</small></span>
            </label>
          </div>
        </fieldset>
        <div className="field">
          <label htmlFor="github-publish-description">仓库简介 <span>可选 · {description.length}/350</span></label>
          <textarea id="github-publish-description" value={description} onChange={(event) => setDescription(event.target.value)} placeholder="用一句话介绍这个项目。" rows={3} maxLength={350} disabled={busy} />
        </div>
        <p className="github-publish-permissions">创建新仓库需要经典令牌的 <code>repo</code> 范围，或细粒度令牌的 <strong>Administration</strong> / <strong>Repository creation</strong>（写入）权限；推送代码还需要 <strong>Contents</strong>（写入）。</p>
        {error ? <div className="form-error" role="alert"><CircleAlert size={17} aria-hidden="true" /><div className="form-error__copy"><strong>{error}</strong></div></div> : null}
        <div className="modal__actions">
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>取消</button>
          <button type="submit" className="btn btn--primary" disabled={!canSubmit}>{busy ? <LoaderCircle size={15} className="spin" aria-hidden="true" /> : <Rocket size={15} aria-hidden="true" />}{busy ? '正在创建并推送…' : '创建并推送'}</button>
        </div>
      </form>
    </ModalShell>
  );
}


function CreatePullRequestModal({
  repoPath, currentBranch, defaultBranch, remoteName, repository, onClose, onCreated,
}: {
  repoPath: string; currentBranch: string | null; defaultBranch: string; remoteName: string;
  repository: GitHubRepository; onClose: () => void; onCreated: (pr: GitHubPullRequest) => void;
}) {
  const { toast } = useApp();
  const [branches, setBranches] = useState<BranchesResponse | null>(null);
  const [branchNote, setBranchNote] = useState<string | null>(null);
  const [head, setHead] = useState('');
  const [base, setBase] = useState('');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [draft, setDraft] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    gitApi.branches(repoPath).then((result) => {
      if (!alive) return;
      setBranches(result);
      const locals = result.local.map((branch) => branch.name);
      const preferred = currentBranch && currentBranch !== defaultBranch && locals.includes(currentBranch)
        ? currentBranch
        : locals.find((name) => name !== defaultBranch) || currentBranch || locals[0] || '';
      setHead((previous) => previous || preferred);
      setBase((previous) => previous || defaultBranch || 'main');
    }).catch((caught) => {
      if (!alive) return;
      setBranchNote(caught instanceof Error ? caught.message : '无法读取本地分支建议');
      setHead((previous) => previous || currentBranch || '');
      setBase((previous) => previous || defaultBranch || 'main');
    });
    return () => { alive = false; };
  }, [repoPath, currentBranch, defaultBranch]);
  const headNames = useMemo(() => {
    const names = (branches?.local || []).map((branch) => branch.name);
    if (currentBranch && !names.includes(currentBranch)) names.unshift(currentBranch);
    return names;
  }, [branches, currentBranch]);
  const baseNames = useMemo(() => {
    const names = [defaultBranch];
    for (const branch of branches?.remote || []) if (branch.remote === remoteName) names.push(branch.branch);
    return Array.from(new Set(names.filter(Boolean)));
  }, [branches, defaultBranch, remoteName]);
  const sameBranch = head.trim() !== '' && base.trim() !== '' && head.trim() === base.trim();
  const canSubmit = !busy && title.trim().length > 0 && head.trim().length > 0 && base.trim().length > 0 && !sameBranch;
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!canSubmit) return;
    setBusy(true); setError(null);
    try {
      const result = await gitApi.createGitHubPullRequest(repoPath, {
        title: title.trim(), body, head: head.trim(), base: base.trim(), draft,
      });
      toast('已创建 Pull Request #' + result.pullRequest.number, 'success');
      onCreated(result.pullRequest);
    } catch (caught) { setError(caught instanceof Error ? caught.message : '创建 Pull Request 失败，请稍后重试。'); }
    finally { setBusy(false); }
  }
  return (
    <ModalShell
      title="新建 Pull Request"
      description={'把源分支的更改请求合入 ' + repository.fullName + ' 的目标分支。'}
      icon={<GitPullRequest size={19} aria-hidden="true" />}
      onClose={() => { if (!busy) onClose(); }}
      size="lg"
    >
      <form className="modal-form github-pr-form" onSubmit={(event) => { void submit(event); }}>
        <div className="github-pr-target">
          <div className="field">
            <label htmlFor="github-pr-head">源分支 <span>需要先推送到 GitHub</span></label>
            <input id="github-pr-head" list="github-pr-head-options" value={head} onChange={(event) => { setHead(event.target.value); setError(null); }} placeholder="feature/export" autoComplete="off" spellCheck={false} disabled={busy} />
            <datalist id="github-pr-head-options">{headNames.map((name) => <option key={name} value={name} />)}</datalist>
          </div>
          <span className="github-pr-target__arrow" aria-hidden="true"><ArrowRight size={18} /></span>
          <div className="field">
            <label htmlFor="github-pr-base">目标分支 <span>合并到这里</span></label>
            <input id="github-pr-base" list="github-pr-base-options" value={base} onChange={(event) => { setBase(event.target.value); setError(null); }} placeholder="main" autoComplete="off" spellCheck={false} disabled={busy} />
            <datalist id="github-pr-base-options">{baseNames.map((name) => <option key={name} value={name} />)}</datalist>
          </div>
        </div>
        {branchNote ? <div className="modal-info github-pr-note" role="status"><CircleAlert size={16} aria-hidden="true" /><span>未能读取本地分支建议（{branchNote}），仍可直接输入分支名称。</span></div> : null}
        {sameBranch ? <div className="github-form-warning" role="alert"><CircleAlert size={16} aria-hidden="true" /><span>源分支与目标分支不能相同。请选择功能分支，或修改其中一个分支名称。</span></div> : null}
        <div className="field">
          <label htmlFor="github-pr-title">标题 <span>{title.length}/256</span></label>
          <input id="github-pr-title" autoFocus value={title} onChange={(event) => { setTitle(event.target.value); setError(null); }} placeholder="概括这次更改" maxLength={256} autoComplete="off" disabled={busy} />
        </div>
        <div className="field">
          <label htmlFor="github-pr-body">描述 <span>可选</span></label>
          <textarea id="github-pr-body" value={body} onChange={(event) => setBody(event.target.value)} placeholder="说明改动内容、测试方式和需要审阅者注意的地方。" rows={5} maxLength={65536} disabled={busy} />
        </div>
        <label className="github-check">
          <input type="checkbox" checked={draft} onChange={(event) => setDraft(event.target.checked)} disabled={busy} />
          <span><strong>创建为草稿</strong><small>草稿 Pull Request 不会被请求审阅；准备好后再在 GitHub 标记为可审阅。</small></span>
        </label>
        {error ? <div className="form-error" role="alert"><CircleAlert size={17} /><div className="form-error__copy"><strong>{error}</strong></div></div> : null}
        <div className="modal__actions">
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>取消</button>
          <button type="submit" className="btn btn--primary" disabled={!canSubmit}>{busy ? <LoaderCircle size={15} className="spin" /> : <GitPullRequest size={15} />}{busy ? '正在创建…' : '创建 Pull Request'}</button>
        </div>
      </form>
    </ModalShell>
  );
}

export function GitHubPage() {
  const { repo, version, navigate, toast, refresh } = useApp();
  const [data, setData] = useState<GitHubOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [authOpen, setAuthOpen] = useState(false);
  const [prOpen, setPrOpen] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [pushing, setPushing] = useState(false);
  const [pushError, setPushError] = useState<string | null>(null);
  const [publishOpen, setPublishOpen] = useState(false);
  useEffect(() => {
    let alive = true;
    setLoading(true); setError(null);
    gitApi.githubOverview(repo.path).then((result) => {
      if (!alive) return;
      setData(result); setLoading(false);
    }).catch((caught) => {
      if (!alive) return;
      setError(caught instanceof Error ? caught.message : '读取 GitHub 数据失败');
      setData(null); setLoading(false);
    });
    return () => { alive = false; };
  }, [repo.path, version, tick]);
  function reload() { setPushError(null); setTick((value) => value + 1); }
  async function disconnect() {
    setDisconnecting(true);
    try {
      const result = await gitApi.disconnectGitHub();
      toast(result.auth.authenticated ? '已清除会话令牌，仍检测到其他 GitHub 登录方式' : '已清除 GitHub 会话凭据', 'success');
      reload();
    } catch (caught) { toast(caught instanceof Error ? caught.message : '断开 GitHub 连接失败', 'error'); }
    finally { setDisconnecting(false); }
  }
  async function handlePush() {
    if (pushing) return;
    setPushing(true); setPushError(null);
    try {
      const result = await gitApi.pushGitHubBranch(repo.path);
      toast('已推送 ' + result.branch + ' 到 ' + result.upstream, 'success');
      await refresh();
    } catch (caught) {
      setPushError(caught instanceof Error ? caught.message : '推送当前分支失败，请稍后重试。');
    } finally { setPushing(false); }
  }
  const authenticated = Boolean(data?.auth.authenticated);
  const canPublish = Boolean(authenticated && repo.branch && !repo.empty);
  const publishBlockedReason = authenticated
    ? (!repo.branch ? '当前处于分离 HEAD 状态，请先切换到一个本地分支，再发布到 GitHub。' : repo.empty ? '当前仓库还没有提交，请先提交第一个版本，再发布到 GitHub。' : null)
    : null;
  const canCreate = Boolean(data?.repository && data.auth.authenticated);
  const dataError = data?.error;
  return (
    <div className="page github-page">
      <PageHeader
        eyebrow="GITHUB / 协作"
        title="GitHub 协作"
        description="查看 GitHub 仓库、版本发布与协作动态，把当前分支或整个新项目发布到 GitHub，并从当前分支发起 Pull Request。"
        actions={<>
          <button type="button" className="btn btn--ghost btn--small" onClick={reload} disabled={loading}><RefreshCw size={15} className={loading ? 'spin' : ''} />刷新</button>
          {canCreate ? <button type="button" className="btn btn--primary btn--small" onClick={() => setPrOpen(true)}><Plus size={15} />新建 Pull Request</button> : null}
        </>}
      />
      {loading && !data ? <GitHubSkeleton /> : error ? (
        <div className="state-block state-block--error" role="alert"><CircleAlert size={27} /><strong>无法读取 GitHub 数据</strong><span>{error}</span><button type="button" className="btn btn--secondary btn--small" onClick={reload}>重新加载</button></div>
      ) : data ? (
        <>
          <GitHubAccountCard data={data} disconnecting={disconnecting} onConnect={() => setAuthOpen(true)} onDisconnect={() => { void disconnect(); }} />
          {!data.remote ? (dataError ? (
            <GitHubMediaError message={dataError.message} code={dataError.code} onRetry={reload} />
          ) : (
            <div className="state-block github-empty">
              <span className="state-block__icon"><Github size={27} aria-hidden="true" /></span>
              <strong>这个仓库还没有关联 GitHub</strong>
              <span>可以直接在 Gitrail 创建一个新的 GitHub 仓库并推送当前分支，也可以手动关联已有的 GitHub 远程。</span>
              <div className="github-empty__actions">
                {authenticated ? (
                  <button type="button" className="btn btn--primary btn--small" onClick={() => setPublishOpen(true)} disabled={!canPublish}><Rocket size={14} aria-hidden="true" />发布到 GitHub</button>
                ) : (
                  <button type="button" className="btn btn--primary btn--small" onClick={() => setAuthOpen(true)}><Github size={14} aria-hidden="true" />连接 GitHub 后发布</button>
                )}
                <button type="button" className="btn btn--secondary btn--small" onClick={() => navigate('remotes')}><GitBranch size={14} />前往远程仓库</button>
                <button type="button" className="btn btn--secondary btn--small" onClick={reload}><RefreshCw size={14} />重新检测</button>
              </div>
              {authenticated && canPublish ? <p className="github-empty__publish-note">发布时会创建新仓库并推送当前分支 <code>{repo.branch}</code>，同时设置上游。</p> : null}
              {publishBlockedReason ? <p className="github-empty__publish-note">{publishBlockedReason}</p> : null}
              <code className="github-empty__command">git remote add origin https://github.com/&lt;owner&gt;/&lt;repo&gt;.git</code>
            </div>
          )) : !data.repository ? (
            <GitHubMediaError message={dataError?.message || '未能读取这个 GitHub 仓库的信息。'} code={dataError?.code} onRetry={reload} />
          ) : (
            <>
              <RepositoryCard repository={data.repository} />
              {data.remote ? (
                <BranchPushPanel
                  repo={repo}
                  remote={data.remote}
                  authenticated={data.auth.authenticated}
                  pushing={pushing}
                  error={pushError}
                  onPush={() => { void handlePush(); }}
                  onNavigate={navigate}
                />
              ) : null}
              {dataError ? <div className="github-inline-error" role="alert"><CircleAlert size={17} aria-hidden="true" /><span>{dataError.message}</span><button type="button" className="text-link" onClick={reload}>重新获取</button></div> : null}
              <GitHubReleaseList releases={data.releases ?? []} repository={data.repository} />
              <div className="github-grid">
                <PullRequestList pullRequests={data.pullRequests} repository={data.repository} />
                <IssueList issues={data.issues} repository={data.repository} />
              </div>
              <footer className="github-footnote">
                <span><ShieldCheck size={14} aria-hidden="true" />数据经 GitHub REST API 实时读取</span>
                <span>推送由本机 Git 执行 · 不强制推送</span>
                {data.rateLimit ? <span>API 配额 {data.rateLimit.remaining}/{data.rateLimit.limit || '—'}</span> : null}
                <span>刷新于 {timeOnly(data.fetchedAt)}</span>
              </footer>
            </>
          )}
          {authOpen ? <GitHubAuthModal onClose={() => setAuthOpen(false)} onConnected={() => { setAuthOpen(false); reload(); }} /> : null}
          {prOpen && data.repository && data.auth.authenticated ? (
            <CreatePullRequestModal
              repoPath={repo.path}
              currentBranch={repo.branch}
              defaultBranch={data.repository.defaultBranch}
              remoteName={data.remote?.remoteName || 'origin'}
              repository={data.repository}
              onClose={() => setPrOpen(false)}
              onCreated={() => { setPrOpen(false); reload(); }}
            />
          ) : null}
        </>
      ) : null}
      {publishOpen && repo.branch ? (
        <PublishRepositoryModal
          repoPath={repo.path}
          initialName={sanitizeRepositoryName(repo.name)}
          login={data?.auth.login ?? null}
          branch={repo.branch}
          onClose={() => setPublishOpen(false)}
          onPublished={() => { setPublishOpen(false); void refresh(); }}
          onMaybeRemoteAdded={() => { void refresh(); }}
        />
      ) : null}
    </div>
  );
}
