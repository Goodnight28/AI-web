import type { ComputerManifest, ComputerRoot } from '../../server/src/computer/protocol.ts';
import type { LocalMcpConfig } from '../../server/src/computer/mcp.ts';
import type { DesktopControl } from './desktop-config.ts';
import type { DesktopPermissions } from './desktop.ts';
import type { ChatState } from './chat-view.ts';
import type { UpdateState } from './update-core.ts';
import type { VpsSetupState } from './vps-setup.ts';

export type Theme = 'light' | 'dark' | 'system';
export type Section = 'overview' | 'folders' | 'mcps' | 'preferences';
export type Workspace = 'chat' | 'mac' | 'preferences';
export interface Appearance { theme: Theme; minimizeToMenu: boolean }
export const DEFAULT_APPEARANCE: Appearance = { theme: 'system', minimizeToMenu: true };
export function readAppearance(value: Partial<Appearance> | undefined): Appearance {
  return {
    theme: value?.theme === 'light' || value?.theme === 'dark' ? value.theme : 'system',
    minimizeToMenu: value?.minimizeToMenu !== false,
  };
}
export interface Settings {
  id: string; name: string; host: string; sshUser: string; cliPath: string;
  roots: ComputerRoot[]; commands: boolean; login: boolean; mcps: LocalMcpConfig[];
  appearance: Appearance;
  desktopControl: DesktopControl;
  webUrl: string; autoCheckUpdates: boolean;
}
export interface Snapshot {
  settings: Settings; manifest: ComputerManifest; state: string; error: string;
  resolvedTheme: 'light' | 'dark'; connectionWanted: boolean; version: string;
  desktop: DesktopPermissions;
  chat: ChatState; workspace: Workspace; update: UpdateState;
  preferencesPage?: 'app' | 'accounts'; accounts?: ChatState;
  vps: VpsSetupState;
}
export interface Bridge {
  initialAppearance: { theme: 'light' | 'dark' };
  state(): Promise<Snapshot>; profiles(): Promise<string[]>; save(settings: Settings): Promise<Snapshot>;
  preferences(patch: Partial<Appearance>): Promise<Snapshot>;
  desktopControl(patch: { enabled?: boolean; input?: boolean }): Promise<Snapshot>;
  desktopPermission(kind: 'screen' | 'input' | 'refresh'): Promise<Snapshot>;
  workspace(value: Workspace): Promise<Snapshot>;
  settingsPage(value: 'app' | 'accounts'): Promise<Snapshot>;
  site(url: string): Promise<Snapshot>;
  vpsPickKey(): Promise<string | null>;
  vpsMobile(target: { site: string; port: number; identityFile?: string }): Promise<Snapshot>;
  vpsInstall(target: { host: string; port: number; identityFile?: string }): Promise<Snapshot>;
  vpsAccount(account: { username: string; password: string; code: string }): Promise<Snapshot>;
  chatReload(): Promise<Snapshot>;
  browserLogin(action: 'start' | 'open' | 'cancel'): Promise<Snapshot>;
  update(action: 'check' | 'download' | 'install' | 'dismiss-whats-new'): Promise<Snapshot>;
  autoUpdates(enabled: boolean): Promise<Snapshot>;
  addRoot(): Promise<Snapshot>; openRoot(id: string): Promise<void>; discover(): Promise<Snapshot>;
  mcpReconnect(id: string): Promise<Snapshot>;
  connect(): Promise<Snapshot>; disconnect(): Promise<Snapshot>;
  onState(callback: (state: Snapshot) => void): () => void;
  onNavigate(callback: (section: Section) => void): () => void;
}
