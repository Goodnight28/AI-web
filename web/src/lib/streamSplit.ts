const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const LIST_ITEM = /^\s*([-*+]|\d+[.)])(\s|$)/;

/**
 * A growing answer cut at paragraph breaks that later text cannot change: the settled parts are parsed
 * once, and only the tail is parsed again on every update. Rendering the whole text each time gets
 * slower with every token, which on a phone stalls the page during a long answer.
 *
 * Cuts only fall on a blank line outside a code fence, before a line that starts at the left edge and is
 * not a list item (a list or an indented continuation is one block across blank lines).
 */
export function splitSettled(src: string): { settled: string[]; tail: string } {
  const settled: string[] = [];
  let start = 0;
  let cutAt = -1; // where the blank run after the current chunk begins
  let fence: { ch: string; len: number } | null = null;
  let pos = 0;
  while (pos < src.length) {
    const nl = src.indexOf('\n', pos);
    const end = nl < 0 ? src.length : nl;
    const line = src.slice(pos, end);
    const m = FENCE.exec(line);
    if (fence) {
      if (m && m[1][0] === fence.ch && m[1].length >= fence.len && !m[2].trim()) fence = null;
    } else if (!line.trim()) {
      if (cutAt < 0 && pos > start) cutAt = pos;
    } else {
      if (cutAt >= 0 && !/^\s/.test(line) && !LIST_ITEM.test(line)) {
        settled.push(src.slice(start, cutAt - 1));
        start = pos;
      }
      cutAt = -1;
      if (m) fence = { ch: m[1][0], len: m[1].length };
    }
    pos = end + 1;
  }
  return { settled, tail: src.slice(start) };
}
