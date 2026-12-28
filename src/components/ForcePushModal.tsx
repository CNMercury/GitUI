import { useEffect, useState } from 'react';
import { AlertTriangle, ArrowRight, CircleAlert, GitCommitHorizontal, LoaderCircle, RefreshCw, ShieldAlert } from 'lucide-react';
import { gitApi } from '../api';
import { useApp } from '../context/AppContext';
import type { ForcePushPreview } from '../types';
import { capabilityOf } from '../lib/capabilities';
import { absoluteTime, relativeTime } from '../lib/format';
import { ModalShell } from './Modal';

export function ForcePushModal({ onClose }: { onClose: () => void }) {
  const { repo, syncing, runSync } = useApp();
  const forceCap = capabilityOf(repo, 'forcePush');
  const [preview, setPreview] = useState<ForcePushPreview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    setAcknowledged(false);
    if (!repo.upstream || repo.upstreamGone) {
      setPreview(null);
      setLoading(false);
      return () => { alive = false; };
    }
    gitApi.forcePushPreview(repo.path).then((result) => {
      if (!alive) return;
      setPreview(result);
      setLoading(false);
    }).catch((caught) => {
      if (!alive) return;
      setPreview(null);
      setError(caught instanceof Error ? caught.message : '读取安全强推预览失败');
      setLoading(false);
    });
    return () => { alive = false; };
  }, [repo.path, repo.upstream, repo.upstreamGone, tick]);

  const blocked = !forceCap.enabled;
  const canConfirm = Boolean(
    preview && preview.needsForce && preview.discarded.total > 0 && acknowledged
    && !loading && !error && !blocked && syncing === null,
  );
  const confirmHint = syncing !== null
    ? '同步任务进行中'
    : blocked
      ? (forceCap.reason || '当前状态下不能安全强推。')
      : !preview
        ? '正在读取安全强推预览'
        : !preview.needsForce
          ? '当前分支无需强推'
          : !acknowledged
            ? '请先勾选确认将覆盖上述远端提交'
            : '仅使用带显式 lease 的 --force-with-lease 推送当前已配置上游';

  function handleConfirm() {
    if (!canConfirm || !preview || syncing !== null) return;
    void runSync('force-push', preview.remoteName, { expectedOid: preview.lease.oid, confirm: true });
    onClose();
  }

  return (
    <ModalShell
      title="安全强推（force-with-lease）"
      description="只更新当前分支已配置的上游，并用显式 lease 防止覆盖确认之后出现的新提交。"
      onClose={() => { if (syncing === null) onClose(); }}
      size="md"
      tone="danger"
      icon={<ShieldAlert size={19} />}
    >
      <div className="modal-form force-push-modal">
        {!forceCap.enabled ? (
          <div className="inline-warning" role="status">
            <AlertTriangle size={16} aria-hidden="true" />
            <span>{forceCap.reason || '当前状态下不能安全强推。'}</span>
          </div>
        ) : null}
        {loading ? (
          <div className="force-push-loading" role="status" aria-live="polite">
            <LoaderCircle size={16} className="spin" aria-hidden="true" />
            <span>正在读取远端 lease 与将被覆盖的提交…</span>
          </div>
        ) : null}
        {error ? (
          <div className="form-error" role="alert">
            <CircleAlert size={17} aria-hidden="true" />
            <div className="form-error__copy"><strong>{error}</strong></div>
          </div>
        ) : null}
        {preview ? (
          <>
            <section className="force-push-summary" aria-label="安全强推概要">
              <div className="force-push-route">
                <code>{preview.branch}</code>
                <ArrowRight size={14} aria-hidden="true" />
                <code>{preview.upstream}</code>
              </div>
              <dl className="force-push-facts">
                <div>
                  <dt>本地提交</dt>
                  <dd><code>{preview.local.short}</code><span>{preview.local.subject}</span></dd>
                </div>
                <div>
                  <dt>远端当前提交</dt>
                  <dd><code>{preview.remote.short}</code><span>{preview.remote.subject}</span></dd>
                </div>
                <div className="force-push-facts__lease">
                  <dt>远端 lease（将随命令传入）</dt>
                  <dd>
                    <code className="force-push-lease">{preview.leaseFlag}</code>
                    <small>
                      来自远程跟踪引用 <code>{preview.trackingRef || preview.lease.trackingRef}</code>。
                      若远端在最近一次获取后又有新提交，Git 会拒绝推送，不会覆盖未确认的提交。
                    </small>
                  </dd>
                </div>
              </dl>
            </section>
            <section className="force-push-discarded" aria-labelledby="force-push-discarded-heading">
              <h3 id="force-push-discarded-heading">
                <GitCommitHorizontal size={16} aria-hidden="true" />
                将被覆盖的远端提交
                <span className="force-push-discarded__count">{preview.discarded.total}</span>
              </h3>
              {preview.discarded.commits.length > 0 ? (
                <ul className="force-push-commits">
                  {preview.discarded.commits.map((commit) => (
                    <li key={commit.hash}>
                      <code>{commit.short}</code>
                      <span className="force-push-commits__subject">{commit.subject}</span>
                      <small title={absoluteTime(commit.date)}>{commit.author} · {relativeTime(commit.date)}</small>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="force-push-empty">没有需要覆盖的远端提交。</p>
              )}
              {preview.discarded.truncated ? (
                <p className="force-push-more">只显示最近的 {preview.discarded.commits.length} 个提交，共 {preview.discarded.total} 个将被覆盖。</p>
              ) : null}
            </section>
            {!preview.needsForce ? (
              <div className="modal-info"><ShieldAlert size={16} aria-hidden="true" /><span>当前分支可以直接快进推送，无需安全强推。</span></div>
            ) : (
              <div className="inline-warning">
                <AlertTriangle size={16} aria-hidden="true" />
                <span>强推会改写远端分支历史并移除以上远端提交。Gitrail 只使用带显式 lease 的 <code>--force-with-lease</code>，绝不使用裸 <code>--force</code>；推送失败不会自动重试。</span>
              </div>
            )}
            <label className="checkbox-row force-push-ack" htmlFor="force-push-ack">
              <input
                id="force-push-ack"
                type="checkbox"
                checked={acknowledged}
                onChange={(event) => setAcknowledged(event.target.checked)}
                disabled={!preview.needsForce || loading || Boolean(error) || syncing !== null}
              />
              <span>
                <strong>我已确认将覆盖上述远端提交</strong>
                <small>我了解远端分支历史会被改写；lease 基于最近一次获取的远程跟踪状态，可以通过“获取更新 + 刷新预览”确认最新状态。</small>
              </span>
            </label>
          </>
        ) : null}
        <div className="modal__actions">
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={syncing !== null}>取消</button>
          {repo.upstream && !repo.upstreamGone ? (
            <button type="button" className="btn btn--secondary" onClick={() => setTick((value) => value + 1)} disabled={loading || syncing !== null}>
              <RefreshCw size={14} className={loading ? 'spin' : ''} aria-hidden="true" />刷新预览
            </button>
          ) : null}
          <button
            type="button"
            className="btn btn--danger force-push-confirm"
            onClick={handleConfirm}
            disabled={!canConfirm}
            title={confirmHint}
          >
            <ShieldAlert size={15} aria-hidden="true" />安全强推并覆盖
          </button>
        </div>
      </div>
    </ModalShell>
  );
}
