type Listener = (msg: any) => void;

/** Single auto-reconnecting socket; subscriptions are replayed after reconnect. */
class Socket {
  private ws: WebSocket | null = null;
  private listeners = new Set<Listener>();
  private subs = new Map<string, () => { total: number; epoch: number }>();
  private retry = 0;
  private timer: number | null = null;
  private stopped = true;
  connected = false;
  private statusListeners = new Set<(c: boolean) => void>();

  private resume = () => {
    if (document.visibilityState === 'visible' && !this.connected && !this.stopped) this.connect();
  };

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
    document.addEventListener('visibilitychange', this.resume);
  }

  stop() {
    document.removeEventListener('visibilitychange', this.resume);
    this.stopped = true;
    this.setConnected(false);
    if (this.timer) clearTimeout(this.timer);
    this.ws?.close();
    this.ws = null;
  }

  private connect() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.ws && this.ws.readyState <= 1) return;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/api/ws`);
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      this.setConnected(true);
      for (const [sessionId, pos] of this.subs) this.sendRaw({ type: 'subscribe', sessionId, ...pos() });
    };
    ws.onmessage = (ev) => {
      let msg: any;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      for (const l of this.listeners) l(msg);
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.setConnected(false);
      if (ev.code === 4001) {
        location.reload();
        return;
      }
      if (this.stopped) return;
      const delay = Math.min(15000, 500 * 2 ** this.retry++);
      this.timer = window.setTimeout(() => this.connect(), delay);
    };
  }

  private setConnected(c: boolean) {
    this.connected = c;
    for (const l of this.statusListeners) l(c);
  }

  onStatus(fn: (c: boolean) => void) {
    this.statusListeners.add(fn);
    return () => this.statusListeners.delete(fn);
  }

  private sendRaw(msg: unknown) {
    if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(msg));
  }

  on(fn: Listener) {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  /** `position` is read on every (re)subscribe so the server only sends what's missing. */
  subscribe(sessionId: string, position: () => { total: number; epoch: number }) {
    this.subs.set(sessionId, position);
    this.sendRaw({ type: 'subscribe', sessionId, ...position() });
    return () => {
      this.subs.delete(sessionId);
      this.sendRaw({ type: 'unsubscribe', sessionId });
    };
  }
}

export const socket = new Socket();
