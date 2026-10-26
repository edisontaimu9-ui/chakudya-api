// Malnutrition Research Engine (POST /malnutrition/analyse, GET /malnutrition/reference).
// Population-level summaries of child malnutrition from survey or study data, using the WHO growth standards and standard case definitions:
//  - stunting (height-for-age), underweight (weight-for-age), wasting and overweight (weight-for-height), thinness and overweight at 5 to 19
//    years (BMI-for-age), each with moderate and severe parts, a confidence interval, and for children under 5 the UNICEF/WHO/World Bank
//    prevalence level (very low to very high)
//  - acute malnutrition by weight-for-height, by MUAC (115 and 125 mm), by oedema, and combined (GAM and SAM), and how WHZ and MUAC overlap
//  - concurrent wasting and stunting, and the Composite Index of Anthropometric Failure (CIAF: Svedberg's six groups plus underweight only)
//  - mean z-scores with intervals, by age group, sex and any column you name, with a chi-square test for difference between groups
//  - z-scores worked out from weight, length/height, MUAC and age with the same WHO classifiers as GET /growth/assess, or taken from
//    z-score columns you supply (for secondary analysis of survey files, with a scale such as 100 and missing codes)
//  - implausible values excluded by the WHO flexible limits (or against the survey mean) and every exclusion counted
// Measurement validation and z-scores come from the data quality engine (src/dataQuality.js), which in turn runs the /research/harmonise rules.
// Nothing is stored and nothing is corrected. Research aid, not a diagnosis or a clinical classification.

import { auditRequest } from "./dataQuality.js";
import { proportion, readOptions as readCiOptions, groupRule } from "./epidemiology.js";
import { IMPLAUSIBLE_Z } from "./longitudinal.js";
import { tQuantile, mean, sd } from "./longitudinalStats.js";
import { chi2Sf } from "./epidemiologyStats.js";

export const SOURCE = "WHO Child Growth Standards (0-5 years) and WHO 2007 growth reference (5-19 years) through the classifiers behind GET /growth/assess; WHO definitions of stunting, underweight, wasting and overweight (z < -2 or > +2, severe < -3); WHO/UNICEF 2013 and 2009 case definitions of severe and global acute malnutrition (WHZ, MUAC 115 and 125 mm, bilateral oedema); UNICEF/WHO/World Bank prevalence thresholds for stunting, wasting and overweight in children under 5 (de Onis et al. 2019, Public Health Nutrition; WHO Nutrition Landscape Information System); Composite Index of Anthropometric Failure (Svedberg 2000, Nandy et al. 2005); WHO flexible z-score limits";
export const DISCLAIMER = "Research aid for population-level summaries, not a diagnosis or a clinical classification of any child. Intervals assume simple random sampling unless design_effect is supplied; sampling weights and clustering are not modelled, so prevalences from a weighted survey will not match published weighted estimates.";

export const MAL_LIMITS = { max_records: 2000, max_strata_variables: 3, max_levels: 20 };
const DEFAULTS = { age_range: [0, 59], flag_rule: "who", z_source: "auto", z_tolerance: 0.1, include_table: false };
const Z_KEYS = ["haz", "waz", "whz", "baz"];
const MUAC_SEVERE_CM = 11.5;
const MUAC_MODERATE_CM = 12.5;
const MUAC_MIN_MONTHS = 6;

// Prevalence thresholds, percent: below t[0] very low, below t[1] low, below t[2] medium, below t[3] high, otherwise very high.
export const JME_THRESHOLDS = {
  stunting: [2.5, 10, 20, 30],
  wasting: [2.5, 5, 10, 15],
  overweight_whz: [2.5, 5, 10, 15],
};
const LEVELS = ["very low", "low", "medium", "high", "very high"];
const jmeLevel = (id, pct) => (JME_THRESHOLDS[id] && Number.isFinite(pct) ? LEVELS[JME_THRESHOLDS[id].filter((t) => pct >= t).length] : null);

// moderate / severe (or overweight / obesity) tests per indicator. any = either part.
export const INDICATORS = [
  { id: "stunting", z: "haz", ages: [0, 228], label: "Stunting", definition: "height-for-age z < -2 (severe < -3)", state: (z) => (z < -3 ? 2 : z < -2 ? 1 : 0), parts: ["moderate (-3 <= z < -2)", "severe (z < -3)"] },
  { id: "underweight", z: "waz", ages: [0, 120], label: "Underweight", definition: "weight-for-age z < -2 (severe < -3); the WHO reference covers birth to 10 years", state: (z) => (z < -3 ? 2 : z < -2 ? 1 : 0), parts: ["moderate (-3 <= z < -2)", "severe (z < -3)"] },
  { id: "wasting", z: "whz", ages: [0, 59], label: "Wasting", definition: "weight-for-length/height z < -2 (severe < -3); birth to 59 months", state: (z) => (z < -3 ? 2 : z < -2 ? 1 : 0), parts: ["moderate (-3 <= z < -2)", "severe (z < -3)"] },
  { id: "overweight_whz", z: "whz", ages: [0, 59], label: "Overweight (under 5)", definition: "weight-for-length/height z > +2; 'obesity' part is z > +3; birth to 59 months", state: (z) => (z > 3 ? 2 : z > 2 ? 1 : 0), parts: ["above +2 up to +3", "above +3"] },
  { id: "thinness", z: "baz", ages: [60, 228], label: "Thinness (5 to 19 years)", definition: "BMI-for-age z < -2 (severe thinness < -3); 60 to 228 months", state: (z) => (z < -3 ? 2 : z < -2 ? 1 : 0), parts: ["thinness (-3 <= z < -2)", "severe thinness (z < -3)"] },
  { id: "overweight_baz", z: "baz", ages: [60, 228], label: "Overweight (5 to 19 years)", definition: "BMI-for-age z > +1 (obesity > +2); 60 to 228 months", state: (z) => (z > 2 ? 2 : z > 1 ? 1 : 0), parts: ["overweight (+1 to +2)", "obesity (above +2)"] },
];
const CORE = ["stunting", "underweight", "wasting", "overweight_whz", "thinness", "overweight_baz"];

export const CIAF_GROUPS = {
  A: "no failure",
  B: "wasting only",
  C: "wasting and underweight",
  D: "wasting, stunting and underweight",
  E: "stunting and underweight",
  F: "stunting only",
  Y: "underweight only",
};
const ciafGroup = (w, s, u) => (w ? (s ? "D" : u ? "C" : "B") : s ? (u ? "E" : "F") : u ? "Y" : "A");

const fail = (error) => ({ ok: false, error });
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const isNum = (x) => typeof x === "number" && Number.isFinite(x);
const rnd = (v, d = 2) => (isNum(v) ? Math.round(v * 10 ** d) / 10 ** d + 0 : v);
const absent = (x) => x === undefined || x === null || x === "";

const AGE_BANDS = [[0, 5], [6, 11], [12, 23], [24, 35], [36, 47], [48, 59], [60, 119], [120, 228]];
const bandLabel = ([a, b]) => (b === 228 ? "120 months or more" : `${a} to ${b} months`);
const bandOf = (m) => AGE_BANDS.find(([a, b]) => m >= a && m <= b);

const TRUE_WORDS = new Set(["true", "yes", "y", "1", "present", "positive"]);
const FALSE_WORDS = new Set(["false", "no", "n", "0", "absent", "negative", "none"]);
const MISSING_WORDS = new Set(["", "na", "n/a", "nan", "null", "."]);

/** oedema column: yes/no words, booleans, or a grade (0 = none, 1 or more = present). Returns true, false, null (missing) or "bad". */
function parseOedema(v, codes) {
  if (v === undefined || v === null) return null;
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return codes.includes(v) ? null : Number.isFinite(v) ? v > 0 : "bad";
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    if (MISSING_WORDS.has(s) || codes.some((c) => String(c) === s)) return null;
    if (TRUE_WORDS.has(s)) return true;
    if (FALSE_WORDS.has(s)) return false;
    const n = Number(s);
    if (Number.isFinite(n)) return n > 0;
  }
  return "bad";
}

function readOptions(raw) {
  const o = { ...DEFAULTS };
  if (absent(raw)) return { ok: true, o };
  if (!isObj(raw)) return fail("'options' must be an object");
  const bad = (m) => fail(`options.${m}`);
  if (!absent(raw.age_range)) { const r = raw.age_range; if (!Array.isArray(r) || r.length !== 2 || !r.every(Number.isInteger) || !(r[0] >= 0 && r[0] <= r[1] && r[1] <= 228)) return bad("age_range must be [from, to] in whole months, 0 <= from <= to <= 228"); o.age_range = r; }
  if (!absent(raw.flag_rule)) { if (!["who", "survey_mean", "both"].includes(raw.flag_rule)) return bad("flag_rule must be who, survey_mean or both"); o.flag_rule = raw.flag_rule; }
  if (!absent(raw.z_source)) { if (!["auto", "supplied", "recomputed"].includes(raw.z_source)) return bad("z_source must be auto, supplied or recomputed"); o.z_source = raw.z_source; }
  if (!absent(raw.z_tolerance)) { const n = Number(raw.z_tolerance); if (!(n >= 0.01 && n <= 1)) return bad("z_tolerance must be between 0.01 and 1"); o.z_tolerance = n; }
  if (!absent(raw.include_table)) { if (typeof raw.include_table !== "boolean") return bad("include_table must be true or false"); o.include_table = raw.include_table; }
  return { ok: true, o };
}

// ─── Summaries ──────────────────────────────────────────────────────────────

function zSummary(xs, o) {
  const n = xs.length;
  if (n === 0) return { n: 0 };
  const m = mean(xs);
  if (n < 2) return { n, mean: rnd(m, 3) };
  const s = sd(xs);
  const se = (s / Math.sqrt(n)) * o.sqrtDeff;
  const t = tQuantile(1 - o.alpha / 2, Math.max(1, n / o.deff - 1));
  return { n, mean: rnd(m, 3), sd: rnd(s, 3), ci: [rnd(m - t * se, 3), rnd(m + t * se, 3)] };
}

function prev(cases, n, o) {
  const p = proportion(cases, n, o);
  return { n: p.n, cases: p.events, percent: p.percent, ci_percent: p.ci_percent, ...(p.note ? { note: p.note } : {}) };
}

/** One indicator among the children it applies to. */
function indicatorBlock(spec, kids, o, scope) {
  const eligible = kids.filter((k) => isNum(k.z[spec.z]) && k.ageMonths >= spec.ages[0] && k.ageMonths <= spec.ages[1]);
  const states = eligible.map((k) => spec.state(k.z[spec.z]));
  const n = eligible.length;
  const any = states.filter((x) => x > 0).length;
  const out = { id: spec.id, label: spec.label, definition: spec.definition, ages_months: [Math.max(spec.ages[0], scope[0]), Math.min(spec.ages[1], scope[1])], ...prev(any, n, o) };
  out.parts = {
    [spec.parts[0]]: prev(states.filter((x) => x === 1).length, n, o),
    [spec.parts[1]]: prev(states.filter((x) => x === 2).length, n, o),
  };
  if (JME_THRESHOLDS[spec.id] && scope[1] <= 59 && n > 0) {
    out.public_health_significance = { level: jmeLevel(spec.id, out.percent), thresholds_percent: JME_THRESHOLDS[spec.id], basis: "point estimate, children under 5 (UNICEF/WHO/World Bank)", ...(scope[0] > 0 ? { note: "your age range starts after birth: the thresholds are defined for 0 to 59 months" } : {}) };
  }
  const zs = eligible.map((k) => k.z[spec.z]);
  out.mean_z = zSummary(zs, o);
  return out;
}

const hasOedema = (k) => k.oedema === true;

/** Acute malnutrition definitions. Returns blocks keyed by id. */
function acuteBlocks(kids, o) {
  const out = {};
  const under5 = kids.filter((k) => k.ageMonths <= 59);
  const muacKids = under5.filter((k) => k.ageMonths >= MUAC_MIN_MONTHS);
  const def = (id, label, definition, set, assess, isCase) => {
    const eligible = set.filter(assess);
    out[id] = { id, label, definition, ...prev(eligible.filter(isCase).length, eligible.length, o) };
  };
  def("gam_whz", "Global acute malnutrition by WHZ", "weight-for-height z < -2 or bilateral oedema", under5, (k) => isNum(k.z.whz) || hasOedema(k), (k) => hasOedema(k) || k.z.whz < -2);
  def("sam_whz", "Severe acute malnutrition by WHZ", "weight-for-height z < -3 or bilateral oedema", under5, (k) => isNum(k.z.whz) || hasOedema(k), (k) => hasOedema(k) || k.z.whz < -3);
  def("gam_muac", "Global acute malnutrition by MUAC", `MUAC < ${MUAC_MODERATE_CM * 10} mm or bilateral oedema; 6 to 59 months`, muacKids, (k) => isNum(k.muacCm) || hasOedema(k), (k) => hasOedema(k) || k.muacCm < MUAC_MODERATE_CM);
  def("sam_muac", "Severe acute malnutrition by MUAC", `MUAC < ${MUAC_SEVERE_CM * 10} mm or bilateral oedema; 6 to 59 months`, muacKids, (k) => isNum(k.muacCm) || hasOedema(k), (k) => hasOedema(k) || k.muacCm < MUAC_SEVERE_CM);
  const both = (k) => (isNum(k.z.whz) && isNum(k.muacCm));
  def("gam_combined", "Global acute malnutrition, WHZ or MUAC", "weight-for-height z < -2, or MUAC < 125 mm, or bilateral oedema; 6 to 59 months, children with both measurements (or with oedema)", muacKids, (k) => both(k) || hasOedema(k) || k.z.whz < -2 || k.muacCm < MUAC_MODERATE_CM, (k) => hasOedema(k) || k.z.whz < -2 || k.muacCm < MUAC_MODERATE_CM);
  def("sam_combined", "Severe acute malnutrition, WHZ or MUAC", "weight-for-height z < -3, or MUAC < 115 mm, or bilateral oedema; 6 to 59 months, children with both measurements (or with oedema)", muacKids, (k) => both(k) || hasOedema(k) || k.z.whz < -3 || k.muacCm < MUAC_SEVERE_CM, (k) => hasOedema(k) || k.z.whz < -3 || k.muacCm < MUAC_SEVERE_CM);
  // overlap of the two screening criteria, among children with both
  const bothKids = muacKids.filter(both);
  const overlap = (zCut, muacCut) => {
    const n = bothKids.length;
    const w = bothKids.filter((k) => k.z.whz < zCut), m = bothKids.filter((k) => k.muacCm < muacCut);
    const wm = bothKids.filter((k) => k.z.whz < zCut && k.muacCm < muacCut).length;
    const pc = (c) => ({ n: c, percent: n ? rnd((c / n) * 100, 1) : null });
    return { children_with_both_measures: n, whz_only: pc(w.length - wm), muac_only: pc(m.length - wm), both: pc(wm), neither: pc(n - w.length - m.length + wm) };
  };
  out.overlap = {
    global: { whz_cut: "z < -2", muac_cut: "< 125 mm", ...overlap(-2, MUAC_MODERATE_CM) },
    severe: { whz_cut: "z < -3", muac_cut: "< 115 mm", ...overlap(-3, MUAC_SEVERE_CM) },
    note: "WHZ and MUAC identify overlapping but different children; a programme or survey that uses only one will miss the others",
  };
  return out;
}

function ciafBlock(kids, o) {
  const set = kids.filter((k) => k.ageMonths <= 59 && isNum(k.z.haz) && isNum(k.z.waz) && isNum(k.z.whz));
  const n = set.length;
  const groups = {};
  for (const g of Object.keys(CIAF_GROUPS)) groups[g] = { description: CIAF_GROUPS[g], ...prev(set.filter((k) => k.ciaf === g).length, n, o) };
  const failure = set.filter((k) => k.ciaf !== "A").length;
  const wasted = set.filter((k) => k.z.whz < -2);
  return {
    children_with_all_three_z_scores: n,
    ciaf: { definition: "any of wasting (WHZ < -2), stunting (HAZ < -2) or underweight (WAZ < -2): groups B to F and Y", ...prev(failure, n, o) },
    concurrent_wasting_and_stunting: { definition: "WHZ < -2 and HAZ < -2", ...prev(set.filter((k) => k.z.whz < -2 && k.z.haz < -2).length, n, o) },
    among_wasted_children_also_stunted: { n: wasted.length, ...(wasted.length ? prev(wasted.filter((k) => k.z.haz < -2).length, wasted.length, o) : {}) },
    groups,
    note: "Svedberg's groups A to F plus Y (underweight only, Nandy et al.). Children are counted only when all three z-scores are valid.",
  };
}

function homogeneity(levels, o) {
  const usable = levels.filter((l) => l.n > 0);
  const N = usable.reduce((a, l) => a + l.n, 0);
  const C = usable.reduce((a, l) => a + l.cases, 0);
  if (usable.length < 2 || C === 0 || C === N) return null;
  let chi = 0, small = false;
  for (const l of usable) {
    const e1 = (l.n * C) / N, e0 = l.n - e1;
    chi += (l.cases - e1) ** 2 / e1 + (l.n - l.cases - e0) ** 2 / e0;
    if (e1 < 5 || e0 < 5) small = true;
  }
  const df = usable.length - 1;
  return { test: "chi-square test of equal prevalence across groups", chi_square: rnd(chi, 3), df, p: rnd(chi2Sf(chi / o.deff, df), 5), ...(small ? { note: "an expected count is below 5: treat the p-value as approximate" } : {}) };
}

const STRATA_INDICATORS = ["stunting", "underweight", "wasting", "overweight_whz", "thinness", "overweight_baz"];

function stratumBlock(kids, o, specs, acute) {
  const out = { n: kids.length, indicators: {} };
  for (const spec of specs) {
    const b = indicatorBlock(spec, kids, o, [0, 228]);
    if (b.n > 0) out.indicators[spec.id] = { n: b.n, cases: b.cases, percent: b.percent, ci_percent: b.ci_percent, severe_percent: b.parts[spec.parts[1]].percent, mean_z: b.mean_z.mean ?? null };
  }
  if (acute) {
    const a = acuteBlocks(kids, o);
    for (const id of ["gam_whz", "sam_whz", "gam_muac", "sam_muac"]) if (a[id].n > 0) out.indicators[id] = { n: a[id].n, cases: a[id].cases, percent: a[id].percent, ci_percent: a[id].ci_percent };
  }
  return out;
}

// ─── The analysis ───────────────────────────────────────────────────────────

export async function analyseRequest(body, fetchRows, ctx = {}) {
  if (!isObj(body)) return fail("Send a JSON object: { records, columns?, z_columns?, oedema?, strata?, options? }");
  if (!Array.isArray(body.records) || body.records.length === 0) return fail("'records' must be a non-empty array of objects, one per child");
  if (body.records.length > MAL_LIMITS.max_records) return fail(`at most ${MAL_LIMITS.max_records} records per request (${body.records.length} sent)`);
  const opt = readOptions(body.options);
  if (!opt.ok) return opt;
  const o = { ...opt.o };
  const ci = readCiOptions(body);
  if (!ci.ok) return ci;
  Object.assign(o, ci.o);
  const codes = Array.isArray(body.missing_codes) ? body.missing_codes : [];

  const zCols = {};
  if (!absent(body.z_columns)) {
    if (!isObj(body.z_columns)) return fail("z_columns must be an object such as { \"haz\": \"hc70\", \"whz\": \"hc72\" }");
    for (const [k, v] of Object.entries(body.z_columns)) {
      if (!Z_KEYS.includes(k)) return fail(`z_columns.${k}: indicators are ${Z_KEYS.join(", ")}`);
      if (typeof v !== "string" || !v.trim()) return fail(`z_columns.${k} must be a column name`);
      zCols[k] = v.trim();
    }
  }
  let zScale = 1;
  if (!absent(body.z_scale)) { zScale = Number(body.z_scale); if (!(zScale > 0 && zScale <= 1000)) return fail("z_scale must be a positive number (1 for z-scores as they are, 100 for hundredths as in DHS files)"); }
  if (o.z_source === "supplied" && Object.keys(zCols).length === 0) return fail("options.z_source 'supplied' needs z_columns");
  let oedemaCol = null;
  if (!absent(body.oedema)) { if (typeof body.oedema !== "string" || !body.oedema.trim()) return fail("oedema must be the name of a column (yes/no, true/false, 1/0 or a grade)"); oedemaCol = body.oedema.trim(); }
  const strata = [];
  if (!absent(body.strata)) {
    if (!Array.isArray(body.strata) || body.strata.length === 0 || body.strata.length > MAL_LIMITS.max_strata_variables) return fail(`'strata' must be a list of 1 to ${MAL_LIMITS.max_strata_variables} columns`);
    for (let i = 0; i < body.strata.length; i++) { const g = groupRule(body.strata[i], `strata[${i}]`, codes); if (!g.ok) return g; strata.push(g.g); }
    if (new Set(strata.map((s) => s.name)).size !== strata.length) return fail("strata names must be different (give each a 'name')");
  }
  let population = null;
  if (!absent(body.population)) {
    const n = Number(body.population?.children ?? body.population);
    if (!Number.isInteger(n) || n <= 0 || n > 2e9) return fail("population must be { children: N }: the number of children in the age range in the population you are generalising to");
    population = n;
  }

  // ── Measurement checks and z-scores, from the data quality engine ──
  const extraKeep = [...Object.values(zCols), ...(oedemaCol ? [oedemaCol] : []), ...strata.map((s) => s.variable)];
  const auditBody = { records: body.records, ...(body.columns ? { columns: body.columns } : {}), ...(body.units ? { units: body.units } : {}), ...(body.missing_codes ? { missing_codes: body.missing_codes } : {}), ...(body.date_format ? { date_format: body.date_format } : {}), ...(extraKeep.length ? { keep: [...new Set(extraKeep)].slice(0, 20) } : {}), options: { flag_rule: o.flag_rule, max_issue_records: 0 } };
  const audit = await auditRequest(auditBody, fetchRows, { today: ctx.today, withRows: true });
  if (!audit.ok) return audit;
  const rows = audit.rows;
  const warnings = [...(audit.data.warnings ?? [])];

  // ── One record per child ──
  const excl = { no_age: 0, outside_age_range: 0, no_valid_z_score: 0 };
  const flagged = {};
  const oedemaBad = [];
  const agree = { compared: 0, mismatching: 0, sumDiff: 0 };
  const kids = [];
  const zNums = (rec, col) => {
    const raw = rec[col];
    if (raw === undefined || raw === null) return null;
    if (typeof raw === "string") { const s = raw.trim(); if (MISSING_WORDS.has(s.toLowerCase())) return null; if (codes.some((c) => String(c) === s)) return null; const n = Number(s); return Number.isFinite(n) ? n / zScale : null; }
    if (typeof raw === "number" && Number.isFinite(raw)) return codes.includes(raw) ? null : raw / zScale;
    return null;
  };
  for (const r of rows) {
    if (r.ageMonths === null) { excl.no_age++; continue; }
    if (r.ageMonths < o.age_range[0] || r.ageMonths > o.age_range[1]) { excl.outside_age_range++; continue; }
    const rec = body.records[r.index] ?? {};
    const k = { index: r.index, id: r.id, sex: r.sex, ageMonths: r.ageMonths, z: {}, muacCm: r.muac, oedema: null, strata: {} };
    for (const z of Z_KEYS) {
      const rc = isNum(r.z[z]) ? r.z[z] : null;
      const rcFlag = r.zFlag.has(z);
      const sup = zCols[z] ? zNums(rec, zCols[z]) : null;
      const lim = IMPLAUSIBLE_Z[z];
      const supFlag = sup !== null && (sup < lim[0] || sup > lim[1]);
      if (sup !== null && rc !== null && !supFlag && !rcFlag) { agree.compared++; const d = sup - rc; agree.sumDiff += d; if (Math.abs(d) > o.z_tolerance) agree.mismatching++; }
      let v = null, wasFlag = false;
      if (o.z_source === "supplied") { v = sup; wasFlag = supFlag; }
      else if (o.z_source === "recomputed") { v = rc; wasFlag = rcFlag; }
      else if (sup !== null) { v = sup; wasFlag = supFlag; }
      else { v = rc; wasFlag = rcFlag; }
      if (v !== null && wasFlag) { flagged[z] = (flagged[z] ?? 0) + 1; v = null; }
      if (v !== null) k.z[z] = v;
    }
    if (oedemaCol) { const e = parseOedema(rec[oedemaCol], codes); if (e === "bad") oedemaBad.push(rec[oedemaCol]); else k.oedema = e; }
    for (const s of strata) { const l = s.levelOf(rec); k.strata[s.name] = l === "bad" || l === null ? null : l; }
    if (!Object.keys(k.z).length && k.muacCm === null && k.oedema !== true) { excl.no_valid_z_score++; continue; }
    k.ciaf = isNum(k.z.haz) && isNum(k.z.waz) && isNum(k.z.whz) ? ciafGroup(k.z.whz < -2, k.z.haz < -2, k.z.waz < -2) : null;
    kids.push(k);
  }
  if (kids.length === 0) return fail(`no child could be analysed (${Object.entries(excl).map(([a, b]) => `${a}: ${b}`).join(", ")}). Check that age and sex are mapped (columns) or that z_columns are given, and the age range (options.age_range, ${o.age_range[0]} to ${o.age_range[1]} months)`);
  if (oedemaBad.length) warnings.push(`${oedemaBad.length} oedema value(s) were not recognised and treated as missing (for example ${JSON.stringify(oedemaBad[0])}): use yes/no, true/false, 1/0 or a grade.`);
  if (!oedemaCol) warnings.push("No oedema column was given: acute malnutrition by WHZ or MUAC counts children without oedema, so SAM and GAM can be under-estimated where kwashiorkor occurs.");
  if (o.deff === 1) warnings.push("Intervals assume simple random sampling. For a cluster survey send design_effect from your survey software; sampling weights are not applied.");

  // ── Summaries ──
  const scope = o.age_range;
  const specs = INDICATORS.filter((s) => s.ages[1] >= scope[0] && s.ages[0] <= scope[1]);
  const data = {
    sample: {
      records_received: body.records.length,
      children_analysed: kids.length,
      age_range_months: scope,
      excluded: { ...excl, implausible_z_scores_removed: flagged },
      sex: { boys: kids.filter((k) => k.sex === "boys").length, girls: kids.filter((k) => k.sex === "girls").length, unknown: kids.filter((k) => !k.sex).length },
      ...(Object.keys(zCols).length ? { z_source: o.z_source, z_columns: zCols, z_scale: zScale } : { z_source: "recomputed from measurements" }),
    },
    options: { confidence_level: o.level, ci_method: o.ci_method, design_effect: o.deff, flag_rule: o.flag_rule },
  };
  if (agree.compared) data.sample.supplied_vs_recomputed = { compared: agree.compared, mismatching: agree.mismatching, percent_mismatching: rnd((agree.mismatching / agree.compared) * 100, 1), mean_difference: rnd(agree.sumDiff / agree.compared, 3), tolerance: o.z_tolerance, note: agree.mismatching / agree.compared > 0.1 ? "many supplied z-scores differ from the WHO standards recomputed here: a different reference, an age or unit problem, or the wrong z_scale" : "supplied z-scores agree with the WHO standards recomputed here" };
  data.indicators = Object.fromEntries(specs.map((s) => [s.id, indicatorBlock(s, kids, o, scope)]).filter(([, b]) => b.n > 0));
  if (scope[0] <= 59) data.acute_malnutrition = acuteBlocks(kids.filter((k) => k.ageMonths <= 59), o);
  if (scope[0] <= 59) data.anthropometric_failure = ciafBlock(kids, o);
  data.z_scores = Object.fromEntries(Z_KEYS.map((z) => [z, zSummary(kids.map((k) => k.z[z]).filter(isNum), o)]).filter(([, v]) => v.n > 0));
  for (const [z, v] of Object.entries(data.z_scores)) if (isNum(v.sd)) v.note = "the WHO standard has a mean of 0 and an SD of 1; an SD far from 1 can mean measurement error or a mixed population";

  // ── Strata ──
  const strataSpecs = specs.filter((s) => STRATA_INDICATORS.includes(s.id));
  const acuteIn = scope[0] <= 59;
  const sBlock = (name, groups, levelOrder) => {
    const levels = [];
    for (const [lvl, members] of levelOrder.map((l) => [l, groups.get(l)]).filter(([, m]) => m && m.length)) levels.push({ level: lvl, ...stratumBlock(members, o, strataSpecs, acuteIn) });
    const tests = {};
    for (const id of [...strataSpecs.map((s) => s.id), ...(acuteIn ? ["gam_whz", "gam_muac"] : [])]) {
      const ls = levels.map((l) => l.indicators[id]).filter(Boolean).map((x) => ({ n: x.n, cases: x.cases }));
      const t = homogeneity(ls, o);
      if (t) tests[id] = t;
    }
    return { name, levels, ...(Object.keys(tests).length ? { difference_between_groups: tests } : {}) };
  };
  const groupBy = (fn) => { const m = new Map(); for (const k of kids) { const g = fn(k); if (g === null || g === undefined) continue; if (!m.has(g)) m.set(g, []); m.get(g).push(k); } return m; };
  data.by_stratum = [];
  const bands = AGE_BANDS.filter(([a, b]) => b >= scope[0] && a <= scope[1]);
  data.by_stratum.push(sBlock("age group", groupBy((k) => bandLabel(bandOf(k.ageMonths))), bands.map(bandLabel)));
  if (kids.some((k) => k.sex)) data.by_stratum.push(sBlock("sex", groupBy((k) => k.sex), ["boys", "girls"]));
  for (const s of strata) {
    const m = groupBy((k) => k.strata[s.name]);
    if (m.size > MAL_LIMITS.max_levels) return fail(`stratum '${s.name}' has ${m.size} levels (at most ${MAL_LIMITS.max_levels}): group it with cutpoints or recode it`);
    const order = s.order ? s.order.filter((l) => m.has(l)) : [...m.keys()].sort((a, b) => (isNum(+a) && isNum(+b) ? +a - +b : String(a).localeCompare(String(b))));
    data.by_stratum.push(sBlock(s.name, m, order));
    const missing = kids.filter((k) => k.strata[s.name] === null).length;
    if (missing) data.by_stratum[data.by_stratum.length - 1].children_without_a_value = missing;
  }

  // ── Expected cases in a population ──
  if (population) {
    const pick = [...Object.values(data.indicators).filter((b) => CORE.includes(b.id)), ...(data.acute_malnutrition ? ["gam_whz", "sam_whz", "gam_muac", "sam_muac", "gam_combined", "sam_combined"].map((id) => data.acute_malnutrition[id]) : [])].filter((b) => b && b.n > 0);
    data.expected_cases = {
      population_children: population,
      indicators: pick.map((b) => ({ id: b.id, expected: Math.round((b.percent / 100) * population), ci: b.ci_percent.map((p) => Math.round((p / 100) * population)) })),
      note: "prevalent cases at the time of the survey (prevalence x population), not new cases over a year; only as representative as the sample",
    };
  }

  // ── Flat table ──
  if (o.include_table) {
    const sx = (id, k) => { const sp = INDICATORS.find((s) => s.id === id); const ok = isNum(k.z[sp.z]) && k.ageMonths >= sp.ages[0] && k.ageMonths <= sp.ages[1]; return ok ? sp.state(k.z[sp.z]) : null; };
    const cols = ["index", "id", "sex", "age_months", "age_group", "haz", "waz", "whz", "baz", "muac_mm", "oedema", ...CORE, "low_muac", "ciaf_group", ...strata.map((s) => s.name)];
    data.table = {
      columns: cols,
      note: "State columns: 0 = not present, 1 = moderate (or overweight), 2 = severe (or obesity); null = not assessable. low_muac: 0 normal, 1 moderate (< 125 mm), 2 severe (< 115 mm).",
      rows: kids.map((k) => [k.index, k.id, k.sex === "boys" ? "male" : k.sex === "girls" ? "female" : null, k.ageMonths, bandLabel(bandOf(k.ageMonths)), ...Z_KEYS.map((z) => (isNum(k.z[z]) ? rnd(k.z[z], 2) : null)), isNum(k.muacCm) ? rnd(k.muacCm * 10, 0) : null, k.oedema, ...CORE.map((id) => sx(id, k)), isNum(k.muacCm) && k.ageMonths >= MUAC_MIN_MONTHS && k.ageMonths <= 59 ? (k.muacCm < MUAC_SEVERE_CM ? 2 : k.muacCm < MUAC_MODERATE_CM ? 1 : 0) : null, k.ciaf, ...strata.map((s) => k.strata[s.name])]),
    };
  }
  data.data_quality = {
    records_with_excluded_values: audit.data.summary.records_with_excluded_values,
    records_with_warnings: audit.data.summary.records_with_warnings,
    z_scores_flagged_percent: audit.data.survey_indicators.flagged.percent,
    ...(audit.data.suspected_unit_errors ? { suspected_unit_errors: audit.data.suspected_unit_errors } : {}),
    note: "for the full audit (digit preference, age heaping, sex and age ratios, by team) send the same records to POST /data-quality/audit",
  };
  if (warnings.length) data.warnings = warnings;
  data.source = SOURCE;
  data.disclaimer = DISCLAIMER;
  return { ok: true, data };
}

// ─── Reference ──────────────────────────────────────────────────────────────

const SECTIONS = {
  indicators: () => ({
    indicators: Object.fromEntries(INDICATORS.map((s) => [s.id, { label: s.label, z_score: s.z, definition: s.definition, ages_months: s.ages, parts: s.parts }])),
    note: "an indicator is only reported for the ages the WHO reference covers: weight-for-age to 120 months, weight-for-length/height to 59 months here, BMI-for-age 60 to 228 months for thinness and overweight",
    boundaries: "z-scores exactly at a cut-off are not cases (z < -2 is stunted; z = -2.00 is not)",
  }),
  acute_malnutrition: () => ({
    gam_whz: "WHZ < -2 or bilateral oedema", sam_whz: "WHZ < -3 or bilateral oedema",
    gam_muac: "MUAC < 125 mm or bilateral oedema (6 to 59 months)", sam_muac: "MUAC < 115 mm or bilateral oedema (6 to 59 months)",
    gam_combined: "WHZ < -2 or MUAC < 125 mm or oedema, for children with both measurements (6 to 59 months)",
    sam_combined: "WHZ < -3 or MUAC < 115 mm or oedema, for children with both measurements (6 to 59 months)",
    oedema: "a child with oedema is a case whether or not a z-score is available; without an oedema column, oedematous children are counted by their measurements and acute malnutrition may be under-estimated",
    overlap: "children below the WHZ cut-off only, the MUAC cut-off only, both, or neither, among those with both measurements",
  }),
  thresholds: () => ({
    public_health_significance: { thresholds_percent: JME_THRESHOLDS, levels: LEVELS, convention: "below the first value very low; from it up to below the next low; and so on; at or above the last, very high", source: "UNICEF/WHO/World Bank (de Onis et al. 2019); WHO Nutrition Landscape Information System", applies: "children under 5, using the point estimate; no thresholds are published for underweight" },
    muac_cm: { severe_below: MUAC_SEVERE_CM, moderate_below: MUAC_MODERATE_CM, ages_months: [MUAC_MIN_MONTHS, 59] },
    implausible_z: { haz: IMPLAUSIBLE_Z.haz, waz: IMPLAUSIBLE_Z.waz, whz: IMPLAUSIBLE_Z.whz, baz: IMPLAUSIBLE_Z.baz, note: "WHO flexible limits; supplied z-scores are checked against the same limits. options.flag_rule survey_mean flags values far from the survey mean instead (or as well)" },
  }),
  anthropometric_failure: () => ({
    groups: CIAF_GROUPS,
    ciaf: "groups B, C, D, E, F and Y: any of wasting, stunting or underweight (all z < -2); children are counted only when haz, waz and whz are all valid, under 5 years",
    concurrent_wasting_and_stunting: "WHZ < -2 and HAZ < -2",
  }),
  input: () => ({
    analyse: "POST /malnutrition/analyse: { records:[{...}], columns?, units?, missing_codes?, date_format?, z_columns?, z_scale?, oedema?, strata?, population?, confidence_level?, ci_method?, design_effect?, options? }",
    measurements: "columns, units, missing_codes and date_format work as in POST /research/harmonise: age (months, or a date of birth with an assessment date), sex, weight, length or height, MUAC, and optionally head circumference",
    z_columns: "{ haz: 'hc70', waz: 'hc71', whz: 'hc72', baz: 'hc73' }: z-score columns to use instead of recomputing (secondary analysis of survey files). z_scale 100 for values in hundredths; list the file's missing codes (such as 9996 to 9999) in missing_codes. Age is still needed for age groups and the scope",
    oedema: "name of a column: yes/no, true/false, 1/0 or a grade",
    strata: "up to 3 more columns (or { variable, name?, cutpoints? }) besides the built-in age groups and sex",
    population: "{ children: N }: gives expected case numbers (prevalence x N, prevalent cases)",
    options: "age_range ([0, 59] by default, up to 228 months), flag_rule (who | survey_mean | both), z_source (auto | supplied | recomputed), z_tolerance, include_table",
  }),
  limits: () => ({ ...MAL_LIMITS }),
};
export const REFERENCE_SECTION_IDS = Object.keys(SECTIONS);

export function malnutritionReference(section) {
  if (section !== undefined && section !== null && section !== "") {
    if (!SECTIONS[section]) return fail(`'section' must be one of: ${REFERENCE_SECTION_IDS.join(", ")}`);
    return { ok: true, data: { section, [section]: SECTIONS[section]() } };
  }
  return { ok: true, data: { sections: REFERENCE_SECTION_IDS, ...Object.fromEntries(REFERENCE_SECTION_IDS.map((s) => [s, SECTIONS[s]()])), source: SOURCE, disclaimer: DISCLAIMER } };
}
