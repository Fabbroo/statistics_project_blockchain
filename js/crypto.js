// ============================================================================
//  crypto.js — wrappers around the browser-native Web Crypto API.
//   * SHA-256 via crypto.subtle.digest  (reference for our own sha256.js)
//   * ECDSA P-256 key pairs, signatures and verification for transactions
// ============================================================================
import { toHex, fromHex, sha256Hex } from './sha256.js';

const enc = new TextEncoder();
const subtle = globalThis.crypto?.subtle;

export const nativeAvailable = !!subtle;

/** Native SHA-256 -> hex (async) */
export async function nativeSha256Hex(str) {
  const buf = await subtle.digest('SHA-256', enc.encode(str));
  return toHex(new Uint8Array(buf));
}

/** Hash with our implementation AND the native one; throw if they ever disagree. */
export async function checkedSha256(str) {
  const ours = sha256Hex(str);
  if (!subtle) return ours;
  const native = await nativeSha256Hex(str);
  if (native !== ours) throw new Error(`SHA-256 mismatch!\nours:   ${ours}\nnative: ${native}`);
  return ours;
}

const ECDSA = { name: 'ECDSA', namedCurve: 'P-256' };
const SIGN = { name: 'ECDSA', hash: 'SHA-256' };

/** Address = first 20 bytes (40 hex chars) of SHA-256(raw public key) */
export const addressFromPub = (pubHex) => sha256Hex(pubHex).slice(0, 40);

export async function createWallet() {
  const kp = await subtle.generateKey(ECDSA, true, ['sign', 'verify']);
  const pubRaw = new Uint8Array(await subtle.exportKey('raw', kp.publicKey));
  const pubHex = toHex(pubRaw);
  const jwk = await subtle.exportKey('jwk', kp.privateKey);
  return { privateKey: kp.privateKey, pubHex, address: addressFromPub(pubHex), jwk };
}

export async function restoreWallet(saved) {
  const privateKey = await subtle.importKey('jwk', saved.jwk, ECDSA, true, ['sign']);
  return { privateKey, pubHex: saved.pubHex, address: addressFromPub(saved.pubHex), jwk: saved.jwk };
}

export async function sign(privateKey, message) {
  const sig = await subtle.sign(SIGN, privateKey, enc.encode(message));
  return toHex(new Uint8Array(sig));
}

const keyCache = new Map();
export async function verify(pubHex, message, sigHex) {
  try {
    let key = keyCache.get(pubHex);
    if (!key) {
      key = await subtle.importKey('raw', fromHex(pubHex), ECDSA, false, ['verify']);
      keyCache.set(pubHex, key);
    }
    return await subtle.verify(SIGN, key, fromHex(sigHex), enc.encode(message));
  } catch { return false; }
}
