import type { RepoInfo } from '../types';

export type DraftText = { title: string; description: string };
export type CommitDraft = DraftText & { headHash: string | null };
export type DraftSnapshot = { draft: CommitDraft | null; memoryOnly: boolean };

// A cleared entry also shadows stale storage if the browser rejects removeItem.
const snapshots = new Map<string, DraftSnapshot>();

export function hasMemoryDraft() {
  return Array.from(snapshots.values()).some((entry) => entry.memoryOnly && entry.draft);
}

export function draftKey(repo: RepoInfo) {
  // The service has already resolved the worktree with realpath. Preserve case
  // for case-sensitive volumes and branch names.
  const ref = repo.detached ? 'detached:' + repo.head?.hash : 'refs/heads/' + repo.branch;
  return 'gitrail.commitDraft.v1:' + encodeURIComponent(repo.path + '\0' + ref);
}

export function loadCommitDraft(repo: RepoInfo): DraftSnapshot {
  const key = draftKey(repo);
  const cached = snapshots.get(key);
  if (cached) return cached;
  const snapshot: DraftSnapshot = { draft: null, memoryOnly: false };
  try {
    const raw = window.sessionStorage.getItem(key);
    if (raw) {
      const value = JSON.parse(raw);
      if (typeof value?.title === 'string' && typeof value.description === 'string'
        && (value.headHash === null || typeof value.headHash === 'string')) {
        snapshot.draft = { title: value.title, description: value.description, headHash: value.headHash };
      }
    }
  } catch { snapshot.memoryOnly = true; }
  snapshots.set(key, snapshot);
  return snapshot;
}

export function saveCommitDraft(repo: RepoInfo, text: DraftText | null, headHash = repo.head?.hash ?? null): DraftSnapshot {
  const key = draftKey(repo);
  const draft = text && (text.title || text.description)
    ? { title: text.title, description: text.description, headHash }
    : null;
  const snapshot = { draft, memoryOnly: false };
  snapshots.set(key, snapshot);
  try {
    if (draft) window.sessionStorage.setItem(key, JSON.stringify(draft));
    else window.sessionStorage.removeItem(key);
  } catch { snapshot.memoryOnly = true; }
  return snapshot;
}

export function clearSubmittedDraft(repo: RepoInfo, submitted: DraftSnapshot) {
  // A request may finish after a user has reopened the form and typed more.
  if (snapshots.get(draftKey(repo)) === submitted) return saveCommitDraft(repo, null);
  return loadCommitDraft(repo);
}
