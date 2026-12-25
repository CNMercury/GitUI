import { avatarTone, cn, initials } from '../lib/format';

export function Avatar({ name, size = 28, className }: { name?: string | null; size?: number; className?: string }) {
  return (
    <span
      className={cn('avatar', 'avatar--tone-' + avatarTone(name), className)}
      style={{ width: size, height: size, fontSize: Math.max(10, Math.round(size * 0.4)) }}
      aria-hidden="true"
    >
      {initials(name)}
    </span>
  );
}
