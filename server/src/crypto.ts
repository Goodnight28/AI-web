import crypto from 'node:crypto';
import net from 'node:net';

// ---------- password hashing (scrypt) ----------

const SCRYPT = { N: 1 << 15, r: 8, p: 1, keylen: 32 };

function scryptAsync(password: string, salt: Buffer, N: number, r: number, p: number, keylen: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, { N, r, p, maxmem: 256 * N * r }, (err, key) =>
      err ? reject(err) : resolve(key),
    );
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const key = await scryptAsync(password, salt, SCRYPT.N, SCRYPT.r, SCRYPT.p, SCRYPT.keylen);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), key.toString('base64')].join('$');
}

/** Always does the full scrypt work, even for a malformed hash, to keep timing uniform. */
export async function verifyPassword(password: string, stored: string | undefined): Promise<boolean> {
  const parts = (stored || '').split('$');
  const ok = parts.length === 6 && parts[0] === 'scrypt';
  const N = ok ? Number(parts[1]) : SCRYPT.N;
  const r = ok ? Number(parts[2]) : SCRYPT.r;
  const p = ok ? Number(parts[3]) : SCRYPT.p;
  const salt = ok ? Buffer.from(parts[4], 'base64') : crypto.randomBytes(16);
  const expected = ok ? Buffer.from(parts[5], 'base64') : crypto.randomBytes(SCRYPT.keylen);
  const key = await scryptAsync(password, salt, N, r, p, expected.length);
  return ok && crypto.timingSafeEqual(key, expected);
}

export function safeEqual(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function sha256(s: string): string {
  return crypto.createHash('sha256').update(s).digest('hex');
}

export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

// ---------- TOTP (RFC 6238, SHA1, 6 digits, 30s) ----------

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(s: string): Buffer {
  const clean = s.replace(/[\s=-]/g, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx < 0) throw new Error('invalid base32');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function generateTotpSecret(): string {
  return base32Encode(crypto.randomBytes(20));
}

export function totpAt(secret: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hmac = crypto.createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0xf;
  const code = (hmac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return code.toString().padStart(6, '0');
}

export function currentStep(now = Date.now()): number {
  return Math.floor(now / 30_000);
}

/**
 * Returns the matched time step, or null. Accepts ±1 step of clock drift and
 * rejects any step at or before `lastUsedStep` (replay protection).
 */
export function verifyTotp(secret: string, code: string, lastUsedStep: number): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const now = currentStep();
  let matched: number | null = null;
  for (const step of [now - 1, now, now + 1]) {
    if (safeEqual(totpAt(secret, step), code)) matched = step;
  }
  if (matched === null || matched <= lastUsedStep) return null;
  return matched;
}

export function otpauthUri(secret: string, account: string, issuer: string): string {
  const label = encodeURIComponent(`${issuer}:${account}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

// ---------- IP allowlist ----------

export interface IpRule {
  family: 4 | 6;
  bytes: Buffer;
  prefix: number;
}

function ipToBytes(ip: string): { family: 4 | 6; bytes: Buffer } | null {
  if (ip.startsWith('::ffff:') && net.isIPv4(ip.slice(7))) ip = ip.slice(7);
  if (net.isIPv4(ip)) return { family: 4, bytes: Buffer.from(ip.split('.').map(Number)) };
  if (net.isIPv6(ip)) {
    const [head, tail] = ip.split('::');
    const parse = (s: string | undefined) => (s ? s.split(':').filter(Boolean) : []);
    const h = parse(head);
    const t = tail === undefined ? [] : parse(tail);
    const fill = tail === undefined ? [] : new Array(8 - h.length - t.length).fill('0');
    const groups = [...h, ...fill, ...t];
    if (groups.length !== 8) return null;
    const bytes = Buffer.alloc(16);
    groups.forEach((g, i) => bytes.writeUInt16BE(parseInt(g, 16), i * 2));
    return { family: 6, bytes };
  }
  return null;
}

/**
 * Strict: a line is exactly `ADDR` or `ADDR/N` (optionally followed by a # comment).
 * Anything else is skipped — a malformed prefix must never widen the rule.
 */
export function parseAllowlist(text: string): IpRule[] {
  const rules: IpRule[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.replace(/#.*/, '').trim();
    if (!line) continue;
    const m = /^([0-9a-fA-F:.]+)(?:\/(\d{1,3}))?$/.exec(line);
    const mapped = m ? /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(m[1]) : null;
    const parsed = m ? ipToBytes(m[1]) : null;
    if (!m || !parsed) {
      console.warn(`allowlist: ignoring invalid line "${line}"`);
      continue;
    }
    const max = parsed.family === 4 ? 32 : 128;
    let prefix = m[2] === undefined ? max : Number(m[2]);
    if (mapped && m[2] !== undefined) prefix -= 96; // ::ffff:a.b.c.d/N is IPv4 /N-96
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > max) {
      console.warn(`allowlist: ignoring line with invalid prefix "${line}"`);
      continue;
    }
    rules.push({ ...parsed, prefix });
  }
  return rules;
}

export function ipAllowed(ip: string, rules: IpRule[]): boolean {
  const parsed = ipToBytes(ip);
  if (!parsed) return false;
  return rules.some((rule) => {
    if (rule.family !== parsed.family) return false;
    let bits = rule.prefix;
    for (let i = 0; i < rule.bytes.length && bits > 0; i++, bits -= 8) {
      const mask = bits >= 8 ? 0xff : (0xff << (8 - bits)) & 0xff;
      if ((rule.bytes[i] & mask) !== (parsed.bytes[i] & mask)) return false;
    }
    return true;
  });
}
