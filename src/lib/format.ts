export function cn(...values: Array<string | false | null | undefined>): string {
  return values.filter(Boolean).join(' ');
}

const rtf = new Intl.RelativeTimeFormat('zh-CN', { numeric: 'auto' });

export function relativeTime(iso?: string | null, now = Date.now()): string {
  if (!iso) return '未知时间';
  const timestamp = new Date(iso).getTime();
  if (Number.isNaN(timestamp)) return iso;
  const seconds = Math.round((timestamp - now) / 1000);
  if (seconds > -45) return '刚刚';
  const minutes = Math.round(seconds / 60);
  if (minutes > -60) return rtf.format(minutes, 'minute');
  const hours = Math.round(seconds / 3600);
  if (hours > -24) return rtf.format(hours, 'hour');
  const days = Math.round(seconds / 86400);
  if (days > -30) return rtf.format(days, 'day');
  const months = Math.round(days / 30);
  if (months > -12) return rtf.format(months, 'month');
  return rtf.format(Math.round(days / 365), 'year');
}

function pad2(value: number) { return String(value).padStart(2, '0'); }

export function absoluteTime(iso?: string | null, options: { seconds?: boolean } = {}): string {
  if (!iso) return '未知时间';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const base = date.getFullYear() + '年' + (date.getMonth() + 1) + '月' + date.getDate() + '日 ' + pad2(date.getHours()) + ':' + pad2(date.getMinutes());
  return options.seconds ? base + ':' + pad2(date.getSeconds()) : base;
}

export function shortDate(iso?: string | null): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return (date.getMonth() + 1) + '月' + date.getDate() + '日';
}

export function timeOnly(iso?: string | null): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return pad2(date.getHours()) + ':' + pad2(date.getMinutes());
}

export function initials(name?: string | null): string {
  const value = (name || '?').trim();
  if (!value) return '?';
  const first = Array.from(value)[0] || '?';
  return first.toUpperCase();
}

export function avatarTone(name?: string | null): number {
  const value = name || '?';
  let hash = 0;
  for (let i = 0; i < value.length; i++) hash = (hash * 31 + value.charCodeAt(i)) >>> 0;
  return hash % 6;
}

export function basename(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  return normalized.split('/').filter(Boolean).pop() || filePath;
}

export function dirname(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const index = normalized.lastIndexOf('/');
  return index === -1 ? '' : normalized.slice(0, index);
}

export function middleShort(value: string, keep = 7): string {
  if (value.length <= keep * 2 + 1) return value;
  return value.slice(0, keep) + '…' + value.slice(-4);
}

export function fileStatusLabel(file: { x: string; y: string; untracked?: boolean; conflicted?: boolean }): string {
  if (file.conflicted) return '冲突';
  if (file.untracked) return '新文件';
  if (file.x === 'R') return '重命名';
  if (file.x === 'D' || file.y === 'D') return '已删除';
  if (file.x === 'A') return '新增';
  if (file.x === 'M' || file.y === 'M') return '已修改';
  if (file.x === 'C') return '已复制';
  return '已更改';
}

export function fileStatusCode(file: { x: string; y: string; untracked?: boolean; conflicted?: boolean }): string {
  if (file.conflicted) return '!';
  if (file.untracked) return 'U';
  if (file.x === 'R') return 'R';
  if (file.x === 'A') return 'A';
  if (file.x === 'D' || file.y === 'D') return 'D';
  return 'M';
}

export function replaceHome(path: string): string {
  return path;
}

export function commitBodyPreview(body: string, max = 240): string {
  const cleaned = body.trim();
  if (cleaned.length <= max) return cleaned;
  return cleaned.slice(0, max) + '…';
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return Math.round(bytes) + ' B';
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) { value /= 1024; index += 1; }
  const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return value.toFixed(digits).replace(/\.0+$|(\.\d*?)0+$/, '$1') + ' ' + units[index];
}
