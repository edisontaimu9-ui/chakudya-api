// Nutrition Epidemiology Engine (POST /epidemiology/analyse, POST /epidemiology/counts, GET /epidemiology/reference).
// Turns a research dataset (or published counts) into the measures an epidemiologist reports, with the design deciding what is allowed:
//  - cross_sectional: prevalence with confidence intervals, prevalence ratio / difference / odds ratio, stratified prevalence
//  - cohort:          cumulative incidence (risk), risk ratio / difference / odds ratio, incidence rate and rate ratio when person-time is given
//  - case_control:    odds ratio only. Prevalence, risk, incidence and risk ratios are not estimable from sampled cases and controls and are refused
//  - stratified nutrition indicators (any numeric cut-off or category, e.g. age band, sex, district), Mantel-Haenszel pooled estimates
//    across strata with crude-versus-adjusted comparison and a heterogeneity test, and group means of continuous indicators
// Intervals: Wilson (default) or Clopper-Pearson exact for proportions, log (Katz) for risk ratios, Woolf for odds ratios, Wald for
// differences, Garwood exact for Poisson rates. A design effect can be supplied for cluster surveys; weights and clustering are not modelled.
// Nothing is stored and no database is read. Statistics live in src/epidemiologyStats.js. Research aid, not a diagnosis.

import { tQuantile, mean, sd } from "./longitudinalStats.js";
import { normQuantile, chi2Sf, wilson, clopperPearson, poissonExact, fisherExact } from "./epidemiologyStats.js";

export const SOURCE = "Standard epidemiological estimators: Wilson score and Clopper-Pearson intervals for proportions; Katz log method for risk ratios; Woolf method for odds ratios; Wald interval for risk differences; Mantel-Haenszel pooled odds ratio and risk ratio with the Robins-Breslow-Greenland and Greenland-Robins variances; Cochran-Mantel-Haenszel test; Woolf heterogeneity test; Garwood exact interval for Poisson rates (Rothman, Modern Epidemiology; Rothman and Greenland; Agresti, Categorical Data Analysis)";
export const DISCLAIMER = "Research aid for descriptive and analytic summaries, not a diagnosis or a causal conclusion. Estimates assume the sample is simple random unless a design effect is supplied; sampling weights, clustering and matching are not modelled.";

export const EPI_LIMITS = {
  max_records: 5000,
  max_strata_variables: 3,
  max_levels: 20,
  max_exposure_levels: 10,
  max_indicators: 10,
  max_means: 10,
  max_count_tables: 50,
  max_adjust_cells: 100,
};

export const DESIGNS = {
  cross_sectional: "Records are a sample of a population at one time. Estimates prevalence and prevalence ratios. Incidence is not estimable.",
  cohort: "Exposure groups are followed for new outcomes. Estimates cumulative incidence (risk), risk ratio and difference; with person-time, incidence rates and rate ratios.",
  case_control: "Cases and controls are sampled on outcome. Only the odds ratio is estimable. Prevalence, risk, incidence, risk ratio and risk difference are refused.",
};

const fail = (error) => ({ ok: false, error });
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const isNum = (x) => typeof x === "number" && Number.isFinite(x);
const rnd = (v, d = 4) => (isNum(v) ? Math.round(v * 10 ** d) / 10 ** d + 0 : v);
const pct = (v) => (isNum(v) ? rnd(v * 100, 2) : v);
const absent = (x) => x === undefined || x === null || x === "";
const MISSING_WORDS = new Set(["na", "n/a", "nan", "null", "."]);
const TRUE_WORDS = new Set(["true", "yes", "y", "1", "positive", "case", "exposed", "present"]);
const FALSE_WORDS = new Set(["false", "no", "n", "0", "negative", "control", "unexposed", "absent"]);

// ─── Options ────────────────────────────────────────────────────────────────

export function readOptions(body) {
  const o = { level: 0.95, ci_method: "wilson", deff: 1, rate_per: 1000 };
  if (!absent(body.confidence_level)) {
    const n = Number(body.confidence_level);
    if (!(n >= 0.5 && n <= 0.999)) return fail("confidence_level must be between 0.5 and 0.999 (default 0.95)");
    o.level = n;
  }
  if (!absent(body.ci_method)) {
    if (!["wilson", "exact"].includes(body.ci_method)) return fail("ci_method must be wilson or exact");
    o.ci_method = body.ci_method;
  }
  if (!absent(body.design_effect)) {
    const n = Number(body.design_effect);
    if (!(n >= 1 && n <= 20)) return fail("design_effect must be between 1 and 20 (1 = simple random sampling)");
    o.deff = n;
  }
  if (!absent(body.rate_per)) {
    const n = Number(body.rate_per);
    if (!(n > 0 && n <= 1e9)) return fail("rate_per must be a positive number (default 1000 person-time units)");
    o.rate_per = n;
  }
  o.alpha = 1 - o.level;
  o.z = normQuantile(1 - o.alpha / 2);
  o.sqrtDeff = Math.sqrt(o.deff);
  return { ok: true, o };
}

// ─── Estimators ─────────────────────────────────────────────────────────────

/** A proportion with its interval. A design effect shrinks the effective sample (k and n divided by it). */
export function proportion(k, n, o) {
  if (!(n > 0)) return { events: k, n, proportion: null, percent: null, ci_percent: null, ci_method: o.ci_method };
  const kk = k / o.deff;
  const nn = n / o.deff;
  const ci = o.ci_method === "exact" ? clopperPearson(kk, nn, o.alpha) : wilson(kk, nn, o.z);
  const out = { events: k, n, proportion: rnd(k / n, 5), percent: pct(k / n), ci_percent: ci.map(pct), ci_method: o.ci_method };
  if (n < 30 || Math.min(k, n - k) < 5) out.note = "Small denominator or fewer than 5 events or non-events: read the interval, not the point estimate";
  return out;
}

const ratioCi = (est, seLog, o) => [Math.exp(Math.log(est) - o.z * seLog * o.sqrtDeff), Math.exp(Math.log(est) + o.z * seLog * o.sqrtDeff)];

/** Two-by-two cells: a = exposed with outcome, b = exposed without, c = unexposed with outcome, d = unexposed without. */
function cellsOf(rowsExposed, rowsUnexposed) {
  const a = rowsExposed.filter((r) => r.out === 1).length;
  const c = rowsUnexposed.filter((r) => r.out === 1).length;
  return { a, b: rowsExposed.length - a, c, d: rowsUnexposed.length - c };
}

const NAMES = {
  cross_sectional: { ratio: "prevalence_ratio", diff: "prevalence_difference", or: "prevalence_odds_ratio", risk: "prevalence" },
  cohort: { ratio: "risk_ratio", diff: "risk_difference", or: "odds_ratio", risk: "risk" },
  case_control: { or: "odds_ratio" },
};

/** Effect measures from one 2x2 table. Zero cells get 0.5 added to every cell for the ratios (flagged); the difference never does. */
export function measures2x2(cell, design, o) {
  const { a, b, c, d } = cell;
  const n1 = a + b, n0 = c + d, n = n1 + n0;
  const names = NAMES[design];
  const out = { table: { a, b, c, d }, exposed: { n: n1, events: a }, unexposed: { n: n0, events: c } };
  if (n1 === 0 || n0 === 0) return { ...out, measures: null, not_estimable: "one exposure group has no records" };
  if (a + c === 0) return { ...out, measures: null, not_estimable: "no outcome events in either group" };
  if (b + d === 0) return { ...out, measures: null, not_estimable: "every record has the outcome" };
  const zeroCell = a === 0 || b === 0 || c === 0 || d === 0;
  const [A, B, C, D] = zeroCell ? [a + 0.5, b + 0.5, c + 0.5, d + 0.5] : [a, b, c, d];
  const N1 = A + B, N0 = C + D;
  const measures = {};
  const orEst = (A * D) / (B * C);
  const orSe = Math.sqrt(1 / A + 1 / B + 1 / C + 1 / D);
  measures[names.or] = { estimate: rnd(orEst), ci: ratioCi(orEst, orSe, o).map((x) => rnd(x)), se_log: rnd(orSe, 5) };
  if (design !== "case_control") {
    const r1 = A / N1, r0 = C / N0;
    const rr = r1 / r0;
    const rrSe = Math.sqrt(1 / A - 1 / N1 + 1 / C - 1 / N0);
    measures[names.ratio] = { estimate: rnd(rr), ci: ratioCi(rr, rrSe, o).map((x) => rnd(x)), se_log: rnd(rrSe, 5) };
    const p1 = a / n1, p0 = c / n0;
    const rdSe = Math.sqrt((p1 * (1 - p1)) / n1 + (p0 * (1 - p0)) / n0) * o.sqrtDeff;
    measures[names.diff] = rdSe > 0
      ? { estimate: pct(p1 - p0), ci: [pct(p1 - p0 - o.z * rdSe), pct(p1 - p0 + o.z * rdSe)], unit: "percentage points" }
      : { estimate: pct(p1 - p0), ci: null, unit: "percentage points", note: "zero variance (both groups at 0% or 100%)" };
    const ci = measures[names.ratio].ci;
    measures.attributable_fraction_exposed = rr > 1
      ? { estimate: pct((rr - 1) / rr), ci: [pct((ci[0] - 1) / ci[0]), pct((ci[1] - 1) / ci[1])], note: "share of the outcome among the exposed that is attributable to the exposure, if the association is causal" }
      : { estimate: null, note: "ratio is 1 or below: no attributable fraction" };
    const pe = n1 / n;
    measures.population_attributable_fraction = rr > 1 && design === "cross_sectional"
      ? { estimate: pct((pe * (rr - 1)) / (1 + pe * (rr - 1))), note: "point estimate; assumes the sample is representative and the association is causal and unconfounded" }
      : rr > 1 && design === "cohort"
        ? { estimate: pct((pe * (rr - 1)) / (1 + pe * (rr - 1))), note: "point estimate; valid only if the exposed share of the cohort matches the population" }
        : { estimate: null };
  }
  const exp = (n1 * (a + c)) / n;
  const chi = n > 0 ? (n * (a * d - b * c) ** 2) / (n1 * n0 * (a + c) * (b + d)) : 0;
  const tests = { chi_square: rnd(chi, 3), chi_square_p: o.deff > 1 ? rnd(chi2Sf(chi / o.deff, 1), 5) : rnd(chi2Sf(chi, 1), 5) };
  tests.fisher_exact_p = o.deff > 1 ? null : rnd(fisherExact(a, b, c, d), 5);
  if (o.deff > 1) tests.note = "chi-square p-value divided by the design effect; Fisher's exact test is not adjusted and is omitted";
  if (exp < 5 || (n1 * (b + d)) / n < 5 || (n0 * (a + c)) / n < 5 || (n0 * (b + d)) / n < 5) tests.sparse = "an expected count is below 5: prefer the Fisher exact p-value";
  const flags = [];
  if (zeroCell) flags.push("continuity_correction: a cell was zero, so 0.5 was added to every cell for the ratios");
  return { ...out, measures, tests, ...(flags.length ? { flags } : {}) };
}

// Mantel-Haenszel pooled estimates across strata. Strata with an empty exposure group contribute nothing.
function mantelHaenszel(cells, design, o) {
  const used = cells.filter((s) => s.a + s.b + s.c + s.d >= 2);
  if (used.length < 2) return { not_estimable: "needs at least 2 strata with 2 or more records" };
  let R = 0, S = 0, PR = 0, PSQR = 0, QS = 0;
  let rrNum = 0, rrDen = 0, rrVar = 0;
  let rdNum = 0, rdDen = 0, rdVar = 0;
  let cmhNum = 0, cmhVar = 0;
  for (const s of used) {
    const { a, b, c, d } = s;
    const n1 = a + b, n0 = c + d, n = n1 + n0, m1 = a + c, m0 = b + d;
    const Ri = (a * d) / n, Si = (b * c) / n, Pi = (a + d) / n, Qi = (b + c) / n;
    R += Ri; S += Si; PR += Pi * Ri; PSQR += Pi * Si + Qi * Ri; QS += Qi * Si;
    rrNum += (a * n0) / n; rrDen += (c * n1) / n;
    rrVar += (n1 * n0 * m1 - a * c * n) / (n * n);
    if (n1 > 0 && n0 > 0) {
      rdNum += ((n1 * n0) / n) * (a / n1 - c / n0);
      rdDen += (n1 * n0) / n;
      rdVar += (a * b * n0 ** 3 + c * d * n1 ** 3) / (n1 * n0 * n * n);
    }
    cmhNum += a - (n1 * m1) / n;
    cmhVar += (n1 * n0 * m1 * m0) / (n * n * (n - 1));
  }
  const out = { strata_used: used.length, measures: {} };
  const names = NAMES[design];
  if (R > 0 && S > 0) {
    const orMH = R / S;
    const varLn = PR / (2 * R * R) + PSQR / (2 * R * S) + QS / (2 * S * S);
    out.measures[names.or] = { estimate: rnd(orMH), ci: ratioCi(orMH, Math.sqrt(varLn), o).map((x) => rnd(x)) };
  } else out.measures[names.or] = { estimate: null, note: "not estimable: no stratum has both an exposed case and an unexposed non-case (or the reverse)" };
  if (design !== "case_control") {
    if (rrNum > 0 && rrDen > 0) {
      const rrMH = rrNum / rrDen;
      const varLn = rrVar / (rrNum * rrDen);
      out.measures[names.ratio] = { estimate: rnd(rrMH), ci: ratioCi(rrMH, Math.sqrt(varLn), o).map((x) => rnd(x)) };
    } else out.measures[names.ratio] = { estimate: null, note: "not estimable: no events in one exposure group across the strata" };
    if (rdDen > 0) {
      const rd = rdNum / rdDen;
      const se = Math.sqrt(rdVar) / rdDen * o.sqrtDeff;
      out.measures[names.diff] = { estimate: pct(rd), ci: se > 0 ? [pct(rd - o.z * se), pct(rd + o.z * se)] : null, unit: "percentage points" };
    }
  }
  if (cmhVar > 0) {
    const chi = cmhNum ** 2 / cmhVar;
    out.cochran_mantel_haenszel = { chi_square: rnd(chi, 3), p: rnd(chi2Sf(chi / o.deff, 1), 5), note: "tests association with the exposure after allowing for the strata; no continuity correction" + (o.deff > 1 ? "; divided by the design effect" : "") };
  }
  return out;
}

// Woolf-type homogeneity test of the stratum-specific log ratios.
function heterogeneity(cells, design, o) {
  const key = design === "case_control" ? "or" : "rr";
  const pts = [];
  for (const s of cells) {
    const { a, b, c, d } = s;
    if (a + b === 0 || c + d === 0 || a + c === 0 || b + d === 0) continue;
    const z = a === 0 || b === 0 || c === 0 || d === 0 ? 0.5 : 0;
    const [A, B, C, D] = [a + z, b + z, c + z, d + z];
    const est = key === "or" ? Math.log((A * D) / (B * C)) : Math.log(A / (A + B) / (C / (C + D)));
    const v = key === "or" ? 1 / A + 1 / B + 1 / C + 1 / D : 1 / A - 1 / (A + B) + 1 / C - 1 / (C + D);
    if (v > 0) pts.push([est, v]);
  }
  if (pts.length < 2) return { not_estimable: "needs at least 2 strata with both exposure groups and both outcomes" };
  const w = pts.map((p) => 1 / p[1]);
  const sw = w.reduce((x, y) => x + y, 0);
  const pooled = pts.reduce((acc, p, i) => acc + w[i] * p[0], 0) / sw;
  const chi = pts.reduce((acc, p, i) => acc + w[i] * (p[0] - pooled) ** 2, 0);
  return { test: "Woolf", measure: key === "or" ? "odds ratio" : "ratio of proportions", chi_square: rnd(chi, 3), df: pts.length - 1, p: rnd(chi2Sf(chi / o.deff, pts.length - 1), 5), note: "low power with few records per stratum: a large p-value does not prove the effect is the same in every stratum" };
}

function stratifiedBlock(levels, design, o) {
  // levels: [{ level, cell }]
  const crudeCell = levels.reduce((acc, l) => ({ a: acc.a + l.cell.a, b: acc.b + l.cell.b, c: acc.c + l.cell.c, d: acc.d + l.cell.d }), { a: 0, b: 0, c: 0, d: 0 });
  const per = levels.map((l) => ({ level: l.level, ...measures2x2(l.cell, design, o) }));
  const cells = levels.map((l) => l.cell);
  const mh = mantelHaenszel(cells, design, o);
  const crude = measures2x2(crudeCell, design, o);
  const out = { levels: per, mantel_haenszel: mh, heterogeneity: heterogeneity(cells, design, o) };
  const key = design === "case_control" ? "odds_ratio" : NAMES[design].ratio;
  const c = crude.measures?.[key]?.estimate;
  const m = mh.measures?.[key]?.estimate;
  if (isNum(c) && isNum(m) && m > 0) {
    const diff = ((c - m) / m) * 100;
    out.crude_vs_adjusted = { measure: key, crude: c, adjusted: m, percent_difference: rnd(diff, 1), possible_confounding: Math.abs(diff) > 10, rule: "a crude estimate more than 10% from the Mantel-Haenszel estimate suggests the stratifier confounds the association (rule of thumb)" };
  }
  return out;
}

// ─── Incidence rates ────────────────────────────────────────────────────────

export function rate(events, time, o) {
  if (!(time > 0)) return { events, person_time: time, rate: null, ci: null };
  const [lo, hi] = poissonExact(events / o.deff, o.alpha);
  const f = o.rate_per / time;
  return { events, person_time: rnd(time, 3), rate: rnd(events * f, 4), ci: [rnd(lo * o.deff * f, 4), rnd(hi * o.deff * f, 4)], per: o.rate_per, ci_method: "exact Poisson (Garwood)" };
}

export function rateMeasures(e1, t1, e0, t0, o) {
  const out = { exposed: rate(e1, t1, o), unexposed: rate(e0, t0, o) };
  if (!(t1 > 0 && t0 > 0)) return { ...out, measures: null, not_estimable: "an exposure group has no person-time" };
  if (e1 + e0 === 0) return { ...out, measures: null, not_estimable: "no events in either group" };
  const zero = e1 === 0 || e0 === 0;
  const A = zero ? e1 + 0.5 : e1, C = zero ? e0 + 0.5 : e0;
  const irr = (A / t1) / (C / t0);
  const se = Math.sqrt(1 / A + 1 / C);
  const f = o.rate_per;
  const ird = (e1 / t1 - e0 / t0) * f;
  const irdSe = Math.sqrt(e1 / t1 ** 2 + e0 / t0 ** 2) * f * o.sqrtDeff;
  out.measures = {
    rate_ratio: { estimate: rnd(irr), ci: ratioCi(irr, se, o).map((x) => rnd(x)) },
    rate_difference: irdSe > 0 ? { estimate: rnd(ird, 4), ci: [rnd(ird - o.z * irdSe, 4), rnd(ird + o.z * irdSe, 4)], per: f } : { estimate: rnd(ird, 4), ci: null, per: f },
  };
  if (zero) out.flags = ["continuity_correction: a group had no events, so 0.5 was added to both counts for the rate ratio"];
  return out;
}

function mhRateRatio(groups, o) {
  let num = 0, den = 0, v = 0, used = 0;
  for (const g of groups) {
    const T = g.t1 + g.t0;
    if (!(T > 0)) continue;
    used++;
    num += (g.e1 * g.t0) / T;
    den += (g.e0 * g.t1) / T;
    v += ((g.e1 + g.e0) * g.t1 * g.t0) / (T * T);
  }
  if (used < 2) return { not_estimable: "needs at least 2 strata with person-time" };
  if (!(num > 0 && den > 0)) return { not_estimable: "no events in one exposure group across the strata" };
  const est = num / den;
  return { strata_used: used, rate_ratio: { estimate: rnd(est), ci: ratioCi(est, Math.sqrt(v / (num * den)), o).map((x) => rnd(x)) } };
}

// ─── Variable rules ─────────────────────────────────────────────────────────

const RULE_KEYS = ["positive", "below", "at_or_below", "above", "at_or_above", "between"];

function missingValue(v, codes) {
  if (v === undefined || v === null) return true;
  if (typeof v === "string") {
    const s = v.trim();
    if (s === "" || MISSING_WORDS.has(s.toLowerCase())) return true;
  }
  return codes.some((c) => c === v || (typeof v === "string" && String(c) === v.trim()));
}

const toNumber = (v) => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN);
const norm = (v) => String(v).trim().toLowerCase();

/** A binary rule on one variable: returns { variable, text, code(record) -> 1 | 0 | null (missing) | "bad", negatives } */
function binaryRule(spec, path, codes) {
  if (!isObj(spec)) return fail(`${path} must be an object: { variable, positive? | below? | at_or_below? | above? | at_or_above? | between? }`);
  if (typeof spec.variable !== "string" || !spec.variable.trim()) return fail(`${path}.variable is required (a column name)`);
  const given = RULE_KEYS.filter((k) => !absent(spec[k]));
  if (given.length > 1) return fail(`${path}: send only one of ${RULE_KEYS.join(", ")}`);
  const variable = spec.variable.trim();
  const rule = { variable, seenNegative: new Map() };
  const count = (v) => { const k = String(v); if (rule.seenNegative.size < 12 || rule.seenNegative.has(k)) rule.seenNegative.set(k, (rule.seenNegative.get(k) || 0) + 1); };
  if (given.length === 0) {
    rule.text = `${variable}: yes/no, true/false or 1/0`;
    rule.code = (rec) => {
      const v = rec[variable];
      if (missingValue(v, codes)) return null;
      if (v === true || v === 1) return 1;
      if (v === false || v === 0) return 0;
      if (typeof v === "string") { const s = norm(v); if (TRUE_WORDS.has(s)) return 1; if (FALSE_WORDS.has(s)) return 0; }
      return "bad";
    };
    return { ok: true, rule };
  }
  const kind = given[0];
  if (kind === "positive") {
    const list = Array.isArray(spec.positive) ? spec.positive : [spec.positive];
    if (list.length === 0 || list.length > 50 || list.some((x) => !["string", "number", "boolean"].includes(typeof x))) return fail(`${path}.positive must be a value or a list of up to 50 values`);
    const pos = new Set(list.map(norm));
    let neg = null;
    if (!absent(spec.negative)) {
      const nl = Array.isArray(spec.negative) ? spec.negative : [spec.negative];
      if (nl.some((x) => !["string", "number", "boolean"].includes(typeof x))) return fail(`${path}.negative must be a value or a list of values`);
      neg = new Set(nl.map(norm));
      if ([...neg].some((x) => pos.has(x))) return fail(`${path}: a value cannot be both positive and negative`);
    }
    rule.text = `${variable} is ${list.map((x) => JSON.stringify(x)).join(" or ")}${neg ? `; negative: ${[...neg].join(", ")}` : "; every other recorded value is negative"}`;
    rule.code = (rec) => {
      const v = rec[variable];
      if (missingValue(v, codes)) return null;
      const s = norm(v);
      if (pos.has(s)) return 1;
      if (neg) return neg.has(s) ? 0 : "bad";
      count(s);
      return 0;
    };
    return { ok: true, rule };
  }
  const val = spec[kind];
  const wantsPair = kind === "between";
  if (wantsPair) {
    if (!Array.isArray(val) || val.length !== 2 || !val.every(isNum) || !(val[0] < val[1])) return fail(`${path}.between must be [low, high] with low < high (low is included, high is not)`);
  } else if (!isNum(val)) return fail(`${path}.${kind} must be a number`);
  const test = { below: (x) => x < val, at_or_below: (x) => x <= val, above: (x) => x > val, at_or_above: (x) => x >= val, between: (x) => x >= val?.[0] && x < val?.[1] }[kind];
  rule.text = `${variable} ${{ below: `< ${val}`, at_or_below: `<= ${val}`, above: `> ${val}`, at_or_above: `>= ${val}`, between: `>= ${val?.[0]} and < ${val?.[1]}` }[kind]}`;
  rule.code = (rec) => {
    const v = rec[variable];
    if (missingValue(v, codes)) return null;
    const x = toNumber(v);
    if (!Number.isFinite(x)) return "bad";
    return test(x) ? 1 : 0;
  };
  return { ok: true, rule };
}

/** A grouping variable: categories as recorded, or numeric bands from cutpoints. Returns { variable, levelOf(record) -> label | null | "bad", order } */
export function groupRule(spec, path, codes) {
  if (typeof spec === "string") spec = { variable: spec };
  if (!isObj(spec) || typeof spec.variable !== "string" || !spec.variable.trim()) return fail(`${path} must be a column name or { variable, cutpoints? }`);
  const variable = spec.variable.trim();
  const g = { variable, name: typeof spec.name === "string" && spec.name.trim() ? spec.name.trim().slice(0, 60) : variable };
  if (!absent(spec.cutpoints)) {
    const cp = spec.cutpoints;
    if (!Array.isArray(cp) || cp.length === 0 || cp.length >= EPI_LIMITS.max_levels || !cp.every(isNum) || cp.some((x, i) => i > 0 && !(x > cp[i - 1]))) return fail(`${path}.cutpoints must be 1 to ${EPI_LIMITS.max_levels - 1} increasing numbers (a cut-point starts the next band, e.g. [6, 24, 60])`);
    const labels = [`<${cp[0]}`, ...cp.slice(0, -1).map((x, i) => `${x} to <${cp[i + 1]}`), `${cp[cp.length - 1]}+`];
    g.order = labels;
    g.levelOf = (rec) => {
      const v = rec[variable];
      if (missingValue(v, codes)) return null;
      const x = toNumber(v);
      if (!Number.isFinite(x)) return "bad";
      let i = 0;
      while (i < cp.length && x >= cp[i]) i++;
      return labels[i];
    };
  } else {
    g.order = null;
    g.levelOf = (rec) => {
      const v = rec[variable];
      if (missingValue(v, codes)) return null;
      if (typeof v === "object") return "bad";
      return String(v).trim().slice(0, 60);
    };
  }
  return { ok: true, g };
}

const sortLevels = (levels, order) => (order ? order.filter((l) => levels.has(l)) : [...levels].sort((x, y) => (isNum(+x) && isNum(+y) && x !== "" && y !== "" ? +x - +y : x.localeCompare(y))));

// ─── The analysis ───────────────────────────────────────────────────────────

function groupRows(rows, key) {
  const m = new Map();
  for (const r of rows) {
    const k = r.strata[key];
    if (k === null || k === undefined) continue;
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(r);
  }
  return m;
}

function descriptiveBlock(rows, design, o) {
  const outcomeRows = rows.filter((r) => r.out !== null);
  const k = outcomeRows.filter((r) => r.out === 1).length;
  return { n: outcomeRows.length, ...proportion(k, outcomeRows.length, o) };
}

export function analyseRequest(body) {
  if (!isObj(body)) return fail("Send a JSON object: { design, records, outcome, exposure?, strata?, ... }");
  const design = body.design;
  if (!DESIGNS[design]) return fail(`'design' must be one of: ${Object.keys(DESIGNS).join(", ")}`);
  if (!Array.isArray(body.records) || body.records.length === 0) return fail("'records' must be a non-empty array of objects, one per participant");
  if (body.records.length > EPI_LIMITS.max_records) return fail(`at most ${EPI_LIMITS.max_records} records per request (${body.records.length} sent)`);
  const opt = readOptions(body);
  if (!opt.ok) return opt;
  const o = opt.o;
  let codes = [];
  if (!absent(body.missing_codes)) {
    if (!Array.isArray(body.missing_codes) || body.missing_codes.length > 20 || body.missing_codes.some((c) => !["string", "number"].includes(typeof c))) return fail("missing_codes must be a list of up to 20 numbers or strings (for example [-99, 999])");
    codes = body.missing_codes;
  }
  const oc = binaryRule(body.outcome, "outcome", codes);
  if (!oc.ok) return absent(body.outcome) ? fail("'outcome' is required: { variable, positive? | below? | at_or_above? ... }") : oc;
  const outcome = oc.rule;

  let exposure = null;
  let exposureGroup = null;
  if (!absent(body.exposure)) {
    const ex = body.exposure;
    if (isObj(ex) && !absent(ex.reference)) {
      const gr = groupRule({ variable: ex.variable, cutpoints: ex.cutpoints }, "exposure", codes);
      if (!gr.ok) return gr;
      if (!["string", "number", "boolean"].includes(typeof ex.reference)) return fail("exposure.reference must be one level of the exposure variable");
      exposureGroup = { ...gr.g, reference: String(ex.reference).trim() };
    } else {
      const er = binaryRule(ex, "exposure", codes);
      if (!er.ok) return er;
      exposure = er.rule;
    }
  }
  if (design === "case_control" && !exposure && !exposureGroup) return fail("a case_control analysis needs an 'exposure': the odds ratio is its only estimate");

  const strata = [];
  if (!absent(body.strata)) {
    if (!Array.isArray(body.strata) || body.strata.length === 0 || body.strata.length > EPI_LIMITS.max_strata_variables) return fail(`'strata' must be a list of 1 to ${EPI_LIMITS.max_strata_variables} variables`);
    for (let i = 0; i < body.strata.length; i++) {
      const gr = groupRule(body.strata[i], `strata[${i}]`, codes);
      if (!gr.ok) return gr;
      strata.push(gr.g);
    }
    if (new Set(strata.map((s) => s.name)).size !== strata.length) return fail("strata names must be different (give each a 'name' if the same variable is cut twice)");
  }
  let adjustFor = [];
  if (!absent(body.adjust_for)) {
    if (!Array.isArray(body.adjust_for) || body.adjust_for.length === 0) return fail("adjust_for must be a list of strata names");
    const names = new Set(strata.map((s) => s.name));
    for (const nme of body.adjust_for) if (!names.has(nme)) return fail(`adjust_for '${nme}' is not one of the strata (${[...names].join(", ") || "none given"})`);
    adjustFor = [...new Set(body.adjust_for)];
    if (!exposure && !exposureGroup) return fail("adjust_for needs an exposure");
  }

  const indicators = [];
  if (!absent(body.indicators)) {
    if (design === "case_control") return fail("indicators are proportions of the sample and are not estimable in a case_control design");
    if (!Array.isArray(body.indicators) || body.indicators.length === 0 || body.indicators.length > EPI_LIMITS.max_indicators) return fail(`'indicators' must be a list of 1 to ${EPI_LIMITS.max_indicators} binary indicators: { name, variable, below|... }`);
    for (let i = 0; i < body.indicators.length; i++) {
      const r = binaryRule(body.indicators[i], `indicators[${i}]`, codes);
      if (!r.ok) return r;
      r.rule.name = typeof body.indicators[i].name === "string" && body.indicators[i].name.trim() ? body.indicators[i].name.trim().slice(0, 60) : r.rule.variable;
      indicators.push(r.rule);
    }
  }
  const means = [];
  if (!absent(body.means)) {
    if (!Array.isArray(body.means) || body.means.length === 0 || body.means.length > EPI_LIMITS.max_means || body.means.some((m) => typeof m !== "string" || !m.trim())) return fail(`'means' must be a list of 1 to ${EPI_LIMITS.max_means} numeric column names`);
    means.push(...body.means.map((m) => m.trim()));
  }

  let ptVar = null;
  if (!absent(body.person_time)) {
    if (design !== "cohort") return fail("person_time is only used in a cohort design (incidence rates need follow-up time)");
    if (typeof body.person_time !== "string" || !body.person_time.trim()) return fail("person_time must be the name of a column holding each participant's follow-up time");
    ptVar = body.person_time.trim();
  }
  let baselineRule = null;
  if (!absent(body.baseline_outcome)) {
    if (design !== "cohort") return fail("baseline_outcome is only used in a cohort design (people who already have the outcome at baseline are not at risk of a new case)");
    const br = binaryRule(typeof body.baseline_outcome === "string" ? { variable: body.baseline_outcome } : body.baseline_outcome, "baseline_outcome", codes);
    if (!br.ok) return br;
    baselineRule = br.rule;
  }

  // ── Code every record ──
  const excluded = {};
  const examples = {};
  const bump = (reason, example) => { excluded[reason] = (excluded[reason] || 0) + 1; if (example !== undefined && !examples[reason]) examples[reason] = example; };
  const rows = [];
  let notObjects = 0;
  const levelSets = strata.map(() => new Set());
  const exLevels = new Set();
  for (let i = 0; i < body.records.length; i++) {
    const rec = body.records[i];
    if (!isObj(rec)) { notObjects++; continue; }
    const row = { out: null, ex: null, exLevel: null, strata: {}, pt: null, means: {}, ind: {} };
    const c = outcome.code(rec);
    if (c === "bad") { bump("outcome_unrecognised", rec[outcome.variable]); row.out = null; }
    else row.out = c;
    if (c === null) bump("outcome_missing");
    if (baselineRule) {
      const bc = baselineRule.code(rec);
      if (bc === 1) { bump("outcome_present_at_baseline"); continue; }
      if (bc === "bad") bump("baseline_outcome_unrecognised", rec[baselineRule.variable]);
    }
    if (exposure) {
      const e = exposure.code(rec);
      if (e === "bad") bump("exposure_unrecognised", rec[exposure.variable]);
      else if (e === null) bump("exposure_missing");
      row.ex = e === "bad" ? null : e;
    } else if (exposureGroup) {
      const l = exposureGroup.levelOf(rec);
      if (l === "bad") bump("exposure_unrecognised", rec[exposureGroup.variable]);
      else if (l === null) bump("exposure_missing");
      else { row.exLevel = l; exLevels.add(l); }
    }
    strata.forEach((s, j) => {
      const l = s.levelOf(rec);
      if (l === "bad") { bump(`stratum_${s.name}_unrecognised`, rec[s.variable]); row.strata[s.name] = null; }
      else if (l === null) { bump(`stratum_${s.name}_missing`); row.strata[s.name] = null; }
      else { row.strata[s.name] = l; levelSets[j].add(l); }
    });
    if (ptVar) {
      const t = toNumber(rec[ptVar]);
      if (missingValue(rec[ptVar], codes)) bump("person_time_missing");
      else if (!(t >= 0)) bump("person_time_invalid", rec[ptVar]);
      else row.pt = t;
    }
    indicators.forEach((r, j) => { const v = r.code(rec); if (v === "bad") bump(`indicator_${r.name}_unrecognised`, rec[r.variable]); row.ind[j] = v === "bad" ? null : v; });
    for (const m of means) { const t = toNumber(rec[m]); row.means[m] = Number.isFinite(t) && !missingValue(rec[m], codes) ? t : null; }
    rows.push(row);
  }
  if (notObjects) excluded.record_not_an_object = notObjects;
  if (rows.length === 0) return fail("no usable records: every record was excluded");
  if (!rows.some((r) => r.out !== null)) {
    const why = Object.entries(excluded).map(([k, v]) => `${k}: ${v}`).join(", ");
    return fail(`no record has a usable outcome (${why}${examples.outcome_unrecognised !== undefined ? `; for example ${JSON.stringify(examples.outcome_unrecognised)} was not recognised: say what counts as positive with outcome.positive or a numeric rule` : ""})`);
  }
  for (let j = 0; j < strata.length; j++) {
    if (levelSets[j].size > EPI_LIMITS.max_levels) return fail(`stratum '${strata[j].name}' has ${levelSets[j].size} levels (at most ${EPI_LIMITS.max_levels}); group it with cutpoints or recode it`);
  }
  if (exLevels.size > EPI_LIMITS.max_exposure_levels + 1) return fail(`exposure has ${exLevels.size} levels (at most ${EPI_LIMITS.max_exposure_levels} compared with the reference)`);
  if (exposureGroup && !exLevels.has(exposureGroup.reference)) return fail(`exposure.reference '${exposureGroup.reference}' does not occur in the data (levels found: ${[...exLevels].slice(0, 12).join(", ") || "none"})`);

  const warnings = [];
  const data = {
    design,
    design_note: DESIGNS[design],
    records: { received: body.records.length, usable: rows.length, excluded_reasons: excluded, ...(Object.keys(examples).length ? { example_unrecognised_values: examples } : {}) },
    definitions: { outcome: outcome.text, ...(exposure ? { exposure: exposure.text } : {}), ...(exposureGroup ? { exposure: `${exposureGroup.variable}: each level against '${exposureGroup.reference}'` } : {}), ...(strata.length ? { strata: strata.map((s) => ({ name: s.name, variable: s.variable, levels: s.order || "as recorded" })) } : {}) },
    options: { confidence_level: o.level, ci_method: o.ci_method, design_effect: o.deff },
  };
  if (outcome.seenNegative.size) data.definitions.outcome_negative_values_seen = Object.fromEntries(outcome.seenNegative);
  if (o.deff > 1) warnings.push(`Design effect ${o.deff} applied to intervals and p-values as supplied. Sampling weights and clustering are not modelled: estimates are unweighted.`);
  if (o.deff === 1 && design === "cross_sectional") warnings.push("Intervals assume simple random sampling. For a cluster survey, send design_effect from your survey software or the intervals will be too narrow.");

  const outRows = rows.filter((r) => r.out !== null);
  const caseControl = design === "case_control";

  // ── Overall ──
  if (!caseControl) {
    data.overall = { measure: NAMES[design].risk === "prevalence" ? "prevalence" : "cumulative incidence (risk)", ...descriptiveBlock(rows, design, o) };
    if (design === "cohort") data.overall.note = "A cumulative incidence is a risk over the whole follow-up. It is only a true risk if follow-up was complete and the same length for everyone; otherwise use person-time rates.";
  } else {
    const cases = outRows.filter((r) => r.out === 1).length;
    data.overall = { cases, controls: outRows.length - cases, note: "Case and control counts are set by the sampling, so no prevalence or risk is reported." };
  }

  // ── Person-time rates (cohort) ──
  const rateBlock = (subset) => {
    const ts = subset.filter((r) => r.out !== null && r.pt !== null);
    return { e: ts.filter((r) => r.out === 1).length, t: ts.reduce((a, r) => a + r.pt, 0), n: ts.length };
  };
  if (ptVar) {
    const r = rateBlock(rows);
    data.overall.incidence_rate = rate(r.e, r.t, o);
    data.overall.incidence_rate.n = r.n;
  }

  // ── Exposure comparisons ──
  const comparisons = [];
  const buildComparison = (label, exposedRows, refRows, extra = {}) => {
    const eRows = exposedRows.filter((r) => r.out !== null);
    const rRows = refRows.filter((r) => r.out !== null);
    const cell = cellsOf(eRows, rRows);
    const cmp = { ...extra, comparison: label, ...measures2x2(cell, design, o) };
    if (!caseControl) {
      cmp.exposed = { ...cmp.exposed, ...proportion(cell.a, cell.a + cell.b, o) };
      cmp.unexposed = { ...cmp.unexposed, ...proportion(cell.c, cell.c + cell.d, o) };
    } else {
      cmp.exposure_prevalence = { cases: proportion(cell.a, cell.a + cell.c, o), controls: proportion(cell.b, cell.b + cell.d, o), note: "share exposed among cases and among controls" };
    }
    if (ptVar && design === "cohort") {
      const re = rateBlock(exposedRows), rr = rateBlock(refRows);
      cmp.rates = rateMeasures(re.e, re.t, rr.e, rr.t, o);
    }
    // stratified analysis within this comparison
    if (strata.length) {
      cmp.stratified = {};
      for (const s of strata) {
        const em = groupRows(exposedRows.filter((r) => r.out !== null), s.name);
        const rm = groupRows(refRows.filter((r) => r.out !== null), s.name);
        const lv = sortLevels(new Set([...em.keys(), ...rm.keys()]), s.order);
        const levels = lv.map((l) => ({ level: l, cell: cellsOf(em.get(l) || [], rm.get(l) || []) }));
        const block = stratifiedBlock(levels, design, o);
        if (ptVar && design === "cohort") {
          const eg = groupRows(exposedRows, s.name), rg = groupRows(refRows, s.name);
          const groups = lv.map((l) => { const a = rateBlock(eg.get(l) || []), b = rateBlock(rg.get(l) || []); return { level: l, e1: a.e, t1: a.t, e0: b.e, t0: b.t }; });
          block.levels.forEach((x, i) => { x.rates = rateMeasures(groups[i].e1, groups[i].t1, groups[i].e0, groups[i].t0, o); });
          block.mantel_haenszel.rate_ratio = mhRateRatio(groups, o);
        }
        cmp.stratified[s.name] = block;
      }
      if (adjustFor.length) {
        const cellsKey = (r) => adjustFor.map((nme) => r.strata[nme]);
        const usable = (r) => cellsKey(r).every((v) => v !== null && v !== undefined);
        const combos = new Map();
        const add = (rowsIn, which) => { for (const r of rowsIn.filter((x) => x.out !== null && usable(x))) { const k = cellsKey(r).join(" | "); if (!combos.has(k)) combos.set(k, { e: [], r: [] }); combos.get(k)[which].push(r); } };
        add(exposedRows, "e"); add(refRows, "r");
        if (combos.size > EPI_LIMITS.max_adjust_cells) {
          cmp.adjusted = { not_estimable: `adjust_for makes ${combos.size} cells (at most ${EPI_LIMITS.max_adjust_cells}): use fewer or wider strata` };
        } else {
          const levels = [...combos.entries()].map(([k, v]) => ({ level: k, cell: cellsOf(v.e, v.r) }));
          const block = stratifiedBlock(levels, design, o);
          cmp.adjusted = { adjusted_for: adjustFor, cells: levels.length, mantel_haenszel: block.mantel_haenszel, heterogeneity: block.heterogeneity, ...(block.crude_vs_adjusted ? { crude_vs_adjusted: block.crude_vs_adjusted } : {}) };
        }
      }
    }
    return cmp;
  };

  if (exposure) {
    const ex = rows.filter((r) => r.ex === 1), un = rows.filter((r) => r.ex === 0);
    comparisons.push(buildComparison("exposed vs unexposed", ex, un));
  } else if (exposureGroup) {
    const ref = rows.filter((r) => r.exLevel === exposureGroup.reference);
    for (const l of sortLevels(exLevels, exposureGroup.order)) {
      if (l === exposureGroup.reference) continue;
      comparisons.push(buildComparison(`${l} vs ${exposureGroup.reference} (reference)`, rows.filter((r) => r.exLevel === l), ref, { level: l, reference: exposureGroup.reference }));
    }
    if (!exposureGroup.order && comparisons.length) warnings.push("Each level is compared with the reference level on its own; with several levels the p-values are not adjusted for multiple comparisons.");
  }
  if (comparisons.length) data.comparisons = comparisons;
  if (design === "case_control" && comparisons.length) warnings.push("Matched case-control studies need conditional analysis, which is not provided: for matched data this odds ratio is biased towards the null.");
  if ((exposure || exposureGroup) && design === "cross_sectional") warnings.push("A cross-sectional study cannot show that the exposure came before the outcome: read ratios as associations (prevalence ratios), not risks.");

  // ── Strata tables for the outcome ──
  if (strata.length) {
    data.by_stratum = {};
    for (const s of strata) {
      const m = groupRows(rows, s.name);
      const lv = sortLevels(new Set(m.keys()), s.order);
      const missing = rows.filter((r) => r.strata[s.name] === null || r.strata[s.name] === undefined).length;
      data.by_stratum[s.name] = {
        variable: s.variable,
        records_without_a_value: missing,
        levels: lv.map((l) => {
          const rs = m.get(l);
          if (caseControl) {
            const orr = rs.filter((r) => r.out !== null);
            const cs = orr.filter((r) => r.out === 1).length;
            return { level: l, cases: cs, controls: orr.length - cs };
          }
          const entry = { level: l, ...descriptiveBlock(rs, design, o) };
          if (ptVar) { const rb = rateBlock(rs); entry.incidence_rate = rate(rb.e, rb.t, o); }
          return entry;
        }),
      };
    }
  }

  // ── Extra binary indicators ──
  if (indicators.length) {
    data.indicators = indicators.map((r, j) => {
      const entry = { name: r.name, definition: r.text, overall: (() => { const rs = rows.filter((x) => x.ind[j] !== null); return { n: rs.length, ...proportion(rs.filter((x) => x.ind[j] === 1).length, rs.length, o) }; })() };
      if (strata.length) {
        entry.by_stratum = {};
        for (const s of strata) {
          const m = groupRows(rows, s.name);
          entry.by_stratum[s.name] = sortLevels(new Set(m.keys()), s.order).map((l) => { const rs = m.get(l).filter((x) => x.ind[j] !== null); return { level: l, n: rs.length, ...proportion(rs.filter((x) => x.ind[j] === 1).length, rs.length, o) }; });
        }
      }
      if (r.seenNegative.size) entry.negative_values_seen = Object.fromEntries(r.seenNegative);
      return entry;
    });
  }

  // ── Means of continuous indicators ──
  if (means.length) {
    const summary = (vals) => {
      const v = vals.filter(isNum);
      if (v.length === 0) return { n: 0, mean: null };
      if (v.length === 1) return { n: 1, mean: rnd(v[0], 3), sd: null, ci: null };
      const s = sd(v), m = mean(v), se = (s / Math.sqrt(v.length)) * o.sqrtDeff;
      const t = tQuantile(1 - o.alpha / 2, Math.max(1, v.length / o.deff - 1));
      return { n: v.length, mean: rnd(m, 3), sd: rnd(s, 3), ci: [rnd(m - t * se, 3), rnd(m + t * se, 3)] };
    };
    data.means = means.map((v) => {
      const entry = { variable: v, overall: summary(rows.map((r) => r.means[v])) };
      if (strata.length) {
        entry.by_stratum = {};
        for (const s of strata) {
          const m = groupRows(rows, s.name);
          entry.by_stratum[s.name] = sortLevels(new Set(m.keys()), s.order).map((l) => ({ level: l, ...summary(m.get(l).map((r) => r.means[v])) }));
        }
      }
      return entry;
    });
  }

  if (warnings.length) data.warnings = warnings;
  data.source = SOURCE;
  data.disclaimer = DISCLAIMER;
  return { ok: true, data };
}

// ─── Summary counts (published tables) ──────────────────────────────────────

const countOf = (v) => (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 1e9 ? v : null);

export function countsRequest(body) {
  if (!isObj(body)) return fail("Send a JSON object: { design, proportions?, table?, strata?, rates? }");
  if (!DESIGNS[body.design]) return fail(`'design' must be one of: ${Object.keys(DESIGNS).join(", ")}`);
  const design = body.design;
  const opt = readOptions(body);
  if (!opt.ok) return opt;
  const o = opt.o;
  if (absent(body.proportions) && absent(body.table) && absent(body.strata) && absent(body.rates)) return fail("send at least one of: proportions, table, strata, rates");
  const data = { design, design_note: DESIGNS[design], options: { confidence_level: o.level, ci_method: o.ci_method, design_effect: o.deff } };

  if (!absent(body.proportions)) {
    if (design === "case_control") return fail("proportions of the sample are not estimable in a case_control design");
    if (!Array.isArray(body.proportions) || body.proportions.length === 0 || body.proportions.length > EPI_LIMITS.max_count_tables) return fail(`'proportions' must be a list of 1 to ${EPI_LIMITS.max_count_tables} items: { label?, events, n }`);
    data.proportions = [];
    for (let i = 0; i < body.proportions.length; i++) {
      const p = body.proportions[i];
      const k = countOf(p?.events), n = countOf(p?.n);
      if (k === null || n === null || k > n || n === 0) return fail(`proportions[${i}] needs whole numbers with 0 <= events <= n and n > 0`);
      data.proportions.push({ label: typeof p.label === "string" ? p.label.slice(0, 80) : `#${i + 1}`, ...proportion(k, n, o) });
    }
  }
  const cellOf = (t, path) => {
    const a = countOf(t?.a), b = countOf(t?.b), c = countOf(t?.c), d = countOf(t?.d);
    if ([a, b, c, d].includes(null)) return fail(`${path} needs whole numbers a, b, c, d: a = exposed with the outcome, b = exposed without, c = unexposed with, d = unexposed without`);
    return { ok: true, cell: { a, b, c, d } };
  };
  if (!absent(body.table)) {
    const c = cellOf(body.table, "table");
    if (!c.ok) return c;
    data.table = measures2x2(c.cell, design, o);
    if (design !== "case_control") {
      data.table.exposed = { ...data.table.exposed, ...proportion(c.cell.a, c.cell.a + c.cell.b, o) };
      data.table.unexposed = { ...data.table.unexposed, ...proportion(c.cell.c, c.cell.c + c.cell.d, o) };
    }
  }
  if (!absent(body.strata)) {
    if (!Array.isArray(body.strata) || body.strata.length < 2 || body.strata.length > EPI_LIMITS.max_count_tables) return fail(`'strata' must be 2 to ${EPI_LIMITS.max_count_tables} tables: { label?, a, b, c, d }`);
    const levels = [];
    for (let i = 0; i < body.strata.length; i++) {
      const c = cellOf(body.strata[i], `strata[${i}]`);
      if (!c.ok) return c;
      levels.push({ level: typeof body.strata[i].label === "string" ? body.strata[i].label.slice(0, 80) : `stratum ${i + 1}`, cell: c.cell });
    }
    data.stratified = stratifiedBlock(levels, design, o);
  }
  if (!absent(body.rates)) {
    if (design !== "cohort") return fail("rates (events over person-time) are only used in a cohort design");
    const r = body.rates;
    const e1 = countOf(r?.events_exposed), e0 = countOf(r?.events_unexposed);
    const t1 = Number(r?.person_time_exposed), t0 = Number(r?.person_time_unexposed);
    if (e1 === null || e0 === null || !(t1 >= 0) || !(t0 >= 0)) return fail("rates needs whole numbers events_exposed, events_unexposed and non-negative person_time_exposed, person_time_unexposed");
    data.rates = rateMeasures(e1, t1, e0, t0, o);
  }
  data.source = SOURCE;
  data.disclaimer = DISCLAIMER;
  return { ok: true, data };
}

// ─── Reference ──────────────────────────────────────────────────────────────

const SECTIONS = {
  designs: () => DESIGNS,
  measures: () => ({
    prevalence: "events / n among records with a known outcome (cross_sectional). Cumulative incidence (cohort) is the same arithmetic over a follow-up period for people free of the outcome at baseline.",
    incidence_rate: "events / person-time, per rate_per units of person-time (default 1000). Cohort only; send person_time.",
    ratio: "risk ratio (cohort) or prevalence ratio (cross_sectional) = proportion with the outcome among the exposed / among the unexposed.",
    difference: "risk or prevalence difference in percentage points.",
    odds_ratio: "(a x d) / (b x c). The only estimate for case_control. Close to the risk ratio only when the outcome is rare (under about 10%).",
    attributable: "attributable fraction among the exposed (RR - 1) / RR; population attributable fraction pe(RR - 1) / (1 + pe(RR - 1)). Causal interpretation needs no confounding. Not given for case_control.",
    table_cells: "a = exposed with the outcome, b = exposed without, c = unexposed with, d = unexposed without",
  }),
  methods: () => ({
    proportion_ci: "Wilson score (default) or Clopper-Pearson exact (ci_method: exact)",
    risk_ratio_ci: "log method (Katz): exp(ln RR +/- z x sqrt(1/a - 1/n1 + 1/c - 1/n0))",
    odds_ratio_ci: "Woolf: exp(ln OR +/- z x sqrt(1/a + 1/b + 1/c + 1/d))",
    difference_ci: "Wald interval",
    rate_ci: "exact Poisson (Garwood) for a rate; log method for a rate ratio",
    zero_cells: "0.5 is added to every cell for ratios when any cell is zero, and the response says so. Differences are never corrected.",
    tests: "Pearson chi-square and Fisher's exact test (two-sided). Fisher is omitted when a design effect is supplied.",
    mantel_haenszel: "pooled odds ratio (Robins-Breslow-Greenland variance), pooled risk ratio and risk difference (Greenland-Robins variances), Cochran-Mantel-Haenszel test",
    heterogeneity: "Woolf test of whether the stratum-specific ratios differ. Low power: do not read a large p-value as proof of a common effect.",
    confounding: "crude and Mantel-Haenszel ratios more than 10% apart suggest the stratifier confounds the association (rule of thumb, not a test)",
    design_effect: "dividing the sample size by the design effect (and inflating standard errors by its square root) widens intervals for cluster surveys. Weights and clustering themselves are not modelled.",
  }),
  input: () => ({
    analyse: "POST /epidemiology/analyse: { design, records:[{...}], outcome, exposure?, strata?, adjust_for?, indicators?, means?, person_time?, baseline_outcome?, missing_codes?, confidence_level?, ci_method?, design_effect?, rate_per? }",
    outcome_and_exposure: "{ variable, positive: value|[values], negative?: value|[values] } or a numeric rule { variable, below | at_or_below | above | at_or_above | between: [low, high) }. With no rule the column is read as yes/no, true/false or 1/0; anything else is excluded and listed, never guessed. With positive and no negative, every other recorded value is negative and the values seen are listed in the response.",
    example_rules: { stunting: { variable: "haz", below: -2 }, anaemia: { variable: "hb_g_dl", below: 11 }, low_muac: { variable: "muac_mm", below: 125 }, wasted_by_text: { variable: "status", positive: ["wasted", "sam", "mam"] } },
    exposure_levels: "exposure: { variable, reference: 'value' } compares every other level with the reference level (up to 10 levels); cutpoints bands a numeric exposure",
    strata: "a list of up to 3: a column name, or { variable, name?, cutpoints?: [6, 24, 60] } for numeric bands. Each is analysed on its own",
    adjust_for: "strata names to adjust the comparison for jointly (cross-classified, up to 100 cells), by Mantel-Haenszel",
    indicators: "extra binary indicators: [{ name, variable, below|... }], prevalence overall and by stratum",
    means: "numeric columns summarised overall and by stratum: mean, SD, interval",
    person_time: "cohort: column of follow-up time per participant; gives incidence rates and rate ratios",
    baseline_outcome: "cohort: column that is positive when the participant already had the outcome at baseline; those records are left out of the risk set",
    counts: "POST /epidemiology/counts: { design, proportions?:[{label, events, n}], table?:{a,b,c,d}, strata?:[{label,a,b,c,d}], rates?:{events_exposed, person_time_exposed, events_unexposed, person_time_unexposed} } for published or tabulated numbers",
  }),
  limits: () => ({ ...EPI_LIMITS }),
};
export const REFERENCE_SECTION_IDS = Object.keys(SECTIONS);

export function epidemiologyReference(section) {
  if (section !== undefined && section !== null && section !== "") {
    if (!SECTIONS[section]) return fail(`'section' must be one of: ${REFERENCE_SECTION_IDS.join(", ")}`);
    return { ok: true, data: { section, [section]: SECTIONS[section]() } };
  }
  return { ok: true, data: { sections: REFERENCE_SECTION_IDS, ...Object.fromEntries(REFERENCE_SECTION_IDS.map((s) => [s, SECTIONS[s]()])), source: SOURCE, disclaimer: DISCLAIMER } };
}
