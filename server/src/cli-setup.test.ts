import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from '@lydell/node-pty';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('setup keeps password prompts visible while suppressing input and history', async (t) => {
  const cli = fileURLToPath(new URL('./cli.ts', import.meta.url));
  const temporary = mkdtempSync(join(tmpdir(), 'ai-web-cli-test-'));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const terminal = spawn(process.execPath, [cli, 'setup'], {
    cols: 100, rows: 40,
    env: { ...process.env, CLAUDE_WEB_CONFIG_DIR: temporary, CLAUDE_WEB_DATA_DIR: temporary },
  });
  t.after(() => terminal.kill());
  let output = '';
  terminal.onData((chunk) => { output += chunk; });

  async function waitFor(text: string, offset = 0) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const index = output.indexOf(text, offset);
      if (index !== -1) return index;
      await delay(25);
    }
    assert.fail(`Missing prompt: ${text}`);
  }

  await waitFor('Логин');
  terminal.write('test-user\r');
  const prompt = 'Пароль (минимум 12 символов): ';
  const firstPrompt = await waitFor(prompt);
  terminal.write('short-test\r');
  const retry = await waitFor('Слишком короткий.', firstPrompt);
  assert.equal(output.slice(firstPrompt, retry), prompt + '\r\n');

  const secondPrompt = await waitFor(prompt, retry);
  const password = 'setup-test-password';
  terminal.write(password + '\r');
  const confirmation = 'Повторите пароль: ';
  const confirmationIndex = await waitFor(confirmation);
  assert.equal(output.slice(secondPrompt, confirmationIndex), prompt + '\r\n');
  terminal.write(password + '\r');
  await waitFor('Введите 6-значный код');
  terminal.write('\x1b[A');
  terminal.write('\r');
  await waitFor('Код не подошёл');
  assert.ok(!output.includes(password));
});
