import fs from 'node:fs';
import path from 'node:path';
import { LoginBrowserError, type LoginProviderAdapter } from './login-browser.ts';
import { googleStatus, saveGoogleClient } from './google-auth.ts';

export const GOOGLE_SETUP_URL = 'https://console.cloud.google.com/auth/overview/personal?apis=ws%2Cwsmcp%2Ctasksmcp&clientType=desktop&isAgent=true';

export const SHEETS_SETUP_URL = 'https://console.cloud.google.com/flows/enableapi?apiid=sheets.googleapis.com,sheetsmcp.googleapis.com';

// The user controls Cloud Console. Closing this window never changes the OAuth grant.
export function sheetsSetup(): LoginProviderAdapter {
  return {
    async begin(open) {
      await open(SHEETS_SETUP_URL);
      let finish!: () => void;
      const done = new Promise<void>(resolve => { finish = resolve; });
      return { done, async cancel() { finish(); } };
    },
  };
}

// Read only a single regular JSON download inside this disposable login profile.
export function readClientDownload(directory: string): string {
  const invalid = () => new LoginBrowserError(400, 'Скачайте один JSON-файл клиента Desktop app в папку загрузок этого окна или используйте кнопки копирования.');
  try {
    if (!fs.lstatSync(directory).isDirectory()) throw invalid();
    const files = fs.readdirSync(directory).filter(file => file.endsWith('.json'));
    if (files.length !== 1) throw invalid();
    const fd = fs.openSync(path.join(directory, files[0]), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > 32_768) throw invalid();
      return fs.readFileSync(fd, 'utf8');
    } finally { fs.closeSync(fd); }
  } catch { throw invalid(); }
}

export function googleSetup(status = googleStatus, save = saveGoogleClient): LoginProviderAdapter {
  return {
    async begin(open, signal) {
      if (status().connected) throw new LoginBrowserError(409, 'Сначала отключите текущий аккаунт Google.');
      await open(GOOGLE_SETUP_URL);
      let clientId = '';
      let finished = false;
      let complete!: () => void;
      const done = new Promise<void>(resolve => { complete = resolve; });
      return {
        done,
        async cancel() { clientId = ''; finished = true; complete(); },
        importClient(field, text) {
          if (finished || signal.aborted) throw new LoginBrowserError(409, 'Настройка уже завершена.');
          let id = clientId;
          let secret = text.trim();
          if (field === 'download') {
            try {
              const data = JSON.parse(text).installed;
              id = data.client_id.trim();
              secret = data.client_secret.trim();
            } catch { throw new LoginBrowserError(400, 'Выберите JSON для клиента типа Desktop app.'); }
          } else if (field === 'id') id = text.trim();
          if (!/^[a-zA-Z0-9_-]{1,240}\.apps\.googleusercontent\.com$/.test(id)) {
            throw new LoginBrowserError(400, 'Скопируйте Client ID из Google Cloud во встроенном браузере.');
          }
          if (field === 'id') { clientId = id; return; }
          if (!/^[a-zA-Z0-9_-]{8,256}$/.test(secret)) {
            throw new LoginBrowserError(400, 'Скопируйте Client Secret из Google Cloud во встроенном браузере.');
          }
          save(id, secret);
          clientId = '';
          finished = true;
          complete();
        },
      };
    },
  };
}
