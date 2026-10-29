/** Разбирает unified diff на «было» и «стало»: строки ` ` и `-` → old, ` ` и `+` → new; заголовки, `@@` и `\ No newline` отбрасываются. */
export function diffToOldNew(diff: string): { old: string; new: string } {
  const lines = diff.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  const oldL: string[] = [];
  const newL: string[] = [];
  let inHunk = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith('@@')) {
      inHunk = true;
      continue;
    }
    if (!inHunk) {
      // заголовок git/unified до первого hunk'а: `---`/`+++` в теле diff — это уже удаляемые/добавляемые строки
      if (l.startsWith('--- ') && lines[i + 1]?.startsWith('+++ ')) {
        i++;
        continue;
      }
      if (/^(diff |index |new file|deleted file|old mode|new mode|similarity |rename |Binary )/.test(l)) continue;
    }
    if (l.startsWith('\\')) continue;
    if (l.startsWith('+')) newL.push(l.slice(1));
    else if (l.startsWith('-')) oldL.push(l.slice(1));
    else {
      const c = l.startsWith(' ') ? l.slice(1) : l;
      oldL.push(c);
      newL.push(c);
    }
  }
  return { old: oldL.join('\n'), new: newL.join('\n') };
}

/** «Было» и «стало» для одного изменения файла: у нового файла `diff` — его содержимое, у удалённого — удалённое содержимое. */
export function changeOldNew(c: { kind?: { type?: string }; diff?: string | null }): { old: string; new: string } {
  const diff = String(c.diff ?? '');
  if (c.kind?.type === 'add') return { old: '', new: diff };
  if (c.kind?.type === 'delete') return { old: diff, new: '' };
  return diffToOldNew(diff);
}

/** Склейка по нескольким файлам для карточки правки. */
export function changesOldNew(changes: { kind?: { type?: string }; diff?: string | null }[]): { old: string; new: string } {
  const parts = changes.map(changeOldNew);
  return { old: parts.map((p) => p.old).filter(Boolean).join('\n'), new: parts.map((p) => p.new).filter(Boolean).join('\n') };
}
