import { useCallback, useEffect, useState } from 'react';

export const THEME_KEY = 'gitrail.theme';
export type ThemePreference = 'light' | 'dark' | 'system';
export function readTheme(): ThemePreference {
  try {
    const value = window.localStorage.getItem(THEME_KEY);
    if (value === 'light' || value === 'dark') return value;
  } catch {}
  return 'system';
}

export const PREFERENCES_KEY = 'gitrail.preferences';
export const PREFERENCES_EVENT = 'gitrail:preferences';
export type FontSizePreference = 'default' | 'large' | 'xlarge';
export type DensityPreference = 'comfortable' | 'compact';

export interface UserPreferences {
  initialBranch: string;
  fontSize: FontSizePreference;
  density: DensityPreference;
}

export const DEFAULT_PREFERENCES: UserPreferences = {
  initialBranch: 'main',
  fontSize: 'default',
  density: 'comfortable',
};

export const FONT_SIZE_OPTIONS: Array<{ value: FontSizePreference; label: string; description: string }> = [
  { value: 'default', label: '标准', description: '当前的紧凑阅读节奏' },
  { value: 'large', label: '较大', description: '文字与控件放大约 8%' },
  { value: 'xlarge', label: '特大', description: '文字与控件放大约 16%' },
];

export const DENSITY_OPTIONS: Array<{ value: DensityPreference; label: string; description: string }> = [
  { value: 'comfortable', label: '舒适', description: '保留充足的区块留白' },
  { value: 'compact', label: '紧凑', description: '在一屏内显示更多内容' },
];

const FONT_SIZES: FontSizePreference[] = ['default', 'large', 'xlarge'];
const DENSITIES: DensityPreference[] = ['comfortable', 'compact'];

export function isValidInitialBranch(value: string): boolean {
  const branch = value.trim();
  if (!branch || branch.length > 120 || branch === 'HEAD') return false;
  if (!/^[A-Za-z0-9._/-]+$/.test(branch)) return false;
  if (branch.startsWith('-') || branch.startsWith('/') || branch.endsWith('/') || branch.endsWith('.')) return false;
  if (branch.includes('..') || branch.includes('//')) return false;
  return branch.split('/').every((part) => part.length > 0 && !part.startsWith('.') && !part.endsWith('.lock'));
}

function normalizePreferences(value: unknown): UserPreferences {
  const record = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const branch = typeof record.initialBranch === 'string' ? record.initialBranch.trim() : '';
  return {
    initialBranch: isValidInitialBranch(branch) ? branch : DEFAULT_PREFERENCES.initialBranch,
    fontSize: FONT_SIZES.includes(record.fontSize as FontSizePreference) ? record.fontSize as FontSizePreference : DEFAULT_PREFERENCES.fontSize,
    density: DENSITIES.includes(record.density as DensityPreference) ? record.density as DensityPreference : DEFAULT_PREFERENCES.density,
  };
}

export function readPreferences(): UserPreferences {
  try {
    const raw = window.localStorage.getItem(PREFERENCES_KEY);
    if (!raw) return { ...DEFAULT_PREFERENCES };
    return normalizePreferences(JSON.parse(raw));
  } catch { return { ...DEFAULT_PREFERENCES }; }
}

export function applyPreferences(preferences: UserPreferences = readPreferences()): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.dataset.fontSize = preferences.fontSize;
  root.dataset.density = preferences.density;
}

export function writePreferences(next: UserPreferences, theme?: ThemePreference): UserPreferences {
  const saved = normalizePreferences(next);
  let previousTheme: string | null = null;
  let wroteTheme = false;
  try {
    if (theme !== undefined) {
      previousTheme = window.localStorage.getItem(THEME_KEY);
      if (previousTheme !== theme) {
        window.localStorage.setItem(THEME_KEY, theme);
        wroteTheme = true;
      }
    }
    window.localStorage.setItem(PREFERENCES_KEY, JSON.stringify(saved));
  } catch {
    // Keep compatibility with both existing keys, including on quota failures.
    if (wroteTheme) {
      try {
        if (previousTheme === null) window.localStorage.removeItem(THEME_KEY);
        else window.localStorage.setItem(THEME_KEY, previousTheme);
      } catch {
        throw new Error('保存中断，无法还原浏览器中的外观设置。请检查本地存储后重试。');
      }
    }
    throw new Error('浏览器未能保存界面偏好（本地存储不可用或空间不足），本次更改未生效。请检查隐私设置后重试。');
  }
  applyPreferences(saved);
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent(PREFERENCES_EVENT, { detail: saved }));
  }
  return saved;
}

export function usePreferences(): { preferences: UserPreferences; savePreferences: (next: UserPreferences) => UserPreferences } {
  const [preferences, setPreferences] = useState<UserPreferences>(() => readPreferences());
  useEffect(() => {
    const sync = () => setPreferences(readPreferences());
    const onPreferences = (event: Event) => setPreferences(normalizePreferences((event as CustomEvent<UserPreferences>).detail));
    window.addEventListener(PREFERENCES_EVENT, onPreferences);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(PREFERENCES_EVENT, onPreferences);
      window.removeEventListener('storage', sync);
    };
  }, []);
  const savePreferences = useCallback((next: UserPreferences) => {
    const saved = writePreferences(next);
    setPreferences(saved);
    return saved;
  }, []);
  return { preferences, savePreferences };
}

if (typeof document !== 'undefined') applyPreferences(readPreferences());
