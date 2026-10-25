// Small, dependency-free statistics for the longitudinal outcomes engine (src/longitudinal.js).
// Pure functions, no I/O. Everything here is descriptive: means, spreads, confidence intervals and a least-squares trend.
// Student's t quantiles are computed from the regularised incomplete beta function, so intervals are right for the small
// numbers of visits and participants typical of follow-up studies (a fixed 1.96 would be too narrow).

const isNum = (x) => typeof x === "number" && Number.isFinite(x);

export const clean = (xs) => xs.filter(isNum);

export function mean(xs) {
  const v = clean(xs);
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}

/** Sample standard deviation (n - 1). null below 2 values. */
export function sd(xs) {
  const v = clean(xs);
  if (v.length < 2) return null;
  const m = mean(v);
  return Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / (v.length - 1));
}

/** Quantile by linear interpolation between order statistics (R type 7). p in [0, 1]. */
export function quantile(xs, p) {
  const v = clean(xs).sort((a, b) => a - b);
  if (!v.length) return null;
  const h = (v.length - 1) * p;
  const lo = Math.floor(h);
  const hi = Math.ceil(h);
  return v[lo] + (h - lo) * (v[hi] - v[lo]);
}

export const median = (xs) => quantile(xs, 0.5);

// ─── Student's t ────────────────────────────────────────────────────────────

// Natural log of the gamma function (Lanczos approximation, g = 7, n = 9).
const LANCZOS = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
function lnGamma(x) {
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - lnGamma(1 - x);
  const z = x - 1;
  let a = LANCZOS[0];
  const t = z + 7.5;
  for (let i = 1; i < 9; i++) a += LANCZOS[i] / (z + i);
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(a);
}

// Continued fraction for the incomplete beta function (modified Lentz).
function betaContinuedFraction(a, b, x) {
  const TINY = 1e-300;
  let c = 1;
  let d = 1 - ((a + b) * x) / (a + 1);
  if (Math.abs(d) < TINY) d = TINY;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 300; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((a + m2 - 1) * (a + m2));
    d = 1 + aa * d; if (Math.abs(d) < TINY) d = TINY;
    c = 1 + aa / c; if (Math.abs(c) < TINY) c = TINY;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (a + b + m) * x) / ((a + m2) * (a + m2 + 1));
    d = 1 + aa * d; if (Math.abs(d) < TINY) d = TINY;
    c = 1 + aa / c; if (Math.abs(c) < TINY) c = TINY;
    d = 1 / d;
    const delta = d * c;
    h *= delta;
    if (Math.abs(delta - 1) < 1e-14) break;
  }
  return h;
}

/** Regularised incomplete beta function I_x(a, b). */
export function incompleteBeta(x, a, b) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const front = Math.exp(lnGamma(a + b) - lnGamma(a) - lnGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  return x < (a + 1) / (a + b + 2)
    ? (front * betaContinuedFraction(a, b, x)) / a
    : 1 - (front * betaContinuedFraction(b, a, 1 - x)) / b;
}

/** P(T <= t) for Student's t with df degrees of freedom (df may be fractional, as in Welch). */
export function tCdf(t, df) {
  const x = df / (df + t * t);
  const tail = 0.5 * incompleteBeta(x, df / 2, 0.5);
  return t >= 0 ? 1 - tail : tail;
}

/** The t value with P(T <= t) = p. null when df <= 0. */
export function tQuantile(p, df) {
  if (!(df > 0) || !(p > 0) || !(p < 1)) return null;
  if (p === 0.5) return 0;
  if (p < 0.5) return -tQuantile(1 - p, df);
  let lo = 0;
  let hi = 1;
  while (tCdf(hi, df) < p && hi < 1e9) hi *= 2;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (tCdf(mid, df) < p) lo = mid; else hi = mid;
    if (hi - lo < 1e-12 * Math.max(1, hi)) break;
  }
  return (lo + hi) / 2;
}

// The 97.5% quantile is asked for thousands of times in a large cohort and the degrees of freedom are almost always whole numbers.
const T975 = new Map();
function t975(df) {
  if (!Number.isInteger(df)) return tQuantile(0.975, df);
  if (!T975.has(df)) T975.set(df, tQuantile(0.975, df));
  return T975.get(df);
}

// ─── Summaries ──────────────────────────────────────────────────────────────

/** n, mean, SD, SE and a 95% t interval for the mean. Interval is null below 2 values. */
export function meanSummary(xs) {
  const v = clean(xs);
  const n = v.length;
  if (!n) return { n: 0, mean: null, sd: null, se: null, ci95: null };
  const m = mean(v);
  if (n < 2) return { n, mean: m, sd: null, se: null, ci95: null };
  const s = sd(v);
  const se = s / Math.sqrt(n);
  const t = t975(n - 1);
  return { n, mean: m, sd: s, se, ci95: [m - t * se, m + t * se] };
}

/**
 * Least-squares line y = intercept + slope * x. Needs 2 or more points with at least 2 different x.
 * With exactly 2 points the slope is exact and has no standard error. With 3 or more it has an SE and a 95% interval.
 */
export function ols(xs, ys) {
  const pts = [];
  for (let i = 0; i < xs.length; i++) if (isNum(xs[i]) && isNum(ys[i])) pts.push([xs[i], ys[i]]);
  const n = pts.length;
  if (n < 2) return null;
  const mx = pts.reduce((a, p) => a + p[0], 0) / n;
  const my = pts.reduce((a, p) => a + p[1], 0) / n;
  const sxx = pts.reduce((a, p) => a + (p[0] - mx) ** 2, 0);
  if (sxx === 0) return null;
  const sxy = pts.reduce((a, p) => a + (p[0] - mx) * (p[1] - my), 0);
  const syy = pts.reduce((a, p) => a + (p[1] - my) ** 2, 0);
  const slope = sxy / sxx;
  const intercept = my - slope * mx;
  const out = { n, slope, intercept, se: null, ci95: null, r2: syy === 0 ? null : (sxy * sxy) / (sxx * syy) };
  if (n >= 3) {
    const sse = Math.max(0, syy - slope * sxy);
    const se = Math.sqrt(sse / (n - 2) / sxx);
    const t = t975(n - 2);
    out.se = se;
    out.ci95 = [slope - t * se, slope + t * se];
  }
  return out;
}

/** Welch's difference in means (a - b) with a 95% interval and Welch-Satterthwaite degrees of freedom. Needs 2+ per group. */
export function welchDifference(a, b) {
  const x = clean(a);
  const y = clean(b);
  if (x.length < 2 || y.length < 2) return null;
  const vx = sd(x) ** 2 / x.length;
  const vy = sd(y) ** 2 / y.length;
  const se = Math.sqrt(vx + vy);
  const diff = mean(x) - mean(y);
  if (se === 0) return { difference: diff, se: 0, df: null, ci95: [diff, diff] };
  const df = (vx + vy) ** 2 / (vx ** 2 / (x.length - 1) + vy ** 2 / (y.length - 1));
  const t = tQuantile(0.975, df);
  return { difference: diff, se, df, ci95: [diff - t * se, diff + t * se] };
}
