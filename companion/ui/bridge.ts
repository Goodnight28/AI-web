import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import type { Bridge, Snapshot, Section } from '../src/types.ts';
const request = (method: string, params?: unknown) =>
  invoke<any>('bridge', {
    method: 'computer:' + method,
    params: params ?? null,
  });
function subscribe<T>(name: string, callback: (value: T) => void) {
  let active = true;
  let stop: (() => void) | undefined;
  void listen<T>(name, (event) => {
    if (active) callback(event.payload);
  }).then((unlisten) => {
    if (active) stop = unlisten;
    else unlisten();
  });
  return () => {
    active = false;
    stop?.();
  };
}
window.computer = {
  initialAppearance: {
    theme:
      (window as unknown as { __AI_WEB_THEME__?: 'light' | 'dark' })
        .__AI_WEB_THEME__ ??
      (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'),
  },
  state: () => request('state'),
  profiles: () => request('profiles'),
  save: (value) => request('save', value),
  preferences: (value) => request('preferences', value),
  desktopControl: (value) => request('desktop-control', value),
  desktopPermission: (value) => request('desktop-permission', value),
  workspace: (value) => request('workspace', value),
  settingsPage: (value) => request('settings-page', value),
  site: (value) => request('site', value),
  vpsPickKey: () => request('vps-pick-key'),
  vpsMobile: (value) => request('vps-mobile', value),
  vpsInstall: (value) => request('vps-install', value),
  vpsAccount: (value) => request('vps-account', value),
  chatReload: () => request('chat-reload'),
  browserLogin: (value) => request('browser-login', value),
  update: (value) => request('update', value),
  autoUpdates: (value) => request('auto-updates', value),
  addRoot: () => request('add-root'),
  openRoot: (value) => request('open-root', value),
  discover: () => request('discover'),
  mcpReconnect: (value) => request('mcp-reconnect', value),
  connect: () => request('connect'),
  disconnect: () => request('disconnect'),
  onState: (callback) => subscribe<Snapshot>('computer:state', callback),
  onNavigate: (callback) => {
    const stop = subscribe<Section>('computer:navigate', callback);
    void request('ready');
    return stop;
  },
} satisfies Bridge;
document.addEventListener('mousedown', (event) => {
  if (event.button === 0 && (event.target as HTMLElement).closest('.titlebar'))
    void getCurrentWindow().startDragging();
});
