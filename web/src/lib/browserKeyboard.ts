/** Convert local editing into remote key presses without using a shared clipboard. */
export function browserTextKeys(before: string, after: string): number[] {
  const old = [...before.replace(/\r\n/g, '\n')], next = [...after.replace(/\r\n/g, '\n')];
  let same = 0;
  while (same < old.length && same < next.length && old[same] === next[same]) same++;
  return [
    ...Array(old.length - same).fill(0xff08),
    ...next.slice(same).map((c) => {
      const cp = c.codePointAt(0)!;
      return cp === 9 ? 0xff09 : cp === 10 || cp === 13 ? 0xff0d : cp <= 0xff ? cp : 0x01000000 | cp;
    }),
  ];
}
