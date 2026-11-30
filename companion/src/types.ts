import type { ComputerManifest, ComputerRoot } from '../../server/src/computer/protocol.ts';
import type { LocalMcpConfig } from '../../server/src/computer/mcp.ts';
import type { DesktopControl } from './desktop-config.ts';
import type { DesktopPermissions } from './desktop.ts';

export type Theme = 'light' | 'dark' | 'system';
export type Section = 'overview' | 'folders' | 'mcps' | 'preferences';
export interface Appearance { theme: Theme; compact: boolean; minimizeToMenu: boolean }
export const DEFAULT_APPEARANCE: Appearance = { theme: 'system', compact: false, minimizeToMenu: true };
export function readAppearance(value: Partial<Appearance> | undefined): Appearance {
  return {
    theme: value?.theme === 'light' || value?.theme === 'dark' ? value.theme : 'system',
    compact: value?.compact === true,
    minimizeToMenu: value?.minimizeToMenu !== false,
  };
}
export interface Settings {
  id: string; name: string; host: string; sshUser: string; cliPath: string;
  roots: ComputerRoot[]; commands: boolean; login: boolean; mcps: LocalMcpConfig[];
  appearance: Appearance;
  desktopControl: DesktopControl;
}
export interface Snapshot {
  settings: Settings; manifest: ComputerManifest; state: string; error: string;
  resolvedTheme: 'light' | 'dark'; connectionWanted: boolean; version: string;
  desktop: DesktopPermissions;
}
export interface Bridge {
  initialAppearance: { theme: 'light' | 'dark'; compact: boolean };
  state(): Promise<Snapshot>; profiles(): Promise<string[]>; save(settings: Settings): Promise<Snapshot>;
  preferences(patch: Partial<Appearance>): Promise<Snapshot>;
  desktopControl(patch: { enabled?: boolean; input?: boolean }): Promise<Snapshot>;
  desktopPermission(kind: 'screen' | 'input' | 'refresh'): Promise<Snapshot>;
  addRoot(): Promise<Snapshot>; openRoot(id: string): Promise<void>; discover(): Promise<Snapshot>;
  connect(): Promise<Snapshot>; disconnect(): Promise<Snapshot>;
  onState(callback: (state: Snapshot) => void): () => void;
  onNavigate(callback: (section: Section) => void): () => void;
}
