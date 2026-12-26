import type { Capability, RepoCapabilities, RepoInfo } from '../types';

/** Central helpers for the unified button availability model. */
export function allow(): Capability { return { enabled: true, reason: null }; }
export function deny(reason: string): Capability { return { enabled: false, reason }; }

/**
 * Read an action capability from the server-computed model. A small local
 * fallback keeps the UI usable against an older API that does not send it yet.
 */
export function capabilityOf(repo: RepoInfo, name: keyof RepoCapabilities): Capability {
  const value = repo.capabilities?.[name];
  if (value) return value;
  if (repo.writable === false) return deny('当前仓库为只读，无法执行写操作。');
  const needsIdle: Array<keyof RepoCapabilities> = ['pull', 'merge', 'rebase', 'cherryPick', 'revert', 'checkoutDetached', 'rollback', 'stash', 'continueOperation', 'skipOperation', 'abortOperation'];
  if (repo.operation && needsIdle.includes(name)) return deny('当前有未完成的操作，请先继续或中止它。');
  if (repo.empty && (name === 'createBranch' || name === 'merge' || name === 'rebase' || name === 'rollback')) return deny('仓库还没有提交，请先创建第一个版本。');
  return allow();
}

/** Combine multiple availability results; the first blocker wins. */
export function combined(...caps: Array<Capability | null | undefined>): Capability {
  for (const cap of caps) if (cap && !cap.enabled) return cap;
  return allow();
}

/** A local condition that must also hold for an action to be available. */
export function when(condition: boolean, reason: string): Capability {
  return condition ? allow() : deny(reason);
}

/** Convenience props for an action button: disabled + explanatory title. */
export function availabilityProps(cap: Capability): { disabled: boolean; title?: string } {
  return cap.enabled ? { disabled: false } : { disabled: true, title: cap.reason || '当前状态下不可用' };
}

/** Use a tooltip explaining why a button is disabled, without overriding enabled hints. */
export function actionTitle(cap: Capability, hint: string): string {
  return cap.enabled ? hint : (cap.reason || hint);
}
