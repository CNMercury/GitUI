import type { ModalSpec } from '../context/AppContext';
import { BlameModal, FileHistoryModal } from './FileViews';
import { RebaseModal, RebaseRecoveryModal } from './RebaseModal';
import { ForcePushModal } from './ForcePushModal';
import { BisectModal } from './BisectModal';

export function AdvancedModal({ modal, onClose }: { modal: ModalSpec; onClose: () => void }) {
  if (modal.type === 'rebase') return <RebaseModal base={modal.base} startHash={modal.startHash} onClose={onClose} />;
  if (modal.type === 'rebase-complete') return <RebaseRecoveryModal completion={modal.completion} onClose={onClose} />;
  if (modal.type === 'bisect') return <BisectModal onClose={onClose} />;
  if (modal.type === 'file-history') return <FileHistoryModal file={modal.file} rev={modal.rev} revLabel={modal.revLabel} all={modal.all} onClose={onClose} />;
  if (modal.type === 'blame') return <BlameModal file={modal.file} rev={modal.rev} revLabel={modal.revLabel} onClose={onClose} />;
  if (modal.type === 'force-push') return <ForcePushModal onClose={onClose} />;
  return null;
}
