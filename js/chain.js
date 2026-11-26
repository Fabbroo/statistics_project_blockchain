// ============================================================================
//  chain.js — transactions, blocks, Merkle root, proof-of-work, validation.
//  Account model: every address has a balance and a nonce (replay protection).
// ============================================================================
import { sha256Hex, leadingZeroBitsHex } from './sha256.js';
import { sign, verify, addressFromPub } from './crypto.js';

export const BLOCK_REWARD = 50;
export const MIN_DIFFICULTY = 4;          // bits — anything below is rejected
export const MAX_TX_PER_BLOCK = 20;
export const ZERO_HASH = '0'.repeat(64);

// ---------------------------------------------------------------- transactions
export const txPayload = (t) => JSON.stringify([t.from, t.to, t.amount, t.fee, t.nonce, t.ts]);
export const txId = (t) => sha256Hex(txPayload(t) + '|' + (t.sig ?? ''));

export async function createTx(wallet, to, amount, fee, nonce) {
  const t = { from: wallet.address, to, amount, fee, nonce, ts: Date.now(), pub: wallet.pubHex };
  t.sig = await sign(wallet.privateKey, txPayload(t));
  t.id = txId(t);
  return t;
}

export function coinbaseTx(miner, height, fees) {
  const t = { from: null, to: miner, amount: BLOCK_REWARD + fees, fee: 0, nonce: height, ts: 0, pub: null, sig: null };
  t.id = txId(t);
  return t;
}

// ---------------------------------------------------------------- merkle tree
export function merkleRoot(ids) {
  if (ids.length === 0) return sha256Hex('');
  let level = ids.slice();
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) next.push(sha256Hex(level[i] + (level[i + 1] ?? level[i])));
    level = next;
  }
  return level[0];
}

// ---------------------------------------------------------------- blocks
/** Everything in the header except the nonce. hash = SHA256(prefix + nonce). */
export const headerPrefix = (b) =>
  JSON.stringify([b.index, b.prevHash, b.timestamp, b.difficulty, b.merkleRoot, b.miner]) + '|';
export const blockHash = (b) => sha256Hex(headerPrefix(b) + b.nonce);
export const blockWork = (b) => 2 ** b.difficulty;     // expected #hashes to produce it
export const chainWork = (chain) => chain.reduce((s, b) => s + (b.index === 0 ? 0 : blockWork(b)), 0);

export function genesisBlock() {
  const b = { index: 0, prevHash: ZERO_HASH, timestamp: 1700000000000, difficulty: 0,
              merkleRoot: merkleRoot([]), miner: 'genesis', nonce: 0, txs: [] };
  b.hash = blockHash(b);
  return b;
}

export function blockTemplate(prev, miner, txs, difficulty) {
  const fees = txs.reduce((s, t) => s + t.fee, 0);
  const all = [coinbaseTx(miner, prev.index + 1, fees), ...txs];
  return {
    index: prev.index + 1, prevHash: prev.hash, timestamp: Date.now(), difficulty,
    merkleRoot: merkleRoot(all.map((t) => t.id)), miner, nonce: 0, txs: all,
  };
}

// ---------------------------------------------------------------- state
export const cloneState = (s) => new Map([...s].map(([k, v]) => [k, { ...v }]));
const acct = (s, a) => { if (!s.has(a)) s.set(a, { balance: 0, nonce: 0 }); return s.get(a); };

const verifiedSigs = new Set();   // cache: tx id -> already checked
async function checkSignature(t) {
  if (verifiedSigs.has(t.id)) return true;
  if (!t.pub || addressFromPub(t.pub) !== t.from) return false;
  const ok = await verify(t.pub, txPayload(t), t.sig);
  if (ok) verifiedSigs.add(t.id);
  return ok;
}

/** Validate a normal tx against a state; on success, apply it to the state. */
export async function applyTx(state, t) {
  if (!Number.isInteger(t.amount) || t.amount <= 0) return 'amount must be a positive integer';
  if (!Number.isInteger(t.fee) || t.fee < 0) return 'invalid fee';
  if (txId(t) !== t.id) return 'tx id does not match its content';
  if (!(await checkSignature(t))) return 'invalid ECDSA signature';
  const a = acct(state, t.from);
  if (t.nonce !== a.nonce) return `bad nonce (expected ${a.nonce}, got ${t.nonce})`;
  if (a.balance < t.amount + t.fee) return `insufficient funds (${a.balance} < ${t.amount + t.fee})`;
  a.balance -= t.amount + t.fee; a.nonce += 1;
  acct(state, t.to).balance += t.amount;
  return null;
}

/**
 * Validate block `b` on top of `prev` given the state after `prev`.
 * Returns { error: string|null, state } (state = new state if valid).
 */
export async function validateBlock(b, prev, prevState) {
  const err = (e) => ({ error: `block #${b.index}: ${e}`, state: prevState });
  if (b.index !== prev.index + 1) return err('wrong index');
  if (b.prevHash !== prev.hash) return err('prevHash does not match previous block hash (broken link)');
  if (blockHash(b) !== b.hash) return err('stored hash ≠ SHA-256(header) — block was modified');
  if (!(b.difficulty >= MIN_DIFFICULTY)) return err(`difficulty below minimum (${MIN_DIFFICULTY} bits)`);
  if (leadingZeroBitsHex(b.hash) < b.difficulty) return err('proof-of-work not satisfied');
  if (b.timestamp > Date.now() + 120000) return err('timestamp too far in the future');
  if (!Array.isArray(b.txs) || b.txs.length === 0) return err('missing coinbase');
  if (b.txs.length > MAX_TX_PER_BLOCK + 1) return err('too many transactions');
  if (merkleRoot(b.txs.map((t) => t.id)) !== b.merkleRoot) return err('merkle root mismatch — a transaction was modified');
  const state = cloneState(prevState);
  const [cb, ...rest] = b.txs;
  const fees = rest.reduce((s, t) => s + (t.fee | 0), 0);
  if (cb.from !== null || cb.to !== b.miner || cb.amount !== BLOCK_REWARD + fees || txId(cb) !== cb.id)
    return err('invalid coinbase');
  acct(state, cb.to).balance += cb.amount;
  for (const t of rest) {
    const e = await applyTx(state, t);
    if (e) return err(`tx ${t.id.slice(0, 8)}…: ${e}`);
  }
  return { error: null, state };
}

/** Validate a whole chain from genesis. Returns {ok, errorAt, error, state, states}. */
export async function validateChain(chain) {
  if (!chain.length || chain[0].hash !== genesisBlock().hash) return { ok: false, errorAt: 0, error: 'wrong genesis' };
  let state = new Map();
  const states = [state];
  for (let i = 1; i < chain.length; i++) {
    const r = await validateBlock(chain[i], chain[i - 1], state);
    if (r.error) return { ok: false, errorAt: i, error: r.error, state, states };
    state = r.state; states.push(state);
  }
  return { ok: true, errorAt: -1, error: null, state, states };
}
