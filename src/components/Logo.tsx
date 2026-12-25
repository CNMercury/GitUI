export function LogoMark({ size = 32 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 36 36" fill="none" aria-hidden="true" className="logo-mark">
      <path d="M9 27V17c0-4.5 2.8-7.5 8-7.5h8" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
      <path d="M9 19.5c0 5.3 3.7 8.5 9.5 8.5H26" stroke="var(--logo-accent, #f07a53)" strokeWidth="2.4" strokeLinecap="round" />
      <circle cx="9" cy="27" r="3.6" fill="currentColor" />
      <circle cx="25" cy="9.5" r="3.4" fill="currentColor" />
      <circle cx="26" cy="28" r="3.4" fill="var(--logo-accent, #f07a53)" />
      <circle cx="9" cy="27" r="1.4" fill="var(--logo-cut, #10231c)" />
      <circle cx="25" cy="9.5" r="1.3" fill="var(--logo-cut, #10231c)" />
    </svg>
  );
}

export function Wordmark() {
  return (
    <span className="wordmark">
      <span>gitrail</span><b>.</b>
    </span>
  );
}
