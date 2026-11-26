// ============================================================================
//  app.js — the user interface. All the blockchain logic lives in node.js / chain.js.
// ============================================================================
import { Node, NAMES, PEER_QUIET } from './node.js';

// A tab opened with "Open another node" must be a NEW node: browsers copy sessionStorage
// (where the wallet is kept) into tabs opened from this one, so we wipe it.
if (new URLSearchParams(location.search).has('fresh')) {
  sessionStorage.clear();
  history.replaceState(null, '', location.pathname);
}
import { blockHash, merkleRoot, txId, txPayload, headerPrefix } from './chain.js';
import { sha256Hex, sha256Bytes, leadingZeroBitsHex, leadingZeroBits, bitDiff, createNonceHasher, toyHash32, toHex, fromHex } from './sha256.js';
import { nativeSha256Hex, nativeAvailable, verify } from './crypto.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const nf = (x) => Math.round(x).toLocaleString('en-US');
const short = (h, n = 10) => (h ? h.slice(0, n) + '…' : '—');

/** Hash with its leading zero hex digits highlighted. */
function hashHtml(hash, n = 64) {
  if (!hash) return '—';
  const z = hash.match(/^0*/)[0].length;
  const shown = hash.slice(0, n);
  return `<span class="zeros">${shown.slice(0, z)}</span>${shown.slice(z)}${n < 64 ? '…' : ''}`;
}
/** Text pattern a hash must match for d zero bits, e.g. d = 18 → "0000[0-3]…". */
function targetText(d) {
  const full = Math.floor(d / 4), rest = d % 4;
  return '0'.repeat(full) + (rest ? `[0-${(15 >> rest).toString(16)}]` : '') + ' followed by anything';
}

// ---------------------------------------------------------------- tabs
let activeTab = 'network';
document.querySelectorAll('#tabs button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
function showTab(name) {
  activeTab = name;
  scrollTo({ top: 0, behavior: 'smooth' });
  if (name === 'chain') stripLen = 0;
  document.querySelectorAll('#tabs button').forEach((x) => x.classList.toggle('active', x.dataset.tab === name));
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.id === 'tab-' + name));
  renderAll();
}

const node = new Node();

// ---------------------------------------------------------------- step completion (✓ on the tab)
const done = new Set();
function markDone(step) {
  if (done.has(step)) return;
  done.add(step);
  const b = document.querySelector(`#tabs button[data-tab="${step}"]`);
  b.classList.add('done'); b.querySelector('.n').textContent = '✓';
}
document.addEventListener('click', (e) => { const g = e.target.closest('[data-goto]'); if (g) showTab(g.dataset.goto); });

// ---------------------------------------------------------------- header + feed
function renderHeader() {
  if (node.peers.size) markDone('network');
  $('confirmBtn').disabled = node.mining;
  $('hName').textContent = node.name;
  $('hBal').textContent = node.balanceOf(node.wallet.address) + ' coins';
  $('hHeight').textContent = node.tip.index;
  $('hPeers').textContent = node.peers.size;
  document.title = `${node.name} · Blockchain Simulator`;
}
node.addEventListener('log', ({ detail: d }) => {
  const div = document.createElement('div');
  div.className = d.kind;
  div.innerHTML = `<span class="t">${d.t.toLocaleTimeString()}</span>${esc(d.msg)}`;
  $('log').prepend(div);
  while ($('log').childElementCount > 200) $('log').lastChild.remove();
});

// ---------------------------------------------------------------- 1. network
const NS = 'http://www.w3.org/2000/svg';
const svg = document.createElementNS(NS, 'svg');
const gEdges = document.createElementNS(NS, 'g'), gNodes = document.createElementNS(NS, 'g'), gDots = document.createElementNS(NS, 'g');
svg.append(gEdges, gNodes, gDots);
$('netGraph').appendChild(svg);
let pos = new Map();

const NODE_COLORS = ['#1baf7a', '#6250d6', '#e87ba4', '#008300', '#c98500', '#e34948', '#0f8f9a', '#8a5a2b'];
const statusOf = (n) => (n.mining ? '⛏ mining' : !n.me && Date.now() - n.seen > PEER_QUIET ? '💤 background tab' : 'idle');
const colorOf = (name) => NODE_COLORS[Math.max(0, NAMES.indexOf(name)) % NODE_COLORS.length];

function renderNetwork() {
  const W = $('netGraph').clientWidth || 700, H = 360;
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  const list = [{ id: node.id, name: node.name, height: node.tip.index, mining: node.mining, me: true },
    ...[...node.peers.entries()].sort((a, b) => (a[1].name > b[1].name ? 1 : -1)).map(([id, p]) => ({ id, ...p }))];
  const cx = W / 2, cy = H / 2 - 10, rx = Math.min(W / 2 - 110, 260), ry = H / 2 - 85;
  pos = new Map();
  list.forEach((n, i) => {
    const a = (list.length === 2 ? Math.PI : -Math.PI / 2) + (2 * Math.PI * i) / list.length;
    pos.set(n.id, list.length === 1 ? { x: cx, y: cy } : { x: cx + rx * Math.cos(a), y: cy + ry * Math.sin(a) });
  });
  gEdges.innerHTML = ''; gNodes.innerHTML = '';
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
    const a = pos.get(list[i].id), b = pos.get(list[j].id);
    const l = document.createElementNS(NS, 'line');
    Object.entries({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, class: 'edge' }).forEach(([k, v]) => l.setAttribute(k, v));
    gEdges.appendChild(l);
  }
  for (const n of list) {
    const p = pos.get(n.id), g = document.createElementNS(NS, 'g'), col = colorOf(n.name);
    g.setAttribute('class', 'nd' + (n.me ? ' me' : '') + (n.mining ? ' mining' : ''));
    g.setAttribute('transform', `translate(${p.x},${p.y})`);
    g.innerHTML = `
      ${n.mining ? `<circle r="36" class="pulse" stroke="${col}"></circle>` : ''}
      ${n.me ? '<circle r="37" class="me-ring"></circle>' : ''}
      <circle r="30" class="disc" fill="${col}"></circle>
      <text y="9" class="initial">${esc((n.name || '?')[0])}</text>
      <text y="54" class="name">${esc(n.name || '…')}${n.me ? ' (you)' : ''}</text>
      <text y="71" class="meta">${n.height} block${n.height === 1 ? '' : 's'} · ${statusOf(n)}</text>`;
    gNodes.appendChild(g);
  }
  if (list.length === 1) {
    const t = document.createElementNS(NS, 'text');
    Object.entries({ x: cx, y: H - 18, 'text-anchor': 'middle', class: 'alone' }).forEach(([k, v]) => t.setAttribute(k, v));
    t.textContent = 'You are alone: press “Open another node” to build a network';
    gNodes.appendChild(t);
  }
  $('peerTbl').innerHTML = list.map((n) => {
    const addr = n.me ? node.wallet.address : n.address;
    return `<tr><td><i class="swatch" style="background:${colorOf(n.name)}"></i><b>${esc(n.name || '…')}</b>${n.me ? ' (you)' : ''}</td><td><code>${short(addr, 16)}</code></td><td>${n.height}</td>
      <td>${statusOf(n)}</td><td>${node.balanceOf(addr)} coins</td></tr>`;
  }).join('');
}

// animate a coloured dot travelling along an edge
function flyDot(fromId, toId, type) {
  const a = pos.get(fromId), b = pos.get(toId);
  if (!a || !b || activeTab !== 'network') return;
  const c = document.createElementNS(NS, 'circle');
  c.setAttribute('r', 7); c.setAttribute('fill', type === 'tx' ? '#eb6834' : '#2a78d6'); c.setAttribute('stroke', '#fff'); c.setAttribute('stroke-width', 2);
  gDots.appendChild(c);
  c.animate([{ transform: `translate(${a.x}px,${a.y}px)` }, { transform: `translate(${b.x}px,${b.y}px)` }], { duration: 900, easing: 'ease-in-out' })
    .onfinish = () => c.remove();
}
node.addEventListener('net', ({ detail: d }) => {
  if (d.dir === 'out') for (const id of node.peers.keys()) flyDot(node.id, id, d.type);
  else flyDot(d.from, node.id, d.type);
});
$('openTab').onclick = () => open(location.pathname + '?fresh=' + Date.now(), '_blank', 'noopener');

// ---------------------------------------------------------------- 2. wallet
function renderWallet() {
  $('wBal').textContent = node.balanceOf(node.wallet.address);
  $('wName').textContent = node.name;
  $('wAddr').textContent = node.wallet.address;
  $('wPub').textContent = node.wallet.pubHex;
  const sel = $('txTo'), cur = sel.value;
  const peers = [...node.peers.values()];
  sel.innerHTML = peers.length ? peers.map((p) => `<option value="${p.address}">${esc(p.name)}</option>`).join('')
    : '<option value="">no other nodes — open another tab first</option>';
  if (peers.some((p) => p.address === cur)) sel.value = cur;
  $('mpCount').textContent = `(${node.mempool.size})`;
  $('mpTbl').innerHTML = [...node.mempool.values()].map((t) =>
    `<tr><td>${esc(node.nameOf(t.from))}</td><td>${esc(node.nameOf(t.to))}</td><td>${t.amount}</td><td>${t.fee}</td></tr>`).join('')
    || '<tr><td colspan="4" class="muted">empty — no transaction is waiting</td></tr>';
  const rows = [...node.state.entries()].sort((a, b) => b[1].balance - a[1].balance);
  $('balTbl').innerHTML = rows.map(([a, s]) => `<tr><td>${esc(node.nameOf(a))}${a === node.wallet.address ? ' (you)' : ''}</td><td>${s.balance}</td><td>${s.nonce}</td></tr>`).join('')
    || '<tr><td colspan="3" class="muted">nobody has coins yet — mine the first block!</td></tr>';
}
$('txSend').onclick = async () => {
  const to = $('txTo').value, amount = Math.round(+$('txAmt').value), fee = Math.round(+$('txFee').value);
  const msg = $('txMsg');
  if (!to) { msg.innerHTML = '<span class="bad-t">Open another node first: you need someone to pay.</span>'; return; }
  if (!(amount > 0) || fee < 0) { msg.innerHTML = '<span class="bad-t">Amount must be at least 1.</span>'; return; }
  const bal = node.balanceOf(node.wallet.address);
  const tx = await node.pay(to, amount, fee);
  markDone('wallet');
  msg.innerHTML = bal < amount + fee
    ? `<span class="warn-t">Signed and broadcast, but you only have ${bal} coins: miners will not include it until you have ${amount + fee}.</span>`
    : '<span class="ok-t">Signed and broadcast to all nodes. It is now in the mempool: press “Mine a block to confirm it”.</span>';
  $('txAnatomy').hidden = false;
  $('aData').textContent = JSON.stringify({ from: tx.from, to: tx.to, amount: tx.amount, fee: tx.fee, nonce: tx.nonce, time: tx.ts }, null, 1);
  $('aSig').textContent = tx.sig;
  const ok = await verify(tx.pub, txPayload(tx), tx.sig);
  const forged = await verify(tx.pub, txPayload({ ...tx, amount: tx.amount * 100 }), tx.sig);
  $('aVer').innerHTML = `${ok ? '✓ valid' : '✗ invalid'} — signature matches the data.<br><span class="small" style="color:var(--bad)">
    If someone changed the amount to ${tx.amount * 100}: ${forged ? 'valid?!' : '✗ invalid'}</span>`;
};

// ---------------------------------------------------------------- 3. mining
let lastProgress = null, lastHps = 0;
function speed() { return node.throttle || lastHps || 1e6; }
function renderMiningControls() {
  $('diff').value = node.difficulty;
  $('throttle').value = node.throttle;
  $('mineOne').disabled = $('mineN').disabled = $('mineAuto').disabled = node.mining || !!node.attack; $('mineStop').disabled = !node.mining || !!node.attack;
  const d = node.difficulty, exp = 2 ** d;
  $('diffInfo').innerHTML = `With ${d} zero bits the hash must look like <code>${targetText(d)}</code>.
    Each attempt succeeds with probability 1 in ${nf(exp)}, so on average it takes about <b>${nf(exp)} attempts</b>
    ≈ <b>${(exp / speed()).toFixed(1)} s</b> at this node's speed — sometimes much less, sometimes much more: it is luck.`;
  if (!node.mining) { $('mStatus').textContent = 'Not mining — press “Mine one block”'; renderLive(null); }
}
function renderLive(p) {
  if (activeTab !== 'mining') return;
  if (!p) { $('mHeader').innerHTML = '<tr><td class="muted" colspan="2">no block in progress</td></tr>'; $('mNonce').textContent = '—'; $('mHash').innerHTML = '—';
    $('mTarget').textContent = targetText(node.difficulty); $('mBar').style.width = '0'; $('mStats').textContent = ''; return; }
  const t = p.tpl;
  $('mStatus').textContent = node.attack ? '⚔ Mining a private chain (attack in step 4)…' : node.toMine === Infinity ? '⛏ Mining continuously…'
    : node.toMine > 1 ? `⛏ Mining… ${node.toMine} block(s) still to go` : '⛏ Mining one block…';
  $('mHeader').innerHTML = `
    <tr><td>Block number</td><td>#${t.index}</td></tr>
    <tr><td>Previous hash</td><td><code>${hashHtml(t.prevHash, 24)}</code> <span class="small muted">(= hash of block #${t.index - 1})</span></td></tr>
    <tr><td>Transactions</td><td>${t.txs.length} : 1 reward to you${t.txs.length > 1 ? ` + ${t.txs.length - 1} from the mempool` : ''}
      <div class="small muted">${t.txs.slice(1).map((x) => `${esc(node.nameOf(x.from))} → ${esc(node.nameOf(x.to))}: ${x.amount}`).join('<br>')}</div></td></tr>
    <tr><td>Merkle root</td><td><code>${short(t.merkleRoot, 24)}</code> <span class="small muted">(one hash summarising all the transactions)</span></td></tr>
    <tr><td>Time</td><td>${new Date(t.timestamp).toLocaleTimeString()}</td></tr>
    <tr><td>Difficulty</td><td>${t.difficulty} zero bits</td></tr>
    <tr><td>Nonce</td><td><b>? ← this is what we are searching</b></td></tr>`;
  $('mNonce').textContent = nf(p.nonce ?? 0);
  $('mHash').innerHTML = p.hash ? hashHtml(p.hash) : '…';
  $('mTarget').textContent = targetText(t.difficulty);
  const exp = 2 ** t.difficulty;
  $('mBar').style.width = Math.min(100, (100 * (p.nonce ?? 0)) / exp) + '%';
  $('mStats').textContent = `${nf(p.hps ?? 0)} hashes/s · ${nf(p.nonce ?? 0)} of ~${nf(exp)} expected attempts`;
}
node.addEventListener('mining', ({ detail: p }) => {
  lastProgress = p; if (p?.hps) lastHps = p.hps;
  if (p) renderLive(p);
});
node.addEventListener('found', ({ detail: f }) => {
  markDone('mining');
  if (f.block.txs.length > 1) $('confirmMsg').textContent = `✓ confirmed in block #${f.block.index}`;
  $('foundCard').hidden = false;
  $('foundInfo').innerHTML = `<p>Block <b>#${f.block.index}</b> found with nonce <b>${nf(f.block.nonce)}</b> after ${nf(f.attempts)} attempts (${(f.ms / 1000).toFixed(1)} s).</p>
    <p><code class="hashbig">${hashHtml(f.block.hash)}</code></p>
    <p class="small">The hash starts with ${leadingZeroBitsHex(f.block.hash)} zero bits ≥ ${f.block.difficulty} required ✓. You earned ${f.block.txs[0].amount} coins.
      The block was sent to all nodes, and each of them re-checks it with a single hash.</p>`;
});
$('diff').onchange = (e) => node.setDifficulty(+e.target.value);
$('throttle').onchange = (e) => { node.setThrottle(+e.target.value); renderMiningControls(); };
$('mineOne').onclick = () => node.startMining(1);
$('mineN').onclick = () => node.startMining(+$('mineNCount').value);
$('mineAuto').onclick = () => node.startMining(Infinity);
$('mineStop').onclick = () => node.stopMining();
$('confirmBtn').onclick = () => {
  if (!node.mempool.size) { $('confirmMsg').textContent = 'nothing to confirm: the mempool is empty'; return; }
  if (!node.mining) node.startMining(1);
  $('confirmMsg').textContent = '⛏ mining… (see step 2 to watch the nonce)';
};

// ---------------------------------------------------------------- 4. blockchain
let selected = null, stripLen = 0, scrollToSel = false;
const sigCache = new Map();
async function sigOK(t) {
  const k = t.pub + '|' + txPayload(t) + '|' + t.sig;
  if (!sigCache.has(k)) sigCache.set(k, await verify(t.pub, txPayload(t), t.sig));
  return sigCache.get(k);
}
async function checkBlock(chain, i) {
  const b = chain[i];
  if (i === 0) return { link: true, merkle: true, pow: true, sigs: true, ok: true, zeros: 0 };
  const h = blockHash(b), zeros = leadingZeroBitsHex(h);
  const c = {
    link: b.prevHash === chain[i - 1].hash,
    merkle: merkleRoot(b.txs.map(txId)) === b.merkleRoot,
    pow: h === b.hash && zeros >= b.difficulty,
    sigs: true, zeros,
  };
  for (const t of b.txs.slice(1)) if (!(await sigOK(t))) c.sigs = false;
  c.ok = c.link && c.merkle && c.pow && c.sigs;
  return c;
}
let chainBusy = false, chainAgain = false;
async function renderChain() {
  if (activeTab !== 'chain') return;
  const fe = document.activeElement;
  if (fe?.classList.contains('edit-amt')) return;            // don't redraw while the user is typing
  if (chainBusy) { chainAgain = true; return; }
  chainBusy = true;
  try {
    const chain = node.chain;
    const checks = [];
    for (let i = 0; i < chain.length; i++) checks.push(await checkBlock(chain, i));
    const firstBad = checks.findIndex((c) => !c.ok);
    const st = $('chainStatus');
    st.className = 'status ' + (firstBad < 0 ? 'ok' : 'bad');
    st.textContent = firstBad < 0
      ? `✓ Your copy of the blockchain is valid: ${chain.length} blocks, each pointing to the previous one with a valid Proof of Work.`
      : `✗ Your copy is broken from block #${firstBad}: the other nodes would reject it.`;
    const wrap = document.querySelector('.strip-wrap');
    const atEnd = wrap.scrollLeft + wrap.clientWidth >= wrap.scrollWidth - 40, keep = wrap.scrollLeft;
    $('strip').innerHTML = chain.map((b, i) => {
      const c = checks[i];
      const link = i === 0 ? '' : `<div class="link ${c.link ? '' : 'broken'}" title="prev hash">${c.link ? '←' : '✕'}</div>`;
      const bad = firstBad >= 0 && i >= firstBad;          // everything after a broken block is broken too
      return `${link}<div class="blk ${bad ? 'bad' : ''} ${selected === i ? 'sel' : ''}" data-i="${i}">
        <div class="t"><span>#${i}${i === 0 ? ' genesis' : ''}</span><span>${bad ? '✗' : '✓'}</span></div>
        <div><span class="f">hash</span> <code>${hashHtml(b.hash, 14)}</code></div>
        <div><span class="f">prev</span> <code>${hashHtml(b.prevHash, 14)}</code></div>
        <div class="f">${i === 0 ? 'starting block' : `${esc(node.nameOf(b.miner))} · ${b.txs.length - 1} tx · nonce ${nf(b.nonce)}`}</div></div>`;
    }).join('');
    wrap.scrollLeft = (stripLen === 0 || (chain.length !== stripLen && atEnd)) ? wrap.scrollWidth : keep;   // innerHTML resets the scroll
    stripLen = chain.length;
    if (scrollToSel) {                                      // centre the selected block
      const el = $('strip').querySelector(`.blk[data-i="${selected}"]`);
      if (el) wrap.scrollLeft = el.offsetLeft - wrap.clientWidth / 2 + el.offsetWidth / 2;
      scrollToSel = false;
    }
    if (selected == null || selected >= chain.length) selected = chain.length - 1;   // show the newest block by default
    renderDetail(checks);
  } finally {
    chainBusy = false;
    if (chainAgain) { chainAgain = false; renderChain(); }
  }
}
function renderDetail(checks) {
  const box = $('blockDetail');
  if (selected == null) { box.innerHTML = '<p class="muted">Click a block above to inspect it.</p>'; return; }
  const b = node.chain[selected], c = checks[selected];
  if (selected === 0) {
    box.innerHTML = `<h3>Block #0 — genesis</h3><p>The first block is fixed and identical in every node. It has no previous block,
      no transactions and no Proof of Work. Hash: <code>${b.hash}</code></p>`;
    return;
  }
  const item = (ok, title, why) => `<li class="${ok ? '' : 'no'}"><b>${ok ? '✓' : '✗'} ${title}</b><span class="small">${why}</span></li>`;
  box.innerHTML = `<h3>Block #${b.index} <span class="muted small">mined by ${esc(node.nameOf(b.miner))}</span></h3>
  <div class="detail-grid"><div>
    <table class="tbl hdr"><tbody>
      <tr><td>Hash</td><td><code class="wrap">${hashHtml(b.hash)}</code></td></tr>
      <tr><td>Previous hash</td><td><code class="wrap">${hashHtml(b.prevHash)}</code></td></tr>
      <tr><td>Merkle root</td><td><code class="wrap">${b.merkleRoot}</code></td></tr>
      <tr><td>Nonce</td><td>${nf(b.nonce)}</td></tr>
      <tr><td>Difficulty</td><td>${b.difficulty} zero bits</td></tr>
      <tr><td>Time</td><td>${new Date(b.timestamp).toLocaleString()}</td></tr>
    </tbody></table>
    <h4>Transactions <span class="muted small">(you can edit the amounts: it only changes YOUR copy)</span></h4>
    <table class="tbl"><thead><tr><th>From</th><th>To</th><th>Amount</th><th>Fee</th><th></th></tr></thead><tbody>
      ${b.txs.map((t, k) => `<tr><td>${k ? esc(node.nameOf(t.from)) : '<i>new coins (reward)</i>'}</td><td>${esc(node.nameOf(t.to))}</td>
        <td>${k ? `<input type="number" class="edit-amt" data-k="${k}" value="${t.amount}">` : t.amount}</td><td>${t.fee}</td>
        <td>${k ? `<button class="danger small" data-del="${k}">delete</button>` : ''}</td></tr>`).join('')}
    </tbody></table>
  </div><div>
    <h4>What every node checks</h4>
    <ul class="checks">
      ${item(c.link, 'Linked to the previous block', ` — its “previous hash” equals the hash of block #${b.index - 1}.`)}
      ${item(c.merkle, 'Transactions unchanged', ' — they still produce the Merkle root stored in the header.')}
      ${item(c.pow, 'Proof of Work', ` — the hash starts with ${c.zeros} zero bits, ${b.difficulty} are required.`)}
      ${item(c.sigs, 'Signatures valid', ' — every payment is signed by the owner of the coins.')}
    </ul>
    ${c.ok ? '' : `<p class="small">${!c.sigs ? 'The signature was computed on the original amount: without the private key nobody can sign the new one. ' : ''}${!c.pow ? 'Changing the data changed the hash, so the old nonce no longer works. ' : ''}</p>`}
    <div class="btns" style="flex-wrap:wrap">
      <button id="redo" class="primary">⛏ Redo the Proof of Work from #${b.index} to the end</button>
      <button id="restore">↺ Restore the honest chain</button>
    </div>
    <p class="small muted" id="redoMsg">Redoing the work for ${node.chain.length - b.index} block(s) costs ≈ ${nf((node.chain.length - b.index) * 2 ** b.difficulty)} hashes, while the honest nodes keep adding new blocks.</p>
  </div></div>`;
}
$('strip').addEventListener('click', (e) => {
  const el = e.target.closest('.blk'); if (!el) return;
  selected = +el.dataset.i; scrollToSel = true; renderChain();
});
$('blockDetail').addEventListener('change', (e) => {
  if (!e.target.classList.contains('edit-amt')) return;
  const v = Math.max(0, Math.round(+e.target.value));
  e.target.blur();
  scrollToSel = true;
  node.tamperAmount(selected, +e.target.dataset.k, v);
  markDone('chain');
});
$('blockDetail').addEventListener('click', async (e) => {
  if (e.target.dataset.del) node.deleteTx(selected, +e.target.dataset.del);
  else if (e.target.id === 'restore') { selected = null; node.restore(); }
  else if (e.target.id === 'redo') {
    e.target.disabled = true;
    const from = selected;
    await node.rewriteFrom(from, (i, att) => { const m = $('redoMsg'); if (m) m.textContent = `re-mined block #${i} · ${nf(att)} hashes so far…`; });
  }
});

// ---------------------------------------------------------------- 5. simplified vs real (guided path)
const NET_HPS = 1e21;                       // whole Bitcoin network, ≈ 1,000 EH/s (early Nov 2026)
const rates = {};                           // hashes/s measured in this browser
let stage = 1;
function showStage(n) {
  stage = Math.min(6, Math.max(1, n));
  document.querySelectorAll('#stageNav button').forEach((b) => b.classList.toggle('active', +b.dataset.stage === stage));
  document.querySelectorAll('#tab-hash .stage').forEach((s) => s.classList.toggle('active', +s.dataset.stage === stage));
  $('stLbl').textContent = `Stage ${stage} of 6`;
  $('stPrev').disabled = stage === 1;
  $('stNext').textContent = stage === 6 ? 'Next: 6 · Data collection →' : 'Next →';
  if (stage === 4) ensureRates().then(renderTimes);
  if (stage === 5) ensureRates().then(renderCollTable);
  if (stage === 6) markDone('hash');
  document.querySelector('#tab-hash .stages').scrollIntoView({ behavior: 'smooth', block: 'start' });
}
$('stageNav').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) showStage(+b.dataset.stage); });
$('stPrev').onclick = () => showStage(stage - 1);
$('stNext').onclick = () => (stage === 6 ? showTab('data') : showStage(stage + 1));

function fmtTime(sec) {
  if (sec < 1e-3) return '< 1 ms';
  if (sec < 1) return (sec * 1000).toFixed(0) + ' ms';
  if (sec < 120) return sec.toFixed(1) + ' s';
  if (sec < 7200) return (sec / 60).toFixed(0) + ' minutes';
  if (sec < 172800) return (sec / 3600).toFixed(0) + ' hours';
  const y = sec / 31557600;
  if (y < 2) return (sec / 86400).toFixed(0) + ' days';
  if (y < 1e6) return nf(y) + ' years';
  if (y < 1.38e10) return (y / 1e9 >= 1 ? (y / 1e9).toFixed(1) + ' billion' : (y / 1e6).toFixed(0) + ' million') + ' years';
  const u = y / 1.38e10;
  return `${u < 10 ? u.toFixed(1) : u < 1000 ? u.toFixed(0) : u.toExponential(1)} × the age of the universe`;
}
const fmtRate = (r) => (r >= 1e18 ? (r / 1e18).toFixed(0) + ' EH/s' : r >= 1e6 ? (r / 1e6).toFixed(2) + ' MH/s' : nf(r / 1000) + ' kH/s');

// 5.1 ------------------------------------------------------------
async function updateHash() {
  const s = $('hIn').value, ours = sha256Hex(s);
  $('hOurs').textContent = ours;
  const nat = await nativeSha256Hex(s);
  $('hNative').textContent = nat;
  $('hMatch').innerHTML = nat === ours ? '<span class="ok-t">✓ identical</span>' : '<span class="bad-t">✗ different</span>';
  const s2 = s.length ? s.slice(0, -1) + String.fromCharCode(s.charCodeAt(s.length - 1) ^ 1) : 'a';
  const enc = new TextEncoder();
  const d = bitDiff(sha256Bytes(enc.encode(s)), sha256Bytes(enc.encode(s2)));
  $('avalanche').innerHTML = `“${esc(s2)}” → <code class="wrap">${sha256Hex(s2)}</code><br>
    One character changed <b>${d} of the 256 bits</b> (${(d / 2.56).toFixed(0)} %): the hash cannot be predicted, so mining must try nonces one by one.`;
}
$('hIn').oninput = updateHash;
$('tipBtn').onclick = async () => {
  const b = node.tip;
  if (b.index === 0) { $('tipOut').innerHTML = 'The chain has only the genesis block: mine a block first (step 2).'; return; }
  const input = headerPrefix(b) + b.nonce;
  const ours = sha256Hex(input), nat = await nativeSha256Hex(input);
  $('tipOut').innerHTML = `Block #${b.index}, input <code class="wrap">${esc(input.slice(0, 90))}…</code><br>
    ours&nbsp;&nbsp; <code>${hashHtml(ours, 40)}</code><br>native <code>${hashHtml(nat, 40)}</code><br>stored <code>${hashHtml(b.hash, 40)}</code><br>
    ${ours === nat && nat === b.hash ? '<span class="ok-t">✓ all three identical</span>' : '<span class="bad-t">✗ mismatch</span>'}`;
  node.recordMeasure({ test: 'last_block_rehash', impl: 'ours_vs_native', difficulty_bits: b.difficulty, attempts: '', time_ms: '', hashes_per_s: '', result: ours === nat && nat === b.hash ? 'match' : 'mismatch' });
};
function renderHashLab() {
  $('nativeChecks').innerHTML = `Every block that arrives from another node is re-hashed with <code>crypto.subtle</code> too:
    <b>${node.nativeChecks.ok}</b> matching, <b>${node.nativeChecks.bad}</b> different so far.`;
}

// 5.2 ------------------------------------------------------------
const GENESIS = [
  ['version', '01000000', '1'],
  ['previous block hash', '0'.repeat(64), 'none: it is the first block'],
  ['Merkle root', '3ba3edfd7a7b12b27ac72c3e67768f617fc81bc3888a51323a9fb8aa4b1e5e4a', 'its only transaction'],
  ['time', '29ab5f49', '3 Jan 2009, 18:15:05 UTC'],
  ['difficulty (bits)', 'ffff001d', 'difficulty 1 ≈ 32 zero bits'],
  ['nonce', '1dac2b7c', '2,083,236,893'],
];
const GENESIS_HASH = '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f';
$('hdr80').innerHTML = GENESIS.map(([n, hex, v], i) =>
  `<div class="fld f${i}" style="flex:${hex.length / 2}"><div class="fn">${n} <span>${hex.length / 2} B</span></div><code>${hex.length > 16 ? hex.slice(0, 16) + '…' : hex}</code><div class="fv">${v}</div></div>`).join('');
$('genBtn').onclick = async () => {
  const bytes = fromHex(GENESIS.map((f) => f[1]).join(''));
  const ours = toHex(sha256Bytes(sha256Bytes(bytes)).reverse());
  const n1 = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const nat = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', n1)).reverse());
  const row = (k, v) => `<tr><td>${k}</td><td><code class="wrap">${v}</code></td></tr>`;
  $('genOut').innerHTML = row('Ours (SHA-256 twice)', hashHtml(ours)) + row('Native (SHA-256 twice)', hashHtml(nat)) +
    row('Real hash of block 0 on the Bitcoin blockchain', hashHtml(GENESIS_HASH)) +
    `<tr><td></td><td>${ours === nat && nat === GENESIS_HASH ? '<span class="ok-t">✓ all three identical</span>' : '<span class="bad-t">✗ mismatch</span>'}
      <span class="small muted">(Bitcoin shows hashes with the bytes in reverse order, so we reverse them too.)</span></td></tr>`;
  node.recordMeasure({ test: 'bitcoin_genesis', impl: 'ours_vs_native', difficulty_bits: '', attempts: '', time_ms: '', hashes_per_s: '', result: ours === nat && nat === GENESIS_HASH ? 'match' : 'mismatch' });
};

// 5.3 ------------------------------------------------------------
async function measure(N) {
  const msgs = Array.from({ length: N }, (_, i) => 'message #' + i);
  let t = performance.now(); const ours = msgs.map(sha256Hex); const tOurs = performance.now() - t;
  const hn = createNonceHasher('{"block":"header of a block, the part that does not change"}|');
  t = performance.now(); for (let i = 0; i < N; i++) hn(i); const tMid = performance.now() - t;
  t = performance.now(); const nat = []; for (const m of msgs.slice(0, N / 5)) nat.push(await nativeSha256Hex(m)); const tSeq = (performance.now() - t) * 5;
  t = performance.now(); const natAll = await Promise.all(msgs.map(nativeSha256Hex)); const tPar = performance.now() - t;
  Object.assign(rates, { ours: (N / tOurs) * 1000, mid: (N / tMid) * 1000, seq: (N / tSeq) * 1000, par: (N / tPar) * 1000 });
  return { N, tOurs, tMid, tSeq, tPar, bad: ours.filter((h, i) => h !== natAll[i]).length };
}
async function ensureRates() { if (!rates.mid) await measure(20000); }
$('benchBtn').onclick = async () => {
  $('benchTbl').innerHTML = '<tr><td colspan="3">running…</td></tr>';
  await new Promise((r) => setTimeout(r, 30));
  const m = await measure(50000);
  for (const [impl, ms] of [['ours', m.tOurs], ['ours_midstate', m.tMid], ['native_await', m.tSeq], ['native_promise_all', m.tPar]])
    node.recordMeasure({ test: 'speed_test', impl: impl, difficulty_bits: '', attempts: m.N, time_ms: +ms.toFixed(1), hashes_per_s: Math.round((m.N / ms) * 1000), result: m.bad ? m.bad + ' mismatches' : 'all identical' });
  const row = (n, ms) => `<tr><td>${n}</td><td>${ms.toFixed(0)} ms</td><td>${nf((m.N / ms) * 1000)}</td></tr>`;
  $('benchTbl').innerHTML = row('Ours (synchronous JavaScript)', m.tOurs) + row('Ours + “midstate” trick (what the miner uses)', m.tMid) +
    row('Native, waiting for each answer (await)', m.tSeq) + row('Native, all requests at once (Promise.all)', m.tPar);
  $('benchCheck').innerHTML = m.bad ? `<span class="bad-t">${m.bad} different results!</span>` : `<span class="ok-t">✓ All ${nf(m.N)} hashes identical.</span>
    The “midstate” trick is used by real miners: the part of the block that never changes is processed once, and only the end with the nonce is redone.`;
};

// 5.4 ------------------------------------------------------------
function renderTimes() {
  const d = +$('dSlider').value, att = 2 ** d;
  $('dVal').textContent = d;
  $('dNote').innerHTML = `On average 2<sup>${d}</sup> = <b>${att < 1e15 ? nf(att) : att.toExponential(2)}</b> attempts per block.` +
    (d === 18 ? ' This is the “medium” difficulty of our simulator.' : d === 32 ? ' This is Bitcoin in 2009 (difficulty 1).' : d === 79 ? ' This is Bitcoin today (difficulty ≈ 148 T).' : '');
  const rows = [
    ['This browser · our SHA-256 (simulator rules)', rates.mid],
    ['This browser · native crypto.subtle (requests in batches)', rates.par],
    ['This browser · faithful Bitcoin rules (SHA-256 twice)', rates.mid / 2],
    ['Whole Bitcoin network (specialised chips)', NET_HPS],
  ];
  $('timeTbl').innerHTML = rows.map(([who, r]) => {
    const sec = att / r, w = Math.max(2, Math.min(100, ((Math.log10(Math.max(sec, 1e-3)) + 3) / 33) * 100));
    return `<tr><td>${who}</td><td>${fmtRate(r)}</td><td><b>${fmtTime(sec)}</b></td><td class="barcell"><div class="tbar" style="width:${w}%"></div></td></tr>`;
  }).join('');
}
$('dSlider').oninput = () => ensureRates().then(renderTimes);
document.querySelectorAll('.presets button').forEach((b) => (b.onclick = () => { $('dSlider').value = b.dataset.d; ensureRates().then(renderTimes); }));
$('verifyBtn').onclick = async () => {
  await ensureRates();
  const d = 12, K = 50;
  $('verifyOut').innerHTML = '<tr><td>mining…</td></tr>';
  await new Promise((r) => setTimeout(r, 30));
  const run = async (useNative) => {
    let att = 0; const t0 = performance.now();
    for (let k = 0; k < K; k++) {
      const prefix = `verify|${k}|${Math.random()}|`, hn = createNonceHasher(prefix), tb = performance.now();
      for (let n = 0; ; n++) {
        const h = useNative ? new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(prefix + n))) : hn(n);
        if (leadingZeroBits(h) >= d) {
          att += n + 1;
          node.recordMeasure({ test: 'verify_mining', impl: useNative ? 'native' : 'ours', difficulty_bits: d, attempts: n + 1, time_ms: +(performance.now() - tb).toFixed(2), hashes_per_s: '', result: '' });
          break;
        }
      }
    }
    const ms = performance.now() - t0;
    return { att: att / K, ms: ms / K, rate: (att / ms) * 1000 };
  };
  const o = await run(false), n = await run(true);
  const row = (who, r) => `<tr><td>${who}</td><td>attempts per block: <b>${nf(r.att)}</b><br><span class="muted">formula: 2<sup>12</sup> = 4,096</span></td>
    <td>time per block: <b>${r.ms.toFixed(1)} ms</b><br><span class="muted">formula: 4,096 / ${fmtRate(r.rate)} = ${((4096 / r.rate) * 1000).toFixed(1)} ms</span></td></tr>`;
  $('verifyOut').innerHTML = `<tr><th></th><th>Measured (50 blocks)</th><th></th></tr>` + row('Ours', o) + row('Native (one attempt at a time)', n) +
    '<tr><td colspan="3" class="small muted">Each block is luck, so with 50 blocks the averages can differ by about ±15 % from the formula; with more blocks they get closer.</td></tr>';
};

// 5.5 ------------------------------------------------------------
function renderCollTable() {
  $('collTbl').innerHTML = [32, 64, 128, 256].map((n) => {
    const att = 2 ** (n / 2);
    return `<tr><td>${n} bits${n === 256 ? ' (SHA-256)' : n === 32 ? ' (toy hash)' : ''}</td><td>2<sup>${n / 2}</sup> ≈ ${att < 1e12 ? nf(att) : att.toExponential(1)}</td>
      <td>${fmtTime(att / rates.ours)}</td><td>${fmtTime(att / NET_HPS)}</td></tr>`;
  }).join('');
}
$('collBtn').onclick = async () => {
  $('collOut').textContent = 'searching…';
  await new Promise((r) => setTimeout(r, 20));
  const seen = new Map(), t = performance.now();
  for (let i = 0; ; i++) {
    const m = `block #${i} pays ${Math.floor(Math.random() * 1e6)} coins`;
    const h = toyHash32(m);
    if (seen.has(h) && seen.get(h) !== m) {
      node.recordMeasure({ test: 'toy_collision', impl: 'toy_hash_32bit', difficulty_bits: '', attempts: i + 1, time_ms: +(performance.now() - t).toFixed(1), hashes_per_s: '', result: 'collision found' });
      $('collOut').innerHTML = `<p>Found after <b>${nf(i + 1)}</b> attempts in <b>${(performance.now() - t).toFixed(0)} ms</b>:</p>
        <p><code>“${esc(seen.get(h))}”</code> → toy hash <code>${h}</code><br><code>“${esc(m)}”</code> → toy hash <code>${h}</code></p>
        <p>Same toy hash, different content. With SHA-256 they are completely different:<br><code>${sha256Hex(seen.get(h)).slice(0, 32)}…</code><br><code>${sha256Hex(m).slice(0, 32)}…</code></p>`;
      return;
    }
    seen.set(h, m);
  }
};

// ---------------------------------------------------------------- 4b. real attack
let atkRunning = false, atkStopReq = false;
function renderAttack() {
  const a = node.attack, rows = node.data.attacks;
  $('atkStart').disabled = atkRunning; $('atkStop').disabled = !atkRunning;
  const live = $('atkLive');
  if (a) {
    live.hidden = false;
    const mine = node.tip.index, pub = a.honestHeight, need = pub + 1;
    live.innerHTML = `<b>Attack #${a.id} running</b> — fork after block #${a.fork}<br>
      Your private chain: <b>#${mine}</b> (${a.privateBlocks} secret block${a.privateBlocks === 1 ? '' : 's'}) ·
      public chain: <b>#${pub}</b> · you need <b>#${need}</b> · you give up if the public chain gets ${a.depth + a.giveUp} blocks ahead of you (now ${pub - mine})
      <div class="race"><div class="lane"><span>you</span><div class="trk"><i style="width:${Math.min(100, ((mine - a.fork) / Math.max(1, need - a.fork)) * 100)}%"></i></div></div>
      <div class="lane"><span>public</span><div class="trk pub"><i style="width:${Math.min(100, ((pub - a.fork) / Math.max(1, need - a.fork)) * 100)}%"></i></div></div></div>`;
  } else live.hidden = true;
  const ok = rows.filter((r) => r.success).length;
  $('atkSummary').innerHTML = rows.length ? `<b>${rows.length}</b> attempt(s), <b>${ok}</b> successful (${((100 * ok) / rows.length).toFixed(0)} %).` : '';
  preview($('atkPrev'), rows, ['attack_id', 'confirmations_z', 'give_up_extra_k', 'attacker_share_q', 'outcome', 'private_blocks_mined', 'public_blocks_during_attack', 'duration_ms']);
}
node.addEventListener('attack', () => { if (activeTab === 'chain') renderAttack(); });
$('atkStart').onclick = async () => {
  if (!node.peers.size || ![...node.peers.values()].some((p) => p.mining)) {
    if (!confirm('No other node is mining: there is no honest network to race against, so the attack will always succeed. Start anyway?')) return;
  }
  const z = +$('atkZ').value, K = +$('atkK').value, N = +$('atkN').value;
  atkRunning = true; atkStopReq = false; renderAttack();
  for (let i = 0; i < N && !atkStopReq; i++) {
    for (let w = 0; node.tip.index < z && w < 120 && !atkStopReq; w++) await new Promise((r) => setTimeout(r, 500));   // wait for enough blocks
    try { await node.startAttack(z, K); } catch (e) { alert(e.message); break; }
    await new Promise((r) => setTimeout(r, 2000));                               // let the network settle
  }
  atkRunning = false; renderAttack();
};
$('atkStop').onclick = () => { atkStopReq = true; if (node.attack) node.endAttack('cancelled'); };

// ---------------------------------------------------------------- 6. export session data
const DATASETS = [
  { key: 'searches', file: 'step2_mining_searches', step: '2 (and 4)', row: 'mining search of this node', use: 'waiting times: attempts ~ Geometric(2^-d), time ~ Exponential; lost races are censored observations',
    rows: () => node.data.searches, cols: {
      search_id: 'number of the search', step: '2_mining = normal mining, 4_attack = private mining during an attack',
      outcome: 'found (block found), lost_race (another node found it first: censored), stopped, settings_changed, restarted, attack_ended',
      block_index: 'height of the block being mined', difficulty_bits: 'd (success probability 2^-d per hash)',
      attempts: 'hashes tried (exact when found; for other outcomes the last value reported, ≈ 8 times per second)', attempts_exact: '1 if attempts is exact',
      time_ms: 'duration of the search', speed_limit_hps: 'speed limit of this node', measured_hps: 'measured hash rate',
      nodes_online: 'nodes in the network', nodes_mining: 'nodes mining at the end of the search', network_hps_total: 'sum of the hash rates of all mining nodes', started_iso: 'start time' } },
  { key: 'blocks', file: 'step2_blocks', step: '1–2', row: 'block added to this node’s chain', use: 'time between blocks (≈ Exponential with rate p·Σh), share of blocks per miner vs hash power',
    rows: () => node.data.blocks, cols: {
      block_index: 'height', block_hash: 'SHA-256 hash', miner: 'node that mined it', mined_by_me: '1 if this tab mined it', difficulty_bits: 'd',
      nonce: 'winning nonce', attempts: 'nonce + 1 = hashes the miner tried on this block', my_search_ms: 'search time (only for my blocks)',
      tx_count: 'payments in the block', arrival_iso: 'when it reached this node', arrival_ms: 'same in ms', interval_since_prev_block_ms: 'time since the previous block',
      nodes_online: 'nodes in the network', nodes_mining: 'nodes mining', network_hps_total: 'total hash rate of the network' } },
  { key: 'txs', file: 'step3_transactions', step: '3', row: 'transaction seen by this node', use: 'time from broadcast to confirmation in a block',
    rows: () => [...node.data.txs.values()], cols: {
      tx_id: 'hash of the transaction', from: 'payer', to: 'payee', amount: 'coins', fee: 'fee for the miner', tx_nonce: 'number of the payer’s transaction',
      created_by_me: '1 if signed in this tab', first_seen_iso: 'when it was created/received', first_seen_ms: 'same in ms', included_in_block: 'block that confirmed it',
      included_ms: 'when that block arrived', confirmation_delay_ms: 'waiting time until confirmation' } },
  { key: 'edits', file: 'step4_block_edits', step: '4', row: 'manual change of a past block', use: 'cost of redoing the Proof of Work after tampering',
    rows: () => node.data.edits, cols: {
      time_iso: 'when', action: 'edit_amount, delete_tx, redo_pow, restore', block_index: 'block changed (or first block re-mined)',
      old_amount: 'amount before', new_amount: 'amount after', blocks_redone: 'blocks re-mined', hashes: 'hashes spent re-mining', time_ms: 'time spent', chain_valid_after: '1 if the chain was valid afterwards' } },
  { key: 'attacks', file: 'step4_attacks', step: '4', row: 'attempt to rewrite z accepted blocks', use: 'probability of success vs q, z, K (compare with gambler’s ruin, Nakamoto, Rosenfeld)',
    rows: () => node.data.attacks, cols: {
      attack_id: 'number', confirmations_z: 'accepted blocks the attacker tries to replace (the attacker starts z blocks behind)',
      give_up_extra_k: 'K: the attacker stops when it falls K more blocks behind than at the start', give_up_total_deficit: 'z + K: deficit at which the attacker stops',
      win_rule: 'strictly_longer: the private chain must be longer than the public one', difficulty_bits: 'd',
      my_speed_limit_hps: 'speed limit of the attacker', attacker_hps: 'measured hash rate of the attacker', honest_hps: 'sum of the hash rates of the other mining nodes',
      attacker_share_q: 'q = attacker / (attacker + honest)', honest_nodes_mining: 'number of honest miners', public_height_at_start: 'public chain height when the attack started',
      fork_after_block: 'the private chain starts after this block', outcome: 'success, gave_up, overtaken_after_reveal, cancelled', success: '1 / 0',
      private_blocks_mined: 'blocks mined secretly', public_blocks_during_attack: 'blocks added to the public chain meanwhile', final_private_height: 'private height at the end',
      final_public_height: 'public height at the end', attacker_hashes: 'hashes spent by the attacker', duration_ms: 'duration', started_iso: 'start time' } },
  { key: 'measures', file: 'step5_measurements', step: '5', row: 'measurement made in step 5', use: 'our SHA-256 vs native: correctness, speed, small blocks mined with each',
    rows: () => node.data.measures, cols: {
      time_iso: 'when', test: 'hash_compare, last_block_rehash, bitcoin_genesis, speed_test, verify_mining, toy_collision', impl: 'ours / native / ours_midstate',
      difficulty_bits: 'for verify_mining', attempts: 'hashes needed', time_ms: 'time', hashes_per_s: 'speed', result: 'match / mismatch, or details' } },
];
$('dictBody').innerHTML = DATASETS.map((d) => `<h4>${d.file}.csv</h4><table class="tbl"><tbody>${
  Object.entries(d.cols).map(([k, v]) => `<tr><td><code>${k}</code></td><td>${esc(v)}</td></tr>`).join('')}</tbody></table>`).join('');
$('dsSel').innerHTML = DATASETS.map((d) => `<option value="${d.key}">${d.file}.csv</option>`).join('');

function toCSV(rows) {
  const cols = Object.keys(rows[0]);
  const cell = (v) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return cols.join(',') + '\n' + rows.map((r) => cols.map((c) => cell(r[c])).join(',')).join('\n') + '\n';
}
function download(d) {
  const rows = d.rows();
  if (!rows.length) return false;
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([toCSV(rows)], { type: 'text/csv' }));
  a.download = `${d.file}_${node.name}_${stamp}.csv`;
  a.click();
  node.log(`⬇ Exported ${rows.length} rows: ${d.file}.csv`);
  markDone('data');
  return true;
}
function preview(el, rows, cols) {
  if (!rows.length) { el.innerHTML = '<p class="small muted">no rows yet</p>'; return; }
  cols ??= Object.keys(rows[0]).slice(0, 10);
  const last = rows.slice(-8);
  el.innerHTML = `<p class="small muted">${nf(rows.length)} rows — last ${last.length}:</p><div class="scroll"><table class="tbl small"><thead><tr>${
    cols.map((c) => `<th>${c}</th>`).join('')}</tr></thead><tbody>${last.map((r) => `<tr>${cols.map((c) => `<td>${esc(r[c] ?? '')}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}
function renderData() {
  $('dsTbl').innerHTML = DATASETS.map((d) => `<tr><td><code>${d.file}.csv</code></td><td>${d.step}</td><td>${d.row}</td><td class="small">${esc(d.use)}</td>
    <td><b>${nf(d.rows().length)}</b></td><td><button class="small" data-dl="${d.key}" ${d.rows().length ? '' : 'disabled'}>⬇ CSV</button></td></tr>`).join('');
  const d = DATASETS.find((x) => x.key === $('dsSel').value);
  preview($('dsPrev'), d.rows());
}
$('dsTbl').addEventListener('click', (e) => { const k = e.target.dataset.dl; if (k) download(DATASETS.find((d) => d.key === k)); });
$('dsSel').onchange = renderData;
$('exportAll').onclick = async () => {
  let n = 0;
  for (const d of DATASETS) { if (download(d)) { n++; await new Promise((r) => setTimeout(r, 400)); } }
  if (!n) alert('Nothing recorded yet: use steps 2–5 first.');
};
$('clearAll').onclick = () => {
  if (!confirm('Delete all the recorded data of this tab?')) return;
  node.data = { searches: [], blocks: [], txs: new Map(), edits: [], attacks: [], measures: [] };
  renderData(); if (activeTab === 'chain') renderAttack();
};
node.addEventListener('data', () => { if (activeTab === 'data' || activeTab === 'chain') schedule(); });

// ---------------------------------------------------------------- render loop
let queued = false;
function renderAll() {
  renderHeader();
  if (activeTab === 'network') renderNetwork();
  if (activeTab === 'wallet') renderWallet();
  renderMiningControls();                                  // keeps buttons right even when the tab is hidden
  if (activeTab === 'mining' && node.mining && lastProgress) renderLive(lastProgress);
  if (activeTab === 'chain') { renderChain(); renderAttack(); }
  if (activeTab === 'hash') renderHashLab();
  if (activeTab === 'data') renderData();
}
const schedule = () => { if (queued) return; queued = true; setTimeout(() => { queued = false; renderAll(); }, 120); };
node.addEventListener('change', schedule);
node.addEventListener('peers', schedule);
addEventListener('resize', schedule);

(async () => {
  if (!nativeAvailable) {
    document.body.insertAdjacentHTML('afterbegin', '<div class="explain" style="margin:0;border-radius:0;background:#fdeaea">The browser crypto API is not available. Open the page from http://localhost or https (GitHub Pages), not by double-clicking the file.</div>');
    return;
  }
  await node.init();
  updateHash();
  renderAll();
})();
