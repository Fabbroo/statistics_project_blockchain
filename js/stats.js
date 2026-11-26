// ============================================================================
//  stats.js — descriptive statistics, goodness-of-fit, and the probabilistic
//  models for (a) mining waiting times and (b) double-spend / history rewrite.
// ============================================================================

// ---------------------------------------------------------------- descriptive
export const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
export function variance(a) { const m = mean(a); return a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1); }
export const sd = (a) => Math.sqrt(variance(a));
export function quantile(sorted, q) {
  const pos = (sorted.length - 1) * q, lo = Math.floor(pos), hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

// ---------------------------------------------------------------- distributions
// Mining: each hash is a Bernoulli trial with success prob p = 2^-d.
//   attempts N ~ Geometric(p):  P(N = n) = (1-p)^(n-1) p,  E[N] = 1/p,  Var[N] = (1-p)/p²
//   P(success within n attempts) = 1 - (1-p)^n
//   For small p, N·p ≈ Exp(1)  and, with hash rate h, time T ≈ Exp(λ = h·p).
export const geomPmf = (n, p) => Math.exp((n - 1) * Math.log1p(-p)) * p;
export const geomCdf = (n, p) => 1 - Math.exp(n * Math.log1p(-p));
export const expCdf = (x, rate) => (x <= 0 ? 0 : 1 - Math.exp(-rate * x));
export const expPdf = (x, rate) => (x < 0 ? 0 : rate * Math.exp(-rate * x));
export const expQuantile = (u, rate) => -Math.log(1 - u) / rate;

/** One-sample Kolmogorov–Smirnov test (continuous CDF, parameters known a priori). */
export function ksTest(data, cdf) {
  const x = [...data].sort((a, b) => a - b), n = x.length;
  let D = 0;
  for (let i = 0; i < n; i++) {
    const F = cdf(x[i]);
    D = Math.max(D, (i + 1) / n - F, F - i / n);
  }
  const sn = Math.sqrt(n), lam = (sn + 0.12 + 0.11 / sn) * D;
  let p = 0;                                // Kolmogorov distribution tail
  for (let j = 1; j <= 100; j++) p += 2 * (-1) ** (j - 1) * Math.exp(-2 * j * j * lam * lam);
  return { D, p: Math.min(1, Math.max(0, p)), n };
}

/** Pearson chi-square goodness of fit on given bins with expected probabilities. */
export function chiSquare(observed, expectedProb) {
  const n = observed.reduce((s, x) => s + x, 0);
  let chi = 0, k = 0;
  observed.forEach((o, i) => { const e = n * expectedProb[i]; if (e > 0) { chi += (o - e) ** 2 / e; k++; } });
  const df = k - 1;
  return { chi, df, p: 1 - gammaPLower(df / 2, chi / 2) };
}
// regularized lower incomplete gamma (series / continued fraction)
function gammaPLower(a, x) {
  if (x <= 0) return 0;
  const gln = lgamma(a);
  if (x < a + 1) {
    let sum = 1 / a, del = sum, ap = a;
    for (let n = 0; n < 500; n++) { ap++; del *= x / ap; sum += del; if (Math.abs(del) < Math.abs(sum) * 1e-14) break; }
    return sum * Math.exp(-x + a * Math.log(x) - gln);
  }
  let b = x + 1 - a, c = 1e300, d = 1 / b, h = d;
  for (let i = 1; i < 500; i++) {
    const an = -i * (i - a); b += 2;
    d = an * d + b; if (Math.abs(d) < 1e-300) d = 1e-300;
    c = b + an / c; if (Math.abs(c) < 1e-300) c = 1e-300;
    d = 1 / d; const del = d * c; h *= del; if (Math.abs(del - 1) < 1e-14) break;
  }
  return 1 - Math.exp(-x + a * Math.log(x) - gln) * h;
}
export function lgamma(x) {
  const c = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
  let y = x, tmp = x + 5.5; tmp -= (x + 0.5) * Math.log(tmp);
  let ser = 1.000000000190015;
  for (const ci of c) ser += ci / ++y;
  return -tmp + Math.log((2.5066282746310005 * ser) / x);
}

/** Histogram with equal-width bins on [lo, hi]. */
export function histogram(data, bins, lo, hi) {
  const w = (hi - lo) / bins, counts = new Array(bins).fill(0);
  for (const x of data) { const i = Math.min(bins - 1, Math.floor((x - lo) / w)); if (i >= 0) counts[i]++; }
  return { counts, edges: Array.from({ length: bins + 1 }, (_, i) => lo + i * w), w };
}

/** 95% CI for a mean (normal approximation). */
export const meanCI = (a) => { const m = mean(a), h = 1.96 * sd(a) / Math.sqrt(a.length); return [m - h, m + h]; };
/** Wilson score interval for a proportion */
export function wilson(k, n, z = 1.96) {
  if (n === 0) return [0, 1];
  const ph = k / n, den = 1 + z * z / n, c = (ph + z * z / (2 * n)) / den;
  const h = (z * Math.sqrt(ph * (1 - ph) / n + z * z / (4 * n * n))) / den;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}

// ---------------------------------------------------------------- attack models
// Honest miners hold share p, attacker q = 1-p. The merchant waits z confirmations.
// "lead" = how many blocks the attacker must be AHEAD to win (0 = catching up / tie,
// as in Nakamoto's paper; 1 = strictly longer chain, as in real fork choice).

/** a(k): probability that a random walk with up-prob q ever climbs k steps (gambler's ruin). */
const catchUp = (k, q) => (k <= 0 ? 1 : q >= 0.5 ? 1 : (q / (1 - q)) ** k);

/** Model 1 — pure gambler's ruin: attacker starts z (+lead) blocks behind, no pre-mining. */
export const gamblersRuin = (q, z, lead = 0) => catchUp(z + lead, q);

/** Model 2 — Nakamoto (2008): attacker progress during the z confirmations ~ Poisson(z·q/p). */
export function nakamoto(q, z, lead = 0) {
  if (q >= 0.5) return 1;
  if (z === 0) return catchUp(lead, q);
  const p = 1 - q, lam = (z * q) / p;
  // P = Σ_k Pois(k; λ)·a(z+lead−k), summed directly (no "1 − Σ" cancellation); log-space terms avoid underflow
  let P = 0;
  const kMax = Math.max(z + lead, Math.ceil(lam + 20 * Math.sqrt(lam) + 50));
  for (let k = 0; k <= kMax; k++) P += Math.exp(k * Math.log(lam) - lam - lgamma(k + 1)) * catchUp(z + lead - k, q);
  return Math.min(1, P);
}

/** Model 3 — Rosenfeld (2014) closed form (lead = 0): attacker blocks ~ NegBinomial(z, p). */
export function rosenfeld(q, z) {
  if (q >= 0.5) return 1;
  if (z === 0) return 1;
  const p = 1 - q;
  let s = 0;
  for (let m = 0; m <= z; m++) s += Math.exp(lbinom(m + z - 1, m)) * (p ** z * q ** m - q ** z * p ** m);
  return Math.min(1, Math.max(0, 1 - s));
}
/** Model 3' — the same negative-binomial model, summed numerically, any lead. */
export function negBinomial(q, z, lead = 0) {
  if (q >= 0.5) return 1;
  if (z === 0) return catchUp(lead, q);
  const p = 1 - q;
  let tot = 0;
  for (let m = 0; m < 5000; m++) {
    const pm = Math.exp(lbinom(m + z - 1, m) + z * Math.log(p) + m * Math.log(q));
    tot += pm * catchUp(z + lead - m, q);
    if (m > z && pm < 1e-16) break;
  }
  return Math.min(1, tot);
}
const lbinom = (n, k) => lgamma(n + 1) - lgamma(k + 1) - lgamma(n - k + 1);

/**
 * Model 4 — Monte Carlo simulation of the block race.
 *  Phase 1: blocks are found one at a time; each is the attacker's with prob q,
 *           until the honest chain has z confirmations (attacker has m).
 *  Phase 2: the race continues until the attacker is `lead` ahead/level (success),
 *           falls `giveUpDeficit` behind, or `horizon` further blocks were found (failure).
 */
export function monteCarlo(q, z, { trials = 20000, lead = 0, horizon = Infinity, giveUpDeficit = 60 } = {}) {
  let wins = 0;
  for (let t = 0; t < trials; t++) {
    let h = 0, m = 0;
    while (h < z) { if (Math.random() < q) m++; else h++; }
    let deficit = z - m + lead, steps = 0;
    while (deficit > 0 && deficit < giveUpDeficit && steps < horizon) {
      deficit += Math.random() < q ? -1 : 1; steps++;
    }
    if (deficit <= 0) wins++;
  }
  return { p: wins / trials, ci: wilson(wins, trials), wins, trials };
}
