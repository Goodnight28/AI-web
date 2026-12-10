import dns from 'node:dns/promises';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { Readable, Transform } from 'node:stream';
import { checkServerIdentity } from 'node:tls';

const excluded = new BlockList();
for (const range of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.31.196.0/24', '192.52.193.0/24',
  '192.88.99.0/24', '192.168.0.0/16', '192.175.48.0/24', '198.18.0.0/15',
  '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/3', '168.63.129.16/32',
  '2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20', '2620:4f:8000::/48',
]) {
  const [address, bits] = range.split('/');
  excluded.addSubnet(address, Number(bits), address.includes(':') ? 'ipv6' : 'ipv4');
}

function publicAddress(address: string) {
  const family = isIP(address);
  // Limit IPv6 to global unicast, excluding transition, mapped IPv4 and local ranges.
  if (!family || (family === 6 && !/^[23][\da-f]{3}:/i.test(address))) return false;
  if (excluded.check(address, family === 6 ? 'ipv6' : 'ipv4')) return false;
  return !Object.values(networkInterfaces()).flat().some(item => item?.address === address);
}

const denied = () => new Error('Нужен публичный HTTPS-адрес без перенаправлений.');

async function destination(url: URL) {
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || url.hash) throw denied();
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (/(^|\.)(localhost|local|internal|home|lan|onion)\.?$/i.test(host)) throw denied();
  const answers = isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
  if (!answers.length || !answers.every(a => publicAddress(a.address))) throw denied();
  return { host, address: (answers.find(a => isIP(a.address) === 4) ?? answers[0]).address };
}

export async function assertPublicUrl(url: URL): Promise<void> {
  await destination(url);
}

// Resolve once per request. Dial that exact address, preserving the original HTTP Host,
// TLS SNI and certificate identity. Never delegate a second lookup or follow a redirect.
export async function publicFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const url = new URL(request.url);
  const { host, address } = await destination(url);
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(45_000)]);
  signal.throwIfAborted();
  const headers = new Headers(request.headers);
  for (const key of ['connection', 'transfer-encoding', 'content-length', 'proxy-authorization', 'upgrade', 'cookie']) headers.delete(key);
  headers.set('host', url.host);
  headers.set('accept-encoding', 'identity');
  const body = request.body ? Buffer.from(await request.arrayBuffer()) : undefined;
  if (body) headers.set('content-length', String(body.length));
  return new Promise<Response>((resolve, reject) => {
    const outgoing = https.request({
      hostname: address, port: Number(url.port || 443), servername: isIP(host) ? '' : host,
      rejectUnauthorized: true, checkServerIdentity: (_, cert) => checkServerIdentity(host, cert),
      method: request.method, path: url.pathname + url.search, headers: Object.fromEntries(headers),
      agent: false, signal,
    }, incoming => {
      const status = incoming.statusCode ?? 0;
      if (status < 200 || (status >= 300 && status < 400)) {
        incoming.destroy();
        reject(denied());
        return;
      }
      const responseHeaders = new Headers();
      for (let i = 0; i < incoming.rawHeaders.length; i += 2) responseHeaders.append(incoming.rawHeaders[i], incoming.rawHeaders[i + 1]);
      if (status === 204 || status === 205 || request.method === 'HEAD') {
        incoming.resume();
        resolve(new Response(null, { status, headers: responseHeaders }));
        return;
      }
      let bytes = 0;
      const limit = new Transform({ transform(chunk, _encoding, next) {
        bytes += chunk.length;
        if (bytes > 8 * 1024 * 1024) next(new Error('Ответ коннектора слишком большой.'));
        else next(null, chunk);
      } });
      incoming.on('error', error => limit.destroy(error));
      limit.once('close', () => incoming.destroy());
      incoming.pipe(limit);
      resolve(new Response(Readable.toWeb(limit) as ReadableStream<Uint8Array>, { status, headers: responseHeaders }));
    });
    outgoing.on('error', reject);
    outgoing.end(body);
  });
}
