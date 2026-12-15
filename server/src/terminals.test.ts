import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import {
  detectInteractivePrompt,
  extractTerminalCommand,
  isShellLanguage,
  stripAnsi,
  terminalCommandTitle,
} from '../../web/src/lib/terminalCommands.ts';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-term-test-'));
const tmuxTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-tmux-tmp-'));
fs.chmodSync(tmuxTmp, 0o700);
const socketName = `cw-test-${process.pid}-${Date.now()}`;

process.env.CLAUDE_WEB_DATA_DIR = dataDir;
process.env.CLAUDE_WEB_CONFIG_DIR = dataDir;
process.env.CLAUDE_WEB_TMUX_SOCKET = socketName;
process.env.TMUX_TMPDIR = tmuxTmp;

const { TerminalManager, prepareTerminalCommand } = await import('./terminals.ts');

after(() => {
  try {
    execFileSync('tmux', ['-u', '-L', socketName, 'kill-server'], {
      env: { ...process.env, TMUX_TMPDIR: tmuxTmp },
      stdio: 'ignore',
    });
  } catch {
    /* already stopped */
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(tmuxTmp, { recursive: true, force: true });
});

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('terminal command helpers recognize shell languages and clean snippets', () => {
  for (const lang of ['bash', 'SH', 'shell', 'zsh', 'console', 'fish', 'terminal', 'shellsession', 'bash-session']) {
    assert.equal(isShellLanguage(lang), true, `expected ${lang} to be shell`);
  }
  for (const lang of ['', undefined, 'javascript', 'ts', 'python', 'json', 'html', 'diff']) {
    assert.equal(isShellLanguage(lang), false, `expected ${String(lang)} not to be shell`);
  }

  assert.equal(extractTerminalCommand('\n  sudo systemctl status caddy  \n\n', 'bash'), 'sudo systemctl status caddy');
  assert.equal(extractTerminalCommand('$ sudo apt update\n$ sudo apt upgrade -y', 'console'), 'sudo apt update\nsudo apt upgrade -y');
  assert.equal(extractTerminalCommand('$ echo $HOME\n', 'bash'), 'echo $HOME');
  assert.equal(extractTerminalCommand('# comment\necho $PATH\n', 'bash'), '# comment\necho $PATH');
  assert.equal(extractTerminalCommand('   \n  \n', 'bash'), '');

  assert.equal(terminalCommandTitle('# restart\nsudo   systemctl   restart caddy'), 'sudo systemctl restart caddy');
  assert.equal(terminalCommandTitle('echo ' + 'a'.repeat(80), 20).length, 20);
});

test('interactive prompt detection recognizes password and confirmation prompts without false positives', () => {
  assert.equal(detectInteractivePrompt('[sudo] password for dev: '), 'password');
  assert.equal(detectInteractivePrompt('\x1b[33m[sudo] пароль для dev:\x1b[0m '), 'password');
  assert.equal(detectInteractivePrompt("root@server's password: "), 'password');
  assert.equal(detectInteractivePrompt("Enter passphrase for key '/home/dev/.ssh/id_ed25519': "), 'password');
  assert.equal(detectInteractivePrompt('Verification code: '), 'password');
  assert.equal(detectInteractivePrompt('Are you sure you want to continue connecting (yes/no/[fingerprint])? '), 'confirm');
  assert.equal(detectInteractivePrompt('Do you want to continue? [Y/n] '), 'confirm');
  assert.equal(detectInteractivePrompt('Продолжить установку? [д/Н] '), 'confirm');

  // Ordinary output mentioning password or normal shell prompt should not trigger.
  assert.equal(detectInteractivePrompt('Fixed password validation bug\ndev@host:~$ '), null);
  assert.equal(detectInteractivePrompt('Password updated successfully.\ndev@host:~$ '), null);
  assert.equal(stripAnsi('\x1b[32mOK\x1b[0m\r\n'), 'OK\n\n');
});

test('prepareTerminalCommand formats single-line and multiline snippets safely', () => {
  assert.equal(prepareTerminalCommand('  \n\n  '), '');
  assert.equal(prepareTerminalCommand('echo hi\r\n', '/bin/bash'), 'echo hi');
  assert.equal(
    prepareTerminalCommand('sudo apt update\r\nsudo apt upgrade -y\r\n', '/bin/bash'),
    '{\nsudo apt update\nsudo apt upgrade -y\n}',
  );
  assert.equal(
    prepareTerminalCommand('echo a\necho b', '/usr/bin/fish'),
    'begin\necho a\necho b\nend',
  );
  assert.equal(
    prepareTerminalCommand('echo a \\\necho b \\', '/bin/bash'),
    '{\necho a \\\necho b \\\n\n}',
  );
});

let hasTmux = false;
try {
  execFileSync('tmux', ['-V'], { stdio: 'ignore' });
  hasTmux = true;
} catch {
  hasTmux = false;
}

test('TerminalManager creates a session, sets title, and runs single-line and multiline password commands', { skip: !hasTmux }, async (t) => {
  const mgr = new TerminalManager();
  const createdIds: string[] = [];

  t.after(async () => {
    for (const id of createdIds) {
      await mgr.close(id).catch(() => {});
    }
  });

  // 1. Single-line command with title
  const id1 = await mgr.create(os.tmpdir(), 80, 24, {
    title: 'echo hello',
    command: 'echo "PLAY_BTN_OK_123"',
  });
  createdIds.push(id1);

  const sessions = await mgr.list();
  const s1 = sessions.find((s) => s.id === id1);
  assert.ok(s1, 'created session appears in list');
  assert.equal(s1.title, 'echo hello');

  let out1 = '';
  for (let i = 0; i < 20; i++) {
    out1 = await mgr.capture(id1, 50);
    if (out1.includes('PLAY_BTN_OK_123')) break;
    await delay(50);
  }
  assert.match(out1, /PLAY_BTN_OK_123/);

  // 2. Multiline command where line 1 prompts for password — line 2 must not be swallowed as the password.
  const id2 = await mgr.create(os.tmpdir(), 80, 24, {
    title: 'sudo-like prompt',
    command: 'read -r -s -p "Password: " pw; echo ""; echo "GOT:$pw"\necho "AFTER_PW_OK"',
  });
  createdIds.push(id2);

  let out2 = '';
  for (let i = 0; i < 25; i++) {
    out2 = await mgr.capture(id2, 50);
    if (out2.includes('Password:')) break;
    await delay(50);
  }
  assert.match(out2, /Password:/);
  assert.equal(detectInteractivePrompt(out2), 'password');
  assert.doesNotMatch(out2, /^AFTER_PW_OK$/m, 'second line must wait for interactive password input');

  // Send password into the tmux pane as if typed in the new terminal window.
  execFileSync('tmux', ['-u', '-L', socketName, 'send-keys', '-t', `=${id2}:`, '-l', '--', 'my-secret'], {
    env: { ...process.env, TMUX_TMPDIR: tmuxTmp },
  });
  execFileSync('tmux', ['-u', '-L', socketName, 'send-keys', '-t', `=${id2}:`, 'Enter'], {
    env: { ...process.env, TMUX_TMPDIR: tmuxTmp },
  });

  let finalOut = '';
  for (let i = 0; i < 25; i++) {
    finalOut = await mgr.capture(id2, 50);
    if (/^AFTER_PW_OK$/m.test(finalOut)) break;
    await delay(50);
  }
  assert.match(finalOut, /^GOT:my-secret$/m);
  assert.match(finalOut, /^AFTER_PW_OK$/m);
});
