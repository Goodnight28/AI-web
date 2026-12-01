import { host } from './host-rpc.ts';
import { sameSite, siteUrl } from './site-policy.ts';
import type { ChatState } from './chat-view.ts';

/** A separate remote view keeps the current chat and its scroll position intact. */
export class AccountSettings {
  status: ChatState = { state: 'setup', url: '', error: '' };
  private site = '';
  private visible = false;
  private changed: () => void;
  private nativeHost: typeof host;
  constructor(changed: () => void, nativeHost: typeof host = host) { this.changed = changed; this.nativeHost = nativeHost; }
  open(site: string) {
    siteUrl(site);
    if (site === this.site && this.status.state !== 'error') return;
    this.site = site;
    this.status = { state: site ? 'loading' : 'setup', url: site, error: '' };
    this.changed();
    if (site) void this.nativeHost('settings-open', { site, url: site + '/settings' }).catch(error => {
      if (this.site === site) { this.status = { state: 'error', url: site, error: error.message }; this.changed(); }
    });
  }
  show(visible: boolean) {
    this.visible = visible;
    void this.nativeHost('settings-visible', visible && this.status.state === 'ready').catch(() => {});
  }
  native(value: Partial<ChatState>) {
    if (!value.url || !sameSite(value.url, this.site)) return;
    if (value.state) this.status = { ...this.status, ...value };
    this.show(this.visible); this.changed();
  }
  reset() {
    this.site = ''; this.status = { state: 'setup', url: '', error: '' };
    void this.nativeHost('settings-close', {}).catch(() => {});
  }
}
