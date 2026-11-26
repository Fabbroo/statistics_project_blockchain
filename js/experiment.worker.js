// ============================================================================
//  experiment.worker.js — batch experiments for data collection (step 6).
//  Everything uses REAL SHA-256 proof of work: no random-number shortcut for
//  "finding a block", a block is found only when a hash has d leading zero bits.
//
//  In:  {type:'times', runId, difficulties:[...], samples, throttle, impl:'ours'|'native'}
//       {type:'race',  runId, qs:[...], zs:[...], trials, difficulty, lead, giveUp, maxBlocks}
//       {type:'stop'}
//  Out: {type:'row', runId, row, done, total}   {type:'end', runId, cancelled}
// ============================================================================
import { createNonceHasher, leadingZeroBits, toHex } from './sha256.js';

let token = 0;
const enc = new TextEncoder();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rnd = () => { const b = new Uint8Array(8); crypto.getRandomValues(b); return toHex(b); };

// ---------------------------------------------------------------- 1) waiting time to mine one block
async function mineOnce(d, throttle, impl, my) {
  const prefix = `exp|${rnd()}|`;
  const hn = createNonceHasher(prefix);
  const t0 = performance.now();
  const chunk = throttle > 0 ? Math.max(200, Math.round(throttle / 20)) : 20000;
  let nonce = 0;
  for (;;) {
    const c0 = performance.now();
    for (let i = 0; i < chunk; i++, nonce++) {
      const h = impl === 'native'
        ? new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(prefix + nonce)))
        : hn(nonce);
      if (leadingZeroBits(h) >= d) return { attempts: nonce + 1, ms: performance.now() - t0 };
    }
    const wanted = throttle > 0 ? (chunk / throttle) * 1000 : 0;
    await sleep(Math.max(0, wanted - (performance.now() - c0)));
    if (my !== token) return null;
  }
}

async function runTimes(m, my) {
  const total = m.difficulties.length * m.samples;
  let done = 0;
  for (const d of m.difficulties) {
    for (let s = 1; s <= m.samples; s++) {
      const r = await mineOnce(d, m.throttle, m.impl, my);
      if (!r) return postMessage({ type: 'end', runId: m.runId, cancelled: true });
      done++;
      postMessage({ type: 'row', runId: m.runId, done, total, row: {
        run_id: m.runId, sample: s, difficulty_bits: d, success_prob_per_hash: 2 ** -d,
        attempts: r.attempts, time_ms: +r.ms.toFixed(3), hash_impl: m.impl,
        speed_limit_hps: m.throttle || 'unlimited', timestamp: new Date().toISOString(),
      } });
    }
  }
  postMessage({ type: 'end', runId: m.runId });
}

// ---------------------------------------------------------------- 2) double-spend race with real PoW
/**
 * Two miners share one stream of hashes: each hash is computed by the attacker with
 * probability q, by the honest network otherwise (= hash-power shares q and 1-q).
 * Phase 1: the honest chain gets z confirmations; the attacker mines a private fork.
 * Phase 2: the race goes on until the attacker's chain is `lead` blocks ahead of the
 * honest one or level with it (success), or falls `giveUp` blocks behind / `maxBlocks`
 * further blocks are found (failure).
 */
function raceTrial(q, z, d, lead, giveUp, maxBlocks) {
  const miner = (who) => ({ who, blocks: 0, nonce: 0, hn: createNonceHasher(`race|${who}|${rnd()}|`) });
  const H = miner('honest'), A = miner('attacker');
  let hashes = 0, hashesH = 0, hashesA = 0, hashesToZ = null, mAtZ = null, after = 0;
  const step = () => {                         // one hash; returns the miner that found a block, or null
    const m = Math.random() < q ? A : H;
    hashes++; if (m === A) hashesA++; else hashesH++;
    if (leadingZeroBits(m.hn(m.nonce++)) >= d) {
      m.blocks++; m.nonce = 0; m.hn = createNonceHasher(`race|${m.who}|${rnd()}|`);
      return m;
    }
    return null;
  };
  if (z === 0) { hashesToZ = 0; mAtZ = 0; }
  while (hashesToZ === null) {                 // phase 1
    if (step() === H && H.blocks >= z) { hashesToZ = hashes; mAtZ = A.blocks; }
  }
  let reason = null;
  for (;;) {                                   // phase 2
    const diff = A.blocks - H.blocks;
    if (diff >= lead) { reason = 'caught_up'; break; }
    if (-diff >= giveUp) { reason = 'gave_up_behind'; break; }
    if (after >= maxBlocks) { reason = 'horizon'; break; }
    if (step()) after++;
  }
  return { mAtZ, hashesToZ, success: reason === 'caught_up' ? 1 : 0, reason, after,
           finalDiff: A.blocks - H.blocks, honest: H.blocks, attacker: A.blocks, hashes, hashesH, hashesA };
}

async function runRace(m, my) {
  const total = m.qs.length * m.zs.length * m.trials;
  let done = 0, last = performance.now();
  for (const q of m.qs) for (const z of m.zs) for (let t = 1; t <= m.trials; t++) {
    const t0 = performance.now();
    const r = raceTrial(q, z, m.difficulty, m.lead, m.giveUp, m.maxBlocks);
    done++;
    postMessage({ type: 'row', runId: m.runId, done, total, row: {
      run_id: m.runId, trial: t, attacker_share_q: q, confirmations_z: z, difficulty_bits: m.difficulty,
      win_rule: m.lead === 0 ? 'catch_up_tie' : 'strictly_longer', give_up_deficit: m.giveUp, max_blocks_after_z: m.maxBlocks,
      attacker_blocks_at_z: r.mAtZ, hashes_until_z: r.hashesToZ, success: r.success, end_reason: r.reason,
      blocks_after_z: r.after, honest_blocks_total: r.honest, attacker_blocks_total: r.attacker, final_lead: r.finalDiff,
      total_hashes: r.hashes, honest_hashes: r.hashesH, attacker_hashes: r.hashesA, time_ms: +(performance.now() - t0).toFixed(2),
    } });
    if (performance.now() - last > 50) { await sleep(0); last = performance.now(); if (my !== token) return postMessage({ type: 'end', runId: m.runId, cancelled: true }); }
  }
  postMessage({ type: 'end', runId: m.runId });
}

onmessage = ({ data: m }) => {
  if (m.type === 'stop') { token++; return; }
  const my = ++token;
  if (m.type === 'times') runTimes(m, my);
  if (m.type === 'race') runRace(m, my);
};
