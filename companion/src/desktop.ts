import { createRequire } from 'node:module';
import path from 'node:path';
import { DesktopController, type DesktopDisplay, type DesktopPlatform } from './desktop-core.ts';

export interface NativeDesktop {
  status(): { accessibility: boolean; postEvents: boolean; screen: boolean; foregroundPid: number; foregroundName: string };
  requestScreen(): boolean; requestInput(): boolean;
  displays(): DesktopDisplay[];
  capture(id:number,width:number): Promise<{width:number;height:number;data:string;mimeType:string}>;
  mouse: DesktopPlatform['mouse']; scroll: DesktopPlatform['scroll']; key: DesktopPlatform['key']; text: DesktopPlatform['text'];
}
export interface DesktopPermissions { screen: string; accessibility: boolean; postEvents: boolean; error?: string }
export function createDesktop(getPolicy: () => { enabled: boolean; input: boolean }) {
  let native: NativeDesktop | undefined; let error = '';
  try { native = createRequire(import.meta.url)(path.join(import.meta.dirname, 'assets/mac-control.node')) as NativeDesktop; }
  catch (problem) { error = 'Нативный модуль управления Mac недоступен: ' + (problem as Error).message; }
  const permissions = (): DesktopPermissions => {
    const status = native?.status();
    return { screen: status?.screen ? 'granted' : 'not-determined', accessibility: status?.accessibility ?? false, postEvents: status?.postEvents ?? false, ...(error ? { error } : {}) };
  };
  const controller = new DesktopController({
    state: () => { const status = permissions(); return { ...getPolicy(), screen: status.screen === 'granted', accessibility: status.accessibility, postEvents: status.postEvents, error }; },
    displays: () => native?.displays() ?? [],
    foreground: () => { const status = native?.status(); return { pid: status?.foregroundPid ?? 0, name: status?.foregroundName ?? '' }; },
    capture: async (display: DesktopDisplay, width: number) => {
      if(!native)throw new Error(error);
      return native.capture(display.id,width);
    },
    mouse: (...args) => { if (!native) throw new Error(error); native.mouse(...args); },
    scroll: (...args) => { if (!native) throw new Error(error); native.scroll(...args); },
    key: (...args) => { if (!native) throw new Error(error); native.key(...args); },
    text: (...args) => { if (!native) throw new Error(error); native.text(...args); },
  });
  return { controller, permissions, requestScreen: () => native?.requestScreen() ?? false, requestInput: () => native?.requestInput() ?? false };
}
