// Nutrition Data Quality & Harmonisation Engine (POST /data-quality/audit, GET /data-quality/reference).
// Audits a nutrition survey or study dataset and returns it standardised, with every problem named:
//  - unit validation, range checks, missing codes and variable standardisation: the same rules as POST /research/harmonise, which this
//    engine runs on the records (in chunks) so a value means the same thing in both
//  - implausible anthropometry: WHO z-scores for children (weight-, length/height-, weight-for-length/height-, BMI-, head circumference-
//    and MUAC-for-age, the same classifiers as GET /growth/assess), flagged against the WHO limits or against the survey's own mean
//  - internal consistency: age against date of birth, visits before birth or in the future, weight above height (swapped columns), recorded BMI
//    against BMI worked out from weight and height, supplied z-scores against recomputed ones, duplicate ids, records and visits
//  - survey-level quality: completeness, digit preference (terminal-digit heaping) in weight, height and MUAC, age heaping, sex ratio, age
//    ratio, and the mean, SD, skewness and kurtosis of the z-scores, overall and for each team or cluster so a problem can be traced
//  - an analysis-ready table: standardised values, z-scores, and every value an error flag removed set to null with the reason in qc_codes
// Nothing is stored and nothing is corrected: a flagged value is left in the report and left out of the table. Screening aid, not a verdict.

import { harmonise } from "./researchEngine.js";
import { childZScores, IMPLAUSIBLE_Z } from "./longitudinal.js";
import { normalizeSex } from "./hcVelocity.js";
import { chi2Sf, binomialTwoSided } from "./epidemiologyStats.js";

export const SOURCE = "Unit, range and variable rules from POST /research/harmonise (src/researchEngine.js); WHO Child Growth Standards and WHO 2007 reference through the classifiers behind GET /growth/assess; WHO flexible z-score limits (haz -6/+6, waz -6/+5, whz -5/+5, baz -5/+5); exact binomial and chi-square tests; flagged-record bands for MUAC from the mwana plausibility checks (1.0, 1.5 and 2.0 percent). Other screening bands are this engine's conventions and are adjustable";
export const DISCLAIMER = "Screening aid for data cleaning, not a verdict on a survey. A flag asks for a second look at the source record; nothing is corrected. SMART/ENA plausibility scores are not reproduced: read the statistics here against your survey protocol.";

export const DQ_LIMITS = { max_records: 2000, max_groups: 50, max_issue_records: 2000, chunk: 500 };
const DEFAULTS = { flag_rule: "who", flag_range: 3, z_tolerance: 0.1, bmi_tolerance: 0.5, sd_range: [0.8, 1.2], min_n: 30, age_range: [6, 59], max_issue_records: 200, include_table: false, heaping_top_digit_share: 0.2, age_heaping_ratio: 2 };
const Z_NAMES = ["haz", "waz", "whz", "baz", "hcz", "muacz"];
const MUAC_BANDS = [[1.0, "excellent"], [1.5, "good"], [2.0, "acceptable"]];

const fail = (error) => ({ ok: false, error });
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const isNum = (x) => typeof x === "number" && Number.isFinite(x);
const rnd = (v, d = 2) => (isNum(v) ? Math.round(v * 10 ** d) / 10 ** d + 0 : v);
const absent = (x) => x === undefined || x === null || x === "";
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

function parseIso(s) {
  if (typeof s !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (!m) return null;
  const y = +m[1], mo = +m[2], d = +m[3];
  const t = Date.UTC(y, mo - 1, d);
  const dt = new Date(t);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return { y, mo, d, day: Math.round(t / 86400000) };
}

function completedMonths(b, v) {
  let m = (v.y - b.y) * 12 + (v.mo - b.mo);
  const dim = new Date(Date.UTC(v.y, v.mo, 0)).getUTCDate();
  if (v.d < b.d && !(v.d === dim && b.d > dim)) m--;
  return m;
}

// ─── Options ────────────────────────────────────────────────────────────────

function readOptions(raw) {
  const o = { ...DEFAULTS };
  if (absent(raw)) return { ok: true, o };
  if (!isObj(raw)) return fail("'options' must be an object");
  const bad = (m) => fail(`options.${m}`);
  if (!absent(raw.flag_rule)) { if (!["who", "survey_mean", "both"].includes(raw.flag_rule)) return bad("flag_rule must be who, survey_mean or both"); o.flag_rule = raw.flag_rule; }
  if (!absent(raw.flag_range)) { const n = Number(raw.flag_range); if (!(n >= 1 && n <= 6)) return bad("flag_range must be between 1 and 6 (z-score units from the survey mean)"); o.flag_range = n; }
  if (!absent(raw.z_tolerance)) { const n = Number(raw.z_tolerance); if (!(n >= 0.01 && n <= 1)) return bad("z_tolerance must be between 0.01 and 1"); o.z_tolerance = n; }
  if (!absent(raw.bmi_tolerance)) { const n = Number(raw.bmi_tolerance); if (!(n >= 0.05 && n <= 5)) return bad("bmi_tolerance must be between 0.05 and 5 kg/m2"); o.bmi_tolerance = n; }
  if (!absent(raw.sd_range)) { const r = raw.sd_range; if (!Array.isArray(r) || r.length !== 2 || !r.every(isNum) || !(r[0] > 0 && r[0] < r[1] && r[1] <= 5)) return bad("sd_range must be [low, high] with 0 < low < high <= 5"); o.sd_range = r; }
  if (!absent(raw.min_n)) { const n = Number(raw.min_n); if (!Number.isInteger(n) || n < 10 || n > 1000) return bad("min_n must be a whole number from 10 to 1000"); o.min_n = n; }
  if (!absent(raw.age_range)) { const r = raw.age_range; if (!Array.isArray(r) || r.length !== 2 || !r.every((x) => Number.isInteger(x)) || !(r[0] >= 0 && r[0] < r[1] && r[1] <= 228)) return bad("age_range must be [from, to] in whole months, 0 <= from < to <= 228"); o.age_range = r; }
  if (!absent(raw.max_issue_records)) { const n = Number(raw.max_issue_records); if (!Number.isInteger(n) || n < 0 || n > DQ_LIMITS.max_issue_records) return bad(`max_issue_records must be a whole number from 0 to ${DQ_LIMITS.max_issue_records}`); o.max_issue_records = n; }
  if (!absent(raw.include_table)) { if (typeof raw.include_table !== "boolean") return bad("include_table must be true or false"); o.include_table = raw.include_table; }
  if (!absent(raw.age_ratio_expected)) { const n = Number(raw.age_ratio_expected); if (!(n > 0 && n < 1)) return bad("age_ratio_expected must be a proportion between 0 and 1"); o.age_ratio_expected = n; }
  return { ok: true, o };
}

// ─── Statistics ─────────────────────────────────────────────────────────────

function describe(xs) {
  const n = xs.length;
  if (n === 0) return { n: 0 };
  const m = mean(xs);
  if (n < 3) return { n, mean: rnd(m, 3) };
  const m2 = xs.reduce((a, x) => a + (x - m) ** 2, 0) / n;
  const m3 = xs.reduce((a, x) => a + (x - m) ** 3, 0) / n;
  const m4 = xs.reduce((a, x) => a + (x - m) ** 4, 0) / n;
  const sd = Math.sqrt((m2 * n) / (n - 1));
  return { n, mean: rnd(m, 3), sd: rnd(sd, 3), skewness: m2 > 0 ? rnd(m3 / m2 ** 1.5, 2) : null, excess_kurtosis: m2 > 0 ? rnd(m4 / (m2 * m2) - 3, 2) : null };
}

/** Terminal-digit counts of the numbers as written. The resolution is the finest decimal place found (up to 2): 0.1 kg data count the tenths digit. */
function digitProfile(raws, minN) {
  const nums = [];
  let dec = 0;
  for (const r of raws) {
    let x = null, text = null;
    if (typeof r === "number" && Number.isFinite(r)) { x = r; text = String(r); }
    else if (typeof r === "string") { const m = /^\s*(-?\d+(?:\.\d+)?)/.exec(r); if (m) { x = Number(m[1]); text = m[1]; } }
    if (x === null) continue;
    const d = /\.(\d+)/.exec(text);
    if (d) dec = Math.max(dec, Math.min(2, d[1].length));
    nums.push(x);
  }
  if (nums.length < minN) return { n: nums.length, assessed: false, reason: `needs at least ${minN} values (${nums.length} found)` };
  const counts = Array(10).fill(0);
  for (const x of nums) counts[Math.abs(Math.round(x * 10 ** dec)) % 10]++;
  const n = nums.length;
  const exp = n / 10;
  const chi = counts.reduce((a, c) => a + (c - exp) ** 2 / exp, 0);
  const top = counts.indexOf(Math.max(...counts));
  return {
    n, assessed: true, resolution: dec === 0 ? "whole units" : `${10 ** -dec} units`,
    percent_by_digit: counts.map((c) => rnd((c / n) * 100, 1)),
    top_digit: top, top_digit_percent: rnd((counts[top] / n) * 100, 1), percent_0_or_5: rnd(((counts[0] + counts[5]) / n) * 100, 1),
    chi_square: rnd(chi, 2), p: rnd(chi2Sf(chi, 9), 5), heaping_index: rnd(Math.sqrt(Math.max(0, chi - 9) / (n * 9)) * 100, 1),
    note: "heaping_index is 0 for evenly spread digits and about 100 when every value ends in one digit; it is corrected for chance (9 is the chi-square expected from even digits), so groups of different sizes can be compared. p alone is not enough with large n",
  };
}

const MEASURE_VARS = [["weight", "weight"], ["height", "height"], ["length", "length"], ["muac", "muac"], ["hc", "head circumference"]];

// ─── The audit ──────────────────────────────────────────────────────────────

export async function auditRequest(body, fetchRows, ctx = {}) {
  if (!isObj(body)) return fail("Send a JSON object: { records, columns?, units?, group_by?, supplied_z?, options? }");
  if (!Array.isArray(body.records) || body.records.length === 0) return fail("'records' must be a non-empty array of objects, one per measurement");
  if (body.records.length > DQ_LIMITS.max_records) return fail(`at most ${DQ_LIMITS.max_records} records per request (${body.records.length} sent)`);
  const opt = readOptions(body.options);
  if (!opt.ok) return opt;
  const o = opt.o;
  const records = body.records.map((r) => (isObj(r) ? r : {}));
  const notObjects = body.records.length - body.records.filter(isObj).length;
  let groupBy = null;
  if (!absent(body.group_by)) {
    if (typeof body.group_by !== "string" || !body.group_by.trim()) return fail("group_by must be the name of a column (a team, cluster or enumerator)");
    groupBy = body.group_by.trim();
  }
  const suppliedZ = {};
  if (!absent(body.supplied_z)) {
    if (!isObj(body.supplied_z)) return fail("supplied_z must be an object such as { \"haz\": \"haz_col\", \"whz\": \"whz_col\" }");
    for (const [k, v] of Object.entries(body.supplied_z)) {
      if (!Z_NAMES.includes(k)) return fail(`supplied_z.${k}: indicators are ${Z_NAMES.join(", ")}`);
      if (typeof v !== "string" || !v.trim()) return fail(`supplied_z.${k} must be a column name`);
      suppliedZ[k] = v.trim();
    }
  }

  // ── 1. Harmonise in chunks: units, ranges, missing codes, variable names ──
  const pass = {};
  for (const k of ["columns", "units", "missing_codes", "date_format"]) if (!absent(body[k])) pass[k] = body[k];
  let extraKeep = [];
  if (!absent(body.keep)) {
    if (!Array.isArray(body.keep) || body.keep.length > 20 || body.keep.some((k) => typeof k !== "string" || !k.trim())) return fail("keep must be a list of up to 20 column names to leave unflagged");
    extraKeep = body.keep.map((k) => k.trim());
  }
  const keep = [groupBy, ...Object.values(suppliedZ), ...extraKeep].filter(Boolean);
  if (keep.length) pass.keep = [...new Set(keep)];
  const std = new Array(records.length);
  const hflags = new Array(records.length);
  let mapping = null;
  const warnings = [];
  const seenWarn = new Set();
  for (let i = 0; i < records.length; i += DQ_LIMITS.chunk) {
    const h = harmonise({ ...pass, records: records.slice(i, i + DQ_LIMITS.chunk), implausible: "flag" }, {});
    if (!h.ok) return fail(h.error);
    if (!mapping) mapping = h.data.columns;
    for (const w of h.data.warnings ?? []) if (!seenWarn.has(w)) { seenWarn.add(w); warnings.push(w); }
    for (const r of h.data.records) { std[i + r.index] = r.standardised ?? {}; hflags[i + r.index] = (r.flags ?? []).filter((f) => f.severity !== "info"); }
  }
  const colOf = {};
  for (const c of mapping ?? []) if (c.variable && !colOf[c.variable]) colOf[c.variable] = c.column;
  const has = (v) => Boolean(colOf[v]);

  // ── 2. Per-record values and checks ──
  const asOf = parseIso(ctx.today) ?? parseIso(new Date().toISOString().slice(0, 10));
  const rows = [];
  const idCol = (mapping ?? []).find((c) => c.role === "identifier")?.column ?? null;
  for (let i = 0; i < records.length; i++) {
    const s = std[i];
    const issues = [];
    const dropped = new Set();
    const add = (code, severity, variable, message, extra = {}) => issues.push({ code, severity, ...(variable ? { variable } : {}), message, ...extra });
    for (const f of hflags[i]) {
      add(f.code, "error", f.variable ?? null, f.message, { ...(f.possible_units ? { possible_units: f.possible_units } : {}), ...(f.column ? { column: f.column } : {}) });
      if (f.variable && ["out_of_range", "not_numeric", "unrecognised_unit"].includes(f.code)) dropped.add(f.variable);
    }
    const val = (v) => (s[v] && isNum(s[v].value) && !dropped.has(v) ? s[v].value : null);
    const raw = (v) => (colOf[v] ? records[i][colOf[v]] : undefined);
    const row = { index: i, id: absent(records[i][idCol]) ? null : records[i][idCol], group: groupBy && !absent(records[i][groupBy]) ? String(records[i][groupBy]).trim().slice(0, 60) : null, issues, dropped, raw };
    row.sex = s.sex?.value ? normalizeSex(s.sex.value) : null;
    // age: date of birth and visit date first, then an age column
    const dob = s["date-of-birth"] ? parseIso(s["date-of-birth"].value) : null;
    const visit = s["assessment-date"] ? parseIso(s["assessment-date"].value) : null;
    let ageFromDates = null;
    if (dob && visit) {
      ageFromDates = completedMonths(dob, visit);
      if (ageFromDates < 0) { add("visit_before_birth", "error", "assessment-date", "The assessment date is before the date of birth; age was not used."); ageFromDates = null; }
    }
    if (dob && dob.day > asOf.day) add("future_date", "error", "date-of-birth", "The date of birth is in the future.");
    if (visit && visit.day > asOf.day) add("future_date", "error", "assessment-date", "The assessment date is in the future.");
    let ageCol = null;
    if (s["age-years"] && isNum(s["age-years"].value) && !dropped.has("age-years")) {
      const orig = s["age-years"].original;
      ageCol = orig && orig.unit === "mo" ? Math.round(orig.value) : Math.floor(s["age-years"].value * 12 + 1e-6);
      row.ageColumnIsMonths = Boolean(orig && orig.unit === "mo");
    }
    if (ageFromDates !== null && ageCol !== null && Math.abs(ageFromDates - ageCol) > 1) add("age_mismatch", "warning", "age-years", `Age column gives ${ageCol} months but the dates give ${ageFromDates}; the dates were used.`);
    row.ageMonths = ageFromDates ?? ageCol;
    row.ageSource = ageFromDates !== null ? "dates" : ageCol !== null ? (row.ageColumnIsMonths ? "months_column" : "years_column") : null;
    if (row.ageSource === "years_column") add("age_from_whole_years", "info", "age-years", "Age was given in years, so months are approximate and z-scores can shift.");
    if (row.ageMonths !== null && row.ageMonths < 0) { row.ageMonths = null; row.ageSource = null; }
    // measurements
    row.weight = val("weight");
    const len = val("length"), hgt = val("height");
    row.measured = null;
    row.height = null;
    if (len !== null && hgt !== null) { row.height = row.ageMonths !== null && row.ageMonths >= 24 ? hgt : len; row.measured = row.height === hgt && row.ageMonths >= 24 ? "standing" : "lying"; }
    else if (len !== null) { row.height = len; row.measured = "lying"; }
    else if (hgt !== null) { row.height = hgt; row.measured = "standing"; }
    if (row.measured === "standing" && row.ageMonths !== null && row.ageMonths < 24 && row.ageMonths >= 0) add("standing_height_under_24_months", "info", "height", "Height (standing) was given for a child under 24 months; the WHO position adjustment was applied in the z-score.");
    if (row.measured === "lying" && row.ageMonths !== null && row.ageMonths >= 24) add("lying_length_from_24_months", "info", "length", "Length (lying) was given for a child of 24 months or more; the WHO position adjustment was applied in the z-score.");
    row.muac = val("muac");
    row.hc = val("hc");
    if (row.weight !== null && row.height !== null && row.weight > row.height) {
      add("weight_exceeds_height", "error", "weight", `Weight (${rnd(row.weight)} kg) is more than height (${rnd(row.height)} cm): the two columns may be swapped. Both were left out.`);
      dropped.add("weight"); dropped.add(row.measured === "lying" ? "length" : "height"); row.weight = null; row.height = null;
    }
    if (s.bmi && isNum(s.bmi.value) && row.weight !== null && row.height !== null) {
      const calc = row.weight / (row.height / 100) ** 2;
      if (Math.abs(calc - s.bmi.value) > o.bmi_tolerance) add("bmi_mismatch", "warning", "bmi", `Recorded BMI ${rnd(s.bmi.value)} differs from ${rnd(calc)} worked out from weight and height.`, { recorded: rnd(s.bmi.value), computed: rnd(calc) });
    }
    row.oedema = s.oedema && isNum(s.oedema.value) ? s.oedema.value > 0 : null;
    row.supplied = {};
    for (const [z, col] of Object.entries(suppliedZ)) { const x = records[i][col]; const n = typeof x === "number" ? x : typeof x === "string" && x.trim() !== "" ? Number(x) : NaN; if (Number.isFinite(n)) row.supplied[z] = n; }
    rows.push(row);
  }

  // ── 3. Duplicates ──
  const byId = new Map();
  const byFull = new Map();
  for (const r of rows) {
    if (r.id !== null) { const k = String(r.id); if (!byId.has(k)) byId.set(k, []); byId.get(k).push(r); }
    const key = JSON.stringify([r.id, r.sex, r.ageMonths, r.weight, r.height, r.muac, r.hc, r.raw("assessment-date")]);
    if (r.weight !== null || r.height !== null || r.muac !== null) { if (!byFull.has(key)) byFull.set(key, []); byFull.get(key).push(r); }
  }
  const flagged = new Set();
  for (const group of byFull.values()) if (group.length > 1) for (const r of group.slice(1)) { r.issues.push({ code: "duplicate_record", severity: "warning", message: `Identical to record ${group[0].index} (same id, date and measurements).`, duplicate_of: group[0].index }); flagged.add(r); }
  for (const group of byId.values()) {
    if (group.length < 2) continue;
    const dates = new Map();
    for (const r of group) { const d = JSON.stringify(r.raw("assessment-date") ?? null); if (!dates.has(d)) dates.set(d, []); dates.get(d).push(r); }
    const visitCol = has("assessment-date");
    if (!visitCol) { for (const r of group.slice(1)) if (!flagged.has(r)) r.issues.push({ code: "duplicate_id", severity: "warning", message: `Id ${r.id} also appears in record ${group[0].index}; with no visit date they cannot be told apart from repeats.`, duplicate_of: group[0].index }); continue; }
    for (const same of dates.values()) if (same.length > 1) for (const r of same.slice(1)) if (!flagged.has(r)) r.issues.push({ code: "duplicate_visit", severity: "warning", message: `Id ${r.id} has more than one record for the same visit date (record ${same[0].index} too).`, duplicate_of: same[0].index });
  }

  // ── 4. WHO z-scores for children ──
  const sexMissingChild = [];
  const zItems = [];
  for (const r of rows) {
    if (r.ageMonths !== null && r.ageMonths <= 228 && r.sex && (r.weight !== null || r.height !== null || r.muac !== null || r.hc !== null)) {
      r.zIndex = zItems.length;
      zItems.push({ sex: r.sex, ageMonths: r.ageMonths, weightKg: r.weight, heightCm: r.height, hcCm: r.hc, muacCm: r.muac, measured: r.measured });
    } else if (r.ageMonths !== null && r.ageMonths <= 228 && !r.sex && (r.weight !== null || r.height !== null)) sexMissingChild.push(r.index);
  }
  let zRes = { results: [], referenceErrors: 0 };
  let zError = null;
  if (zItems.length) {
    try { zRes = await childZScores(zItems, fetchRows, {}); } catch (e) { zError = String(e?.message ?? e); }
  }
  if (zError) warnings.push(`WHO reference rows could not be read (${zError}): z-score checks were skipped.`);
  else if (zRes.referenceErrors) warnings.push(`${zRes.referenceErrors} WHO reference lookup(s) failed: some z-scores are missing.`);
  for (const r of rows) {
    r.z = {};
    if (r.zIndex === undefined || zError) continue;
    const ind = zRes.results[r.zIndex]?.ind ?? {};
    for (const k of Z_NAMES) { const z = ind[k]?.z; if (isNum(z)) r.z[k] = z; }
  }
  if (sexMissingChild.length) warnings.push(`${sexMissingChild.length} child record(s) have weight or height but no usable sex, so no WHO z-score could be worked out for them.`);

  // flags on z-scores
  const zAll = Object.fromEntries(Z_NAMES.map((k) => [k, rows.map((r) => r.z[k]).filter(isNum)]));
  const surveyMean = Object.fromEntries(Z_NAMES.map((k) => [k, mean(zAll[k])]));
  for (const r of rows) {
    r.zFlag = new Set();
    for (const k of Z_NAMES) {
      const z = r.z[k];
      if (!isNum(z)) continue;
      const lim = IMPLAUSIBLE_Z[k];
      const who = o.flag_rule !== "survey_mean" && (z < lim[0] || z > lim[1]);
      const sm = o.flag_rule !== "who" && zAll[k].length >= o.min_n && Math.abs(z - surveyMean[k]) > o.flag_range;
      if (who || sm) {
        r.zFlag.add(k);
        r.issues.push({ code: "implausible_z", severity: "error", variable: k, message: who ? `${k} ${rnd(z)} is outside the WHO limits (${lim[0]} to ${lim[1]}).` : `${k} ${rnd(z)} is more than ${o.flag_range} from the survey mean (${rnd(surveyMean[k])}).`, z: rnd(z, 2), rule: who ? "who" : "survey_mean" });
      }
    }
    for (const [k, supplied] of Object.entries(r.supplied)) {
      const z = r.z[k];
      if (isNum(z) && Math.abs(z - supplied) > o.z_tolerance) r.issues.push({ code: "z_mismatch", severity: "warning", variable: k, message: `Supplied ${k} ${rnd(supplied)} differs from the recomputed ${rnd(z)}.`, supplied: rnd(supplied, 2), recomputed: rnd(z, 2) });
    }
  }

  // ── 5. Survey-level indicators ──
  const inScope = (r) => r.ageMonths !== null && r.ageMonths >= o.age_range[0] && r.ageMonths <= o.age_range[1];
  const kids = rows.filter(inScope);
  const survey = (subset) => {
    const out = {};
    const kidsHere = subset.filter(inScope);
    // z-scores after the error flags are removed
    out.z_scores = {};
    for (const k of Z_NAMES) {
      const xs = subset.filter((r) => isNum(r.z[k]) && !r.zFlag.has(k)).map((r) => r.z[k]);
      if (!xs.length) continue;
      const d = describe(xs);
      if (k === "whz" && isNum(d.sd)) d.reading = d.sd < o.sd_range[0] ? "SD below the screening range: values may be too alike (copied or rounded measurements)" : d.sd > o.sd_range[1] ? "SD above the screening range: random measurement error or mixed units are likely" : "SD within the screening range";
      else if (k === "haz" && isNum(d.sd)) d.reading = "no screening band: height-for-age SD is often wider than 1 where stunting is common";
      out.z_scores[k] = d;
    }
    const withZ = subset.filter((r) => Object.keys(r.z).length);
    const nFlag = withZ.filter((r) => r.zFlag.size).length;
    out.flagged = { records_with_a_z_score: withZ.length, flagged: nFlag, percent: withZ.length ? rnd((nFlag / withZ.length) * 100, 1) : null, by_indicator: Object.fromEntries(Z_NAMES.map((k) => [k, subset.filter((r) => r.zFlag.has(k)).length]).filter(([, n]) => n > 0)) };
    const muacN = subset.filter((r) => isNum(r.z.muacz)).length;
    if (muacN >= o.min_n) {
      const pc = (subset.filter((r) => r.zFlag.has("muacz")).length / muacN) * 100;
      out.flagged.muacz = { n: muacN, percent: rnd(pc, 1), band: (MUAC_BANDS.find(([lim]) => pc <= lim) ?? [0, "problematic"])[1], bands: "excellent up to 1.0%, good up to 1.5%, acceptable up to 2.0%, problematic above (mwana MUAC plausibility checks)" };
    }
    // sex ratio and age ratio among children in the age range
    const sexed = kidsHere.filter((r) => r.sex);
    if (sexed.length >= o.min_n) {
      const boys = sexed.filter((r) => r.sex === "boys").length;
      out.sex_ratio = { n: sexed.length, boys, girls: sexed.length - boys, boys_to_girls: sexed.length - boys > 0 ? rnd(boys / (sexed.length - boys), 2) : null, p: rnd(binomialTwoSided(boys, sexed.length, 0.5), 5), test: "exact binomial against 50:50", note: "a small p can be real (sampling, migration, a sex-biased census) as well as selective measurement" };
    } else out.sex_ratio = { assessed: false, reason: `needs ${o.min_n} children aged ${o.age_range[0]} to ${o.age_range[1]} months with sex (${sexed.length} found)` };
    const lo = o.age_range[0], hi = o.age_range[1];
    const split = 24;
    if (kidsHere.length >= o.min_n && lo < split && hi >= split) {
      const older = kidsHere.filter((r) => r.ageMonths >= split).length;
      const exp = o.age_ratio_expected ?? (hi - split + 1) / (hi - lo + 1);
      out.age_ratio = { n: kidsHere.length, aged_24_months_or_more: older, observed_proportion: rnd(older / kidsHere.length, 3), expected_proportion: rnd(exp, 3), p: rnd(binomialTwoSided(older, kidsHere.length, exp), 5), test: `exact binomial: share aged ${split} to ${hi} months among ${lo} to ${hi} months`, note: "the expected share assumes equal numbers in every month of age; real populations differ, so read this as a screen for younger children being missed or ages being recorded older" };
    } else out.age_ratio = { assessed: false, reason: `needs ${o.min_n} children with age spanning ${split} months within ${lo} to ${hi} months` };
    // digit preference and age heaping
    out.digit_preference = {};
    for (const [v, label] of MEASURE_VARS) {
      if (!has(v)) continue;
      const col = colOf[v];
      const raws = subset.map((r) => records[r.index][col]).filter((x) => !absent(x));
      if (!raws.length) continue;
      out.digit_preference[v] = { label, column: col, ...digitProfile(raws, o.min_n) };
      const dp = out.digit_preference[v];
      if (dp.assessed) dp.reading = dp.top_digit_percent >= o.heaping_top_digit_share * 100 ? `marked: ${dp.top_digit_percent}% of values end in ${dp.top_digit} (10% expected)` : "no marked heaping on one digit";
    }
    const ages = subset.filter((r) => r.ageSource === "months_column" && r.ageMonths >= lo && r.ageMonths <= hi).map((r) => r.ageMonths);
    if (ages.length >= o.min_n) {
      const mult = (a, b) => { let c = 0; for (let m = a; m <= b; m++) if (m > 0 && m % 12 === 0) c++; return c; };
      const exp = mult(Math.min(...ages), Math.max(...ages)) / (Math.max(...ages) - Math.min(...ages) + 1);
      const obs = ages.filter((a) => a > 0 && a % 12 === 0).length;
      if (exp > 0) out.age_heaping = { n: ages.length, at_whole_years: obs, observed_percent: rnd((obs / ages.length) * 100, 1), expected_percent: rnd(exp * 100, 1), ratio: rnd(obs / ages.length / exp, 2), p: rnd(binomialTwoSided(obs, ages.length, exp), 5), flagged: obs / ages.length / exp >= o.age_heaping_ratio, note: "ages given as a months column only; ages worked out from dates cannot heap. Ratio of 2 or more is the screening convention here" };
    }
    return out;
  };
  const overall = survey(rows);

  // completeness
  const completeness = {};
  const presentOf = { sex: (r) => r.sex !== null, age: (r) => r.ageMonths !== null, weight: (r) => r.weight !== null, height_or_length: (r) => r.height !== null, muac: (r) => r.muac !== null, head_circumference: (r) => r.hc !== null };
  const mapped = { sex: has("sex"), age: has("age-years") || (has("date-of-birth") && has("assessment-date")), weight: has("weight"), height_or_length: has("height") || has("length"), muac: has("muac"), head_circumference: has("hc") };
  for (const [k, fn] of Object.entries(presentOf)) {
    if (!mapped[k]) { completeness[k] = { mapped: false }; continue; }
    const n = rows.filter(fn).length;
    completeness[k] = { mapped: true, present: n, missing: rows.length - n, percent_present: rnd((n / rows.length) * 100, 1) };
  }

  // ── 6. By group ──
  let byGroup;
  if (groupBy) {
    const gs = new Map();
    for (const r of rows) { const g = r.group ?? "(no value)"; if (!gs.has(g)) gs.set(g, []); gs.get(g).push(r); }
    if (gs.size > DQ_LIMITS.max_groups) return fail(`group_by '${groupBy}' has ${gs.size} groups (at most ${DQ_LIMITS.max_groups})`);
    const overallPct = overall.flagged.percent ?? 0;
    byGroup = [...gs.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([g, rs]) => {
      const sv = survey(rs);
      const errs = rs.filter((r) => r.issues.some((i) => i.severity === "error")).length;
      const dpFull = Object.entries(sv.digit_preference).filter(([, v]) => v.assessed);
      const dp = Object.fromEntries(dpFull.map(([k, v]) => [k, v.heaping_index]));
      const entry = { group: g, records: rs.length, records_with_errors: errs, percent_with_errors: rnd((errs / rs.length) * 100, 1), z_flagged_percent: sv.flagged.percent, whz_sd: sv.z_scores.whz?.sd ?? null, heaping_index: dp };
      const reasons = [];
      if (rs.length >= 20 && isNum(sv.flagged.percent) && sv.flagged.percent >= Math.max(5, overallPct * 2)) reasons.push(`z-score flags (${sv.flagged.percent}%) at least double the survey's (${overallPct}%)`);
      if (rs.length >= 20 && isNum(entry.whz_sd) && (entry.whz_sd < o.sd_range[0] || entry.whz_sd > o.sd_range[1])) reasons.push(`WHZ SD ${entry.whz_sd} outside ${o.sd_range[0]} to ${o.sd_range[1]}`);
      for (const [k, v] of dpFull) { const all = overall.digit_preference[k]?.heaping_index ?? 0; if (v.p < 0.01 && v.heaping_index >= Math.max(15, all * 1.5)) reasons.push(`${k} digit heaping index ${v.heaping_index} (survey ${all}, p ${v.p})`); }
      if (reasons.length) entry.review = reasons;
      return entry;
    });
  }

  // ── 7. Assemble ──
  const sevRank = { error: 3, warning: 2, info: 1 };
  const summaryByCode = new Map();
  for (const r of rows) for (const i of r.issues) {
    const k = `${i.code}|${i.severity}|${i.variable ?? ""}`;
    if (!summaryByCode.has(k)) summaryByCode.set(k, { code: i.code, severity: i.severity, ...(i.variable ? { variable: i.variable } : {}), count: 0, example_records: [] });
    const e = summaryByCode.get(k);
    e.count++;
    if (e.example_records.length < 5) e.example_records.push(r.index);
  }
  const issueSummary = [...summaryByCode.values()].map((e) => ({ ...e, percent_of_records: rnd((e.count / rows.length) * 100, 1) })).sort((a, b) => sevRank[b.severity] - sevRank[a.severity] || b.count - a.count);
  const unitHints = new Map();
  for (const r of rows) for (const i of r.issues) if (i.possible_units) { const k = `${i.variable}|${i.possible_units.join("/")}`; unitHints.set(k, (unitHints.get(k) ?? 0) + 1); }
  const suspected = [...unitHints.entries()].map(([k, count]) => { const [variable, units] = k.split("|"); return { variable, would_be_plausible_in: units.split("/"), count, advice: `Declare the unit of '${colOf[variable] ?? variable}' in 'units' or 'columns' if these values are ${units.split("/").join(" or ")}; nothing was changed.` }; }).sort((a, b) => b.count - a.count);

  const recWith = rows.filter((r) => r.issues.some((i) => i.severity !== "info"));
  const status = (r) => (r.issues.some((i) => i.severity === "error") ? "excluded_values" : r.issues.some((i) => i.severity === "warning") ? "warning" : "ok");
  const counts = { ok: 0, warning: 0, excluded_values: 0 };
  for (const r of rows) counts[status(r)]++;
  const data = {
    summary: {
      records: records.length, ...(notObjects ? { records_not_objects: notObjects } : {}),
      records_ok: counts.ok, records_with_warnings: counts.warning, records_with_excluded_values: counts.excluded_values,
      percent_ok: rnd((counts.ok / rows.length) * 100, 1),
      z_scores_computed_for: rows.filter((r) => Object.keys(r.z).length).length,
      children_in_age_range: kids.length, age_range_months: o.age_range, flag_rule: o.flag_rule,
    },
    ...(warnings.length ? { warnings } : {}),
    columns: mapping,
    completeness,
    issues: issueSummary,
    ...(suspected.length ? { suspected_unit_errors: suspected } : {}),
    survey_indicators: overall,
    ...(byGroup ? { by_group: byGroup } : {}),
  };
  const listAll = recWith.slice(0, o.max_issue_records);
  data.records = listAll.map((r) => ({ index: r.index, ...(r.id !== null ? { id: r.id } : {}), ...(r.group ? { group: r.group } : {}), status: status(r), issues: r.issues.filter((i) => i.severity !== "info") }));
  if (recWith.length > listAll.length) data.records_truncated = { listed: listAll.length, with_issues: recWith.length, note: "raise options.max_issue_records (up to 2000) to list more" };

  if (o.include_table) {
    const cols = ["index", "id", "group", "sex", "age_months", "age_source", "weight_kg", "height_cm", "measured", "muac_cm", "hc_cm", ...Z_NAMES, "qc_status", "qc_codes"];
    data.table = {
      columns: cols,
      note: "Values removed by an error flag are null; implausible z-scores are null; qc_codes lists every issue on the record. Nothing was corrected.",
      rows: rows.map((r) => [r.index, r.id, r.group, r.sex === "boys" ? "male" : r.sex === "girls" ? "female" : null, r.ageMonths, r.ageSource, r.weight, r.height, r.measured, r.muac, r.hc, ...Z_NAMES.map((k) => (isNum(r.z[k]) && !r.zFlag.has(k) ? rnd(r.z[k], 2) : null)), status(r), [...new Set(r.issues.filter((i) => i.severity !== "info").map((i) => i.code))].join(";") || null]),
    };
  }
  data.source = SOURCE;
  data.disclaimer = DISCLAIMER;
  // ctx.withRows: other engines (src/malnutrition.js) reuse the per-record values, z-scores and flags worked out here
  return ctx.withRows ? { ok: true, data, rows } : { ok: true, data };
}

// ─── Reference ──────────────────────────────────────────────────────────────

const SECTIONS = {
  checks: () => ({
    from_harmonise: "out_of_range (with the units in which the value would be plausible), not_numeric, unrecognised_unit, unrecognised_category, and other value-level flags from POST /research/harmonise. Error severity: the value is left out of the table.",
    implausible_z: "error: a WHO z-score outside the WHO limits (haz -6/+6, waz -6/+5, whz -5/+5, baz -5/+5; hcz and muacz -5/+5), or, with flag_rule survey_mean or both, more than flag_range from the survey mean",
    age_mismatch: "warning: an age column and the dates disagree by more than 1 month; the dates are used",
    visit_before_birth: "error: assessment date before date of birth", future_date: "error: a date after today",
    weight_exceeds_height: "error: weight in kg above height in cm, so the columns may be swapped; both values are left out",
    bmi_mismatch: "warning: a recorded BMI differs from weight and height by more than bmi_tolerance (default 0.5)",
    z_mismatch: "warning: a supplied z-score (supplied_z) differs from the recomputed WHO z-score by more than z_tolerance (default 0.1): another reference, software version, age rounding or a unit error",
    duplicate_record: "warning: every key field identical to an earlier record", duplicate_visit: "warning: the same id twice for one visit date", duplicate_id: "warning: the same id twice with no visit date to tell them apart",
    position_notes: "info (counted in issues, not listed per record): standing height under 24 months, lying length from 24 months, age from whole years; the WHO adjustment is applied in the z-score",
  }),
  survey_indicators: () => ({
    completeness: "records with a usable value for sex, age, weight, height or length, MUAC and head circumference, among the columns that were mapped",
    flagged: "records with at least one z-score error flag, overall and by indicator. For MUAC-for-age: excellent up to 1.0%, good up to 1.5%, acceptable up to 2.0%, problematic above (mwana MUAC plausibility checks)",
    z_scores: "mean, SD, skewness and excess kurtosis of each z-score after flagged values are removed. A WHZ SD outside sd_range (default 0.8 to 1.2) is noted: a screening convention, not a standard",
    digit_preference: "share of values ending in each digit, as written in the column (resolution = the finest decimal place found), a chi-square p against evenly spread digits and a heaping index (0 even, about 100 all one digit, corrected for chance so small groups compare with large ones). A top digit holding 20% or more of values is called marked (convention)",
    age_heaping: "for ages given as a months column: share at whole years against the share expected if ages were spread evenly; a ratio of 2 or more is flagged (convention)",
    sex_ratio: "exact binomial test of boys against girls among children in age_range (default 6 to 59 months)",
    age_ratio: "exact binomial test of the share aged 24 months or more among children in age_range against the share expected for an even spread of ages (36 of 54 months, 0.667, for 6 to 59 months; age_ratio_expected overrides)",
    by_group: "the same indicators for each value of group_by; a group is listed for review when its flag rate is at least double the survey's, its WHZ SD is outside sd_range, or its digit heaping index is well above the survey's and its chi-square p is under 0.01",
  }),
  input: () => ({
    audit: "POST /data-quality/audit: { records:[{...}], columns?, units?, missing_codes?, date_format?, group_by?, supplied_z?, keep?, options? }",
    keep: "extra column names to leave out of the unrecognised-column warning (columns you use yourself)",
    harmonise_fields: "columns, units, missing_codes and date_format work exactly as in POST /research/harmonise (variable names such as weight, height, length, muac, hc, age-years, sex, date-of-birth, assessment-date, bmi, oedema)",
    group_by: "a column naming the team, cluster or enumerator (up to 50 groups)",
    supplied_z: "{ haz: 'haz_col', whz: 'whz_col' }: z-score columns from other software, compared with the recomputed WHO values",
    options: "flag_rule (who | survey_mean | both), flag_range, z_tolerance, bmi_tolerance, sd_range, min_n, age_range, max_issue_records, include_table, age_ratio_expected",
    scope: "WHO z-scores need sex and age (a date of birth with an assessment date, or an age column) and are worked out for ages up to 228 months; adults get unit and range checks only",
  }),
  limits: () => ({ ...DQ_LIMITS }),
};
export const REFERENCE_SECTION_IDS = Object.keys(SECTIONS);

export function dataQualityReference(section) {
  if (section !== undefined && section !== null && section !== "") {
    if (!SECTIONS[section]) return fail(`'section' must be one of: ${REFERENCE_SECTION_IDS.join(", ")}`);
    return { ok: true, data: { section, [section]: SECTIONS[section]() } };
  }
  return { ok: true, data: { sections: REFERENCE_SECTION_IDS, ...Object.fromEntries(REFERENCE_SECTION_IDS.map((s) => [s, SECTIONS[s]()])), source: SOURCE, disclaimer: DISCLAIMER } };
}
