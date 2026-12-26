import { Cloud, GitBranch, Tag } from 'lucide-react';
import type { CommitRef } from '../types';
import { cn } from '../lib/format';

export function RefBadge({ reference, muted = false }: { reference: CommitRef; muted?: boolean }) {
  const Icon = reference.type === 'tag' ? Tag : reference.type === 'remote' ? Cloud : GitBranch;
  const label = reference.type === 'tag' ? '标签 ' : reference.type === 'remote' ? '远程分支 ' : reference.type === 'branch' ? '分支 ' : '引用 ';
  return (
    <span
      className={cn('ref-badge', 'ref-badge--' + reference.type, reference.current && 'ref-badge--current', muted && 'is-muted')}
      title={label + reference.name}
    >
      <Icon size={11} strokeWidth={2.3} aria-hidden="true" />
      <span className="ref-badge__name">{reference.name}</span>
    </span>
  );
}

export function CurrentBranchPill({ name, detached, compact = false }: { name: string | null; detached?: boolean; compact?: boolean }) {
  return (
    <span className={cn('branch-chip', compact && 'branch-chip--compact')}>
      <GitBranch size={14} aria-hidden="true" />
      <span>{detached ? 'HEAD 分离' : (name || '未命名分支')}</span>
    </span>
  );
}
