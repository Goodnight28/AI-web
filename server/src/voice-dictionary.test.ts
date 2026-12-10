import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { applyReplacements, loadReplacements, logPhrase, parseReplacements } from './voice-dictionary.ts';

test('replacements match whole words, ignore case and run in order', () => {
  const rules = [{ from: 'пулл реквест', to: 'pull request' }, { from: 'гит', to: 'git' }];
  assert.equal(applyReplacements('Сделай Пулл Реквест и запушь в гит.', rules), 'Сделай pull request и запушь в git.');
  assert.equal(applyReplacements('гитара и гитхаб', rules), 'гитара и гитхаб'); // not inside another word
  assert.equal(applyReplacements('a.b (c)', [{ from: 'a.b', to: 'x$&y' }]), 'x$&y (c)'); // nothing is special in the rule
  assert.equal(applyReplacements('как есть', []), 'как есть');
});

test('a hand-edited rules file cannot break dictation', () => {
  assert.deepEqual(parseReplacements({ from: 'a', to: 'b' }), []);
  assert.deepEqual(parseReplacements([null, 1, { from: 'a' }, { from: ' ', to: 'x' }, { from: 'a', to: 'b' }, { from: 5, to: 'b' }]), [{ from: 'a', to: 'b' }]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vd-'));
  try {
    const file = path.join(dir, 'r.json');
    assert.deepEqual(loadReplacements(file), []); // no file
    fs.writeFileSync(file, '{broken');
    assert.deepEqual(loadReplacements(file), []);
    fs.writeFileSync(file, JSON.stringify([{ from: 'x', to: 'y' }]));
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5000)); // another modification time: the cache must notice
    assert.deepEqual(loadReplacements(file), [{ from: 'x', to: 'y' }]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the journal keeps Whisper’s own answer and the changed text only when they differ', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vd-'));
  try {
    const file = path.join(dir, 'log.jsonl');
    logPhrase('привет', 'привет', file);
    logPhrase('пулл реквест', 'pull request', file);
    logPhrase('', '', file);
    await new Promise((r) => setTimeout(r, 100));
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 2);
    assert.deepEqual([lines[0].raw, lines[0].text], ['привет', undefined]);
    assert.deepEqual([lines[1].raw, lines[1].text], ['пулл реквест', 'pull request']);
    assert.match(lines[0].t, /^\d{4}-\d\d-\d\dT/);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
