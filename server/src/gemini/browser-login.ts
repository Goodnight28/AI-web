import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { LoginBrowserError, type LoginProviderAdapter } from '../login-browser.ts';
import { connectGemini, geminiEnvironment } from './transport.ts';

// agy opens the authorization URL with the system browser and listens for
// Google's callback itself. Forward only that initial URL to the private Chromium.
const openerScript = `#!/bin/sh
set -eu
umask 077
printf '%s' "$1" > "$AI_WEB_GEMINI_BROWSER_URL.tmp"
mv -- "$AI_WEB_GEMINI_BROWSER_URL.tmp" "$AI_WEB_GEMINI_BROWSER_URL"
`;

async function openBrowser(dir: string, open: (url: string) => Promise<void>, signal: AbortSignal) {
  const file = path.join(dir, 'url');
  while (!fs.existsSync(file)) await delay(50, undefined, { signal });
  signal.throwIfAborted();
  const url = fs.readFileSync(file, 'utf8');
  fs.unlinkSync(file);
  return open(url);
}

export function geminiLoginAdapter(binary: () => string, onSuccess: () => void, manualLoginInProgress = () => false): LoginProviderAdapter {
  return {
    async begin(open, signal, display) {
      signal.throwIfAborted();
      if (manualLoginInProgress()) throw new LoginBrowserError(409, 'Сначала завершите вход Gemini по коду.');
      if (!display) throw new Error('Для входа Gemini нужен дисплей Chromium');
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-login-'));
      const controller = new AbortController();
      const lifetime = AbortSignal.any([signal, controller.signal]);
      let connection: ReturnType<typeof connectGemini> | undefined;
      const terminate = () => { void connection?.close(); };
      const close = async () => {
        controller.abort();
        await connection?.close();
        fs.rmSync(dir, { recursive: true, force: true });
      };
      try {
        const opener = path.join(dir, 'xdg-open');
        fs.writeFileSync(opener, openerScript, { mode: 0o700 });
        const env = geminiEnvironment();
        env.DISPLAY = display;
        env.BROWSER = opener;
        env.PATH = [dir, env.PATH].filter(Boolean).join(path.delimiter);
        env.AI_WEB_GEMINI_BROWSER_URL = path.join(dir, 'url');
        connection = connectGemini(binary(), os.homedir(), undefined, env);
        lifetime.addEventListener('abort', terminate, { once: true });
        const init = await connection.initialize();
        if (!init.authMethods?.some((method) => method.id === 'oauth-personal')) throw new Error('Antigravity не поддерживает вход через браузер');

        let browserRequested = false;
        const opening = openBrowser(dir, (url) => {
          browserRequested = true;
          return open(url);
        }, AbortSignal.any([lifetime, AbortSignal.timeout(20_000)]));
        const authenticated = connection.agent.request('authenticate', { methodId: 'oauth-personal' }, {
          cancellationSignal: lifetime, stopWaitingOnCancel: true,
        });
        // A cached login must not report a successful account switch without a browser.
        await Promise.race([opening, authenticated.then(() => {
          if (!browserRequested) throw new Error('Antigravity завершил запрос без открытия браузера');
          return opening;
        })]);
        const done = authenticated.then(() => {
          lifetime.throwIfAborted();
          onSuccess();
        }).finally(close);
        return { done, cancel: close };
      } catch (error) {
        await close();
        throw error;
      }
    },
  };
}
