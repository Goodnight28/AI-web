import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changeOldNew, changesOldNew, diffToOldNew } from './diff.ts';

test('diffToOldNew: update — контекст в обе стороны, заголовок и @@ отброшены', () => {
  const diff = '--- a/x.ts\n+++ b/x.ts\n@@ -1,3 +1,3 @@\n keep\n-old\n+new\n tail\n';
  assert.deepEqual(diffToOldNew(diff), { old: 'keep\nold\ntail', new: 'keep\nnew\ntail' });
});

test('diffToOldNew: несколько hunk\'ов идут подряд', () => {
  const diff = '@@ -1,2 +1,2 @@\n a\n-b\n+B\n@@ -10,2 +10,2 @@\n x\n-y\n+Y\n';
  assert.deepEqual(diffToOldNew(diff), { old: 'a\nb\nx\ny', new: 'a\nB\nx\nY' });
});

test('diffToOldNew: "\\ No newline" отбрасывается', () => {
  const diff = '@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+b\n\\ No newline at end of file\n';
  assert.deepEqual(diffToOldNew(diff), { old: 'a', new: 'b' });
});

test('diffToOldNew: строки "---"/"+++" внутри hunk — это содержимое, без @@ разбор по первому символу', () => {
  assert.deepEqual(diffToOldNew('@@ -1 +1 @@\n--- x\n+++ y\n'), { old: '-- x', new: '++ y' });
  assert.deepEqual(diffToOldNew('-a\n+b'), { old: 'a', new: 'b' });
  assert.deepEqual(diffToOldNew(''), { old: '', new: '' });
});

test('diffToOldNew: пустая строка контекста (без пробела) остаётся строкой в обеих сторонах', () => {
  assert.deepEqual(diffToOldNew('@@ -1,3 +1,3 @@\n a\n\n-b\n+c\n'), { old: 'a\n\nb', new: 'a\n\nc' });
});

test('changeOldNew: add — всё новое, delete — всё старое, update — по diff', () => {
  assert.deepEqual(changeOldNew({ kind: { type: 'add' }, diff: 'hello\n' }), { old: '', new: 'hello\n' });
  assert.deepEqual(changeOldNew({ kind: { type: 'delete' }, diff: 'bye\n' }), { old: 'bye\n', new: '' });
  assert.deepEqual(changeOldNew({ kind: { type: 'update' }, diff: '-a\n+b' }), { old: 'a', new: 'b' });
  assert.deepEqual(changeOldNew({ diff: null }), { old: '', new: '' });
});

test('changesOldNew: файлы склеиваются через перевод строки, пустые части пропускаются', () => {
  assert.deepEqual(changesOldNew([{ kind: { type: 'add' }, diff: 'n' }, { kind: { type: 'update' }, diff: '-a\n+b' }]), { old: 'a', new: 'n\nb' });
});
