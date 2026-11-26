// ============================================================================
//  node.js — one blockchain node per browser tab.
//
//  Network: BroadcastChannel delivers every message to all the other tabs of
//  the same site, like a gossip network where everybody is connected.
//  Each node keeps its OWN copy of the chain, a mempool of pending
//  transactions, a wallet (ECDSA key pair) and a mining worker.
//  Fork rule: follow the valid chain with the most work (≈ the longest).
// ============================================================================
import {
  genesisBlock, blockTemplate, headerPrefix, blockHash, merkleRoot, coinbaseTx, txId,
  validateBlock, validateChain, chainWork, applyTx, cloneState, createTx, MAX_TX_PER_BLOCK,
} from './chain.js';
import { createWallet, restoreWallet, nativeSha256Hex } from './crypto.js';

const CHANNEL = 'ledger-lab-v2';
export const NAMES = ['Alice', 'Bob', 'Carol', 'Dave', 'Erin', 'Frank', 'Grace', 'Heidi', 'Ivan', 'Judy', 'Oscar', 'Peggy'];
const PEER_TIMEOUT = 10 * 60 * 1000;       // forget a silent node after 10 minutes
export const PEER_QUIET = 15 * 1000;        // after 15 s of silence we show it as "in background"
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Node extends EventTarget {
  constructor() {
    super();
    this.id = crypto.randomUUID().slice(0, 8);
    this.born = performance.timeOrigin;     // when this tab was opened: the younger tab gives way on conflicts
    this.chain = [genesisBlock()];
    this.states = [new Map()];            // states[i] = balances after block i
    this.mempool = new Map();
    this.peers = new Map();               // id -> {name, address, height, mining, seen}
    this.difficulty = 18;                 // bits
    this.throttle = 100000;               // hashes per second (0 = unlimited)
    this.mining = false;
    this.autoMine = false;                // false = stop after one block
    this.job = null;
    this.jobId = 0;
    this.nativeChecks = { ok: 0, bad: 0 };
    // data recorded while the simulator is used (exported in step 6)
    this.data = { searches: [], blocks: [], txs: new Map(), edits: [], attacks: [], measures: [] };
    this.attack = null;                   // running attack (step 4), see startAttack()
    this.busy = Promise.resolve();        // serialises changes to the chain
  }

  async init() {
    // the wallet lives in sessionStorage: one wallet per tab, kept on reload
    const saved = JSON.parse(sessionStorage.getItem('ledger-wallet') || 'null');
    this.wallet = saved ? await restoreWallet(saved) : await createWallet();
    if (!saved) sessionStorage.setItem('ledger-wallet', JSON.stringify({ jwk: this.wallet.jwk, pubHex: this.wallet.pubHex }));

    this.worker = new Worker(new URL('./miner.worker.js', import.meta.url), { type: 'module' });
    this.worker.onmessage = (e) => this.onWorker(e.data);

    this.bc = new BroadcastChannel(CHANNEL);
    this.bc.onmessage = (e) => this.onNet(e.data);
    // ask who is already online, then take the first free name (Alice, Bob, Carol, ...)
    this.send({ type: 'who' });
    await sleep(500);
    this.name = sessionStorage.getItem('ledger-name');
    if (!this.name || this.nameTaken(this.name)) this.name = this.freeName();
    sessionStorage.setItem('ledger-name', this.name);
    this.ready = true;
    this.send({ type: 'hello', reply: true, ...this.info() });
    this.send({ type: 'getChain' });
    setInterval(() => { this.send({ type: 'hello', ...this.info() }); this.prunePeers(); }, 2000);
    addEventListener('pagehide', () => this.send({ type: 'bye' }));
    this.log(`You joined the network as ${this.name}. Asking the other nodes for their copy of the blockchain…`);
    this.emit('change');
  }

  // ---------------------------------------------------------------- data recording (step 6)
  networkHps() {
    let h = this.mining ? this.lastHps ?? 0 : 0;
    for (const p of this.peers.values()) if (p.mining) h += p.hps ?? 0;
    return Math.round(h);
  }
  nodesMining() { return [...this.peers.values()].filter((p) => p.mining).length + (this.mining ? 1 : 0); }
  /** A mining search ended (found, lost to another node, stopped...). */
  closeJob(outcome, attempts, ms) {
    const j = this.job;
    if (!j || j.closed) return;
    j.closed = true;
    this.data.searches.push({
      search_id: j.id, step: j.attack ? '4_attack' : '2_mining', outcome, block_index: j.tpl.index, difficulty_bits: j.tpl.difficulty,
      attempts: attempts ?? j.lastNonce ?? 0, attempts_exact: outcome === 'found' ? 1 : 0, time_ms: Math.round(ms ?? performance.now() - j.t0),
      speed_limit_hps: this.throttle || 'unlimited', measured_hps: Math.round(this.lastHps ?? 0),
      nodes_online: this.peers.size + 1, nodes_mining: this.nodesMining(), network_hps_total: this.networkHps(),
      started_iso: new Date(Date.now() - (performance.now() - j.t0)).toISOString(),
    });
    this.emit('data');
  }
  /** A block was added to our chain. */
  recordBlock(b, mine, attempts, ms) {
    const now = Date.now(), prev = this.data.blocks.at(-1);
    this.data.blocks.push({
      block_index: b.index, block_hash: b.hash, miner: this.nameOf(b.miner), mined_by_me: mine ? 1 : 0, difficulty_bits: b.difficulty,
      nonce: b.nonce, attempts: b.nonce + 1, my_search_ms: mine ? Math.round(ms) : '', tx_count: b.txs.length - 1,
      arrival_iso: new Date(now).toISOString(), arrival_ms: now,
      interval_since_prev_block_ms: prev && prev.block_index === b.index - 1 ? now - prev.arrival_ms : '',
      nodes_online: this.peers.size + 1, nodes_mining: this.nodesMining(), network_hps_total: this.networkHps(),
    });
    for (const t of b.txs.slice(1)) {
      const r = this.data.txs.get(t.id);
      if (r && r.included_in_block === '') { r.included_in_block = b.index; r.included_ms = now; r.confirmation_delay_ms = now - r.first_seen_ms; }
    }
    this.emit('data');
  }
  recordTx(t, mine) {
    if (this.data.txs.has(t.id)) return;
    const now = Date.now();
    this.data.txs.set(t.id, { tx_id: t.id, from: this.nameOf(t.from), to: this.nameOf(t.to), amount: t.amount, fee: t.fee, tx_nonce: t.nonce,
      created_by_me: mine ? 1 : 0, first_seen_iso: new Date(now).toISOString(), first_seen_ms: now,
      included_in_block: '', included_ms: '', confirmation_delay_ms: '' });
    this.emit('data');
  }
  recordEdit(row) { this.data.edits.push({ time_iso: new Date().toISOString(), ...row }); this.emit('data'); }
  recordMeasure(row) { this.data.measures.push({ time_iso: new Date().toISOString(), ...row }); this.emit('data'); }

  nameTaken(n) { return [...this.peers.values()].some((p) => p.name === n); }
  freeName() {
    const free = NAMES.find((n) => !this.nameTaken(n));
    return free ?? 'Node-' + this.id.slice(0, 4);
  }

  // ---------------------------------------------------------------- helpers
  get tip() { return this.chain[this.chain.length - 1]; }
  get state() { return this.states[this.states.length - 1]; }
  balanceOf(addr) { return this.state.get(addr)?.balance ?? 0; }
  nameOf(addr) {
    if (addr === this.wallet?.address) return this.name;
    for (const p of this.peers.values()) if (p.address === addr) return p.name;
    return addr ? addr.slice(0, 8) + '…' : '—';
  }
  info() {
    const c = this.attack ? this.honestChain : this.chain;        // during an attack we show the public chain
    return { name: this.name, address: this.wallet.address, height: c.at(-1).index, work: chainWork(c), mining: this.mining,
             hps: this.mining ? Math.round(this.lastHps ?? 0) : 0, born: this.born };
  }
  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
  log(msg, kind = 'info') { this.emit('log', { msg, kind, t: new Date() }); }
  send(msg) {
    this.bc?.postMessage({ ...msg, from: this.id });
    if (msg.type === 'tx' || msg.type === 'block') this.emit('net', { dir: 'out', type: msg.type, msg });
  }
  serial(fn) { this.busy = this.busy.then(fn).catch((e) => this.log(e.message, 'error')); return this.busy; }
  // Browsers slow down timers in background tabs (Chrome: at most once per second, and only once per
  // MINUTE after a tab has been hidden for 5 minutes). So a silent peer is usually just a background tab:
  // we keep it, and remove it only when it says goodbye (tab closed) or after 10 minutes of silence.
  prunePeers() {
    for (const [id, p] of this.peers) if (Date.now() - p.seen > PEER_TIMEOUT) { this.peers.delete(id); this.log(`${p.name} has been silent for 10 minutes: removed from the list.`); }
    this.emit('peers');
  }
  requestChain(to) {                     // rate-limited: a whole chain is expensive to check
    if (Date.now() - (this.lastChainReq ?? 0) < 1500) return;
    this.lastChainReq = Date.now();
    this.send({ type: 'getChain', to });
  }

  // ---------------------------------------------------------------- network
  onNet(m) {
    const known = this.peers.get(m.from);
    if (known) known.seen = Date.now();                  // any message is a sign of life
    if (m.type === 'tx' || m.type === 'block') this.emit('net', { dir: 'in', from: m.from, type: m.type, msg: m });
    switch (m.type) {
      case 'who': if (this.ready) this.send({ type: 'hello', ...this.info() }); break;
      case 'hello': {
        if (!this.ready) {                                   // still choosing our name: just remember who is there
          this.peers.set(m.from, { name: m.name, address: m.address, height: m.height, mining: m.mining, seen: Date.now() });
          break;
        }
        // a copied tab (e.g. "Duplicate tab") carries the same wallet: the younger tab makes a new identity
        if (m.address === this.wallet.address && m.born < this.born) {
          sessionStorage.removeItem('ledger-wallet'); sessionStorage.removeItem('ledger-name');
          location.reload(); return;
        }
        if (m.name === this.name && m.born < this.born) {    // same name: the younger tab picks another one
          this.peers.set(m.from, { name: m.name, address: m.address, seen: Date.now() });
          const old = this.name;
          this.name = this.freeName(); sessionStorage.setItem('ledger-name', this.name);
          this.log(`${old} was already taken: you are now ${this.name}.`);
          this.send({ type: 'hello', ...this.info() }); this.emit('change');
        }
        const isNew = !this.peers.has(m.from) || !this.peersAnnounced?.has(m.from);
        (this.peersAnnounced ??= new Set()).add(m.from);
        this.peers.set(m.from, { name: m.name, address: m.address, height: m.height, mining: m.mining, hps: m.hps, seen: Date.now() });
        if (this.attack) { this.attackSeesHeight(m.height); this.emit('peers'); break; }
        if (isNew) this.log(`${m.name} is connected.`);
        if (m.reply) this.send({ type: 'hello', ...this.info() });
        if (m.work > chainWork(this.chain)) this.requestChain(m.from);
        this.emit('peers');
        break;
      }
      case 'bye': if (this.peers.has(m.from)) this.log(`${this.peers.get(m.from).name} left the network.`); this.peers.delete(m.from); this.emit('peers'); break;
      case 'tx': this.serial(() => this.receiveTx(m.tx, false, m.from)); break;
      case 'block': this.serial(() => this.receiveBlock(m.block, m.from)); break;
      case 'getChain': if (!m.to || m.to === this.id) this.send({ type: 'chain', to: m.from, chain: this.attack ? this.honestChain : this.chain }); break;
      case 'chain': if (m.to === this.id) this.serial(() => this.receiveChain(m.chain, m.from)); break;
      case 'difficulty':
        this.difficulty = m.value;
        this.log(`${this.peerName(m.from)} changed the network difficulty to ${m.value} zero bits.`);
        this.emit('change'); this.restartMining();
        break;
    }
  }
  peerName(id) { return this.peers.get(id)?.name ?? 'a peer'; }

  async receiveTx(tx, local, fromId) {
    if (this.mempool.has(tx.id)) return;
    const acc = this.state.get(tx.from) ?? { balance: 0, nonce: 0 };
    if (tx.nonce < acc.nonce) return;                     // already in the chain
    this.mempool.set(tx.id, tx);
    this.recordTx(tx, local);
    if (local) this.send({ type: 'tx', tx });
    this.log(local
      ? `You signed and broadcast a transaction: ${tx.amount} coins to ${this.nameOf(tx.to)}. It waits in the mempool until a miner puts it in a block.`
      : `New transaction from ${this.peerName(fromId)}: ${this.nameOf(tx.from)} → ${this.nameOf(tx.to)}, ${tx.amount} coins (signature checked when it enters a block).`, local ? 'me' : 'info');
    this.emit('change');
  }

  async receiveBlock(b, fromId) {
    if (this.attack) return this.attackReceiveBlock(b);
    if (this.rewriting) return;                         // busy rewriting our private copy: ignore the network
    if (this.chain.some((x) => x.hash === b.hash)) return;
    if (b.prevHash !== this.tip.hash) {                   // we are missing something → ask for the whole chain
      if (b.index > this.tip.index) this.requestChain(fromId);
      return;
    }
    // independent check of the PoW hash with the browser's native SHA-256
    const native = await nativeSha256Hex(headerPrefix(b) + b.nonce);
    if (native === b.hash) this.nativeChecks.ok++; else this.nativeChecks.bad++;
    const r = await validateBlock(b, this.tip, this.state);
    if (r.error) { this.log(`Rejected a block from ${this.peerName(fromId)} — ${r.error}`, 'error'); return; }
    this.closeJob('lost_race');
    this.chain.push(b); this.states.push(r.state);
    this.recordBlock(b, false);
    this.cleanMempool();
    this.log(`${this.nameOf(b.miner)} mined block #${b.index} (${b.txs.length - 1} tx). You checked it and added it to your copy of the chain.`, 'ok');
    this.emit('change'); this.restartMining();
  }

  async receiveChain(chain, fromId) {
    if (this.attack) return this.attackReceiveChain(chain);
    if (this.rewriting) return;
    if (chainWork(chain) <= chainWork(this.chain)) return;
    const r = await validateChain(chain);
    if (!r.ok) { this.log(`Rejected the chain of ${this.peerName(fromId)}: ${r.error}`, 'error'); return; }
    let fork = 0;
    while (fork < chain.length && fork < this.chain.length && chain[fork].hash === this.chain[fork].hash) fork++;
    const dropped = this.chain.slice(fork);
    for (const b of dropped) for (const t of b.txs.slice(1)) this.mempool.set(t.id, t);   // their txs go back to the mempool
    this.closeJob('lost_race');
    this.chain = chain; this.states = r.states;
    for (const b of chain.slice(fork)) this.recordBlock(b, b.miner === this.wallet.address);
    this.cleanMempool();
    if (dropped.length) this.log(`Your chain was replaced by a longer valid one from ${this.peerName(fromId)}: ${dropped.length} block(s) of yours were discarded.`, 'warn');
    else this.log(`Downloaded the blockchain from ${this.peerName(fromId)} (${chain.length - 1} blocks), every block verified.`, 'ok');
    this.emit('change'); this.restartMining();
  }

  cleanMempool() {
    const inChain = new Set(this.chain.flatMap((b) => b.txs.map((t) => t.id)));
    for (const [id, t] of this.mempool) {
      const acc = this.state.get(t.from);
      if (inChain.has(id) || (acc && t.nonce < acc.nonce)) this.mempool.delete(id);
    }
  }

  // ---------------------------------------------------------------- wallet
  pendingNonce() {
    let n = this.state.get(this.wallet.address)?.nonce ?? 0;
    for (const t of this.mempool.values()) if (t.from === this.wallet.address && t.nonce >= n) n = t.nonce + 1;
    return n;
  }
  async pay(to, amount, fee) {
    const tx = await createTx(this.wallet, to, amount, fee, this.pendingNonce());
    await this.serial(() => this.receiveTx(tx, true));
    return tx;
  }

  // ---------------------------------------------------------------- mining
  setDifficulty(d) {
    this.closeJob('settings_changed');
    this.difficulty = d;
    this.send({ type: 'difficulty', value: d });
    this.log(`You set the network difficulty to ${d} zero bits.`);
    this.emit('change'); this.restartMining();
  }
  setThrottle(hps) { this.closeJob('settings_changed'); this.throttle = hps; this.restartMining(); }
  /** count = how many blocks to mine (Infinity = continuously). */
  startMining(count = 1) { this.mining = true; this.toMine = count; this.autoMine = count > 1; this.restartMining(); this.emit('change'); }
  stopMining() {
    if (this.attack) { this.endAttack('cancelled'); return; }
    this.closeJob('stopped');
    this.mining = false; this.job = null; this.worker.postMessage({ type: 'stop' }); this.emit('mining', null); this.emit('change');
  }

  async selectTxs() {
    const s = cloneState(this.state), picked = [];
    const txs = [...this.mempool.values()].sort((a, b) => a.nonce - b.nonce || b.fee - a.fee);
    for (const t of txs) {
      if (picked.length >= MAX_TX_PER_BLOCK) break;
      if (!(await applyTx(s, t))) picked.push(t);        // only valid txs (signature, balance, nonce)
    }
    return picked;
  }

  async restartMining() {
    if (!this.mining || this.rewriting) return;
    const txs = this.attack ? [] : await this.selectTxs();      // the attacker's private blocks carry no payments
    const tpl = blockTemplate(this.tip, this.wallet.address, txs, this.difficulty);
    this.closeJob('restarted');
    this.job = { id: ++this.jobId, tpl, t0: performance.now(), attack: !!this.attack };
    this.worker.postMessage({ type: 'mine', jobId: this.job.id, prefix: headerPrefix(tpl), difficulty: tpl.difficulty, throttle: this.throttle });
    this.emit('mining', { tpl, nonce: 0, hash: '', hps: 0 });
  }

  onWorker(m) {
    if (m.jobId === -1) { if (m.type === 'found') this.pendingFound?.(m); return; }   // used by rewriteFrom()
    if (this.rewriting || !this.job || m.jobId !== this.job.id) return;              // old job
    if (m.type === 'progress') { this.job.lastNonce = m.nonce; this.lastHps = m.hps; this.emit('mining', { tpl: this.job.tpl, ...m }); return; }
    if (m.type !== 'found') return;
    const b = { ...this.job.tpl, nonce: m.nonce, hash: m.hash };
    this.serial(async () => {
      if (b.prevHash !== this.tip.hash) return this.restartMining();
      const r = await validateBlock(b, this.tip, this.state);
      if (r.error) { this.log(`Your block is invalid: ${r.error}`, 'error'); return this.restartMining(); }
      this.closeJob('found', m.attempts, m.ms);
      this.chain.push(b); this.states.push(r.state);
      if (this.attack) return this.attackFoundBlock(b, m);
      this.recordBlock(b, true, m.attempts, m.ms);
      this.cleanMempool();
      this.send({ type: 'block', block: b });
      this.log(`⛏ You mined block #${b.index}! Nonce ${m.nonce.toLocaleString('en-US')} found after ${m.attempts.toLocaleString('en-US')} attempts (${(m.ms / 1000).toFixed(1)} s). Reward: ${b.txs[0].amount} coins. Block sent to all nodes.`, 'me');
      this.emit('found', { block: b, attempts: m.attempts, ms: m.ms });
      this.toMine -= 1;
      if (this.toMine <= 0) { this.mining = false; this.job = null; this.emit('change'); return; }
      this.emit('change'); this.restartMining();
    });
  }

  // ---------------------------------------------------------------- "try to cheat"
  /** Change the amount of a past transaction, then honestly recompute Merkle root and hash (but NOT the PoW). */
  tamperAmount(blockIdx, txIdx, amount) {
    const b = structuredClone(this.chain[blockIdx]);
    const t = b.txs[txIdx];
    this.log(`✎ You changed a past transaction in block #${blockIdx}: ${t.amount} → ${amount} coins (only in YOUR copy).`, 'warn');
    this.recordEdit({ action: 'edit_amount', block_index: blockIdx, old_amount: t.amount, new_amount: amount, blocks_redone: '', hashes: '', time_ms: '', chain_valid_after: 0 });
    t.amount = amount; t.id = txId(t);
    b.merkleRoot = merkleRoot(b.txs.map((x) => x.id));
    b.hash = blockHash(b);
    this.chain[blockIdx] = b;
    this.emit('change');
  }
  deleteTx(blockIdx, txIdx) {
    const b = structuredClone(this.chain[blockIdx]);
    b.txs.splice(txIdx, 1);
    const fees = b.txs.slice(1).reduce((s, t) => s + t.fee, 0);
    b.txs[0] = coinbaseTx(b.miner, b.index, fees);
    b.merkleRoot = merkleRoot(b.txs.map((x) => x.id));
    b.hash = blockHash(b);
    this.chain[blockIdx] = b;
    this.log(`✎ You deleted a transaction from block #${blockIdx} (only in YOUR copy).`, 'warn');
    this.recordEdit({ action: 'delete_tx', block_index: blockIdx, old_amount: '', new_amount: '', blocks_redone: '', hashes: '', time_ms: '', chain_valid_after: 0 });
    this.emit('change');
  }

  mineWithWorker(prefix, difficulty) {
    return new Promise((resolve) => {
      this.pendingFound = (m) => { this.pendingFound = null; resolve(m); };
      this.worker.postMessage({ type: 'mine', jobId: -1, prefix, difficulty, throttle: this.throttle });
    });
  }

  /** Redo the Proof of Work for every block from `from` to the end, fixing the links. */
  async rewriteFrom(from, onProgress) {
    const wasMining = this.mining;
    this.rewriting = true; this.mining = false;
    this.worker.postMessage({ type: 'stop' });
    let attempts = 0;
    const t0 = performance.now();
    try {
      for (let i = from; i < this.chain.length; i++) {
        const b = structuredClone(this.chain[i]);
        b.prevHash = this.chain[i - 1].hash;
        b.merkleRoot = merkleRoot(b.txs.map((t) => t.id));
        const m = await this.mineWithWorker(headerPrefix(b), b.difficulty);
        b.nonce = m.nonce; b.hash = blockHash(b); attempts += m.attempts;
        this.chain[i] = b;
        onProgress?.(i, attempts);
        this.emit('change');
      }
    } finally { this.rewriting = false; this.mining = wasMining; }
    const r = await validateChain(this.chain);
    const secs = ((performance.now() - t0) / 1000).toFixed(1);
    this.recordEdit({ action: 'redo_pow', block_index: from, old_amount: '', new_amount: '', blocks_redone: this.chain.length - from,
      hashes: attempts, time_ms: Math.round(performance.now() - t0), chain_valid_after: r.ok ? 1 : 0 });
    if (r.ok) {
      this.states = r.states;
      this.log(`⛏ You redid the Proof of Work for blocks #${from}–#${this.tip.index}: ${attempts.toLocaleString('en-US')} hashes in ${secs} s. Your chain is valid again, but it is NOT longer than the honest one, so the other nodes keep theirs.`, 'warn');
    } else this.log(`You redid the Proof of Work (${attempts.toLocaleString('en-US')} hashes) but the chain is still invalid: ${r.error}`, 'error');
    this.emit('change'); this.restartMining();
    return r;
  }

  /** Throw away local edits and download the chain again from the peers. */
  async restore() {
    const r = await validateChain(this.chain);
    if (!r.ok) { this.chain = this.chain.slice(0, r.errorAt); this.states = r.states.slice(0, r.errorAt); }
    else { this.chain = this.chain.slice(0, 1); this.states = [new Map()]; }
    this.recordEdit({ action: 'restore', block_index: '', old_amount: '', new_amount: '', blocks_redone: '', hashes: '', time_ms: '', chain_valid_after: 1 });
    this.log('↺ Restoring: you dropped your edited blocks and asked the network for the honest chain.');
    this.lastChainReq = 0;
    this.send({ type: 'getChain' });
    this.emit('change'); this.restartMining();
  }

  // ---------------------------------------------------------------- real attack (step 4)
  /**
   * Try to replace the last `depth` blocks (z confirmations) with a private chain.
   * The node mines secretly on top of block (tip − depth), with no payments in its blocks,
   * while the other tabs keep extending the public chain. It wins when its private chain
   * becomes LONGER than the public one (real fork rule: most work), and gives up when it
   * falls `giveUp` blocks behind. Resolves with the data row of the attempt.
   */
  startAttack(depth, giveUp) {
    if (this.attack) return Promise.reject(new Error('an attack is already running'));
    if (this.tip.index < depth) return Promise.reject(new Error(`the chain needs at least ${depth} blocks`));
    return new Promise((resolve) => {
      const fork = this.tip.index - depth;
      this.attack = {
        id: (this.data.attacks.length + 1), depth, giveUp, fork, startHeight: this.tip.index, honestHeight: this.tip.index,
        privateBlocks: 0, honestBlocks: 0, hashes: 0, t0: performance.now(), startIso: new Date().toISOString(),
        wasMining: this.mining, wasToMine: this.toMine, resolve,
      };
      this.honestChain = this.chain; this.honestStates = this.states;
      this.chain = this.chain.slice(0, fork + 1); this.states = this.states.slice(0, fork + 1);
      this.log(`⚔ Attack #${this.attack.id}: you secretly mine a new version of the last ${depth} block(s), starting after block #${fork}. You start ${depth} block(s) behind and must get ahead of the public chain (now #${this.attack.startHeight}); you give up if you fall ${giveUp} more block(s) behind.`, 'warn');
      this.mining = true; this.toMine = Infinity; this.autoMine = true;
      this.emit('attack'); this.emit('change'); this.restartMining();
    });
  }
  attackSeesHeight(h) {
    const a = this.attack; if (!a || !(h > a.honestHeight)) return;
    a.honestBlocks += h - a.honestHeight; a.honestHeight = h;
    this.emit('attack');
    if (a.honestHeight - this.tip.index >= a.depth + a.giveUp) this.endAttack('gave_up');   // K blocks worse than at the start
  }
  async attackReceiveBlock(b) {
    const c = this.honestChain;
    if (b.prevHash === c.at(-1).hash) {                         // keep our view of the public chain up to date
      const r = await validateBlock(b, c.at(-1), this.honestStates.at(-1));
      if (!r.error) { c.push(b); this.honestStates.push(r.state); }
    }
    this.attackSeesHeight(b.index);
  }
  async attackReceiveChain(chain) {
    if (chainWork(chain) > chainWork(this.honestChain)) {
      const r = await validateChain(chain);
      if (r.ok) { this.honestChain = chain; this.honestStates = r.states; }
    }
    this.attackSeesHeight(chain.at(-1).index);
  }
  attackFoundBlock(b, m) {
    const a = this.attack;
    a.privateBlocks++; a.hashes += m.attempts;
    this.log(`⚔ Private block #${b.index} found (your chain: #${b.index}, public chain: #${a.honestHeight}).`, 'warn');
    this.emit('attack'); this.emit('change');
    if (b.index > a.honestHeight) return this.endAttack('success');
    this.restartMining();
  }
  endAttack(outcome) {
    const a = this.attack; if (!a) return;
    if (this.job && !this.job.closed) a.hashes += this.job.lastNonce ?? 0;
    this.closeJob(outcome === 'success' ? 'found' : 'attack_ended');
    const myH = this.mining ? Math.round(this.lastHps ?? 0) : 0;
    let honestH = 0; for (const p of this.peers.values()) if (p.mining) honestH += p.hps ?? 0;
    const row = {
      attack_id: a.id, confirmations_z: a.depth, give_up_extra_k: a.giveUp, give_up_total_deficit: a.depth + a.giveUp, win_rule: 'strictly_longer', difficulty_bits: this.difficulty,
      my_speed_limit_hps: this.throttle || 'unlimited', attacker_hps: myH, honest_hps: Math.round(honestH),
      attacker_share_q: myH + honestH > 0 ? +(myH / (myH + honestH)).toFixed(4) : '', honest_nodes_mining: [...this.peers.values()].filter((p) => p.mining).length,
      public_height_at_start: a.startHeight, fork_after_block: a.fork, outcome, success: outcome === 'success' ? 1 : 0,
      private_blocks_mined: a.privateBlocks, public_blocks_during_attack: a.honestBlocks, final_private_height: this.tip.index,
      final_public_height: a.honestHeight, attacker_hashes: a.hashes, duration_ms: Math.round(performance.now() - a.t0), started_iso: a.startIso,
    };
    this.attack = null;
    const finish = () => { this.data.attacks.push(row); this.emit('data'); this.emit('attack'); a.resolve(row); };
    if (outcome === 'success') {
      // reveal the private chain: the other nodes see a longer valid chain and should switch to it
      for (const b of this.chain.slice(a.fork + 1)) this.recordBlock(b, true);
      const myTip = this.tip.hash;
      this.send({ type: 'block', block: this.tip });
      this.log(`⚔ Your private chain (#${this.tip.index}) is longer than the public one (#${a.honestHeight}): revealing it to the network…`, 'ok');
      // a public block may have been on its way: check after a moment that our chain is still the one everybody follows
      setTimeout(() => {
        if (this.chain.some((b) => b.hash === myTip)) {
          this.log(`⚔ SUCCESS: the network switched to your chain. The last ${a.depth} block(s) have been rewritten.`, 'ok');
        } else {
          row.outcome = 'overtaken_after_reveal'; row.success = 0;
          this.log('⚔ Too late: a longer public chain arrived just after you revealed yours. Attack failed.', 'warn');
        }
        finish();
      }, 2500);
    } else {
      this.chain = this.honestChain; this.states = this.honestStates;
      this.log(`⚔ Attack #${a.id} ${outcome === 'gave_up' ? `failed: ${a.depth + a.giveUp} blocks behind, you give up` : 'cancelled'}. Back to the public chain.`, 'warn');
      this.lastChainReq = 0; this.send({ type: 'getChain' });
    }
    this.honestChain = null; this.honestStates = null;
    this.mining = a.wasMining; this.toMine = a.wasToMine; this.autoMine = this.toMine > 1;
    if (!this.mining) { this.job = null; this.worker.postMessage({ type: 'stop' }); this.emit('mining', null); }
    this.emit('change'); this.restartMining();
    if (outcome !== 'success') finish();
  }
}
