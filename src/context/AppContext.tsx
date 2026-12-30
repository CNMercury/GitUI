import { createContext, useContext, type ReactNode } from 'react';
import type { CommitTarget, PageId, RebaseCompletion, RecentRepo, RepoInfo, RollbackReceipt, TaskSnapshot, ToastTone } from '../types';


export interface ConfirmOptions {
  title: string;
  description?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: 'default' | 'danger' | 'accent';
  details?: ReactNode;
  action: () => Promise<void>;
}

export type ModalSpec =
  | ({ type: 'confirm' } & ConfirmOptions)
  | { type: 'rollback'; target: CommitTarget }
  | { type: 'branch-create'; startPoint?: string; startLabel?: string; initialName?: string }
  | { type: 'tag-create'; target?: string; targetLabel?: string; initialName?: string }
  | { type: 'stash-create' }
  | { type: 'rename-branch'; oldName: string }
  | { type: 'file-history'; file: string; rev?: string; revLabel?: string; all?: boolean }
  | { type: 'blame'; file: string; rev?: string; revLabel?: string }
  | { type: 'rebase'; base?: string; startHash?: string }
  | { type: 'rebase-complete'; completion: RebaseCompletion }
  | { type: 'force-push' }
  | { type: 'bisect' };

export interface AppContextValue {
  repo: RepoInfo;
  version: number;
  historyVersion: number;
  refresh: (scope?: 'all' | 'worktree') => Promise<RepoInfo | null>;
  refreshingRepo: boolean;
  stale: boolean;
  watchPaused: boolean;
  openSettings: () => void;
  navigate: (page: PageId) => void;
  viewCommit: (hash: string) => void;
  focusCommit: string | null;
  clearFocusCommit: () => void;
  toast: (message: string, tone?: ToastTone) => void;
  openModal: (modal: ModalSpec) => void;
  closeModal: () => void;
  confirm: (options: ConfirmOptions) => void;
  theme: 'light' | 'dark';
  themePreference: 'light' | 'dark' | 'system';
  setTheme: (theme: 'light' | 'dark' | 'system') => void;
  sidebarOpen: boolean;
  setSidebarOpen: (open: boolean) => void;
  openPalette: () => void;
  runSync: (action: 'fetch' | 'pull' | 'push' | 'force-push', remoteName?: string, options?: { expectedOid?: string; confirm?: boolean }) => Promise<void>;
  syncing: string | null;
  syncTask: TaskSnapshot | null;
  cancelSync: () => Promise<void>;
  recents: RecentRepo[];
  switchRepo: (path: string) => Promise<void>;
  openLanding: () => void;
  rollbackReceipt: RollbackReceipt | null;
  setRollbackReceipt: (receipt: RollbackReceipt | null) => void;
}

export const AppContext = createContext<AppContextValue | null>(null);

export function useApp(): AppContextValue {
  const value = useContext(AppContext);
  if (!value) throw new Error('useApp must be used inside AppContext');
  return value;
}
