import { contextBridge, ipcRenderer } from 'electron';
contextBridge.exposeInMainWorld('computer', {
  initialAppearance: { theme: process.argv.includes('--connect-theme=dark') ? 'dark' : 'light', compact: process.argv.includes('--connect-compact=true') },
  state: () => ipcRenderer.invoke('computer:state'),
  profiles: () => ipcRenderer.invoke('computer:profiles'),
  save: (value: unknown) => ipcRenderer.invoke('computer:save', value),
  preferences: (patch: unknown) => ipcRenderer.invoke('computer:preferences', patch),
  desktopControl: (patch: unknown) => ipcRenderer.invoke('computer:desktop-control', patch),
  desktopPermission: (kind: string) => ipcRenderer.invoke('computer:desktop-permission', kind),
  workspace: (value: string) => ipcRenderer.invoke('computer:workspace', value),
  site: (value: string) => ipcRenderer.invoke('computer:site', value),
  chatReload: () => ipcRenderer.invoke('computer:chat-reload'),
  browserLogin: (action: string) => ipcRenderer.invoke('computer:browser-login', action),
  update: (action: string) => ipcRenderer.invoke('computer:update', action),
  autoUpdates: (enabled: boolean) => ipcRenderer.invoke('computer:auto-updates', enabled),
  addRoot: () => ipcRenderer.invoke('computer:add-root'),
  openRoot: (id: string) => ipcRenderer.invoke('computer:open-root', id),
  discover: () => ipcRenderer.invoke('computer:discover'),
  connect: () => ipcRenderer.invoke('computer:connect'),
  disconnect: () => ipcRenderer.invoke('computer:disconnect'),
  onState: (callback: (value: unknown) => void) => {
    const handler = (_event: unknown, value: unknown) => callback(value);
    ipcRenderer.on('computer:state', handler);
    return () => ipcRenderer.removeListener('computer:state', handler);
  },
  onNavigate: (callback: (value: unknown) => void) => {
    const handler = (_event: unknown, value: unknown) => callback(value);
    ipcRenderer.on('computer:navigate', handler);
    ipcRenderer.send('computer:ready');
    return () => ipcRenderer.removeListener('computer:navigate', handler);
  },
});
