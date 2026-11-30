import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DesktopController, FRAME_LIFETIME_MS, DESKTOP_TOOLS, type DesktopPlatform } from '../src/desktop-core.ts';
import { DESKTOP_MCP_ID, withDesktop } from '../src/desktop-config.ts';
import { LocalMcps } from '../../server/src/computer/mcp.ts';
import type { ComputerBinding, ToolResult } from '../../server/src/computer/protocol.ts';
const binding = (id = 'chat-a'): ComputerBinding => ({ id, computerId: 'mac-a', rootId: 'root', cwd: '/tmp', mcpIds: [DESKTOP_MCP_ID] });
function fixture() {
  const events: unknown[][] = [];
  let time = 1000, pid = 42;
  const state = { enabled: true, input: true, screen: true, accessibility: true, postEvents: true };
  let displays = [{ id: 7, name: 'Retina', primary: true, bounds: { x: -1440, y: 90, width: 1440, height: 900 }, scaleFactor: 2 }];
  let onWait = () => {};
  let onCapture = () => {};
  const platform: DesktopPlatform = { state: () => state, displays: () => displays, foreground: () => ({ pid, name: 'Fixture' }), capture: async () => { onCapture(); return { width: 960, height: 600, data: 'dGVzdA==', mimeType: 'image/jpeg' }; },
    mouse: (...args) => { events.push(['mouse', ...args]); }, scroll: (...args) => { events.push(['scroll', ...args]); }, key: (...args) => { events.push(['key', ...args]); }, text: (text) => { events.push(['text', text]); }, now: () => time, wait: async () => { onWait(); } };
  const controller = new DesktopController(platform);
  return { controller, state, events, platform, advance: (ms: number) => { time += ms; }, foreground: (value: number) => { pid = value; }, removeDisplay: () => { displays = []; }, moveDisplay: () => { displays[0].bounds.x++; }, onWait: (fn: () => void) => { onWait = fn; }, onCapture: (fn: () => void) => { onCapture = fn; } };
}
const metadata = (result: ToolResult) => JSON.parse((result.content[0] as { text: string }).text);
const frame = async (f: ReturnType<typeof fixture>, b = binding()) => (metadata(await f.controller.call(b, 'take_screenshot', {}))).frameId;
test('managed config is opt-in, fixed and keeps external MCPs', () => {
  assert.equal(withDesktop([])[0].enabled, false);
  const configs = withDesktop([{ id: DESKTOP_MCP_ID, command: 'unexpected', name: 'fake', source: '', enabled: true }, { id: 'external', name: 'External', source: 'test', enabled: true }]);
  assert.equal(configs.length, 2); assert.equal(configs[1].command, undefined); assert.equal(configs[1].type, 'builtin'); assert.equal(configs[1].enabled, true);
  assert.equal(DESKTOP_TOOLS.filter((t) => t.annotations?.readOnlyHint).length, 3);
  assert.ok(DESKTOP_TOOLS.filter((t) => !t.annotations?.readOnlyHint).every((t) => t.annotations?.destructiveHint));
});
test('screen/input/OS permission denials never emit native events', async () => {
  const f = fixture(); f.state.screen = false;
  await assert.rejects(f.controller.call(binding(), 'take_screenshot', {}), /запись экрана/);
  f.state.screen = true; const id = await frame(f);
  for (const field of ['enabled', 'input', 'screen', 'accessibility', 'postEvents'] as const) {
    f.state[field] = false;
    await assert.rejects(f.controller.call(binding(), 'mouse_click', { frameId: id, x: 10, y: 10 })); f.state[field] = true;
  }
  assert.equal(f.events.length, 0);
});
test('Retina/scaled screenshot coordinates map to negative global logical bounds', async () => {
  const f = fixture(); const id = await frame(f);
  await f.controller.call(binding(), 'mouse_click', { frameId: id, x: 480, y: 300, button: 'right', count: 2, modifiers: ['command', 'shift'] });
  assert.deepEqual(f.events[0], ['mouse', 'move', -720, 540, 1, 1, (1 << 20) | (1 << 17)]);
  assert.deepEqual(f.events.slice(1).map((e) => [e[1], e[5]]), [['down', 1], ['up', 1], ['down', 2], ['up', 2]]);
  await assert.rejects(f.controller.call(binding(), 'mouse_click', { frameId: id, x: 5, y: 5 }), /устарел/);
});
test('frames cannot cross chat bindings, computers, topology or foreground changes', async () => {
  const f = fixture(), other = fixture(); const id = await frame(f);
  await assert.rejects(f.controller.call(binding('chat-b'), 'press_key', { frameId: id, key: 'a' }), /другому чату/);
  await assert.rejects(other.controller.call(binding(), 'press_key', { frameId: id, key: 'a' }), /устарел/);
  f.foreground(55); await assert.rejects(f.controller.call(binding(), 'press_key', { frameId: id, key: 'a' }), /приложение/);
  f.foreground(42); f.moveDisplay(); await assert.rejects(f.controller.call(binding(), 'press_key', { frameId: id, key: 'a' }), /экранов/);
  assert.equal(f.events.length, 0);
});
test('TTL and local stop invalidate frames including a capture in progress', async () => {
  const f = fixture(); const id = await frame(f); f.advance(FRAME_LIFETIME_MS + 1);
  await assert.rejects(f.controller.call(binding(), 'press_key', { frameId: id, key: 'enter' }), /устарел/);
  const next = await frame(f); f.controller.invalidate();
  await assert.rejects(f.controller.call(binding(), 'press_key', { frameId: next, key: 'enter' }), /устарел/);
  f.onCapture(() => f.controller.invalidate());
  await assert.rejects(f.controller.call(binding(), 'take_screenshot', {}), /отключён/);
});
test('capture rejects changed foreground before authorizing input', async () => {
  const f = fixture(); f.onCapture(() => f.foreground(99));
  await assert.rejects(f.controller.call(binding(), 'take_screenshot', {}), /во время снимка/);
});
test('invalid coordinates/keys/text are rejected without consuming usable frames', async () => {
  const f = fixture(), id = await frame(f);
  for (const args of [{ x: -1, y: 0 }, { x: 960, y: 0 }, { x: Number.NaN, y: 1 }, { x: 1, y: 600 }]) await assert.rejects(f.controller.call(binding(), 'mouse_click', { frameId: id, ...args }));
  await assert.rejects(f.controller.call(binding(), 'press_key', { frameId: id, key: 'unknown' }));
  await assert.rejects(f.controller.call(binding(), 'type_text', { frameId: id, text: '\0' }));
  assert.equal(f.events.length, 0);
  await f.controller.call(binding(), 'press_key', { frameId: id, key: 'a', modifiers: ['command'] });
  assert.deepEqual(f.events, [['key', 0, true, 1 << 20], ['key', 0, false, 1 << 20]]);
});
test('interrupted drag always releases mouse button and stops motion', async () => {
  const f = fixture(), id = await frame(f); f.onWait(() => f.controller.invalidate());
  await assert.rejects(f.controller.call(binding(), 'mouse_drag', { frameId: id, x: 10, y: 10, endX: 100, endY: 100 }), /остановлено/);
  assert.deepEqual(f.events.map((e) => e[1]), ['move', 'down', 'up']);
});
test('interrupted key still releases and text stops at the next chunk', async () => {
  const f = fixture(); f.onWait(() => { f.state.input = false; f.controller.invalidate(); });
  await f.controller.call(binding(), 'press_key', { frameId: await frame(f), key: 'enter' });
  assert.deepEqual(f.events.map((e) => e[2]), [true, false]);
  f.state.input = true; f.events.length = 0;
  await assert.rejects(f.controller.call(binding(), 'type_text', { frameId: await frame(f), text: 'a'.repeat(100) }));
  assert.equal(f.events.length, 1);
});
test('Unicode chunks preserve surrogate pairs; scroll directions stay explicit', async () => {
  const f = fixture(), text = 'Привет🙂'.repeat(15);
  await f.controller.call(binding(), 'type_text', { frameId: await frame(f), text });
  const chunks = f.events.map((e) => e[1] as string); assert.equal(chunks.join(''), text);
  assert.ok(chunks.every((s) => s.length <= 20 && !/[\uD800-\uDBFF]$/.test(s) && !/^[\uDC00-\uDFFF]/.test(s)));
  f.events.length = 0;
  await f.controller.call(binding(), 'scroll', { frameId: await frame(f), x: 2, y: 3, deltaX: -20, deltaY: 100 });
  assert.deepEqual(f.events.at(-1), ['scroll', -20, 100, -1437, 94.5]);
});
test('typing stops if the user switches to another application', async () => {
  const f = fixture(); f.onWait(() => f.foreground(99));
  await assert.rejects(f.controller.call(binding(), 'type_text', { frameId: await frame(f), text: 'a'.repeat(100) }), /приложение изменилось/);
  assert.equal(f.events.length, 1);
});
test('actions serialize across chats and the first action invalidates other frames', async () => {
  const f = fixture(), a = await frame(f), b = await frame(f, binding('chat-b'));
  const result = await Promise.allSettled([f.controller.call(binding(), 'mouse_drag', { frameId: a, x: 1, y: 1, endX: 2, endY: 2, durationMs: 100 }), f.controller.call(binding('chat-b'), 'press_key', { frameId: b, key: 'enter' })]);
  assert.equal(result[0].status, 'fulfilled'); assert.equal(result[1].status, 'rejected'); assert.ok(f.events.every((e) => e[0] === 'mouse'));
});
test('real MCP adapter preserves images and isolates frames; disabling blocks calls', async () => {
  const f = fixture(); let configs = withDesktop([], true);
  const mcps = new LocalMcps(() => configs, () => ({}), async () => ({}), { [DESKTOP_MCP_ID]: (b) => f.controller.connect(b) });
  try {
    const catalog = await mcps.check(configs[0], binding()); assert.equal(catalog.tools.length, 9); assert.equal(catalog.error, undefined);
    const result = await mcps.call(DESKTOP_MCP_ID, 'take_screenshot', {}, binding());
    assert.equal(result.content[1].type, 'image'); const id = metadata(result).frameId;
    const denied = await mcps.call(DESKTOP_MCP_ID, 'press_key', { frameId: id, key: 'enter' }, binding('chat-b')); assert.equal(denied.isError, true);
    const ok = await mcps.call(DESKTOP_MCP_ID, 'press_key', { frameId: id, key: 'enter' }, binding()); assert.ok(!ok.isError);
    configs = withDesktop(configs, false); f.state.enabled = false; f.controller.invalidate(); await mcps.closeServer(DESKTOP_MCP_ID);
    await assert.rejects(mcps.call(DESKTOP_MCP_ID, 'get_status', {}, binding()), /отключён/);
  } finally { await mcps.close(); }
});
