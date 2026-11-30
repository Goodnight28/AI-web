import { randomUUID } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { textResult, type ComputerBinding, type ComputerTool, type ToolResult } from '../../server/src/computer/protocol.ts';
export { DESKTOP_MCP_ID } from './desktop-config.ts';
export const FRAME_LIFETIME_MS = 60_000;
export interface DesktopDisplay { id: number; name: string; primary: boolean; bounds: { x: number; y: number; width: number; height: number }; scaleFactor: number }
export interface DesktopState { enabled: boolean; input: boolean; screen: boolean; accessibility: boolean; postEvents: boolean; error?: string }
export interface DesktopPlatform {
  state(): DesktopState;
  displays(): DesktopDisplay[];
  foreground(): { pid: number; name: string };
  capture(display: DesktopDisplay, width: number): Promise<{ width: number; height: number; data: string; mimeType: string }>;
  mouse(kind: string, x: number, y: number, button: number, count: number, flags: number): void;
  scroll(deltaX: number, deltaY: number, x: number, y: number): void;
  key(code: number, down: boolean, flags: number): void;
  text(value: string): void;
  now?(): number;
  wait?(ms: number): Promise<void>;
}
const modifiers = { command: 1 << 20, control: 1 << 18, option: 1 << 19, shift: 1 << 17 };
const aliases: Record<string, keyof typeof modifiers> = { cmd: 'command', meta: 'command', super: 'command', ctrl: 'control', alt: 'option', command: 'command', control: 'control', option: 'option', shift: 'shift' };
const keys: Record<string, number> = { a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13, e: 14, r: 15, y: 16, t: 17, '1': 18, '2': 19, '3': 20, '4': 21, '6': 22, '5': 23, '=': 24, '9': 25, '7': 26, '-': 27, '8': 28, '0': 29, ']': 30, o: 31, u: 32, '[': 33, i: 34, p: 35, enter: 36, return: 36, l: 37, j: 38, "'": 39, k: 40, ';': 41, '\\': 42, ',': 43, '/': 44, n: 45, m: 46, '.': 47, tab: 48, space: 49, '`': 50, backspace: 51, escape: 53, esc: 53, f17: 64, f18: 79, f19: 80, f20: 90, f5: 96, f6: 97, f7: 98, f3: 99, f8: 100, f9: 101, f11: 103, f13: 105, f16: 106, f14: 107, f10: 109, f12: 111, f15: 113, home: 115, pageup: 116, delete: 117, f4: 118, end: 119, f2: 120, pagedown: 121, f1: 122, left: 123, right: 124, down: 125, up: 126 };
function flags(value: unknown) {
  if (value === undefined) return 0;
  if (!Array.isArray(value) || value.length > 4 || value.some((item) => typeof item !== 'string' || !aliases[item.toLowerCase()])) throw new Error('Модификаторы: command, control, option, shift');
  return value.reduce((mask, item) => mask | modifiers[aliases[item.toLowerCase()]], 0);
}
function finite(value: unknown, name: string, min: number, max: number) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw new Error('Некорректный параметр ' + name);
  return value;
}
const frameProperty = { type: 'string', description: 'frameId from a fresh screenshot of this Mac. Each frame authorizes one input action and expires after 60 seconds.' };
const coordinates = { frameId: frameProperty, x: { type: 'number', description: 'Horizontal pixel coordinate in the screenshot image.' }, y: { type: 'number', description: 'Vertical pixel coordinate in the screenshot image.' } };
const modifierProperty = { type: 'array', items: { type: 'string', enum: Object.keys(modifiers) }, maxItems: 4 };
function tool(name: string, description: string, properties: Record<string, unknown>, required: string[], readOnly = false): ComputerTool {
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false }, annotations: { readOnlyHint: readOnly, destructiveHint: !readOnly } };
}
export const DESKTOP_TOOLS: ComputerTool[] = [
  tool('get_status', 'Get this Mac desktop-control permissions and available capabilities. Control is limited to the computer chosen by the enclosing MCP call.', {}, [], true),
  tool('get_displays', 'List this Mac screens with IDs, global logical bounds, Retina scale, and the primary display.', {}, [], true),
  tool('take_screenshot', 'Capture one chosen screen on this Mac. Returns an image and frameId. Input tools use coordinates in that image, not global points. Take a fresh screenshot before EACH input action; never reuse frames across chats or computers.', { displayId: { type: 'integer' }, maxWidth: { type: 'integer', minimum: 480, maximum: 1920 } }, [], true),
  tool('mouse_move', 'Move the pointer to a screenshot pixel. Consumes the frame; take another screenshot before clicking or typing.', coordinates, ['frameId', 'x', 'y']),
  tool('mouse_click', 'Move and click on this Mac. Requires local input permission and Accessibility. Uses screenshot pixels and consumes the frame.', { ...coordinates, button: { type: 'string', enum: ['left', 'right', 'middle'] }, count: { type: 'integer', minimum: 1, maximum: 3 }, modifiers: modifierProperty }, ['frameId', 'x', 'y']),
  tool('mouse_drag', 'Drag within the screenshot screen. Both endpoints use screenshot pixels. Consumes the frame.', { ...coordinates, endX: { type: 'number' }, endY: { type: 'number' }, durationMs: { type: 'integer', minimum: 100, maximum: 1500 }, modifiers: modifierProperty }, ['frameId', 'x', 'y', 'endX', 'endY']),
  tool('scroll', 'Scroll at a screenshot pixel. Positive deltaY scrolls down; positive deltaX scrolls right. Consumes the frame.', { ...coordinates, deltaX: { type: 'integer', minimum: -2000, maximum: 2000 }, deltaY: { type: 'integer', minimum: -2000, maximum: 2000 } }, ['frameId', 'x', 'y']),
  tool('press_key', 'Press a key or shortcut in the foreground app on this Mac. Examples: key=a with modifiers=[command], key=enter, key=escape. Requires a fresh frame from the same foreground app and consumes it.', { frameId: frameProperty, key: { type: 'string' }, modifiers: modifierProperty }, ['frameId', 'key']),
  tool('type_text', 'Type Unicode text in the foreground app without changing the clipboard. Requires a fresh screenshot frame and consumes it. Mouse focus must already be set; screenshot again after clicking a field.', { frameId: frameProperty, text: { type: 'string', maxLength: 10000 } }, ['frameId', 'text']),
];
interface Frame { bindingId: string; display: DesktopDisplay; width: number; height: number; generation: number; foregroundPid: number; createdAt: number }
const geometry = (display: DesktopDisplay) => JSON.stringify([display.id, display.bounds, display.scaleFactor]);
export class DesktopController {
  private platform: DesktopPlatform;
  private frames = new Map<string, Frame>();
  private generation = 0;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(platform: DesktopPlatform) { this.platform = platform; }
  invalidate() { this.generation++; this.frames.clear(); }
  async idle() { await this.queue.catch(() => {}); }
  forget(bindingId: string) { for (const [id, frame] of this.frames) if (frame.bindingId === bindingId) this.frames.delete(id); }
  private now() { return this.platform.now?.() ?? Date.now(); }
  private wait(ms: number) { return this.platform.wait?.(ms) ?? new Promise<void>((resolve) => setTimeout(resolve, ms)); }
  private inputAllowed() {
    const state = this.platform.state();
    if (!state.enabled) throw new Error('Управление Mac отключено в Connect');
    if (!state.input) throw new Error('Разрешите мышь и клавиатуру в Connect → MCP → Управление Mac');
    if (!state.screen) throw new Error('Доступ к записи экрана отозван. Разрешите его в macOS и сделайте новый снимок.');
    if (!state.accessibility || !state.postEvents) throw new Error('Разрешите AI-web Connect в macOS: Конфиденциальность и безопасность → Универсальный доступ');
  }
  private frame(binding: ComputerBinding, id: unknown) {
    this.inputAllowed();
    const frame = typeof id === 'string' ? this.frames.get(id) : undefined;
    if (!frame || frame.bindingId !== binding.id || frame.generation !== this.generation || this.now() - frame.createdAt > FRAME_LIFETIME_MS) throw new Error('Снимок устарел, уже использован или принадлежит другому чату. Сделайте новый take_screenshot на этом Mac.');
    const current = this.platform.displays().find((display) => display.id === frame.display.id);
    if (!current || geometry(current) !== geometry(frame.display)) throw new Error('Расположение экранов изменилось. Сделайте новый снимок.');
    if (this.platform.foreground().pid !== frame.foregroundPid) throw new Error('Активное приложение изменилось. Сделайте новый снимок перед вводом.');
    return frame;
  }
  private point(frame: Frame, x: unknown, y: unknown) {
    return { x: frame.display.bounds.x + finite(x, 'x', 0, frame.width - 0.001) * frame.display.bounds.width / frame.width, y: frame.display.bounds.y + finite(y, 'y', 0, frame.height - 0.001) * frame.display.bounds.height / frame.height };
  }
  call(binding: ComputerBinding, name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const work = this.queue.catch(() => {}).then(() => this.perform(binding, name, args));
    this.queue = work; return work;
  }
  private async perform(binding: ComputerBinding, name: string, args: Record<string, unknown>): Promise<ToolResult> {
    if (!DESKTOP_TOOLS.some((tool) => tool.name === name)) throw new Error('Неизвестный инструмент управления Mac');
    const state = this.platform.state();
    if (!state.enabled) throw new Error('Управление Mac отключено в Connect');
    if (name === 'get_status') return textResult({ ...state, foreground: this.platform.foreground(), frameLifetimeMs: FRAME_LIFETIME_MS, inputCoordinates: 'screenshot pixels', oneActionPerFrame: true });
    if (name === 'get_displays') return textResult(this.platform.displays());
    if (name === 'take_screenshot') {
      if (!state.screen) throw new Error('Разрешите запись экрана для AI-web Connect в macOS → Конфиденциальность и безопасность');
      const displays = this.platform.displays();
      const display = args.displayId === undefined ? displays.find((display) => display.primary) : displays.find((display) => display.id === args.displayId);
      if (!display) throw new Error('Выбранный экран не найден');
      const maxWidth = finite(args.maxWidth ?? 1440, 'maxWidth', 480, 1920);
      const before = geometry(display);
      const foregroundBefore = this.platform.foreground();
      const generationBefore = this.generation;
      const image = await this.platform.capture(display, Math.floor(maxWidth));
      if (!this.platform.state().enabled || !this.platform.state().screen || this.generation !== generationBefore) throw new Error('Доступ к экрану отключён');
      if (geometry(this.platform.displays().find((current) => current.id === display.id) ?? display) !== before || !this.platform.displays().some((current) => current.id === display.id)) throw new Error('Расположение экранов изменилось. Повторите снимок.');
      if (!image.width || !image.height || !image.data) throw new Error('macOS не вернула изображение экрана');
      const foreground = this.platform.foreground();
      if (foreground.pid !== foregroundBefore.pid) throw new Error('Активное приложение изменилось во время снимка. Повторите снимок.');
      const frameId = randomUUID();
      this.frames.set(frameId, { bindingId: binding.id, display: structuredClone(display), width: image.width, height: image.height, generation: this.generation, foregroundPid: foreground.pid, createdAt: this.now() });
      while (this.frames.size > 32) this.frames.delete(this.frames.keys().next().value!);
      return { content: [{ type: 'text', text: JSON.stringify({ frameId, displayId: display.id, image: { width: image.width, height: image.height }, bounds: display.bounds, foreground, coordinateSpace: 'pixels in this screenshot image; one input action per frame' }) }, { type: 'image', data: image.data, mimeType: image.mimeType }] };
    }
    const frame = this.frame(binding, args.frameId);
    const mouse = ['mouse_move', 'mouse_click', 'mouse_drag', 'scroll'].includes(name);
    const start = mouse ? this.point(frame, args.x, args.y) : undefined;
    const end = name === 'mouse_drag' ? this.point(frame, args.endX, args.endY) : undefined;
    const button = args.button === undefined || args.button === 'left' ? 0 : args.button === 'right' ? 1 : args.button === 'middle' ? 2 : -1;
    if (button < 0) throw new Error('Кнопка мыши: left, right, middle');
    const count = finite(args.count ?? 1, 'count', 1, 3);
    if (!Number.isInteger(count)) throw new Error('count должен быть целым');
    const duration = finite(args.durationMs ?? 500, 'durationMs', 100, 1500);
    const dx = finite(args.deltaX ?? 0, 'deltaX', -2000, 2000), dy = finite(args.deltaY ?? 0, 'deltaY', -2000, 2000);
    const mask = flags(args.modifiers);
    const key = typeof args.key === 'string' ? keys[args.key.toLowerCase()] : undefined;
    if (name === 'press_key' && key === undefined) throw new Error('Укажите поддерживаемую клавишу: букву, цифру, enter, escape, tab, стрелку или F1–F20');
    if (name === 'type_text' && (typeof args.text !== 'string' || !args.text.length || args.text.length > 10000 || args.text.includes('\0'))) throw new Error('Текст должен содержать от 1 до 10000 символов без NUL');
    const generation = ++this.generation;
    this.frames.delete(String(args.frameId));
    const check = () => {
      this.inputAllowed();
      if (this.generation !== generation) throw new Error('Управление Mac остановлено');
      if (!mouse && this.platform.foreground().pid !== frame.foregroundPid) throw new Error('Активное приложение изменилось. Ввод остановлен; сделайте новый снимок.');
    };
    if (start) this.platform.mouse('move', start.x, start.y, button, 1, mask);
    if (name === 'mouse_click') for (let click = 1; click <= count; click++) {
      check(); this.platform.mouse('down', start!.x, start!.y, button, click, mask);
      try { await this.wait(12); check(); } finally { this.platform.mouse('up', start!.x, start!.y, button, click, mask); }
    }
    if (name === 'mouse_drag') {
      this.platform.mouse('down', start!.x, start!.y, 0, 1, mask);
      let last = start!;
      try {
        const steps = Math.ceil(duration / 16);
        for (let i = 1; i <= steps; i++) { await this.wait(duration / steps); check(); last = { x: start!.x + (end!.x - start!.x) * i / steps, y: start!.y + (end!.y - start!.y) * i / steps }; this.platform.mouse('drag', last.x, last.y, 0, 1, mask); }
      } finally { this.platform.mouse('up', last.x, last.y, 0, 1, mask); }
    }
    if (name === 'scroll') { check(); this.platform.scroll(dx, dy, start!.x, start!.y); }
    if (name === 'press_key') { check(); this.platform.key(key!, true, mask); try { await this.wait(12); } finally { this.platform.key(key!, false, mask); } }
    if (name === 'type_text') {
      let chunk = '';
      for (const char of args.text as string) {
        if (chunk.length + char.length > 20) { check(); this.platform.text(chunk); chunk = ''; await this.wait(4); }
        chunk += char;
      }
      if (chunk) { check(); this.platform.text(chunk); }
    }
    return textResult({ performed: name, screenshotRequired: true });
  }
  async connect(binding: ComputerBinding) {
    const [client, transport] = InMemoryTransport.createLinkedPair();
    const server = new Server({ name: 'ai-web-mac-control', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: DESKTOP_TOOLS }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      try { return await this.call(binding, request.params.name, request.params.arguments ?? {}); }
      catch (error) { return { ...textResult((error as Error).message), isError: true }; }
    });
    server.onclose = () => this.forget(binding.id);
    await server.connect(transport);
    return client;
  }
}
