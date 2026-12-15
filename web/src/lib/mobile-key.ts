import { api } from './api';

function encode(data: ArrayBuffer) {
  return btoa(String.fromCharCode(...new Uint8Array(data))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

// Store the CryptoKey itself. The private key never has an exportable representation in JS.
async function keyPair() {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('ai-web-device', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('keys');
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  try {
    const existing = await new Promise<CryptoKeyPair | undefined>((resolve, reject) => {
      const read = db.transaction('keys').objectStore('keys').get('device');
      read.onsuccess = () => resolve(read.result);
      read.onerror = () => reject(read.error);
    });
    if (existing) return existing;
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('keys', 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      tx.objectStore('keys').add(pair, 'device');
    });
    return pair;
  } finally { db.close(); }
}

export async function mobileKey() {
  const pair = await keyPair();
  const key = encode(await crypto.subtle.exportKey('raw', pair.publicKey));
  return {
    claim: (manual: string) => api.post<{ code: string }>('/api/mobile/claim', { key, manual }),
    async authenticate() {
      const response = await api.post<{ nonce?: string; code?: string; unknown?: boolean }>('/api/mobile/challenge', { key });
      if (!response.nonce) return response;
      const data = new TextEncoder().encode('ai-web/mobile/v1/' + response.nonce);
      const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, data);
      await api.post('/api/mobile/verify', { nonce: response.nonce, signature: encode(signature) });
      return { authenticated: true } as const;
    },
  };
}
