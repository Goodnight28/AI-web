export type DiffLine = { t: ' ' | '-' | '+'; s: string };

/** Simple line diff (LCS) good enough for Edit tool snippets. */
export function lineDiff(a: string, b: string): DiffLine[] {
  const x = a.split('\n');
  const y = b.split('\n');
  if (x.length * y.length > 250_000) {
    return [...x.map((s) => ({ t: '-' as const, s })), ...y.map((s) => ({ t: '+' as const, s }))];
  }
  const dp: number[][] = Array.from({ length: x.length + 1 }, () => new Array(y.length + 1).fill(0));
  for (let i = x.length - 1; i >= 0; i--)
    for (let j = y.length - 1; j >= 0; j--) dp[i][j] = x[i] === y[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < x.length && j < y.length) {
    if (x[i] === y[j]) {
      out.push({ t: ' ', s: x[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) out.push({ t: '-', s: x[i++] });
    else out.push({ t: '+', s: y[j++] });
  }
  while (i < x.length) out.push({ t: '-', s: x[i++] });
  while (j < y.length) out.push({ t: '+', s: y[j++] });
  return out;
}

/** Whole-file diff: only the changes with a few lines around them; `skip` rows stand for the rest. */
export function compactDiff(a: string, b: string, context = 3): (DiffLine | { skip: number })[] {
  const x = a.split('\n');
  const y = b.split('\n');
  // the common head and tail stay out of the (quadratic) LCS
  let head = 0;
  while (head < x.length && head < y.length && x[head] === y[head]) head++;
  let tail = 0;
  while (tail < x.length - head && tail < y.length - head && x[x.length - 1 - tail] === y[y.length - 1 - tail]) tail++;
  const mid = head < x.length - tail || head < y.length - tail
    ? lineDiff(x.slice(head, x.length - tail).join('\n'), y.slice(head, y.length - tail).join('\n'))
    : [];
  const all: DiffLine[] = [
    ...x.slice(0, head).map((s) => ({ t: ' ' as const, s })),
    ...mid,
    ...x.slice(x.length - tail).map((s) => ({ t: ' ' as const, s })),
  ];
  const keep = new Array(all.length).fill(false);
  all.forEach((l, k) => {
    if (l.t === ' ') return;
    for (let d = Math.max(0, k - context); d <= Math.min(all.length - 1, k + context); d++) keep[d] = true;
  });
  const out: (DiffLine | { skip: number })[] = [];
  let skipped = 0;
  all.forEach((l, k) => {
    if (keep[k]) {
      if (skipped) out.push({ skip: skipped });
      skipped = 0;
      out.push(l);
    } else skipped++;
  });
  if (skipped && out.length) out.push({ skip: skipped });
  return out;
}
