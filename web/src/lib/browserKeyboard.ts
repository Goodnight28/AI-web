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

/** Keep Mac Command shortcuts consistent with Chromium running on Linux. */
export function bindBrowserCommandKey(target: HTMLElement, sendControl: (down: boolean) => void): () => void {
  const held = new Set<string>();
  const view = target.ownerDocument.defaultView;
  const release = () => {
    if (!held.size) return;
    held.clear();
    sendControl(false);
  };
  const command = (event: KeyboardEvent) => {
    if (event.code !== 'MetaLeft' && event.code !== 'MetaRight') return;
    // Capture before noVNC maps the left Command key to Alt on macOS.
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.type === 'keydown') {
      if (!held.size) sendControl(true);
      held.add(event.code);
    } else {
      const wasHeld = held.delete(event.code);
      if (wasHeld && !held.size) sendControl(false);
    }
  };
  target.addEventListener('keydown', command, true);
  target.addEventListener('keyup', command, true);
  target.addEventListener('focusout', release);
  view?.addEventListener('blur', release);
  return () => {
    release();
    target.removeEventListener('keydown', command, true);
    target.removeEventListener('keyup', command, true);
    target.removeEventListener('focusout', release);
    view?.removeEventListener('blur', release);
  };
}
