export function desktopMode(userAgent = typeof navigator === 'undefined' ? '' : navigator.userAgent) {
  const version = /\bAIWebDesktop\/(\d+)\b/.exec(userAgent);
  const desktop = Boolean(version);
  const unified = Number(version?.[1] ?? 0) >= 2;
  return { desktop, unified, settings: unified && /\bAIWebSettings\/1\b/.test(userAgent) };
}

export function nativeTheme(): 'light' | 'dark' | undefined {
  const value = typeof window === 'undefined' ? undefined : (window as Window & { __AI_WEB_DESKTOP_THEME__?: string }).__AI_WEB_DESKTOP_THEME__;
  return desktopMode().desktop && (value === 'light' || value === 'dark') ? value : undefined;
}

export function openDesktopSettings(path: string) {
  const mode = desktopMode();
  if (!mode.unified || mode.settings || new URL(path, location.origin).pathname !== '/settings') return false;
  location.href = 'aiweb://settings/accounts';
  return true;
}
