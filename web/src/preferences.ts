// The language and theme: they follow the browser and the system until the user chooses in the UI;
// a choice is stored in `localStorage`, per device (design/frontend.md#preferences).
import { defineCustomClientStrategy, isLocale, type Locale, setLocale } from './paraglide/runtime';

export const LOCALE_KEY = 'playground-cc.locale';
export const THEME_KEY = 'playground-cc.theme';
export const PLAY_SPEED_KEY = 'playground-cc.memory.speed';
export const MEMORY_IO_KEY = 'playground-cc.memory.io';
export const MEMORY_DETAIL_KEY = 'playground-cc.memory.detail';

export const THEMES = ['system', 'light', 'dark'] as const;
export type Theme = (typeof THEMES)[number];

export const PLAY_SPEEDS = [0.25, 0.5, 1, 2] as const;
export type PlaySpeed = (typeof PLAY_SPEEDS)[number];
export const DEFAULT_PLAY_SPEED: PlaySpeed = 0.5;

export const MEMORY_DETAIL_LEVELS = ['minimal', 'detailed'] as const;
export type MemoryDetailLevel = (typeof MEMORY_DETAIL_LEVELS)[number];
export const DEFAULT_MEMORY_DETAIL: MemoryDetailLevel = 'minimal';

/** A stored value, or undefined when there is none or `localStorage` is unavailable. */
function read(key: string): string | undefined {
  try {
    return localStorage.getItem(key) ?? undefined;
  } catch {
    return undefined;
  }
}

/** Stores a value; when `localStorage` is unavailable or full, the choice lasts only for the page. */
function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // The choice still applies until the page is closed.
  }
}

/** The choices made on this page, which outlive a `localStorage` that cannot store them. */
const chosen: {
  locale?: Locale;
  theme?: Theme;
  playSpeed?: PlaySpeed;
  memoryIo?: boolean;
  memoryDetail?: MemoryDetailLevel;
} = {};

/**
 * The language strategy before the browser's (project.inlang/paraglide.config.ts): the language
 * chosen in the UI. Paraglide's own `setLocale` calls are not choices, so they store nothing.
 */
defineCustomClientStrategy('custom-preference', {
  getLocale: () => {
    const stored = chosen.locale ?? read(LOCALE_KEY);
    return stored !== undefined && isLocale(stored) ? stored : undefined;
  },
  setLocale: () => {},
});

export function chooseLocale(locale: Locale): void {
  chosen.locale = locale;
  write(LOCALE_KEY, locale);
  setLocale(locale, { reload: false });
}

/** The theme chosen, or `system`; a stored value outside the allowed ones is ignored. */
export function storedTheme(): Theme {
  const stored = chosen.theme ?? read(THEME_KEY);
  return THEMES.find((theme) => theme === stored) ?? 'system';
}

export function chooseTheme(theme: Theme): void {
  chosen.theme = theme;
  write(THEME_KEY, theme);
}

/** The memory view play speed chosen, or `0.5`; a stored value outside the allowed ones is ignored. */
export function storedPlaySpeed(): PlaySpeed {
  if (chosen.playSpeed !== undefined) return chosen.playSpeed;
  const stored = read(PLAY_SPEED_KEY);
  return PLAY_SPEEDS.find((speed) => String(speed) === stored) ?? DEFAULT_PLAY_SPEED;
}

export function choosePlaySpeed(speed: PlaySpeed): void {
  chosen.playSpeed = speed;
  write(PLAY_SPEED_KEY, String(speed));
}

/** Whether memory view interactive I/O is enabled; `false` by default and for invalid values. */
export function storedMemoryIo(): boolean {
  if (chosen.memoryIo !== undefined) return chosen.memoryIo;
  return read(MEMORY_IO_KEY) === 'true';
}

export function chooseMemoryIo(enabled: boolean): void {
  chosen.memoryIo = enabled;
  write(MEMORY_IO_KEY, String(enabled));
}

/** The memory view detail level chosen, or `minimal`; invalid stored values are ignored. */
export function storedMemoryDetail(): MemoryDetailLevel {
  if (chosen.memoryDetail !== undefined) return chosen.memoryDetail;
  const stored = read(MEMORY_DETAIL_KEY);
  return MEMORY_DETAIL_LEVELS.find((level) => level === stored) ?? DEFAULT_MEMORY_DETAIL;
}

export function chooseMemoryDetail(level: MemoryDetailLevel): void {
  chosen.memoryDetail = level;
  write(MEMORY_DETAIL_KEY, level);
}

const DARK = '(prefers-color-scheme: dark)';

/**
 * Applies a theme to the page with the `dark` class; `system` follows the system's theme, also
 * when it changes. Returns what undoes the following.
 */
export function applyTheme(theme: Theme): () => void {
  const root = document.documentElement;
  if (theme !== 'system') {
    root.classList.toggle('dark', theme === 'dark');
    return () => {};
  }
  const media = window.matchMedia(DARK);
  const apply = () => root.classList.toggle('dark', media.matches);
  apply();
  media.addEventListener('change', apply);
  return () => media.removeEventListener('change', apply);
}

/** Forgets this page's choices; for tests, which share the module. */
export function forgetChoices(): void {
  delete chosen.locale;
  delete chosen.theme;
  delete chosen.playSpeed;
  delete chosen.memoryIo;
  delete chosen.memoryDetail;
}
