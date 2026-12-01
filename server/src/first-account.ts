import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { AUTH_FILE, ensureDirs } from './config.ts';
import { hashPassword, verifyTotp } from './crypto.ts';

/** Only the local administrator CLI calls this. The web service observes auth.json on its next request. */
export async function createFirstAccount(input: NodeJS.ReadableStream): Promise<'created' | 'exists'> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of input) {
    const bytes = Buffer.from(chunk);
    length += bytes.length;
    if (length > 16_384) throw new Error('Слишком большой запрос настройки.');
    chunks.push(bytes);
  }
  let fields;
  try { fields = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new Error('Неверный формат запроса настройки.'); }
  const { username, password, code, totpSecret } = fields ?? {};
  if (typeof username !== 'string' || !username.trim() || username !== username.trim() || username.length > 128 || /[\x00-\x1f\x7f]/.test(username))
    throw new Error('Укажите логин длиной до 128 символов.');
  if (typeof password !== 'string' || password.length < 12 || password.length > 500)
    throw new Error('Пароль должен содержать от 12 до 500 символов.');
  if (typeof totpSecret !== 'string' || !/^[A-Z2-7]{32}$/.test(totpSecret) || typeof code !== 'string' || verifyTotp(totpSecret, code, -1) === null)
    throw new Error('Код 2FA не подошёл. Проверьте код и время в аутентификаторе.');

  const credentials = { username, passwordHash: await hashPassword(password), totpSecret };
  ensureDirs();
  const temporary = AUTH_FILE + '.' + randomUUID() + '.tmp';
  try {
    await fs.writeFile(temporary, JSON.stringify(credentials), { flag: 'wx', mode: 0o600 });
    // Publish a complete file exclusively. Two concurrent wizards cannot replace an existing account.
    try { await fs.link(temporary, AUTH_FILE); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return 'exists';
      throw error;
    }
    return 'created';
  } finally { await fs.rm(temporary, { force: true }); }
}
