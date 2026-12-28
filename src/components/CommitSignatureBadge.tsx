import { Shield, ShieldAlert, ShieldCheck, ShieldX } from 'lucide-react';
import type { CommitSignature } from '../types';
import { describeSignature } from '../lib/signing';

export function CommitSignatureBadge({ signature }: { signature: CommitSignature }) {
  const view = describeSignature(signature);
  const Icon = signature.status === 'valid' ? ShieldCheck
    : signature.status === 'invalid' ? ShieldX
      : signature.status === 'unverified' ? ShieldAlert
        : Shield;
  return (
    <div
      className={'commit-signature commit-signature--' + signature.status}
      role="status"
      data-signature-status={signature.status}
      data-signature-reason={signature.reason || undefined}
      title={view.tooltip || undefined}
    >
      <Icon size={16} aria-hidden="true" />
      <div className="commit-signature__copy">
        <strong>
          {view.label}
          {view.formatLabel ? <span className="commit-signature__format">{view.formatLabel}</span> : null}
        </strong>
        <small>{view.detail}</small>
      </div>
    </div>
  );
}
