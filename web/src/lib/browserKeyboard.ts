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

/** Type through Chromium's Linux input method so new characters need no X11 keymap update. */
export function sendLinuxBrowserText(keyboard: { sendKey(key: number, code?: string, down?: boolean): void }, before: string, after: string) {
  for (const key of browserTextKeys(before, after)) {
    const unicodeKeysym = key >= 0x01000000;
    if (!unicodeKeysym && (key < 0x80 || key > 0xff)) {
      keyboard.sendKey(key); // ASCII or an editing key such as Backspace.
      continue;
    }
    const codePoint = unicodeKeysym ? key - 0x01000000 : key;
    keyboard.sendKey(0xffe3, 'ControlLeft', true);
    keyboard.sendKey(0xffe1, 'ShiftLeft', true);
    keyboard.sendKey(0x55, 'KeyU');
    keyboard.sendKey(0xffe1, 'ShiftLeft', false);
    keyboard.sendKey(0xffe3, 'ControlLeft', false);
    for (const digit of codePoint.toString(16)) keyboard.sendKey(digit.charCodeAt(0));
    keyboard.sendKey(0xff0d); // Confirm this Unicode code point.
  }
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

/** Login screens type explicit pastes as keys. Never share or overwrite the VPS clipboard. */
export function bindLoginKeyboard(target: HTMLElement, mac: boolean, send: (key: number) => void, onError: () => void) {
  // On a Cyrillic layout noVNC can send Ctrl+Ф instead of Ctrl+A. The
  // Command binding already holds remote Ctrl while these shortcuts run.
  const shortcut = (event: KeyboardEvent) => {
    if (!mac || !event.metaKey || event.altKey || event.ctrlKey || !/^Key[ACXZ]$/.test(event.code)
      || !/\p{Script=Cyrillic}/u.test(event.key)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    send(event.code.toLowerCase().charCodeAt(3));
  };
  target.addEventListener('keydown', shortcut, true);
  const cleanup = bindBrowserPaste(target, mac, null, (text) => {
    // Control characters could submit the form or move to another field.
    if (text.length > 4096 || /[\x00-\x1f\x7f-\x9f]/.test(text)) { onError(); return; }
    for (const key of browserTextKeys('', text)) send(key);
  }, onError);
  return () => { target.removeEventListener('keydown', shortcut, true); cleanup(); };
}

/** Let the OS dispatch a native paste before noVNC consumes the shortcut on its canvas. */
export function bindBrowserPaste(
  target: HTMLElement, mac: boolean, writeClipboard: ((text: string) => Promise<unknown>) | null,
  pasteRemote: (text: string) => void, onError: (error: unknown) => void,
): () => void {
  const view = target.ownerDocument.defaultView!;
  let generation = 0;
  let modifiers = false;
  let waitingForPaste = false;
  let usedFallback = false;
  let fallback: ReturnType<typeof setTimeout>;
  let release: (() => void) | undefined;
  let queue = Promise.resolve();

  function enqueue(text: string) {
    const at = generation;
    const focused = () => at === generation && target.contains(target.ownerDocument.activeElement);
    queue = queue.then(async () => {
      if (!focused()) return;
      if (text && writeClipboard) await writeClipboard(text);
      // noVNC (or the Mac Command mapping) must release the physical modifier
      // before we send a fresh Ctrl+V, even if the server answered immediately.
      while (focused() && modifiers) await new Promise<void>((resolve) => { release = resolve; });
      if (focused()) pasteRemote(text);
    }).catch((error) => { if (focused()) onError(error); });
  }
  function key(event: KeyboardEvent) {
    modifiers = event.ctrlKey || event.metaKey || event.altKey || event.shiftKey;
    if (event.type === 'keydown' && !event.repeat) usedFallback = false;
    const nativeModifier = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
    if (event.type === 'keydown' && nativeModifier && !event.shiftKey && !event.altKey
      && (event.code === 'KeyV' || event.key.toLowerCase() === 'v')) {
      event.stopImmediatePropagation();
      if (event.repeat) { event.preventDefault(); return; }
      clearTimeout(fallback);
      waitingForPaste = true;
    } else if (event.type === 'keyup') {
      if (waitingForPaste && (event.code === 'KeyV' || !modifiers)) {
        waitingForPaste = false;
        // A client that omits the paste event can still paste Chromium's own clipboard.
        if (writeClipboard) fallback = setTimeout(() => { usedFallback = true; enqueue(''); }, 100);
      }
      if (!modifiers && release) {
        // The keyup still has to reach the keyboard handler on the canvas.
        setTimeout(release, 0);
        release = undefined;
      }
    }
  }
  function paste(event: ClipboardEvent) {
    event.preventDefault();
    if (!writeClipboard) event.stopPropagation();
    clearTimeout(fallback);
    waitingForPaste = false;
    if (usedFallback) { usedFallback = false; return; }
    const data = event.clipboardData;
    const text = data?.getData('text/plain') ?? '';
    // An image or an explicitly empty string must not paste unrelated text from Chromium.
    if (text || !data?.types.length) enqueue(text);
  }
  function cancel() {
    generation++;
    waitingForPaste = false;
    usedFallback = false;
    clearTimeout(fallback);
    release?.();
    release = undefined;
  }
  function blur() { modifiers = false; cancel(); }
  target.addEventListener('keydown', key, true);
  target.addEventListener('keyup', key, true);
  target.addEventListener('paste', paste, true);
  target.addEventListener('pointerdown', cancel, true);
  target.addEventListener('focusout', blur);
  view.addEventListener('blur', blur);
  return () => {
    blur();
    target.removeEventListener('keydown', key, true);
    target.removeEventListener('keyup', key, true);
    target.removeEventListener('paste', paste, true);
    target.removeEventListener('pointerdown', cancel, true);
    target.removeEventListener('focusout', blur);
    view.removeEventListener('blur', blur);
  };
}
