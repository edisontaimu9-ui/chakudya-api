// Dependency-free statistics for the nutrition epidemiology engine (src/epidemiology.js). Pure functions, no I/O.
// Everything is built from the regularised incomplete gamma and beta functions, so normal, chi-square, exact binomial
// (Clopper-Pearson) and exact Poisson (Garwood) results are right at the small counts typical of nutrition surveys.

import { incompleteBeta } from "./longitudinalStats.js";

const LANCZOS = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
export function lnGamma(x) {
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - lnGamma(1 - x);
  const z = x - 1;
  let a = LANCZOS[0];
  const t = z + 7.5;
  for (let i = 1; i < 9; i++) a += LANCZOS[i] / (z + i);
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(a);
}

const TINY = 1e-300;

/** Regularised lower incomplete gamma P(a, x). */
export function gammaP(a, x) {
  if (!(x > 0)) return 0;
  if (x >= a + 1) return 1 - gammaQ(a, x);
  let ap = a;
  let sum = 1 / a;
  let del = sum;
  for (let n = 0; n < 1000; n++) {
    ap += 1;
    del *= x / ap;
    sum += del;
    if (Math.abs(del) < Math.abs(sum) * 1e-16) break;
  }
  return sum * Math.exp(-x + a * Math.log(x) - lnGamma(a));
}

/** Regularised upper incomplete gamma Q(a, x) = 1 - P(a, x). */
export function gammaQ(a, x) {
  if (!(x > 0)) return 1;
  if (x < a + 1) return 1 - gammaP(a, x);
  let b = x + 1 - a;
  let c = 1 / TINY;
  let d = 1 / b;
  let h = d;
  for (let i = 1; i < 1000; i++) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b; if (Math.abs(d) < TINY) d = TINY;
    c = b + an / c; if (Math.abs(c) < TINY) c = TINY;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 1e-16) break;
  }
  return Math.exp(-x + a * Math.log(x) - lnGamma(a)) * h;
}

export function normCdf(x) {
  const t = (x * x) / 2;
  return x >= 0 ? 0.5 + 0.5 * gammaP(0.5, t) : 0.5 * gammaQ(0.5, t);
}

/** Standard normal quantile, p in (0, 1). Bisection on normCdf: exact to about 1e-12. */
export function normQuantile(p) {
  if (!(p > 0 && p < 1)) return NaN;
  let lo = -12;
  let hi = 12;
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    if (normCdf(mid) < p) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

/** Upper-tail probability of a chi-square statistic. */
export function chi2Sf(x, df) {
  if (!(df > 0)) return null;
  return x <= 0 ? 1 : gammaQ(df / 2, x / 2);
}

function bisect(f, lo, hi, increasing) {
  // finds x in [lo, hi] with f(x) = 0; f is increasing or decreasing in x
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    const v = f(mid);
    if (increasing ? v < 0 : v > 0) lo = mid; else hi = mid;
    if (hi - lo < 1e-14 * Math.max(1, Math.abs(hi))) break;
  }
  return (lo + hi) / 2;
}

function betaQuantile(p, a, b) {
  return bisect((x) => incompleteBeta(x, a, b) - p, 0, 1, true);
}

/** Wilson score interval for k events in n. */
export function wilson(k, n, z) {
  if (!(n > 0)) return null;
  const p = k / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return [Math.max(0, centre - half), Math.min(1, centre + half)];
}

/** Clopper-Pearson exact interval. k and n may be non-integer when a design effect has been applied. */
export function clopperPearson(k, n, alpha) {
  if (!(n > 0)) return null;
  const lo = k <= 0 ? 0 : betaQuantile(alpha / 2, k, n - k + 1);
  const hi = k >= n ? 1 : betaQuantile(1 - alpha / 2, k + 1, n - k);
  return [lo, hi];
}

/** Exact (Garwood) interval for a Poisson count k. Returns the interval for the expected count; divide by person-time for a rate. */
export function poissonExact(k, alpha) {
  const top = k + 10 * Math.sqrt(k + 1) + 20;
  const lo = k <= 0 ? 0 : bisect((m) => gammaP(k, m) - alpha / 2, 0, top, true);
  const hi = bisect((m) => gammaQ(k + 1, m) - alpha / 2, 0, top * 2, false);
  return [lo, hi];
}

const lnFact = (n) => lnGamma(n + 1);

/** Fisher's exact test, two-sided (sum of tables no more likely than the observed one). */
export function fisherExact(a, b, c, d) {
  const n1 = a + b, n0 = c + d, m1 = a + c, n = n1 + n0;
  if (n === 0 || n1 === 0 || n0 === 0 || m1 === 0 || m1 === n) return 1;
  const lnC = (nn, kk) => lnFact(nn) - lnFact(kk) - lnFact(nn - kk);
  const denom = lnC(n, m1);
  const pmf = (x) => Math.exp(lnC(n1, x) + lnC(n0, m1 - x) - denom);
  const pObs = pmf(a);
  let p = 0;
  for (let x = Math.max(0, m1 - n0); x <= Math.min(n1, m1); x++) {
    const px = pmf(x);
    if (px <= pObs * (1 + 1e-7)) p += px;
  }
  return Math.min(1, p);
}

/** Exact two-sided binomial test of k successes in n trials against probability p0 (sum of outcomes no more likely than the observed one). */
export function binomialTwoSided(k, n, p0) {
  if (!(n > 0) || !(p0 > 0 && p0 < 1)) return null;
  const lnPmf = (x) => lnGamma(n + 1) - lnGamma(x + 1) - lnGamma(n - x + 1) + x * Math.log(p0) + (n - x) * Math.log(1 - p0);
  const obs = lnPmf(k);
  let p = 0;
  for (let x = 0; x <= n; x++) {
    const l = lnPmf(x);
    if (l <= obs + 1e-9) p += Math.exp(l);
  }
  return Math.min(1, p);
}
