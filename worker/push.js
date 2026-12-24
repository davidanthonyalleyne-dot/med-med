// Sends to phones: Apple push for the native app, encrypted Web Push (RFC 8291, 8292) for the web app.
const te = new TextEncoder();
export const b64u = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const unb64 = (s) => Uint8Array.from(atob(String(s).replace(/-/g, "+").replace(/_/g, "/").replace(/[\s=]/g, "")), (c) => c.charCodeAt(0));
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
const EC = { name: "ECDSA", namedCurve: "P-256" }, SIG = { name: "ECDSA", hash: "SHA-256" };

async function jwt(key, head, claims) {
  const t = b64u(te.encode(JSON.stringify(head))) + "." + b64u(te.encode(JSON.stringify(claims)));
  return t + "." + b64u(await crypto.subtle.sign(SIG, key, te.encode(t)));
}

export async function apnsKey(pem) {
  return crypto.subtle.importKey("pkcs8", unb64(String(pem).replace(/\\n/g, "").replace(/-----[^-]+-----/g, "")), EC, false, ["sign"]);
}
export const apnsJwt = (key, kid, team) => jwt(key, { alg: "ES256", kid }, { iss: team, iat: Math.floor(Date.now() / 1000) });

/** The payload as an Apple notification. Dose alerts get the Given button (category DOSE). */
export function apnsPayload(p) {
  const aps = { alert: { title: p.title, body: p.body }, sound: "default", "thread-id": "medmed" }, out = { aps, tag: p.tag };
  if (p.date && p.slot) { aps.category = "DOSE"; out.date = p.date; out.slot = p.slot; }
  return out;
}

/** The Web Push key: 32 raw bytes, or a DER file with them inside. Throws unless it's the pair of the app's public key. */
export async function vapidKey(priv, pub) {
  let d = unb64(priv);
  if (d.length !== 32) {
    const at = d.findIndex((_, i) => d[i] === 2 && d[i + 1] === 1 && d[i + 2] === 1 && d[i + 3] === 4 && d[i + 4] === 32);
    if (at < 0) throw new Error("vapid key format");
    d = d.slice(at + 5, at + 37);
  }
  const P = unb64(pub), jwk = { kty: "EC", crv: "P-256", x: b64u(P.slice(1, 33)), y: b64u(P.slice(33)) };
  const key = await crypto.subtle.importKey("jwk", { ...jwk, d: b64u(d) }, EC, false, ["sign"]);
  const probe = te.encode("pair"), check = await crypto.subtle.importKey("jwk", jwk, EC, false, ["verify"]);
  if (!await crypto.subtle.verify(SIG, check, await crypto.subtle.sign(SIG, key, probe), probe)) throw new Error("vapid keys don't match");
  return key;
}

async function hkdf(salt, ikm, info, n) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, n * 8));
}
export async function encrypt(text, p256dh, auth) {
  const ua = unb64(p256dh), salt = crypto.getRandomValues(new Uint8Array(16)), curve = { name: "ECDH", namedCurve: "P-256" };
  const mine = await crypto.subtle.generateKey(curve, true, ["deriveBits"]);
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", mine.publicKey));
  const theirs = await crypto.subtle.importKey("raw", ua, curve, false, []);
  const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: theirs }, mine.privateKey, 256));
  const ikm = await hkdf(unb64(auth), secret, cat(te.encode("WebPush: info\0"), ua, pub), 32);
  const cek = await hkdf(salt, ikm, te.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, te.encode("Content-Encoding: nonce\0"), 12);
  const k = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, k, cat(te.encode(text), new Uint8Array([2]))));
  return cat(salt, new Uint8Array([0, 0, 16, 0, pub.length]), pub, ct);   // record size 4096
}
export async function webPush(sub, text, key, pub, subject) {
  const t = await jwt(key, { typ: "JWT", alg: "ES256" }, { aud: new URL(sub.endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject });
  return fetch(sub.endpoint, { method: "POST", body: await encrypt(text, sub.keys.p256dh, sub.keys.auth), signal: AbortSignal.timeout(15000),
    headers: { TTL: "10800", "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", Authorization: `vapid t=${t}, k=${pub}` } });
}
