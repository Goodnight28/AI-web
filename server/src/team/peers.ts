import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { connect } from 'node:tls';
import WebSocket, { WebSocketServer } from 'ws';
import { MAX_TEAM_BYTES } from './channel.ts';
import { authKey, tailAddress, type TeamNetwork } from './network.ts';

const NAME = 'ai-web-team.invalid';
export const secret = () => randomBytes(32).toString('base64url');

export interface Invitation {
  host: string;
  cert: string;
  telegramId: number;
  key: string;
  code: string;
  expiresAt: number;
}

export function inviteCode(data: Invitation) {
  return 'AIW1.' + Buffer.from(JSON.stringify(data)).toString('base64url');
}

export function invitation(text: string): Invitation {
  if (text.length > 4096 || !/^AIW1\.[\w-]+$/.test(text)) throw Error();
  const data = JSON.parse(Buffer.from(text.slice(5), 'base64url').toString());
  if (!tailAddress(data.host) || !authKey(data.key) || !Number.isSafeInteger(data.telegramId) || data.telegramId <= 0 ||
      !Number.isSafeInteger(data.expiresAt) || data.expiresAt <= Date.now() ||
      typeof data.code !== 'string' || !/^[\w-]{32}$/.test(data.code) || typeof data.cert !== 'string') throw Error();
  const cert = new X509Certificate(data.cert);
  if (cert.toString() !== data.cert || !cert.checkHost(NAME)) throw Error();
  return data;
}

// Store only a one-way identifier in the membership registry. A leaked UUID cannot resume a session.
export function peerId(key: string) {
  if (typeof key !== 'string' || !/^[\w-]{43}$/.test(key)) throw Error();
  const hash = createHash('sha256').update(key).digest('hex');
  return [hash.slice(0, 8), hash.slice(8, 12), hash.slice(12, 16), hash.slice(16, 20), hash.slice(20, 32)].join('-');
}

export function certificate(root: string) {
  return new X509Certificate(readFileSync(join(root, 'host.crt'))).toString();
}

export function generateCertificate(root: string) {
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-days', '3650', '-subj', '/CN=' + NAME, '-addext', 'subjectAltName=DNS:' + NAME,
    '-keyout', join(root, 'host.key'), '-out', join(root, 'host.crt')], { stdio: 'ignore', timeout: 5000 });
}

function heartbeat(ws: WebSocket) {
  let alive = true;
  ws.on('pong', () => { alive = true; });
  ws.on('error', () => ws.terminate());
  const timer = setInterval(() => {
    if (!alive) return ws.terminate();
    alive = false;
    if (ws.readyState === WebSocket.OPEN) ws.ping();
  }, 15_000).unref();
  ws.once('close', () => clearInterval(timer));
}

export async function listen(root: string, net: TeamNetwork, signal: AbortSignal,
  hello: (ws: WebSocket, message: any) => void) {
  const server = createServer({ cert: certificate(root), key: readFileSync(join(root, 'host.key')),
    handshakeTimeout: 8000 }, (_, res) => res.writeHead(404).end());
  const peers = new WebSocketServer({ server, maxPayload: MAX_TEAM_BYTES });
  peers.on('connection', ws => {
    heartbeat(ws);
    const timer = setTimeout(() => ws.terminate(), 8000);
    ws.once('close', () => clearTimeout(timer));
    ws.once('message', (raw, binary) => {
      clearTimeout(timer);
      try {
        signal.throwIfAborted();
        if (binary || !Buffer.isBuffer(raw) || raw.length > 4096) throw Error();
        hello(ws, JSON.parse(raw.toString()));
      } catch { ws.terminate(); }
    });
  });
  signal.addEventListener('abort', () => {
    for (const ws of peers.clients) ws.terminate();
    peers.close();
    server.close();
    server.closeAllConnections();
  }, { once: true });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening', { signal });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw Error();
  await net.serve(addr.port);
}

/** Enroll or resume over a pinned TLS connection inside the private network. */
export async function connectPeer(net: TeamNetwork, host: string, cert: string, message: object,
  signal: AbortSignal, receive: (ws: WebSocket, response: any) => void) {
  const socket = await net.dial(host);
  if (signal.aborted) { socket.destroy(); throw Error(); }
  const ws = new WebSocket('wss://' + NAME, {
    createConnection: () => connect({ socket, ca: cert, servername: NAME, rejectUnauthorized: true }),
    handshakeTimeout: 8000, maxPayload: MAX_TEAM_BYTES, perMessageDeflate: false,
  });
  heartbeat(ws);
  const terminate = () => ws.terminate();
  signal.addEventListener('abort', terminate, { once: true });
  ws.once('close', () => signal.removeEventListener('abort', terminate));
  ws.once('open', () => ws.send(JSON.stringify(message)));
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(terminate, 12_000);
    const closed = () => { clearTimeout(timer); reject(Error()); };
    ws.once('close', closed);
    ws.once('message', (raw, binary) => {
      clearTimeout(timer);
      ws.off('close', closed);
      try {
        if (binary || !Buffer.isBuffer(raw)) throw Error();
        signal.throwIfAborted();
        receive(ws, JSON.parse(raw.toString()));
        resolve();
      } catch (e) { ws.terminate(); reject(e); }
    });
  });
}
