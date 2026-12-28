import type {
  GitHubChecksItemRef, GitHubChecksRollupState, GitHubChecksSummary,
  GitHubMergeBlocker, GitHubMergeReadiness, GitHubMergeReadinessInput, GitHubMergeReadinessVerdict,
} from '../types';

/** Unified labels shared by G4 Checks UI and G2 lifecycle/readiness UI. */
export const GITHUB_CHECKS_ROLLUP_LABELS: Record<GitHubChecksRollupState, string> = {
  success: '全部通过',
  failure: '存在失败',
  pending: '进行中',
  skipped: '已跳过',
  unchecked: '未检查',
  unknown: '状态未知',
};

export const GITHUB_MERGE_VERDICT_LABELS: Record<GitHubMergeReadinessVerdict, string> = {
  ready: '未发现阻断项',
  blocked: '存在阻断项',
  pending: '等待完成',
  unknown: '检查状态未知',
};

function itemNames(items: GitHubChecksItemRef[] | undefined, limit = 5): string {
  if (!Array.isArray(items) || items.length === 0) return '';
  const names: string[] = [];
  for (const item of items) {
    if (!item || typeof item.name !== 'string' || !item.name.trim()) continue;
    if (!names.includes(item.name)) names.push(item.name);
  }
  if (names.length === 0) return '';
  const shown = names.slice(0, limit).join('、');
  return names.length > limit ? shown + ' 等 ' + names.length + ' 项' : shown;
}

function checksBlocker(code: string, label: string, detail: string, severity: GitHubMergeBlocker['severity'], items?: GitHubChecksItemRef[]): GitHubMergeBlocker {
  return {
    code, label, detail, severity, source: 'checks',
    ...(Array.isArray(items) && items.length > 0 ? { items } : {}),
  };
}

function checksBlockers(checks: GitHubChecksSummary | null | undefined): GitHubMergeBlocker[] {
  if (!checks) {
    return [checksBlocker('CHECKS_UNAVAILABLE', '未检查', '尚未读取 Checks 与提交状态，或读取失败；未检查不代表检查通过。', 'unknown')];
  }
  const issues = Array.isArray(checks.issues) ? checks.issues : [];
  const failures = issues.filter((item) => item && item.state === 'failure');
  const pending = issues.filter((item) => item && item.state === 'pending');
  const unknown = issues.filter((item) => item && item.state === 'unknown');
  const notes = Array.isArray(checks.notes) ? checks.notes.filter((note) => typeof note === 'string' && note.trim()) : [];
  const counts = checks.counts || { total: 0, success: 0, failure: 0, pending: 0, skipped: 0, neutral: 0, unknown: 0 };
  const blockers: GitHubMergeBlocker[] = [];

  if (checks.state === 'failure' || counts.failure > 0) {
    const failingCount = counts.failure || failures.length;
    const names = itemNames(failures);
    blockers.push(checksBlocker('CHECKS_FAILED', '检查未通过',
      '有 ' + failingCount + ' 项 Checks 或提交状态未通过' + (names ? '：' + names : '') + '。请修复后重新推送提交，或到 GitHub 查看详情；Gitrail 不会重跑检查。',
      'blocked', failures));
  }
  if (checks.state === 'pending' || counts.pending > 0) {
    const pendingCount = counts.pending || pending.length;
    const names = itemNames(pending);
    blockers.push(checksBlocker('CHECKS_PENDING', '检查进行中',
      '有 ' + pendingCount + ' 项检查仍在排队或进行中' + (names ? '：' + names : '') + '。请等待 GitHub 完成后再刷新。',
      'pending', pending));
  }
  if (checks.state === 'unknown' || counts.unknown > 0) {
    const unknownCount = counts.unknown || unknown.length;
    const names = itemNames(unknown);
    blockers.push(checksBlocker('CHECKS_UNKNOWN', '检查状态未知',
      '有 ' + unknownCount + ' 项检查返回了无法识别的状态' + (names ? '：' + names : '') + '。已按未知处理，不代表检查通过，请到 GitHub 查看详情。',
      'unknown', unknown));
  }
  if (checks.state === 'unchecked' || checks.complete === false) {
    const noItems = checks.total === 0;
    const detail = notes.length > 0
      ? notes[0]
      : noItems
        ? '这个提交没有可读取的 Checks 或提交状态（可能仓库未配置检查）。未检查不代表通过，是否可以合并仍以 GitHub 分支保护规则为准，请到 GitHub 查看。'
        : 'Checks 或提交状态无法完整读取。已按“未检查”处理，不代表检查通过，请到 GitHub 查看或稍后刷新。';
    blockers.push(checksBlocker('CHECKS_UNCHECKED', '未检查', detail, 'unknown'));
  }
  return blockers;
}

function pullBlockers(pr: GitHubMergeReadinessInput['pullRequest']): GitHubMergeBlocker[] {
  const blockers: GitHubMergeBlocker[] = [];
  const push = (code: string, label: string, detail: string, severity: GitHubMergeBlocker['severity'], source: GitHubMergeBlocker['source'] = 'pull') => {
    blockers.push({ code, label, detail, severity, source });
  };
  if (pr.merged) {
    push('PR_MERGED', 'Pull Request 已合并', '这个 Pull Request 已经合并，无需再次合并。', 'blocked');
  } else if (pr.state !== 'open') {
    push('PR_CLOSED', 'Pull Request 未开放', '当前状态为 ' + (pr.state || '未知') + '，只有开放的 Pull Request 可以合并。', 'blocked');
  }
  if (pr.draft) {
    push('PR_DRAFT', '草稿 Pull Request', '草稿状态的 Pull Request 不能合并，请先标记为可审阅。', 'blocked');
  }
  if (pr.mergeable === false) {
    push('MERGE_CONFLICT', '存在合并冲突', '当前分支与目标分支存在冲突，需要先解决冲突才能合并。', 'blocked');
  } else if (pr.mergeable !== true) {
    push('MERGEABILITY_UNKNOWN', '合并状态计算中', 'GitHub 尚未计算完成或无法返回合并性，请稍后刷新。', 'pending');
  }
  const mergeState = typeof pr.mergeableState === 'string' ? pr.mergeableState.trim().toLowerCase() : '';
  if (mergeState === 'dirty' && !blockers.some((entry) => entry.code === 'MERGE_CONFLICT')) {
    push('MERGE_CONFLICT', '存在合并冲突', '当前分支与目标分支存在冲突，需要先解决冲突才能合并。', 'blocked');
  } else if (mergeState === 'blocked') {
    push('BRANCH_PROTECTION_BLOCKED', '分支保护阻止合并', 'GitHub 报告该 Pull Request 被分支保护规则阻止（可能缺少必需审查或必需状态检查）。Gitrail 不会绕过分支保护，请在 GitHub 完成要求后再合并。', 'blocked', 'branch_protection');
  } else if (mergeState === 'behind') {
    push('BRANCH_BEHIND', '分支落后于目标分支', '当前分支落后于目标分支；请先同步目标分支的更新，Gitrail 不会绕过分支保护。', 'blocked', 'branch_protection');
  } else if (mergeState === 'unstable') {
    push('MERGE_STATE_UNSTABLE', '检查结果不稳定', 'GitHub 报告当前合并状态为 unstable：存在未通过或未完成的检查，暂不适合合并，请到 GitHub 查看详情。', 'blocked', 'checks');
  } else if (mergeState === 'draft' && !pr.draft) {
    push('PR_DRAFT', '草稿 Pull Request', '草稿状态的 Pull Request 不能合并，请先标记为可审阅。', 'blocked');
  } else if (mergeState === 'unknown') {
    push('MERGE_STATE_UNKNOWN', '合并状态未知', 'GitHub 尚未确定合并状态（mergeable_state=unknown），请稍后刷新。', 'pending');
  } else if (mergeState === 'has_hooks') {
    push('BRANCH_HOOKS', '仓库钩子可能拦截合并', '目标仓库配置了 pre-receive 钩子，合并仍可能被服务器端钩子拒绝；请在 GitHub 确认。', 'pending', 'branch_protection');
  } else if (mergeState && mergeState !== 'clean') {
    push('MERGE_STATE_UNKNOWN', '合并状态未知', 'GitHub 返回了无法识别的合并状态（mergeable_state=' + pr.mergeableState + '），请到 GitHub 确认。', 'unknown');
  }
  return blockers;
}

function appendExtraBlockers(blockers: GitHubMergeBlocker[], extraBlockers: GitHubMergeBlocker[] | undefined): void {
  if (!Array.isArray(extraBlockers)) return;
  for (const extra of extraBlockers) {
    if (!extra || typeof extra !== 'object' || typeof extra.code !== 'string' || !extra.code) continue;
    if (blockers.some((entry) => entry.code === extra.code)) continue;
    const severity = extra.severity === 'pending' || extra.severity === 'unknown' ? extra.severity : 'blocked';
    const source = extra.source === 'pull' || extra.source === 'checks' || extra.source === 'reviews' || extra.source === 'branch_protection' ? extra.source : 'other';
    blockers.push({
      code: extra.code,
      label: typeof extra.label === 'string' && extra.label ? extra.label : extra.code,
      detail: typeof extra.detail === 'string' ? extra.detail : '',
      severity,
      source,
      ...(Array.isArray(extra.items) ? { items: extra.items } : {}),
    });
  }
}

function verdictFromBlockers(blockers: GitHubMergeBlocker[], otherwiseReady: boolean): GitHubMergeReadinessVerdict {
  if (blockers.some((entry) => entry.severity === 'blocked')) return 'blocked';
  if (blockers.some((entry) => entry.severity === 'pending')) return 'pending';
  if (blockers.some((entry) => entry.severity === 'unknown')) return 'unknown';
  return otherwiseReady ? 'ready' : 'unknown';
}

/**
 * Unified merge-readiness judgement shared by G4 Checks UI and G2 merge/close UI.
 * `ready` is true only when mergeable === true, checks were fully and successfully
 * verified (success/skipped — never unchecked/unknown), and no blocker remains.
 */
export function evaluateMergeReadiness(input: GitHubMergeReadinessInput): GitHubMergeReadiness {
  const pr = input?.pullRequest || { state: 'open', draft: false, merged: false, mergeable: null, mergeableState: null };
  const checks = input?.checks || null;
  const blockers = [...pullBlockers(pr), ...checksBlockers(checks)];
  appendExtraBlockers(blockers, input?.extraBlockers);
  const checksVerified = Boolean(checks && (checks.state === 'success' || checks.state === 'skipped') && checks.complete !== false);
  const baseReady = pr.mergeable === true && checksVerified;
  const verdict = verdictFromBlockers(blockers, baseReady);
  return {
    ready: verdict === 'ready',
    verdict,
    checksState: checks ? checks.state : 'unchecked',
    blockers,
    checks,
  };
}

/** Append review/lifecycle blockers (for example from G2) and recompute verdict/ready. */
export function combineMergeReadiness(readiness: GitHubMergeReadiness, extraBlockers: GitHubMergeBlocker[] = []): GitHubMergeReadiness {
  const blockers = Array.isArray(readiness.blockers) ? readiness.blockers.map((entry) => ({ ...entry })) : [];
  appendExtraBlockers(blockers, extraBlockers);
  const verdict = verdictFromBlockers(blockers, readiness.verdict === 'ready' || readiness.ready);
  return {
    ...readiness,
    blockers,
    verdict,
    ready: verdict === 'ready' && blockers.length === 0 && readiness.checksState !== 'unchecked' && readiness.checksState !== 'unknown',
  };
}
