import { createHash } from 'node:crypto';
// Адрес сервера по умолчанию подставляется при сборке из AI_WEB_DEFAULT_SITE (см. build.mjs); без него — пустой.
export const DEFAULT_SITE = process.env.AI_WEB_DEFAULT_SITE ?? '';
export function settingsLink(value: string): 'app' | 'accounts' | undefined {
  try { const url=new URL(value);if(url.protocol!=='aiweb:'||url.hostname!=='settings'||url.username||url.password||url.port||url.search||url.hash)return;return url.pathname==='/app'?'app':url.pathname==='/accounts'?'accounts':undefined; } catch { return; }
}
export function siteUrl(value: unknown): string {
  if (value === '') return '';
  if (typeof value !== 'string' || value.length > 2048) throw new Error('Укажите HTTPS-адрес AI-web');
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('Укажите HTTPS-адрес сервера без пути, логина и параметров');
  return url.origin;
}
export function sameSite(value: string, site: string) {
  try { const url=new URL(value);return url.protocol==='https:' && !url.username && !url.password && url.origin===site; } catch { return false; }
}
export function sessionPartition(site: string) { return 'persist:ai-web-'+createHash('sha256').update(site).digest('hex').slice(0,24); }
export function deepLink(value: string): string | undefined {
  try { const url=new URL(value);if(url.protocol!=='aiweb:'||url.hostname!=='chat'||url.search||url.hash)return;const id=url.pathname.slice(1);return /^[0-9a-f-]{36}$/i.test(id)?'/s/'+id:undefined; } catch { return; }
}
export function browserLoginLink(value: string): string | undefined {
  try { const url=new URL(value);if(url.protocol!=='aiweb:'||url.hostname!=='auth'||url.search||url.hash||url.username||url.password||url.port)return;const match=/^\/complete\/([A-Za-z0-9_-]{43})$/.exec(url.pathname);return match?.[1]; } catch { return; }
}
