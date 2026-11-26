// ============================================================================
//  charts.js — a tiny dependency-free SVG plotting helper.
//  plot(el, { series, xLabel, yLabel, logX, logY, xDomain, yDomain, xFmt, yFmt })
//  series: { type: 'line'|'scatter'|'bars'|'step', name, color, data: [[x,y,(lo),(hi)],...], dashed }
// ============================================================================
export const COLORS = { s1: '#2a78d6', s2: '#eb6834', s3: '#1baf7a', s4: '#eda100', s5: '#e87ba4', s6: '#008300' };

const NS = 'http://www.w3.org/2000/svg';
const mk = (tag, attrs = {}, parent) => {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  parent?.appendChild(e);
  return e;
};

export const fmt = (v) => {
  if (v === 0) return '0';
  const a = Math.abs(v);
  if (a >= 1e9) return (v / 1e9).toFixed(a >= 1e10 ? 0 : 1) + 'G';
  if (a >= 1e6) return (v / 1e6).toFixed(a >= 1e7 ? 0 : 1) + 'M';
  if (a >= 1e4) return (v / 1e3).toFixed(0) + 'K';
  if (a >= 100) return v.toFixed(0);
  if (a >= 1) return +v.toFixed(2) + '';
  if (a >= 0.001) return +v.toPrecision(2) + '';
  return v.toExponential(0);
};

function niceTicks(lo, hi, n = 5) {
  const span = hi - lo || 1, step0 = span / n, mag = 10 ** Math.floor(Math.log10(step0));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => span / s <= n + 0.5);
  const out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(+v.toPrecision(12));
  return out;
}
function logTicks(lo, hi) {
  const out = [];
  for (let e = Math.floor(Math.log10(lo)); e <= Math.ceil(Math.log10(hi)); e++) {
    const v = 10 ** e; if (v >= lo * 0.999 && v <= hi * 1.001) out.push(v);
  }
  if (out.length < 2) return [lo, hi];
  const stride = Math.ceil(out.length / 7);
  return out.filter((_, i) => i % stride === 0);
}

export function plot(el, opt) {
  el.innerHTML = '';
  const W = el.clientWidth || 560, H = opt.height || 300;
  const M = { l: 58, r: 16, t: opt.series.length > 1 ? 30 : 12, b: 44 };
  const svg = mk('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, class: 'chart', role: 'img', 'aria-label': opt.title || opt.yLabel || 'chart' }, el);

  const pts = opt.series.flatMap((s) => s.data.flatMap((d) => [[d[0], d[1]], ...(d.length > 2 ? [[d[0], d[2]], [d[0], d[3]]] : [])]))
    .filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y) && (!opt.logY || y > 0) && (!opt.logX || x > 0));
  if (!pts.length) { mk('text', { x: W / 2, y: H / 2, 'text-anchor': 'middle', class: 'ax-label' }, svg).textContent = 'no data yet'; return; }
  let [x0, x1] = opt.xDomain ?? [Math.min(...pts.map((p) => p[0])), Math.max(...pts.map((p) => p[0]))];
  let [y0, y1] = opt.yDomain ?? [Math.min(...pts.map((p) => p[1])), Math.max(...pts.map((p) => p[1]))];
  if (!opt.yDomain && !opt.logY) { y0 = Math.min(0, y0); y1 = y1 + (y1 - y0) * 0.06 || 1; }
  if (opt.logY && !opt.yDomain) { y0 = y0 / 1.5; y1 = y1 * 1.5; }
  if (x0 === x1) { x0 -= 1; x1 += 1; }
  const tx = opt.logX ? Math.log10 : (v) => v, ty = opt.logY ? Math.log10 : (v) => v;
  const X = (v) => M.l + ((tx(v) - tx(x0)) / (tx(x1) - tx(x0))) * (W - M.l - M.r);
  const Y = (v) => H - M.b - ((ty(Math.max(v, opt.logY ? y0 : -Infinity)) - ty(y0)) / (ty(y1) - ty(y0))) * (H - M.t - M.b);

  // grid + axes
  const g = mk('g', {}, svg);
  const yt = opt.logY ? logTicks(y0, y1) : niceTicks(y0, y1);
  const xt = opt.xTicks ?? (opt.logX ? logTicks(x0, x1) : niceTicks(x0, x1, 6));
  for (const v of yt) {
    mk('line', { x1: M.l, x2: W - M.r, y1: Y(v), y2: Y(v), class: 'grid' }, g);
    mk('text', { x: M.l - 6, y: Y(v) + 4, 'text-anchor': 'end', class: 'tick' }, g).textContent = (opt.yFmt ?? fmt)(v);
  }
  for (const v of xt) {
    mk('line', { x1: X(v), x2: X(v), y1: H - M.b, y2: H - M.b + 4, class: 'axis' }, g);
    mk('text', { x: X(v), y: H - M.b + 16, 'text-anchor': 'middle', class: 'tick' }, g).textContent = (opt.xFmt ?? fmt)(v);
  }
  mk('line', { x1: M.l, x2: W - M.r, y1: H - M.b, y2: H - M.b, class: 'axis' }, g);
  if (opt.xLabel) mk('text', { x: (M.l + W - M.r) / 2, y: H - 6, 'text-anchor': 'middle', class: 'ax-label' }, g).textContent = opt.xLabel;
  if (opt.yLabel) mk('text', { x: 12, y: (M.t + H - M.b) / 2, transform: `rotate(-90 12 ${(M.t + H - M.b) / 2})`, 'text-anchor': 'middle', class: 'ax-label' }, g).textContent = opt.yLabel;

  // series
  const hover = [];
  opt.series.forEach((s) => {
    const d = s.data.filter((p) => Number.isFinite(p[1]) && (!opt.logY || p[1] > 0));
    if (s.type === 'bars') {
      const bw = s.width ?? (d.length > 1 ? Math.abs(X(d[1][0]) - X(d[0][0])) : 20);
      for (const p of d) {
        const x = X(p[0] - (s.binW ?? 0) / 2), w = s.binW ? X(p[0] + s.binW / 2) - x : bw;
        const r = mk('rect', { x: x + 1, y: Y(p[1]), width: Math.max(1, w - 2), height: Math.max(0, H - M.b - Y(p[1])), fill: s.color, rx: 2, opacity: 0.85 }, svg);
        hover.push({ x: X(p[0]), y: Y(p[1]), s, p, el: r });
      }
    } else if (s.type === 'line' || s.type === 'step') {
      let path = '';
      d.forEach((p, i) => {
        if (s.type === 'step' && i > 0) path += `L${X(p[0])},${Y(d[i - 1][1])}`;
        path += `${i ? 'L' : 'M'}${X(p[0])},${Y(p[1])}`;
      });
      mk('path', { d: path, fill: 'none', stroke: s.color, 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round', 'stroke-dasharray': s.dashed ? '6 4' : 'none' }, svg);
      if (s.hover !== false) d.forEach((p) => hover.push({ x: X(p[0]), y: Y(p[1]), s, p }));
    } else if (s.type === 'scatter') {
      for (const p of d) {
        if (p.length > 2 && Number.isFinite(p[2]) && Number.isFinite(p[3])) mk('line', { x1: X(p[0]), x2: X(p[0]), y1: Y(p[2]), y2: Y(p[3]), stroke: s.color, 'stroke-width': 1.5 }, svg);
        mk('circle', { cx: X(p[0]), cy: Y(p[1]), r: s.r ?? 4, fill: s.color, stroke: 'var(--surface)', 'stroke-width': 1.5 }, svg);
        hover.push({ x: X(p[0]), y: Y(p[1]), s, p });
      }
    }
  });

  // legend (≥ 2 series)
  if (opt.series.length > 1) {
    let lx = M.l;
    opt.series.forEach((s) => {
      const gg = mk('g', {}, svg);
      if (s.type === 'line' || s.type === 'step') mk('line', { x1: lx, x2: lx + 16, y1: 14, y2: 14, stroke: s.color, 'stroke-width': 2, 'stroke-dasharray': s.dashed ? '4 3' : 'none' }, gg);
      else mk('rect', { x: lx + 3, y: 9, width: 10, height: 10, rx: s.type === 'scatter' ? 5 : 2, fill: s.color }, gg);
      const t = mk('text', { x: lx + 21, y: 18, class: 'legend' }, gg); t.textContent = s.name;
      lx += 30 + t.getComputedTextLength();
    });
  }

  // hover: nearest point
  const tip = document.createElement('div'); tip.className = 'tip'; el.appendChild(tip);
  const cross = mk('line', { y1: M.t, y2: H - M.b, class: 'cross', visibility: 'hidden' }, svg);
  svg.addEventListener('mousemove', (ev) => {
    const r = svg.getBoundingClientRect(), mx = ev.clientX - r.left, my = ev.clientY - r.top;
    let best = null, bd = Infinity;
    for (const h of hover) { const dd = (h.x - mx) ** 2 + ((h.y - my) ** 2) * 0.15; if (dd < bd) { bd = dd; best = h; } }
    if (!best || bd > 3600) { tip.style.display = 'none'; cross.setAttribute('visibility', 'hidden'); return; }
    const sameX = hover.filter((h) => Math.abs(h.x - best.x) < 1.5);
    tip.innerHTML = `<b>${opt.xLabel ?? 'x'}: ${(opt.xFmt ?? fmt)(best.p[0])}</b>` +
      sameX.map((h) => `<div><i style="background:${h.s.color}"></i>${h.s.name ?? ''}: ${(opt.tipFmt ?? fmt)(h.p[1])}${h.p.length > 2 ? ` [${fmt(h.p[2])}, ${fmt(h.p[3])}]` : ''}</div>`).join('');
    tip.style.display = 'block';
    tip.style.left = Math.min(best.x + 12, W - 190) + 'px'; tip.style.top = Math.max(0, best.y - 20) + 'px';
    cross.setAttribute('x1', best.x); cross.setAttribute('x2', best.x); cross.setAttribute('visibility', 'visible');
  });
  svg.addEventListener('mouseleave', () => { tip.style.display = 'none'; cross.setAttribute('visibility', 'hidden'); });
}
