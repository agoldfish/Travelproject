/**
 * Minimal Web Push sender using only Web Crypto (works in Cloudflare Workers and Node 20+).
 *  - VAPID authentication (RFC 8292): an ES256-signed JWT identifying this server.
 *  - Payload encryption "aes128gcm" (RFC 8291 + RFC 8188), required by Apple, Google and Mozilla.
 */

const te = new TextEncoder();

export const b64u = {
  enc(buf) {
    const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    let s = '';
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  },
  dec(str) {
    const s = atob(str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4));
    return Uint8Array.from(s, (c) => c.charCodeAt(0));
  },
};

const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};

async function hkdf(salt, ikm, info, length) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8));
}

/** VAPID Authorization header for a push endpoint. Keys are base64url (public: 65-byte point, private: 32-byte d). */
export async function vapidAuth(endpoint, { publicKey, privateKey, subject }) {
  const header = b64u.enc(te.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = { aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject };
  const payload = b64u.enc(te.encode(JSON.stringify(claims)));
  const pub = b64u.dec(publicKey);
  const key = await crypto.subtle.importKey(
    'jwk',
    { kty: 'EC', crv: 'P-256', x: b64u.enc(pub.slice(1, 33)), y: b64u.enc(pub.slice(33, 65)), d: privateKey, ext: true },
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, te.encode(`${header}.${payload}`));
  return `vapid t=${header}.${payload}.${b64u.enc(sig)}, k=${publicKey}`;
}

/** Encrypt a payload for a subscription ({ keys: { p256dh, auth } }). Returns the request body. */
export async function encryptPayload(subscription, plaintext) {
  const uaPublic = b64u.dec(subscription.keys.p256dh);
  const authSecret = b64u.dec(subscription.keys.auth);

  const local = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', local.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, local.privateKey, 256));

  const ikm = await hkdf(authSecret, shared, concat(te.encode('WebPush: info\0'), uaPublic, asPublic), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, te.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, te.encode('Content-Encoding: nonce\0'), 12);

  const data = typeof plaintext === 'string' ? te.encode(plaintext) : plaintext;
  const record = concat(data, new Uint8Array([2])); // single, final record
  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, record));

  const rs = new Uint8Array([0, 0, 16, 0]); // record size 4096
  return concat(salt, rs, new Uint8Array([asPublic.length]), asPublic, cipher);
}

/**
 * Send one push message. Returns { ok, status, gone } — gone means the subscription has expired
 * (the phone unsubscribed or the app was removed) and should be deleted.
 */
export async function sendPush(subscription, message, vapid, { ttl = 600, urgency = 'high', topic } = {}) {
  const body = await encryptPayload(subscription, JSON.stringify(message));
  const headers = {
    Authorization: await vapidAuth(subscription.endpoint, vapid),
    'Content-Encoding': 'aes128gcm',
    'Content-Type': 'application/octet-stream',
    TTL: String(ttl),
    Urgency: urgency,
  };
  if (topic) headers.Topic = topic.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32);
  const res = await fetch(subscription.endpoint, { method: 'POST', headers, body, signal: AbortSignal.timeout(8000) });
  let reason = '';
  if (!res.ok) { try { reason = (await res.text()).slice(0, 200); } catch { /* ignore */ } }
  return { ok: res.ok, status: res.status, gone: res.status === 404 || res.status === 410, reason };
}

/**
 * Check a VAPID key pair without revealing it: can the private key sign, and does the public key
 * verify that signature? Returns 'ok' or a plain-English problem.
 */
export async function checkVapid({ publicKey, privateKey, subject }) {
  if (!publicKey || !privateKey) return 'missing';
  let pub;
  try { pub = b64u.dec(publicKey); } catch { return 'VAPID_PUBLIC_KEY is not valid base64url'; }
  if (pub.length !== 65 || pub[0] !== 4) return 'VAPID_PUBLIC_KEY is not a P-256 public key (expected 65 bytes)';
  let d;
  try { d = b64u.dec(privateKey); } catch { return 'VAPID_PRIVATE_KEY is not valid base64url'; }
  if (d.length !== 32) return `VAPID_PRIVATE_KEY should be 32 bytes, got ${d.length} (paste just the key from make-vapid-keys.mjs)`;
  const data = te.encode('home-time-check');
  let sig;
  try {
    const key = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: b64u.enc(pub.slice(1, 33)), y: b64u.enc(pub.slice(33, 65)), d: privateKey, ext: true }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, data);
  } catch {
    return "VAPID_PRIVATE_KEY can't be used with VAPID_PUBLIC_KEY (they're probably not a pair)";
  }
  const verifyKey = await crypto.subtle.importKey('raw', pub, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, verifyKey, sig, data);
  if (!ok) return "VAPID_PRIVATE_KEY and VAPID_PUBLIC_KEY don't match (they're not a pair)";
  if (subject && !/^(mailto:[^\s@]+@[^\s@]+|https:\/\/\S+)$/.test(subject)) return 'VAPID_SUBJECT must look like mailto:you@example.com (Apple rejects anything else)';
  return 'ok';
}

/** Make a new VAPID key pair (base64url). */
export async function generateVapidKeys() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  return { publicKey: b64u.enc(pub), privateKey: jwk.d };
}
