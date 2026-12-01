import test from 'node:test';
import assert from 'node:assert/strict';
import { settingsLink } from '../src/site-policy.ts';
import { AccountSettings } from '../src/account-settings.ts';
import { desktopMode } from '../../web/src/lib/desktop.ts';

test('desktop UI context distinguishes browser, legacy desktop and embedded account settings', () => {
  assert.deepEqual(desktopMode('Mozilla/5.0 Safari/605.1.15'), { desktop: false, unified: false, settings: false });
  assert.deepEqual(desktopMode('AIWebDesktop/1'), { desktop: true, unified: false, settings: false });
  assert.deepEqual(desktopMode('AIWebDesktop/2'), { desktop: true, unified: true, settings: false });
  assert.deepEqual(desktopMode('AIWebDesktop/2 AIWebSettings/1'), { desktop: true, unified: true, settings: true });
  assert.equal(desktopMode('AIWebSettings/1').settings, false);
});

test('settings links can only select a fixed page, without parameters or credentials', () => {
  assert.equal(settingsLink('aiweb://settings/app'), 'app');
  assert.equal(settingsLink('aiweb://settings/accounts'), 'accounts');
  for (const link of ['https://settings/accounts','aiweb://user@settings/accounts','aiweb://settings:123/accounts','aiweb://settings/accounts?command=run','aiweb://settings/accounts#x','aiweb://settings/commands']) assert.equal(settingsLink(link), undefined);
});

test('account settings keep chat navigation separate and reject stale cross-site notifications', () => {
  const calls: { method: string; value: unknown }[] = [];
  const view = new AccountSettings(() => {}, (async (method: string, value: unknown) => { calls.push({ method, value }); }) as any);
  view.open('https://one.invalid'); view.show(true);
  assert.deepEqual(calls.at(-1), { method: 'settings-visible', value: false });
  view.native({ state: 'ready', url: 'https://other.invalid/settings' });
  assert.equal(view.status.state, 'loading');
  view.native({ state: 'ready', url: 'https://one.invalid/settings' });
  assert.deepEqual(calls.at(-1), { method: 'settings-visible', value: true });
  view.show(false); view.native({ state: 'ready', url: 'https://one.invalid/settings' });
  assert.deepEqual(calls.at(-1), { method: 'settings-visible', value: false });
  const opened = calls.filter(c => c.method === 'settings-open').length;
  view.open('https://one.invalid'); assert.equal(calls.filter(c => c.method === 'settings-open').length, opened);
  view.reset(); view.open('https://two.invalid');
  view.native({ state: 'ready', url: 'https://one.invalid/settings' });
  assert.equal(view.status.state, 'loading');
  assert.equal(calls.some(c => c.method.startsWith('chat-')), false);
});
