import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BrowserLogin } from '../src/browser-login.ts';
import { browserLoginLink } from '../src/site-policy.ts';
const id = 'a'.repeat(43);
const response = (value: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(value), { status }));
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test('native flow keeps the verifier private, opens only the configured site and completes after polling', async () => {
  const requests: { url: string; body: Record<string, string> }[] = [], opened: string[] = [];
  let completed = 0;
  const login = new BrowserLogin('https://fixture.invalid', 'Fixture Mac', async (url, init) => {
    requests.push({ url, body: JSON.parse(String(init.body)) });
    assert.equal(init.redirect, 'error');
    assert.equal((init.headers as Record<string, string>).origin, 'https://fixture.invalid');
    return response(url.endsWith('/start') ? { id, code: '123456', expiresAt: Date.now() + 60_000 } : { state: 'complete' });
  }, async url => { opened.push(url); }, () => {}, () => completed++);
  await login.start();
  assert.equal(login.state?.code, '123456');
  assert.equal(login.callback(id), true); assert.equal(login.callback('b'.repeat(43)), false);
  assert.equal(JSON.stringify(login.state).includes('verifier'), false);
  assert.deepEqual(opened, ['https://fixture.invalid/desktop-login?request=' + id]);
  await sleep(1150);
  assert.equal(completed, 1); assert.equal(login.state, undefined);
  assert.equal(requests.length, 2);
  assert.ok(requests[1].body.verifier); assert.ok(requests[0].body.challenge);
  assert.notEqual(requests[1].body.verifier, requests[0].body.challenge);
});
test('canceling a delayed start cannot open a browser or complete, and errors permit retry', async () => {
  let resolve!: (value: Response) => void; let opened = 0, completed = 0;
  const login = new BrowserLogin('https://fixture.invalid', 'Mac', () => new Promise(done => { resolve = done; }), async () => { opened++; }, () => {}, () => completed++);
  const start = login.start(); login.cancel(); resolve(await response({ id, code: '123456', expiresAt: Date.now() + 60_000 })); await start;
  assert.equal(opened, 0); assert.equal(completed, 0); assert.equal(login.state, undefined);
  let calls = 0;
  const broken = new BrowserLogin('https://fixture.invalid', 'Mac', async () => { calls++; return response({ error: 'Server unavailable' }, 503); }, async () => {}, () => {}, () => {});
  await broken.start(); assert.equal(broken.state?.state, 'error');
  await broken.start(); assert.equal(calls, 2);
});
test('return links are non-secret, strict and cannot redirect the client to another site', () => {
  assert.equal(browserLoginLink('aiweb://auth/complete/' + id), id);
  for (const value of ['aiweb://auth/complete/' + id + '?token=secret', 'aiweb://user@auth/complete/' + id, 'aiweb://auth:123/complete/' + id, 'https://auth/complete/' + id, 'aiweb://auth/complete/short']) assert.equal(browserLoginLink(value), undefined);
});
