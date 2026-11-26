// ============================================================================
//  miner.worker.js — Proof of Work in a background thread (keeps the page responsive).
//  It tries nonce = 0, 1, 2, ... until SHA-256(header + nonce) starts with
//  `difficulty` zero bits. Uses OUR sha256.js implementation.
//
//  In:  {type:'mine', jobId, prefix, difficulty, throttle}   (throttle = max hashes/s, 0 = no limit)
//       {type:'stop'}
//  Out: {type:'progress', jobId, nonce, hash, hps}            (≈ 8 times per second)
//       {type:'found', jobId, nonce, hash, attempts, ms}
// ============================================================================
import { createNonceHasher, leadingZeroBits, toHex } from './sha256.js';

let token = 0;                       // incremented to cancel the running search
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function mine({ jobId, prefix, difficulty, throttle }, myToken) {
  const hashNonce = createNonceHasher(prefix);
  const t0 = performance.now();
  const chunk = throttle > 0 ? Math.max(200, Math.round(throttle / 20)) : 20000;
  let nonce = 0, lastReport = t0, lastNonce = 0;
  for (;;) {
    const c0 = performance.now();
    for (let i = 0; i < chunk; i++, nonce++) {
      const h = hashNonce(nonce);
      if (leadingZeroBits(h) >= difficulty) {
        postMessage({ type: 'found', jobId, nonce, hash: toHex(h), attempts: nonce + 1, ms: performance.now() - t0 });
        return;
      }
    }
    const now = performance.now();
    if (now - lastReport > 120) {
      postMessage({ type: 'progress', jobId, nonce, hash: toHex(hashNonce(nonce)), hps: ((nonce - lastNonce) * 1000) / (now - lastReport) });
      lastReport = now; lastNonce = nonce;
    }
    // throttle: wait so that we do at most `throttle` hashes per second
    const wanted = throttle > 0 ? (chunk / throttle) * 1000 : 0;
    await sleep(Math.max(0, wanted - (performance.now() - c0)));
    if (myToken !== token) return;   // cancelled
  }
}

onmessage = ({ data: m }) => {
  if (m.type === 'stop') token++;
  if (m.type === 'mine') mine(m, ++token);
};
