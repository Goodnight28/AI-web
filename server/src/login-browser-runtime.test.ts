import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validLoginUrl } from './login-browser-runtime.ts';

test('only real provider HTTPS authorization pages may start the browser', () => {
  for (const url of ['https://claude.ai/oauth/authorize?a=1', 'https://claude.com/oauth/authorize', 'https://platform.claude.com/oauth/authorize', 'https://auth.openai.com/oauth/authorize', 'https://chatgpt.com/oauth/authorize']) assert.equal(validLoginUrl(url), true, url);
  for (const url of ['javascript:alert(1)', 'http://claude.ai/login', 'https://claude.ai.evil.test', 'https://user:pass@claude.ai/login', 'https://127.0.0.1', 'https://claude.ai:444/login', 'file:///etc/passwd', 'https://evil.test']) assert.equal(validLoginUrl(url), false, url);
});

test('browser environment keeps all settings/cache and runtime files in the disposable session and drops arbitrary inherited secrets', async () => {
  const { runtimeEnvironment } = await import('./login-browser-runtime.ts');
  const env = runtimeEnvironment('/tmp/test-login', ':999', '/private/lib', { PATH: '/bin', HOME: '/home/test', LANG: 'C.UTF-8', XDG_CONFIG_HOME: '/home/test/config', DBUS_SESSION_BUS_ADDRESS: 'private', CUSTOM_CREDENTIAL: 'secret', API_KEY: 'secret' });
  assert.equal(env.XDG_CONFIG_HOME, '/tmp/test-login/config');
  assert.equal(env.XDG_CACHE_HOME, '/tmp/test-login/cache');
  assert.equal(env.XDG_DATA_HOME, '/tmp/test-login/data');
  assert.equal(env.XDG_RUNTIME_DIR, '/tmp/test-login/run');
  assert.equal(env.DISPLAY, ':999');
  assert.equal(env.HOME, '/home/test');
  assert.equal(env.DBUS_SESSION_BUS_ADDRESS, undefined);
  assert.equal(env.CUSTOM_CREDENTIAL, undefined);
  assert.equal(env.API_KEY, undefined);
});
