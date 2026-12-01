import test from 'node:test';
import assert from 'node:assert/strict';
import { ChatView } from '../src/chat-view.ts';
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const site = 'https://fixture.invalid';
function fixture(late = false) {
  const calls: { method: string; params: any }[] = [];
  let release: ((value: Response) => void) | undefined;
  const native = (async (method: string, params: unknown) => {
    calls.push({ method, params });
    return null;
  }) as any;
  const fetcher = (async (url: string, init: RequestInit) => {
    if (url.endsWith('/start'))
      return Response.json({
        id: 'a'.repeat(43),
        code: '123456',
        expiresAt: Date.now() + 100000,
      });
    if (url.endsWith('/cancel')) return Response.json({});
    if (late) return new Promise<Response>((resolve) => (release = resolve));
    return Response.json(
      { state: 'complete' },
      {
        headers: {
          'set-cookie':
            '__Host-cw=fixture-only; Secure; HttpOnly; Path=/; SameSite=Strict',
        },
      },
    );
  }) as typeof fetch;
  const chat = new ChatView(
    () => {},
    () => {},
    native,
    fetcher,
    'Fixture Mac',
  );
  chat.open(site);
  return {
    chat,
    calls,
    get release() {
      return release;
    },
  };
}
test('Tauri login moves only a valid completed session to the native cookie store', async () => {
  const f = fixture();
  try {
    await f.chat.login!.start();
    for (
      let i = 0;
      i < 100 && !f.calls.some((c) => c.method === 'auth-cookie');
      i++
    )
      await delay(25);
    const cookie = f.calls.find((c) => c.method === 'auth-cookie');
    assert.equal(cookie?.params.site, site);
    assert.match(cookie?.params.cookie, /__Host-cw=fixture-only/);
    assert.ok(
      f.calls.some(
        (c) =>
          c.method === 'external' &&
          c.params === site + '/desktop-login?request=' + 'a'.repeat(43),
      ),
    );
    assert.equal(JSON.stringify(f.chat.status).includes('fixture-only'), false);
    assert.ok(f.calls.some((c) => c.method === 'chat-reload'));
  } finally {
    f.chat.dispose();
  }
});
test('cancel and site changes cannot install a late cookie or navigate to a stale login', async () => {
  for (const change of ['cancel', 'site']) {
    const f = fixture(true);
    try {
      await f.chat.login!.start();
      for (let i = 0; i < 100 && !f.release; i++) await delay(25);
      assert.ok(f.release);
      if (change === 'cancel') f.chat.login!.cancel();
      else f.chat.open('https://other.invalid');
      f.release!(
        Response.json(
          { state: 'complete' },
          {
            headers: {
              'set-cookie': '__Host-cw=late; Secure; HttpOnly; Path=/',
            },
          },
        ),
      );
      await delay(50);
      assert.equal(
        f.calls.some((c) => c.method === 'auth-cookie'),
        false,
      );
    } finally {
      f.chat.dispose();
    }
  }
});
