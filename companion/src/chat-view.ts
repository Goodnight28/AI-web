import os from 'node:os';
import { BrowserLogin, type BrowserLoginState } from './browser-login.ts';
import { host } from './host-rpc.ts';
import { sameSite } from './site-policy.ts';
export interface ChatState {
  state: 'setup' | 'loading' | 'ready' | 'error';
  error: string;
  url: string;
  browserLogin?: BrowserLoginState;
}
export class ChatView {
  login?: BrowserLogin;
  status: ChatState = { state: 'setup', error: '', url: '' };
  private site = '';
  private visible = false;
  private revision = 0;
  private changed: () => void;
  private nativeHost: typeof host;
  private request: typeof fetch;
  private name: string;
  constructor(
    changed: () => void,
    _navigateMac: () => void,
    nativeHost: typeof host = host,
    request: typeof fetch = fetch,
    name = os.hostname(),
  ) {
    this.changed = changed;
    this.nativeHost = nativeHost;
    this.request = request;
    this.name = name;
  }
  show(visible: boolean) {
    this.visible = visible;
    void this.nativeHost(
      'chat-visible',
      visible && this.status.state === 'ready' && !this.login?.state,
    ).catch(() => {});
  }
  open(site: string, route?: string) {
    if (site === this.site) {
      if (route) void this.nativeHost('chat-navigate', site + route);
      return;
    }
    this.dispose();
    this.site = site;
    this.status = { state: site ? 'loading' : 'setup', error: '', url: site };
    this.changed();
    if (!site) return;
    this.login = new BrowserLogin(
      site,
      this.name,
      async (url, init) => {
        if (
          !sameSite(url, site) ||
          !/^\/api\/auth\/desktop\/(start|poll|cancel)$/.test(
            new URL(url).pathname,
          )
        )
          throw new Error('Недопустимый адрес входа');
        const revision = this.revision;
        const response = await this.request(url, init);
        if (init.signal?.aborted) throw init.signal.reason;
        const cookie = response.headers
          .getSetCookie()
          .find((value) => value.startsWith('__Host-cw='));
        if (cookie) {
          const data = await response
            .clone()
            .json()
            .catch(() => ({}));
          if (!response.ok || data.state !== 'complete')
            throw new Error('Некорректный ответ входа');
          if (this.site !== site || this.revision !== revision)
            throw new Error('Вход отменён');
          await this.nativeHost('auth-cookie', { site, revision, cookie });
        }
        return response;
      },
      async (url) => {
        await this.nativeHost('external', url);
      },
      () => {
        this.revision++;
        void this.nativeHost('auth-revision', this.revision).catch(() => {});
        this.show(this.visible);
        this.changed();
      },
      () => {
        this.reload();
        void this.nativeHost('show', {});
      },
    );
    void this.nativeHost('chat-open', {
      site,
      url: site + (route ?? '/'),
      revision: this.revision,
    }).catch((error) => {
      if (this.site === site) {
        this.status = {
          state: 'error',
          error: (error as Error).message,
          url: site,
        };
        this.changed();
      }
    });
  }
  native(value: {
    state?: ChatState['state'];
    url?: string;
    error?: string;
    login?: boolean;
  }) {
    if (value.url && !sameSite(value.url, this.site)) return;
    if (value.login) {
      void this.login?.start();
      return;
    }
    if (value.state) {
      this.status = {
        state: value.state,
        url: value.url ?? this.site,
        error: value.error ?? '',
      };
      this.show(this.visible);
      this.changed();
    }
  }
  reload() {
    this.status = { state: 'loading', error: '', url: this.site };
    this.show(this.visible);
    this.changed();
    void this.nativeHost('chat-reload', {});
  }
  dispose() {
    this.login?.cancel();
    this.login = undefined;
    this.revision++;
    void this.nativeHost('auth-revision', this.revision).catch(() => {});
    void this.nativeHost('chat-close', {}).catch(() => {});
    this.site = '';
  }
}
