import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  ArrowDown, ArrowRight, ArrowUp, CircleAlert, CircleDot, Clock3, CloudUpload, ExternalLink, Eye, GitBranch, GitFork,
  GitPullRequest, Github, Globe2, KeyRound, LoaderCircle, Lock, LogOut, MessageSquare, PackageOpen, Plus, RefreshCw,
  Rocket, ShieldAlert, ShieldCheck, Star, Tag, Check, Copy, FileUp, PackagePlus, X,
} from 'lucide-react';
import { gitApi } from '../api';
import { useApp } from '../context/AppContext';
import type {
  GitHubAuthState, GitHubOAuthInfo, GitHubOAuthStartResponse, GitHubOverview,
  GitHubPublishResponse, GitHubPullRequest, GitHubRelease, GitHubRemote, GitHubRemoteBranch, GitHubRepository, PageId, RepoInfo, Capability,

} from '../types';
import { absoluteTime, cn, formatBytes, relativeTime, timeOnly } from '../lib/format';
import { capabilityOf } from '../lib/capabilities';
import { Avatar } from '../components/Avatar';
import { ModalShell } from '../components/Modal';
import { IssueBoard } from '../components/GitHubIssues';
import { PageHeader } from '../components/PageHeader';
import { PullRequestDetail } from '../components/PullRequestDetail';

function formatCount(value: number): string {
  if (value >= 1000000) return (value / 1000000).toFixed(1).replace(/\.0$/, '') + 'm';
  if (value >= 1000) return (value / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
  return String(value);
}

function sourceLabel(source: GitHubAuthState['source']): string | null {
  if (source === 'session') return '个人访问令牌';
  if (source === 'oauth') return '账号授权';
  if (source === 'environment') return '环境变量';
  if (source === 'gh') return 'GitHub CLI';
  return null;
}

function authDescription(auth: GitHubAuthState): string {
  if (auth.authenticated) {
    if (auth.source === 'session') return '使用保存在本机的个人访问令牌。重启 Gitrail 后仍保持连接；断开连接会删除本机保存的令牌。';
    if (auth.source === 'oauth') return '已通过 GitHub 账号授权（OAuth 设备码）登录。访问令牌保存在本机数据目录，重启 Gitrail 后仍保持连接；断开连接只清除 Gitrail 保存的令牌，不会在 GitHub 上撤销应用授权。';
    if (auth.source === 'environment') return '凭据来自环境变量 GITHUB_TOKEN 或 GH_TOKEN，不保存在 Gitrail 的配置中。';
    return '已复用 GitHub CLI 的登录状态，无需在 Gitrail 中重复填写令牌。';
  }
  if (auth.invalid) return '检测到的 GitHub 凭据无效或已过期。当前以匿名方式读取公开仓库；私有仓库、创建 Pull Request 和发布 Release 产物需要重新连接。';
  return '公开仓库可以直接浏览。访问私有仓库、创建拉取请求或发布版本时需要连接账号。';
}

const OAUTH_SCOPE_DESCRIPTIONS: Record<string, string> = {
  repo: '读写你有权限访问的仓库（含私有仓库）：代码、分支、Pull Request、Release 及产物。',
  public_repo: '读写公开仓库：代码、分支、Pull Request、Release 及产物。',
  'read:user': '读取你的 GitHub 基本个人资料（登录名、头像等）。',
  'user:email': '读取你的 GitHub 邮箱地址。',
  'read:org': '读取你所属的组织与团队。',
  workflow: '更新仓库中的 GitHub Actions 工作流文件。',
};

function oauthScopeItems(scope: string): { name: string; description: string }[] {
  return String(scope || '')
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((name) => ({ name, description: OAUTH_SCOPE_DESCRIPTIONS[name] || '由 GitHub 定义的其他授权范围。' }));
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
  const sessionSource = auth.source === 'session' || auth.source === 'oauth';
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
          <button type="button" className="btn btn--ghost btn--small" onClick={onDisconnect} disabled={disconnecting} title={auth.source === 'oauth' ? '清除 Gitrail 本机保存的令牌，不会在 GitHub 上撤销应用授权' : '清除 Gitrail 本机保存的个人访问令牌'}>
            {disconnecting ? <LoaderCircle size={14} className="spin" /> : <LogOut size={14} />}{disconnecting ? '正在清除…' : (auth.invalid ? '清除凭据' : '断开连接')}
          </button>
        ) : null}
        {auth.authenticated ? (
          <button type="button" className="btn btn--secondary btn--small" onClick={onConnect}><KeyRound size={14} />{sessionSource ? '切换账号' : '使用账号授权或令牌'}</button>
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

function PullRequestList({ pullRequests, repository, onOpenPull }: { pullRequests: GitHubPullRequest[]; repository: GitHubRepository; onOpenPull?: (pr: GitHubPullRequest) => void }) {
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
              {onOpenPull ? <button type="button" className="btn btn--secondary btn--small github-row__open" onClick={() => onOpenPull(pr)}>查看详情</button> : null}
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

function GitHubReleaseList({
  releases, repository, authenticated, onPublish, onAddAssets,
}: {
  releases: GitHubRelease[];
  repository: GitHubRepository;
  authenticated: boolean;
  onPublish: () => void;
  onAddAssets: (release: GitHubRelease) => void;
}) {
  const releasesUrl = repository.htmlUrl + '/releases';
  return (
    <section className="paper-panel github-list-card github-releases-card" aria-labelledby="github-releases-heading">
      <header className="panel-head github-list-head github-releases-head">
        <div>
          <span className="section-label">RELEASES</span>
          <h2 id="github-releases-heading">版本发布 <span className="github-count">{releases.length}</span></h2>
        </div>
        <div className="github-releases-head__actions">
          {authenticated ? (
            <button type="button" className="btn btn--primary btn--small github-releases-head__publish" onClick={onPublish}>
              <PackagePlus size={14} aria-hidden="true" />发布版本
            </button>
          ) : null}
          <ExternalAnchor className="text-link github-releases-head__link" href={releasesUrl}><ExternalLink size={13} aria-hidden="true" />在 GitHub 查看全部</ExternalAnchor>
        </div>
      </header>
      {releases.length === 0 ? (
        <div className="github-list-empty">
          <span className="github-list-empty__icon"><Tag size={21} aria-hidden="true" /></span>
          <strong>还没有 GitHub 版本发布</strong>
          <span>{authenticated ? '直接在这里填写版本信息、上传产物文件，发布到 GitHub Release。' : '连接 GitHub 账号后，可以在这里创建 Release 并上传产物。'}</span>
          <div className="github-release-empty-actions">
            <ExternalAnchor className="text-link" href={releasesUrl + '/new'}><ExternalLink size={13} aria-hidden="true" />在 GitHub 创建版本</ExternalAnchor>
          </div>
        </div>
      ) : (
        <div className="github-rows">
          {releases.map((release) => {
            const date = release.publishedAt || release.createdAt;
            const dateLabel = date ? (release.publishedAt ? '发布于 ' : '创建于 ') + absoluteTime(date) : undefined;
            const assets = release.assets ?? [];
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
                    {authenticated ? (
                      <button type="button" className="github-release__upload" onClick={() => onAddAssets(release)}>
                        <FileUp size={11} aria-hidden="true" />添加产物
                      </button>
                    ) : null}
                  </div>
                  {assets.length > 0 ? (
                    <ul className="github-release__assets" aria-label="Release 产物">
                      {assets.map((asset) => {
                        const body = (
                          <>
                            <FileUp size={11} aria-hidden="true" />
                            <span className="github-release__asset-name">{asset.name}</span>
                            <span className="github-release__asset-size">{formatBytes(asset.size)}</span>
                          </>
                        );
                        return (
                          <li key={asset.id}>
                            {asset.downloadUrl
                              ? <ExternalAnchor className="github-release__asset" href={asset.downloadUrl}>{body}</ExternalAnchor>
                              : <span className="github-release__asset">{body}</span>}
                          </li>
                        );
                      })}
                    </ul>
                  ) : null}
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
  repo, remote, authenticated, pushing, error, onPush, onNavigate, forcePushCap, syncing, onForcePush,
}: {
  repo: RepoInfo; remote: GitHubRemote; authenticated: boolean; pushing: boolean; error: string | null;
  onPush: () => void; onNavigate: (page: PageId) => void;
  forcePushCap: Capability; syncing: boolean; onForcePush: () => void;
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
  const disabled = pushing || syncing || !branch || repo.empty || behind > 0 || upToDate;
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
        {trackingTarget && branch ? (
          <button
            type="button"
            className="btn btn--secondary btn--small github-branch__force"
            onClick={onForcePush}
            disabled={pushing || syncing || !forcePushCap.enabled}
            title={pushing || syncing ? '推送任务进行中' : forcePushCap.reason || '仅用带显式 lease 的 --force-with-lease 覆盖 ' + target + ' 的远端提交'}
          >
            <ShieldAlert size={14} aria-hidden="true" />安全强推…
          </button>
        ) : null}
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


type GitHubAuthMethod = 'oauth' | 'token';

function GitHubAuthModal({ oauth, onClose, onConnected }: { oauth: GitHubOAuthInfo; onClose: () => void; onConnected: (auth: GitHubAuthState) => void }) {
  const { toast } = useApp();
  const [method, setMethod] = useState<GitHubAuthMethod>(oauth.enabled ? 'oauth' : 'token');
  const [oauthEnabled, setOAuthEnabled] = useState(oauth.enabled);
  const [clientId, setClientId] = useState('');
  const [flow, setFlow] = useState<GitHubOAuthStartResponse | null>(null);
  const [flowStatus, setFlowStatus] = useState<'idle' | 'pending' | 'expired' | 'denied' | 'cancelled' | 'error'>('idle');
  const [oauthError, setOAuthError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [copied, setCopied] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trimmedClientId = clientId.trim();
  const clientIdValid = /^[A-Za-z0-9._-]{6,100}$/.test(trimmedClientId);
  const scopeItems = oauthScopeItems(oauth.scope);

  useEffect(() => {
    if (!flow || flowStatus !== 'pending') return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function poll() {
      if (cancelled || !flow) return;
      try {
        const result = await gitApi.pollGitHubOAuth(flow.flowId);
        if (cancelled) return;
        if (result.status === 'complete' && result.auth) {
          toast(result.auth.login ? '已通过 GitHub 账号授权连接：@' + result.auth.login : '已通过 GitHub 账号授权连接', 'success');
          onConnected(result.auth);
          return;
        }
        if (result.status === 'pending') {
          const wait = result.retryAfterMs > 0 ? result.retryAfterMs : Math.max(1000, (result.interval ?? flow.interval) * 1000);
          timer = setTimeout(() => { void poll(); }, Math.min(Math.max(wait + 250, 1000), 30000));
          return;
        }
        if (result.status === 'expired') { setFlowStatus('expired'); setOAuthError(result.error || '授权码已过期，请重新获取。'); return; }
        if (result.status === 'denied') { setFlowStatus('denied'); setOAuthError(result.error || '你在 GitHub 上拒绝了这次授权。'); return; }
        if (result.status === 'cancelled') { setFlowStatus('cancelled'); return; }
        setFlowStatus('error');
        setOAuthError(result.status === 'unknown' ? '授权会话已失效，请重新获取授权码。' : (result.error || 'GitHub 账号授权失败，请重试。'));
      } catch (caught) {
        if (cancelled) return;
        setFlowStatus('error');
        setOAuthError(caught instanceof Error ? caught.message : '读取 GitHub 授权状态失败，请重试。');
      }
    }
    timer = setTimeout(() => { void poll(); }, Math.max(1000, flow.interval * 1000));
    return () => { cancelled = true; if (timer) clearTimeout(timer); };
  }, [flow, flowStatus]);

  useEffect(() => {
    if (!flow || flowStatus !== 'pending') return;
    setNowTick(Date.now());
    const id = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, [flow, flowStatus]);

  const secondsLeft = flow ? Math.max(0, Math.floor((new Date(flow.expiresAt).getTime() - nowTick) / 1000)) : 0;
  const countdown = Math.floor(secondsLeft / 60) + ':' + String(secondsLeft % 60).padStart(2, '0');

  function closeAuth() {
    if (busy || starting) return;
    if (flow && flowStatus === 'pending') void gitApi.cancelGitHubOAuth(flow.flowId).catch(() => {});
    onClose();
  }

  function selectMethod(next: GitHubAuthMethod) {
    if (next === method) return;
    if (flow && flowStatus === 'pending') void gitApi.cancelGitHubOAuth(flow.flowId).catch(() => {});
    setFlow(null); setFlowStatus('idle'); setOAuthError(null); setCopied(false);
    setMethod(next);
  }

  async function startOAuth() {
    if (starting) return;
    if (!oauthEnabled && !clientIdValid) { setOAuthError('请填写有效的 GitHub OAuth App Client ID。'); return; }
    setStarting(true); setOAuthError(null); setCopied(false);
    try {
      const result = await gitApi.startGitHubOAuth(oauthEnabled ? undefined : trimmedClientId);
      if (!oauthEnabled) setOAuthEnabled(true);
      setFlow(result); setFlowStatus('pending'); setNowTick(Date.now());
    } catch (caught) {
      setOAuthError(caught instanceof Error ? caught.message : '获取 GitHub 授权码失败，请稍后重试。');
    } finally { setStarting(false); }
  }

  async function copyUserCode() {
    if (!flow) return;
    try { await navigator.clipboard.writeText(flow.userCode); setCopied(true); setTimeout(() => setCopied(false), 2000); }
    catch { setCopied(false); }
  }

  function resetOAuth() { setFlow(null); setFlowStatus('idle'); setOAuthError(null); setCopied(false); }

  async function submitToken(event: FormEvent) {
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
      description="授权或填写令牌后，访问令牌会保存在本机 Gitrail 数据目录。断开连接只清除这里的令牌，GitHub 上的授权、CLI 和环境变量仍保留。登录不会发布代码。"
      icon={<Github size={19} aria-hidden="true" />}
      onClose={closeAuth}
      size="md"
    >
      <div className="github-auth-tabs" role="tablist" aria-label="GitHub 连接方式">
        <button type="button" role="tab" id="github-auth-tab-oauth" aria-selected={method === 'oauth'} aria-controls="github-auth-panel-oauth" className={cn('github-auth-tab', method === 'oauth' && 'is-active')} onClick={() => selectMethod('oauth')} disabled={starting}>
          <ShieldCheck size={15} aria-hidden="true" />账号授权<em>推荐</em>
        </button>
        <button type="button" role="tab" id="github-auth-tab-token" aria-selected={method === 'token'} aria-controls="github-auth-panel-token" className={cn('github-auth-tab', method === 'token' && 'is-active')} onClick={() => selectMethod('token')} disabled={starting}>
          <KeyRound size={15} aria-hidden="true" />个人访问令牌
        </button>
      </div>

      {method === 'oauth' ? (
        <section id="github-auth-panel-oauth" role="tabpanel" aria-labelledby="github-auth-tab-oauth" className="github-oauth-panel">
          {scopeItems.length > 0 ? (
            <div className="github-oauth-scope">
              <strong>本次向 GitHub 申请的权限范围 <code>{oauth.scope}</code></strong>
              <ul>
                {scopeItems.map((item) => <li key={item.name}><code>{item.name}</code>：{item.description}</li>)}
              </ul>
              <small>Gitrail 只申请上述范围；个人访问令牌所需权限见“个人访问令牌”页签。</small>
            </div>
          ) : null}
          {!flow ? (
            <>
              {oauthEnabled ? (
                <div className="github-auth-cli">
                  <span className="github-auth-cli__icon"><ShieldCheck size={19} aria-hidden="true" /></span>
                  <div><strong>使用 GitHub 账号授权（OAuth 设备码）</strong><span>点击“获取授权码”，在 GitHub 的授权页面输入一次性用户码并确认。授权完成后访问令牌会保存在本机 Gitrail 数据目录，重启后自动恢复连接，不需要粘贴个人访问令牌。</span></div>
                </div>
              ) : (
                <>
                  <div className="github-auth-cli">
                    <span className="github-auth-cli__icon"><ShieldCheck size={19} aria-hidden="true" /></span>
                    <div><strong>先配置 GitHub OAuth App</strong><span>Gitrail 使用 GitHub 官方的 Device Flow 完成账号授权，需要一个 OAuth App 的 <code>Client ID</code>（不是密钥，可以公开）。</span></div>
                  </div>
                  <ol className="github-oauth-steps">
                    <li>打开 <ExternalAnchor className="text-link" href="https://github.com/settings/developers">GitHub 开发者设置 <ExternalLink size={12} aria-hidden="true" /></ExternalAnchor>，在 OAuth Apps 中新建一个应用（Homepage URL 可填 <code>http://127.0.0.1:4173</code>）。</li>
                    <li>在 OAuth App 设置里勾选 <strong>Enable Device Flow</strong>。</li>
                    <li>把应用页上的 <strong>Client ID</strong> 填到下面，然后获取授权码。</li>
                  </ol>
                  <div className="field">
                    <label htmlFor="github-oauth-client-id">OAuth App Client ID <span>只保存在本机 Gitrail 状态中</span></label>
                    <input id="github-oauth-client-id" value={clientId} onChange={(event) => { setClientId(event.target.value); setOAuthError(null); }} placeholder="Ov23li… 或 Iv1.…" autoComplete="off" spellCheck={false} disabled={starting} />
                    <small>也可以设置环境变量 <code>GITHUB_OAUTH_CLIENT_ID</code> 后重启 Gitrail。Client ID 不是密钥。</small>
                  </div>
                </>
              )}
              {oauthError ? <div className="form-error" role="alert"><CircleAlert size={17} /><div className="form-error__copy"><strong>{oauthError}</strong></div></div> : null}
              <div className="modal__actions">
                <button type="button" className="btn btn--ghost" onClick={closeAuth} disabled={starting}>取消</button>
                <button type="button" className="btn btn--primary github-oauth-start" onClick={() => { void startOAuth(); }} disabled={starting || (!oauthEnabled && !clientIdValid)}>
                  {starting ? <LoaderCircle size={15} className="spin" aria-hidden="true" /> : <ShieldCheck size={15} aria-hidden="true" />}{starting ? '正在获取授权码…' : '获取授权码'}
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="github-oauth-code-panel">
                <span className="section-label">ONE-TIME CODE</span>
                <code className="github-oauth-code" aria-label="GitHub 设备授权码">{flow.userCode}</code>
                <p>打开 GitHub 授权页面，输入上面的用户码并确认授权。</p>
                <div className="github-oauth-actions">
                  <a className="btn btn--primary" href={flow.verificationUriComplete || flow.verificationUri} target="_blank" rel="noopener noreferrer"><ExternalLink size={15} aria-hidden="true" />打开 GitHub 授权页面</a>
                  <button type="button" className="btn btn--secondary" onClick={() => { void copyUserCode(); }}>{copied ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}{copied ? '已复制' : '复制用户码'}</button>
                </div>
                <div className={cn('github-oauth-status', flowStatus === 'pending' && 'is-pending', flowStatus !== 'pending' && 'is-error')} role="status" aria-live="polite">
                  {flowStatus === 'pending' ? <><LoaderCircle size={14} className="spin" aria-hidden="true" />等待你在 GitHub 上确认授权…（有效期剩余 {countdown}）</> : null}
                  {flowStatus === 'expired' ? <><CircleAlert size={14} aria-hidden="true" />授权码已过期，请重新获取。</> : null}
                  {flowStatus === 'denied' ? <><CircleAlert size={14} aria-hidden="true" />你在 GitHub 上拒绝了这次授权。</> : null}
                  {flowStatus === 'cancelled' ? <><CircleAlert size={14} aria-hidden="true" />授权已取消。</> : null}
                  {flowStatus === 'error' ? <><CircleAlert size={14} aria-hidden="true" />授权失败，请重新获取授权码。</> : null}
                </div>
                <small>授权范围：{scopeItems.length > 0 ? scopeItems.map((item) => item.name).join('、') : oauth.scope}。授权完成后会自动连接并关闭此窗口。浏览器没有打开时，也可以手动访问 {flow.verificationUri}。</small>
              </div>
              {oauthError ? <div className="form-error" role="alert"><CircleAlert size={17} /><div className="form-error__copy"><strong>{oauthError}</strong></div></div> : null}
              <div className="modal__actions">
                <button type="button" className="btn btn--ghost" onClick={closeAuth}>取消授权</button>
                {flowStatus !== 'pending' ? <button type="button" className="btn btn--primary" onClick={resetOAuth}><RefreshCw size={15} aria-hidden="true" />重新获取授权码</button> : null}
              </div>
            </>
          )}
        </section>
      ) : (
        <form className="modal-form github-auth-form" id="github-auth-panel-token" role="tabpanel" aria-labelledby="github-auth-tab-token" onSubmit={(event) => { void submitToken(event); }}>
          <div className="github-auth-cli">
            <span className="github-auth-cli__icon"><ShieldCheck size={19} aria-hidden="true" /></span>
            <div><strong>已经用 GitHub CLI 登录？</strong><span>在终端运行 <code>gh auth login</code>，回到本页点击“刷新”即可自动复用登录状态。</span></div>
          </div>
          <div className="github-auth-divider"><span>使用个人访问令牌</span></div>
          <div className="field">
            <label htmlFor="github-token">个人访问令牌 <span>保存在本机</span></label>
            <input id="github-token" type="password" autoFocus value={token} onChange={(event) => { setToken(event.target.value); setError(null); }} placeholder="github_pat_… 或 ghp_…" autoComplete="off" spellCheck={false} disabled={busy} />
            <small>令牌会保存在本机 Gitrail 数据目录，下次启动自动连接；不会写入仓库或最近项目。可在“断开连接”时清除。</small>
          </div>
          <details className="github-auth-permissions">
            <summary>需要给令牌哪些权限？</summary>
            <ul>
              <li><strong>Fine-grained token：</strong>读取已有仓库需要 <code>Contents: Read</code>，创建 Pull Request 需要 <code>Pull requests: Read and write</code>，发布 Release 及上传产物需要 <code>Contents: Read and write</code>；创建新仓库还需要 <code>Administration</code> 或 <code>Repository creation</code> 的写入权限。</li>
              <li><strong>Classic token：</strong>勾选 <code>repo</code>；仅公开仓库可使用 <code>public_repo</code>，推送和创建 Pull Request 仍需要写入权限。</li>
            </ul>
            <ExternalAnchor className="text-link" href="https://github.com/settings/personal-access-tokens/new">打开 GitHub Token 设置 <ExternalLink size={13} /></ExternalAnchor>
          </details>
          {error ? <div className="form-error" role="alert"><CircleAlert size={17} /><div className="form-error__copy"><strong>{error}</strong></div></div> : null}
          <div className="modal__actions">
            <button type="button" className="btn btn--ghost" onClick={closeAuth} disabled={busy}>取消</button>
            <button type="submit" className="btn btn--primary" disabled={busy || !token.trim()}>{busy ? <LoaderCircle size={15} className="spin" /> : <KeyRound size={15} />}{busy ? '正在验证…' : '连接 GitHub'}</button>
          </div>
        </form>
      )}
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


const MAX_RELEASE_ASSET_BYTES = 512 * 1024 * 1024;

function releaseFileKey(file: File): string {
  return file.name + '|' + file.size;
}

function PublishReleaseModal({
  repoPath, branch, defaultBranch, repository, existingRelease, onClose, onDone, onReleaseCreated,
}: {
  repoPath: string;
  branch: string | null;
  defaultBranch: string;
  repository: GitHubRepository;
  existingRelease?: GitHubRelease | null;
  onClose: () => void;
  onDone: () => void;
  onReleaseCreated?: () => void;
}) {
  const { toast } = useApp();
  const addingToExisting = Boolean(existingRelease);
  const [localTags, setLocalTags] = useState<string[]>([]);
  const [tagName, setTagName] = useState('');
  const [title, setTitle] = useState('');
  const [notes, setNotes] = useState('');
  const [target, setTarget] = useState(defaultBranch);
  const [draft, setDraft] = useState(false);
  const [prerelease, setPrerelease] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [fileNote, setFileNote] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [createdRelease, setCreatedRelease] = useState<GitHubRelease | null>(null);
  const [uploadedNames, setUploadedNames] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [uploadingName, setUploadingName] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    gitApi.tags(repoPath).then((result) => { if (alive) setLocalTags(result.tags.map((tag) => tag.name)); }).catch(() => {});
    return () => { alive = false; };
  }, [repoPath]);

  const release = createdRelease || existingRelease || null;
  const trimmedTag = tagName.trim();
  const tagValid = trimmedTag.length > 0 && trimmedTag.length <= 250 && !/\s/.test(trimmedTag);
  const canSubmit = !busy && (release ? files.length > 0 : tagValid);
  const totalFiles = files.length;

  function addFiles(incoming: File[]) {
    if (incoming.length === 0) return;
    const next = [...files];
    const seen = new Set(files.map(releaseFileKey));
    const skipped: string[] = [];
    for (const file of incoming) {
      if (file.size === 0) { skipped.push(file.name + ' 是空文件'); continue; }
      if (file.size > MAX_RELEASE_ASSET_BYTES) { skipped.push(file.name + ' 超过 512 MB 上限'); continue; }
      const key = releaseFileKey(file);
      if (seen.has(key)) { skipped.push('已跳过重复的 ' + file.name); continue; }
      seen.add(key); next.push(file);
    }
    setFiles(next);
    setFileNote(skipped.length > 0 ? '未添加：' + skipped.join('；') + '。' : null);
    setError(null);
  }

  function removeFile(file: File) {
    setFiles((current) => current.filter((item) => releaseFileKey(item) !== releaseFileKey(file)));
    setFileNote(null);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (!release && !tagValid) { setError('请填写有效的版本标签，例如 v1.4.0。'); return; }
    setBusy(true); setError(null);
    let targetRelease = release;
    let createdNow = false;
    const pending = [...files];
    try {
      if (!targetRelease) {
        const created = await gitApi.createGitHubRelease(repoPath, {
          tagName: trimmedTag,
          name: title.trim(),
          body: notes,
          prerelease,
          draft,
          targetCommitish: target.trim() || undefined,
        });
        targetRelease = created.release;
        createdNow = true;
        setCreatedRelease(created.release);
        onReleaseCreated?.();
        toast('已创建 GitHub Release：' + (created.release.name || created.release.tagName), 'success');
      }
      if (pending.length === 0) { onDone(); return; }
      for (const file of pending) {
        setUploadingName(file.name);
        await gitApi.uploadGitHubReleaseAsset(repoPath, targetRelease.id, file);
        setUploadedNames((names) => names.includes(file.name) ? names : [...names, file.name]);
        setFiles((current) => current.filter((item) => releaseFileKey(item) !== releaseFileKey(file)));
      }
      toast('已上传 ' + pending.length + ' 个 Release 产物到 ' + (targetRelease.name || targetRelease.tagName), 'success');
      onDone();
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : '发布版本失败，请稍后重试。';
      setError(createdNow || createdRelease
        ? 'Release 已创建，但产物上传失败：' + message + ' 可以点击下方按钮重试上传。'
        : message);
    } finally {
      setBusy(false);
      setUploadingName(null);
    }
  }

  return (
    <ModalShell
      title={addingToExisting ? '向 Release 添加产物' : '发布 GitHub Release'}
      description={addingToExisting
        ? '把本地文件作为 Release 附件上传到 ' + repository.fullName + '，不会创建新的版本。'
        : release
          ? '版本已创建。继续把选中的产物上传到 ' + repository.fullName + '，上传失败可以直接重试。'
          : '创建一个 GitHub Release 并上传随附产物。标签不存在时会基于目标分支创建。'}
      icon={<PackagePlus size={19} aria-hidden="true" />}
      onClose={() => { if (!busy) onClose(); }}
      size="lg"
    >
      <form className="modal-form github-release-form" onSubmit={(event) => { void submit(event); }}>
        {release ? (
          <div className="modal-info github-release-summary">
            <Tag size={17} aria-hidden="true" />
            {addingToExisting && existingRelease ? (
              <span>将把产物添加到 <strong>{existingRelease.name || existingRelease.tagName}</strong>（<code>{existingRelease.tagName}</code>）。这个 Release 当前有 {existingRelease.assetsCount || (existingRelease.assets?.length ?? 0)} 个附件。</span>
            ) : (
              <span>Release <strong>{release.name || release.tagName}</strong>（<code>{release.tagName}</code>）已创建。继续把选中的产物上传到这个 Release。</span>
            )}
          </div>
        ) : (
          <>
            <div className="github-pr-target">
              <div className="field">
                <label htmlFor="github-release-tag">版本标签 <span>必填 · 例如 v1.4.0</span></label>
                <input id="github-release-tag" list="github-release-tag-options" value={tagName} onChange={(event) => { setTagName(event.target.value); setError(null); }} placeholder="v1.4.0" maxLength={250} autoFocus autoComplete="off" spellCheck={false} disabled={busy} />
                <datalist id="github-release-tag-options">{localTags.map((name) => <option key={name} value={name} />)}</datalist>
              </div>
              <span className="github-pr-target__arrow" aria-hidden="true"><Tag size={16} /></span>
              <div className="field">
                <label htmlFor="github-release-target">目标分支或提交 <span>仅新建标签时使用</span></label>
                <input id="github-release-target" list="github-release-target-options" value={target} onChange={(event) => setTarget(event.target.value)} placeholder={defaultBranch || 'main'} autoComplete="off" spellCheck={false} disabled={busy} />
                <datalist id="github-release-target-options">
                  {defaultBranch ? <option value={defaultBranch} /> : null}
                  {branch && branch !== defaultBranch ? <option value={branch} /> : null}
                </datalist>
              </div>
            </div>
            <div className="field">
              <label htmlFor="github-release-title">发布标题 <span>可选 · 默认使用标签</span></label>
              <input id="github-release-title" value={title} onChange={(event) => setTitle(event.target.value)} placeholder="例如 Gitrail 1.4.0" maxLength={256} autoComplete="off" disabled={busy} />
            </div>
            <div className="field">
              <label htmlFor="github-release-notes">发布说明 <span>支持 Markdown · {notes.length}/125000</span></label>
              <textarea id="github-release-notes" value={notes} onChange={(event) => setNotes(event.target.value)} rows={5} maxLength={125000} placeholder="说明本次版本的新功能、修复与升级注意事项。" disabled={busy} />
            </div>
            <div className="github-release-flags">
              <label className="github-check">
                <input id="github-release-prerelease" type="checkbox" checked={prerelease} onChange={(event) => setPrerelease(event.target.checked)} disabled={busy} />
                <span><strong>标记为预发布</strong><small>预发布版本不会被当作稳定版推荐给用户。</small></span>
              </label>
              <label className="github-check">
                <input id="github-release-draft" type="checkbox" checked={draft} onChange={(event) => setDraft(event.target.checked)} disabled={busy} />
                <span><strong>保存为草稿</strong><small>草稿发布不会立即公开，可稍后在 GitHub 上发布。</small></span>
              </label>
            </div>
            {branch ? <p className="github-release-hint">发布前请确认目标分支已推送到 GitHub；标签尚不存在时会以目标分支的最新提交创建。</p> : null}
          </>
        )}
        <div className="field github-release-upload">
          <label htmlFor="github-release-files">{addingToExisting ? '选择产物文件' : 'Release 产物'} <span>可选 · 可多选 · 单个文件最大 512 MB</span></label>
          <div
            className={cn('github-release-picker', dragActive && 'is-dragging')}
            onDragOver={(event) => { event.preventDefault(); setDragActive(true); }}
            onDragLeave={() => setDragActive(false)}
            onDrop={(event) => { event.preventDefault(); setDragActive(false); addFiles(Array.from(event.dataTransfer?.files ?? [])); }}
          >
            <FileUp size={20} aria-hidden="true" />
            <div>
              <strong>选择或拖拽产物文件到这里</strong>
              <small>例如编译产物、便携压缩包、安装包或校验和文件。文件名不能重复。</small>
            </div>
            <input id="github-release-files" type="file" multiple onChange={(event) => { addFiles(Array.from(event.target.files ?? [])); }} disabled={busy} />
          </div>
          {fileNote ? <small className="github-release-file-note" role="status">{fileNote}</small> : null}
          {files.length > 0 ? (
            <ul className="github-release-files" aria-label="待上传产物">
              {files.map((file) => (
                <li className="github-release-file" key={releaseFileKey(file)}>
                  <FileUp size={14} aria-hidden="true" />
                  <span className="github-release-file__name">{file.name}</span>
                  <span className="github-release-file__size">{formatBytes(file.size)}</span>
                  {uploadingName === file.name ? <span className="github-release-file__state"><LoaderCircle size={13} className="spin" aria-hidden="true" />上传中…</span> : null}
                  <button type="button" className="icon-btn github-release-file__remove" aria-label={'移除 ' + file.name} onClick={() => removeFile(file)} disabled={busy}><X size={14} aria-hidden="true" /></button>
                </li>
              ))}
            </ul>
          ) : null}
          {uploadedNames.length > 0 ? <p className="github-release-uploaded" role="status">已上传：{uploadedNames.join('、')}</p> : null}
        </div>
        {error ? <div className="form-error" role="alert"><CircleAlert size={17} aria-hidden="true" /><div className="form-error__copy"><strong>{error}</strong></div></div> : null}
        <div className="modal__actions">
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>取消</button>
          <button type="submit" className="btn btn--primary" disabled={!canSubmit}>
            {busy ? <LoaderCircle size={15} className="spin" aria-hidden="true" /> : <PackagePlus size={15} aria-hidden="true" />}
            {busy ? (uploadingName ? '正在上传 ' + uploadingName + '…' : '正在发布…') : release ? (totalFiles > 1 ? '上传 ' + totalFiles + ' 个产物' : '上传产物') : (totalFiles > 0 ? '发布版本并上传 ' + totalFiles + ' 个产物' : '发布版本')}
          </button>
        </div>
      </form>
    </ModalShell>
  );
}

function CreatePullRequestModal({
  repoPath, currentBranch, defaultBranch, repository, onClose, onCreated,
}: {
  repoPath: string; currentBranch: string | null; defaultBranch: string;
  repository: GitHubRepository; onClose: () => void; onCreated: (pr: GitHubPullRequest) => void;
}) {
  const { toast } = useApp();
  const [remoteBranches, setRemoteBranches] = useState<GitHubRemoteBranch[] | null>(null);
  const [branchNote, setBranchNote] = useState<string | null>(null);
  const [branchTick, setBranchTick] = useState(0);
  const [head, setHead] = useState('');
  const [base, setBase] = useState('');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [draft, setDraft] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    setBranchNote(null);
    setRemoteBranches(null);
    gitApi.githubBranches(repoPath).then((result) => {
      if (!alive) return;
      const names = result.branches.map((branch) => branch.name);
      setRemoteBranches(result.branches);
      const fallbackBase = names.includes(defaultBranch) ? defaultBranch
        : (result.defaultBranch && names.includes(result.defaultBranch) ? result.defaultBranch : names[0] || '');
      const preferredHead = currentBranch && currentBranch !== fallbackBase && names.includes(currentBranch)
        ? currentBranch
        : names.find((name) => name !== fallbackBase) || (currentBranch && names.includes(currentBranch) ? currentBranch : names[0] || '');
      setHead((previous) => (previous && names.includes(previous) ? previous : preferredHead));
      setBase((previous) => (previous && names.includes(previous) ? previous : fallbackBase));
    }).catch((caught) => {
      if (!alive) return;
      setRemoteBranches([]);
      setBranchNote(caught instanceof Error ? caught.message : '无法读取 GitHub 远端分支');
    });
    return () => { alive = false; };
  }, [repoPath, currentBranch, defaultBranch, branchTick]);
  const remoteNames = useMemo(() => (remoteBranches ?? []).map((branch) => branch.name), [remoteBranches]);
  const headNames = remoteNames;
  const baseNames = useMemo(() => {
    const names = [...remoteNames];
    return names.includes(defaultBranch)
      ? [defaultBranch, ...names.filter((name) => name !== defaultBranch)]
      : names;
  }, [remoteNames, defaultBranch]);
  const sameBranch = head !== '' && base !== '' && head === base;
  const canSubmit = !busy && title.trim().length > 0 && remoteNames.includes(head) && remoteNames.includes(base) && !sameBranch;
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!canSubmit) return;
    setBusy(true); setError(null);
    try {
      const result = await gitApi.createGitHubPullRequest(repoPath, {
        title: title.trim(), body, head, base, draft,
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
            <label htmlFor="github-pr-head">源分支 <span>仅列出 GitHub 远端已存在的分支</span></label>
            <select id="github-pr-head" value={head} onChange={(event) => { setHead(event.target.value); setError(null); }} disabled={busy || remoteBranches === null || remoteNames.length === 0}>
              {remoteNames.length === 0 ? <option value="">{remoteBranches === null ? '正在读取 GitHub 远端分支…' : '远端没有可用分支'}</option> : null}
              {headNames.map((name) => <option key={name} value={name}>{name}</option>)}
            </select>
          </div>
          <span className="github-pr-target__arrow" aria-hidden="true"><ArrowRight size={18} /></span>
          <div className="field">
            <label htmlFor="github-pr-base">目标分支 <span>合并到这里</span></label>
            <select id="github-pr-base" value={base} onChange={(event) => { setBase(event.target.value); setError(null); }} disabled={busy || remoteBranches === null || remoteNames.length === 0}>
              {remoteNames.length === 0 ? <option value="">{remoteBranches === null ? '正在读取 GitHub 远端分支…' : '远端没有可用分支'}</option> : null}
              {baseNames.map((name) => <option key={name} value={name}>{name}</option>)}
            </select>
          </div>
        </div>
        {branchNote ? <div className="modal-info github-pr-note" role="alert"><CircleAlert size={16} aria-hidden="true" /><span>无法读取 GitHub 远端分支（{branchNote}）。<button type="button" className="text-link" onClick={() => setBranchTick((value) => value + 1)}>重新读取</button></span></div> : null}
        {remoteBranches !== null && remoteNames.length === 0 && !branchNote ? <div className="github-form-warning" role="alert"><CircleAlert size={16} aria-hidden="true" /><span>这个 GitHub 仓库在远端还没有分支。请先把本地分支推送到 GitHub。</span></div> : null}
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

const sections = [
  { id: 'pulls', icon: GitPullRequest, label: '拉取请求' },
  { id: 'issues', icon: CircleDot, label: '议题' },
  { id: 'releases', icon: Tag, label: '版本发布' },
] as const;
type Section = typeof sections[number]['id'];

export function GitHubPage() {
  const { repo, historyVersion, navigate, toast, refresh, openModal, syncing } = useApp();
  const [data, setData] = useState<GitHubOverview | null>(null);
  const [section, setSection] = useState<Section>('pulls');
  const [loadedSection, setLoadedSection] = useState<Section | null>(null);
  const summary = useRef<{ path: string; historyVersion: number; tick: number } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [authOpen, setAuthOpen] = useState(false);
  const [prOpen, setPrOpen] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [pushing, setPushing] = useState(false);
  const [pushError, setPushError] = useState<string | null>(null);
  const [publishOpen, setPublishOpen] = useState(false);
  const [releaseModal, setReleaseModal] = useState<{ mode: 'new' } | { mode: 'assets'; release: GitHubRelease } | null>(null);
  const [selectedPull, setSelectedPull] = useState<number | null>(null);
  useEffect(() => { setSelectedPull(null); }, [repo.path]);
  useEffect(() => {
    // The Issue board reads the selected page directly. Switching to it
    // needs no second repository request when the metadata is still current.
    const known = summary.current;
    setError(null);
    if (section === 'issues' && known?.path === repo.path && known.historyVersion === historyVersion && known.tick === tick) {
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    gitApi.githubOverview(repo.path, section === 'issues' ? 'summary' : section, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      summary.current = result.repository && !result.error ? { path: repo.path, historyVersion, tick } : null;
      if (result.repository && !result.error) setLoadedSection(section);
      setData((previous) => {
        // A background refresh must not tear down an open PR/Release dialog.
        // If GitHub reports a transient error, keep the last good payload and
        // surface the error inline so local form state stays mounted. Permanent
        // errors (missing repo, revoked access) still replace the old view.
        const transientCode = result.error?.code;
        const transient = typeof transientCode === 'string' && ['GITHUB_TIMEOUT', 'GITHUB_UNREACHABLE', 'GITHUB_BAD_RESPONSE', 'GITHUB_API_UNAVAILABLE', 'GITHUB_RATE_LIMITED'].includes(transientCode);
        if (previous?.repository && previous.repository.fullName === result.remote?.fullName &&
          previous.auth.login === result.auth.login && previous.auth.authenticated === result.auth.authenticated && transient) {
          return { ...previous, error: result.error, rateLimit: result.rateLimit ?? previous.rateLimit, fetchedAt: result.fetchedAt };
        }
        return result;
      });
      setLoading(false);
    }).catch((caught) => {
      if (controller.signal.aborted) return;
      setError(caught instanceof Error ? caught.message : '读取 GitHub 数据失败');
      setLoading(false);
    });
    return () => controller.abort();
  }, [repo.path, historyVersion, tick, section]);
  function reload() { setPushError(null); setTick((value) => value + 1); }
  async function disconnect() {
    setDisconnecting(true);
    try {
      const result = await gitApi.disconnectGitHub();
      toast(result.auth.authenticated
        ? (result.clearedSession ? '已清除 Gitrail 保存的令牌，仍检测到其他 GitHub 登录方式' : '没有可清除的 Gitrail 令牌，当前仍使用其他 GitHub 登录方式')
        : (result.clearedSession ? '已清除 Gitrail 保存的令牌（不会撤销 GitHub 上的应用授权）' : '没有可清除的 Gitrail 令牌'), 'success');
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
  const forcePushCap = capabilityOf(repo, 'forcePush');
  const canPublish = Boolean(authenticated && repo.branch && !repo.empty);
  const publishBlockedReason = authenticated
    ? (!repo.branch ? '当前处于分离 HEAD 状态，请先切换到一个本地分支，再发布到 GitHub。' : repo.empty ? '当前仓库还没有提交，请先提交第一个版本，再发布到 GitHub。' : null)
    : null;
  const canCreate = Boolean(data?.repository && data.auth.authenticated);
  const dataError = data?.error;
  return (
    <div className="page github-page">
      <PageHeader
        title="GitHub 协作"
        description="查看当前分支的推送状态，处理拉取请求、议题和版本发布。"
        actions={<>
          <button type="button" className="btn btn--ghost btn--small" onClick={reload} disabled={loading}><RefreshCw size={15} className={loading ? 'spin' : ''} />刷新</button>
          {canCreate ? <button type="button" className="btn btn--primary btn--small" onClick={() => setPrOpen(true)}><Plus size={15} />新建 Pull Request</button> : null}
        </>}
      />
      {loading && !data ? <GitHubSkeleton /> : error && !data ? (
        <div className="state-block state-block--error" role="alert"><CircleAlert size={27} /><strong>无法读取 GitHub 数据</strong><span>{error}</span><button type="button" className="btn btn--secondary btn--small" onClick={reload}>重新加载</button></div>
      ) : data ? (
        <>
          <GitHubAccountCard data={data} disconnecting={disconnecting} onConnect={() => setAuthOpen(true)} onDisconnect={() => { void disconnect(); }} />
          {!data.remote ? (dataError || error ? (
            <GitHubMediaError message={dataError?.message || error || '读取 GitHub 数据失败'} code={dataError?.code} onRetry={reload} />
          ) : (
            <div className="state-block github-empty">
              <span className="state-block__icon"><Github size={27} aria-hidden="true" /></span>
              <strong>这个仓库还没有关联 GitHub</strong>
              <span>已有远程地址时可以直接关联。发布新仓库需要先连接账号，再确认仓库名称和可见性。</span>
              <div className="github-empty__actions">
                <button type="button" className="btn btn--primary btn--small" onClick={() => navigate('remotes')}><GitBranch size={14} />关联已有仓库</button>
                <button type="button" className="btn btn--secondary btn--small" onClick={() => authenticated ? setPublishOpen(true) : setAuthOpen(true)} disabled={authenticated && !canPublish}><Rocket size={14} aria-hidden="true" />发布新仓库</button>
                <button type="button" className="btn btn--ghost btn--small" onClick={reload} disabled={loading}><RefreshCw size={14} />重新检测</button>
              </div>
              <p className="github-empty__publish-note">
                {authenticated && canPublish ? <>确认发布后会创建仓库，推送当前分支 <code>{repo.branch}</code> 并设置上游。</>
                  : publishBlockedReason || '登录仅用于授权，不会自动创建仓库或推送代码。'}
              </p>
              <details className="github-setup">
                <summary>用 Git 命令关联远程仓库</summary>
                <code className="github-empty__command">git remote add origin https://github.com/&lt;owner&gt;/&lt;repo&gt;.git</code>
              </details>
            </div>
          )) : !data.repository ? (
            <GitHubMediaError message={dataError?.message || error || '未能读取这个 GitHub 仓库的信息。'} code={dataError?.code} onRetry={reload} />
          ) : (
            <>
              <RepositoryCard repository={data.repository} />
              {selectedPull !== null ? (
                <PullRequestDetail
                  repoPath={repo.path}
                  number={selectedPull}
                  authenticated={data.auth.authenticated}
                  onBack={() => setSelectedPull(null)}
                  onChanged={reload}

                />
              ) : (
                <>
                  {data.remote ? (
                    <BranchPushPanel
                      repo={repo}
                      remote={data.remote}
                      authenticated={data.auth.authenticated}
                      pushing={pushing}
                      error={pushError}
                      onPush={() => { void handlePush(); }}
                      onNavigate={navigate}
                      forcePushCap={forcePushCap}
                      syncing={syncing !== null}
                      onForcePush={() => openModal({ type: 'force-push' })}
                    />
                  ) : null}
                  {dataError || error ? <div className="github-inline-error" role="alert"><CircleAlert size={17} aria-hidden="true" /><span>{dataError?.message || error}</span><button type="button" className="text-link" onClick={reload}>重新获取</button></div> : null}
                  <div className="github-sections" role="group" aria-label="协作内容">
                    {sections.map(({ id, icon: Icon, label }) => (
                      <button key={id} type="button" data-github-section={id} aria-pressed={id === section} onClick={() => setSection(id)}>
                        <Icon size={15} aria-hidden="true" />{label}
                      </button>
                    ))}
                  </div>
                  {section === 'issues' ? (
                    <IssueBoard
                      key={data.repository.fullName + ':' + (data.auth.login ?? '')}
                      repoPath={repo.path}
                      fallbackIssues={data.issues}
                      repository={data.repository}
                      authenticated={data.auth.authenticated}
                      refreshToken={tick}
                      onChanged={reload}
                      onConnect={() => setAuthOpen(true)}
                    />
                  ) : loadedSection !== section ? (
                    !dataError && !error && <div className="state-block" role="status">正在读取{section === 'pulls' ? '拉取请求' : '版本发布'}…</div>
                  ) : section === 'pulls' ? (
                    <PullRequestList pullRequests={data.pullRequests} repository={data.repository} onOpenPull={(pr) => setSelectedPull(pr.number)} />
                  ) : (
                    <GitHubReleaseList
                      releases={data.releases ?? []}
                      repository={data.repository}
                      authenticated={data.auth.authenticated}
                      onPublish={() => setReleaseModal({ mode: 'new' })}
                      onAddAssets={(release) => setReleaseModal({ mode: 'assets', release })}
                    />
                  )}
                  <footer className="github-footnote">
                    <span><ShieldCheck size={14} aria-hidden="true" />数据经 GitHub REST API 实时读取</span>
                    <span>推送由本机 Git 执行 · 不强制推送</span>
                    {data.rateLimit ? <span>API 配额 {data.rateLimit.remaining}/{data.rateLimit.limit || '—'}</span> : null}
                    <span>刷新于 {timeOnly(data.fetchedAt)}</span>
                  </footer>
                </>
              )}

            </>
          )}
          {authOpen ? <GitHubAuthModal oauth={data.oauth ?? { enabled: false, scope: '' }} onClose={() => setAuthOpen(false)} onConnected={() => { setAuthOpen(false); reload(); }} /> : null}
          {prOpen && data.repository && data.auth.authenticated ? (
            <CreatePullRequestModal
              repoPath={repo.path}
              currentBranch={repo.branch}
              defaultBranch={data.repository.defaultBranch}
              repository={data.repository}
              onClose={() => setPrOpen(false)}
              onCreated={() => { setPrOpen(false); setSection('pulls'); reload(); }}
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
      {releaseModal && data?.repository && data.auth.authenticated ? (
        <PublishReleaseModal
          repoPath={repo.path}
          branch={repo.branch}
          defaultBranch={data.repository.defaultBranch}
          repository={data.repository}
          existingRelease={releaseModal.mode === 'assets' ? releaseModal.release : null}
          onClose={() => setReleaseModal(null)}
          onDone={() => { setReleaseModal(null); reload(); }}
          onReleaseCreated={() => { reload(); }}
        />
      ) : null}
    </div>
  );
}
