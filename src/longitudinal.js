// Longitudinal Nutrition Outcomes Engine (POST /longitudinal/analyse, POST /longitudinal/cohort, GET /longitudinal/reference).
// Tracks nutrition outcomes over repeated visits so cohort studies and follow-up research can read change, not just status:
//  - weight, length/height, BMI, MUAC and head circumference at every visit
//  - WHO growth z-scores for children from birth to 19 years (weight-, length/height-, weight-for-length/height-, BMI- and
//    head-circumference-for-age, MUAC-for-age), adult BMI class and fixed MUAC cut-offs
//  - dietary intake totals and any other numeric outcome (haemoglobin, a diversity score ...) sent with each visit
//  - change since the previous visit and since baseline, a least-squares trend with its interval, and status changes over
//    time: new onset, recovery, persistence and relapse of stunting, wasting, underweight, thinness, low MUAC, oedema,
//    adult undernutrition and overweight
//  - for a cohort: paired change with 95% intervals, status transition tables, incidence and recovery, retention against a
//    visit schedule, a two-group comparison and a flat visit-level table for R or pandas
// Nothing is stored. Every number reuses an existing module (the WHO classifiers behind /growth/assess, whoAdultBmiClass and
// weightLossSignificance from ./fhirNcp.js, classifyMuacFixed), so a z-score here is the z-score the single endpoints return.
// The WHO reference rows are read in a few batched queries per request (passed in as fetchRows); the analysis itself is pure.
// Screening and research aid, not a diagnosis.

import { normalizeSex } from "./hcVelocity.js";
import { pickRowAndValue, classifyLhfa, defaultMeasured, LYING_STANDING_DIFF_CM } from "./lengthHeightForAge.js";
import { classifyWeightForAge } from "./weightForAge.js";
import { resolveLookup, classifyWflh } from "./weightForLengthHeight.js";
import { resolveBmi, classifyBmiUnder5 } from "./bmiForAgeUnder5.js";
import { classifyBmiForAge } from "./bmiForAge.js";
import { percentileFromSdCutoffs } from "./bmiPercentile.js";
import { classifyHcForAge } from "./hcForAge.js";
import { classifyMuacForAge } from "./muacForAge.js";
import { classifyMuacFixed } from "./muacFixed.js";
import { whoAdultBmiClass, weightLossSignificance } from "./fhirNcp.js";
import { mean, median, quantile, meanSummary, ols, welchDifference } from "./longitudinalStats.js";

export const SOURCE = "WHO Child Growth Standards (0-5 years) and WHO 2007 growth reference (5-19 years) through the reference tables behind /growth/assess; WHO adult BMI classes and standard weight-loss intervals (src/fhirNcp.js); fixed MUAC cut-offs (src/muacFixed.js). Trend, change and status-transition rules are this engine's own descriptive definitions, listed in GET /longitudinal/reference";

export const LONGITUDINAL_LIMITS = {
  max_participants: 300,
  max_visits_per_participant: 60,
  max_total_visits: 3000,
  max_custom_variables: 30,
  max_follow_up_years: 40,
  max_schedule_points: 20,
  max_groups: 10,
  max_table_rows: 3000,
};

const DEFAULTS = { z_change_threshold: 0.5, recovery_consecutive_visits: 2, implausible: "exclude", muac_scheme: "impow", schedule_tolerance_days: 14 };
const ADULT_FROM_MONTHS = 229; // WHO references end at 19y 0m (228 months)
const DAYS_PER_MONTH = 30.4375;
const REF_CHUNK = 100;

const fail = (error) => ({ ok: false, error });
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const isNum = (x) => typeof x === "number" && Number.isFinite(x);
const rnd = (v, d = 2) => (isNum(v) ? Math.round(v * 10 ** d) / 10 ** d + 0 : v);
const sig = (v, n = 4) => (isNum(v) ? Number(v.toPrecision(n)) + 0 : v);
const num = (x) => (typeof x === "number" ? x : typeof x === "string" && x.trim() !== "" ? Number(x) : NaN);
const absent = (x) => x === undefined || x === null || x === "";
const flag = (code, message, extra = {}) => ({ code, message, ...extra });

// ─── Variables, indicators and conditions ───────────────────────────────────

export const MEASUREMENT_VARS = { weight_kg: "kg", height_cm: "cm", bmi: "kg/m2", muac_cm: "cm", hc_cm: "cm" };
export const Z_VARS = { waz: "weight-for-age", haz: "length/height-for-age", whz: "weight-for-length/height", baz: "BMI-for-age", hcz: "head circumference-for-age", muacz: "MUAC-for-age" };
const ZSET = new Set(Object.keys(Z_VARS));
const WEIGHT_BASED = new Set(["weight_kg", "bmi", "waz", "whz", "baz"]);

const PLAUSIBLE_RANGE = { weight_kg: [0.3, 400], height_cm: [20, 260], muac_cm: [5, 60], hc_cm: [20, 70] };
// WHO Anthro flags for biologically implausible z-scores; head circumference, MUAC and BMI 5-19 use the same +/-5 the repo's endpoints use.
export const IMPLAUSIBLE_Z = { waz: [-6, 5], haz: [-6, 6], whz: [-5, 5], baz: [-5, 5], hcz: [-5, 5], muacz: [-5, 5] };

// A condition has a state per visit: 0 none, 1 present, 2 severe (or obesity). labels[state] is what the response shows.
export const CONDITIONS = {
  stunting: { population: "child", from: "haz", labels: ["none", "moderate", "severe"], definition: "length/height-for-age z < -2 (moderate), < -3 (severe)" },
  underweight: { population: "child", from: "waz", labels: ["none", "moderate", "severe"], definition: "weight-for-age z < -2 (moderate), < -3 (severe); WHO publishes it to 10 years" },
  wasting: { population: "child", from: "whz", labels: ["none", "moderate", "severe"], definition: "weight-for-length/height z < -2 (moderate), < -3 (severe); birth to 5 years" },
  thinness: { population: "child", from: "baz", labels: ["none", "moderate", "severe"], definition: "BMI-for-age z < -2 (moderate), < -3 (severe); birth to 19 years" },
  overweight_obesity: { population: "child", from: "baz", labels: ["none", "overweight", "obesity"], definition: "BMI-for-age status 'overweight' or 'obesity' (under 5: above +2 and +3 SD; 5 to 19: above +1 and +2 SD)" },
  low_muac_for_age: { population: "child", from: "muacz", labels: ["none", "moderate", "severe"], definition: "MUAC-for-age z < -2 (moderate), < -3 (severe); 3 to 60 months" },
  low_muac: { population: "any", from: "muac_class", labels: ["none", "moderate", "severe"], definition: "fixed MUAC cut-offs: IMPOW 115/125 mm for 6-59 months (default), otherwise the WHO/FANTA age-group cut-offs" },
  nutritional_oedema: { population: "any", from: "oedema", labels: ["none", "present"], definition: "bilateral pitting oedema recorded on the visit (oedema: true or false)" },
  adult_undernutrition: { population: "adult", from: "bmi", labels: ["none", "thinness", "severe thinness"], definition: "adult BMI < 18.5 (thinness), < 16 (severe thinness); not assessed in pregnancy" },
  adult_overweight_obesity: { population: "adult", from: "bmi", labels: ["none", "overweight", "obesity"], definition: "adult BMI 25 to < 30 (overweight), 30 or more (obesity); not assessed in pregnancy" },
};
const COND_NAMES = Object.keys(CONDITIONS);

export const PATTERNS = {
  never: "Not present at any assessed visit.",
  incident: "Absent at the first assessed visit, present at a later visit (new onset). resolved tells whether it was absent again at the last visit.",
  recovered: "Present at the first assessed visit, absent at the last. sustained_recovery is true when the last N assessed visits are all absent (N = recovery_consecutive_visits, default 2).",
  relapsed: "Present at the first assessed visit, absent at some later visit, present again at the last.",
  persistent: "Present at the first and every later assessed visit.",
  single_assessment: "Assessed at one visit only, so change cannot be read.",
};

// ─── Dates ──────────────────────────────────────────────────────────────────

function parseDate(s) {
  if (typeof s !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.trim());
  if (!m) return null;
  const y = +m[1], mo = +m[2], d = +m[3];
  const t = Date.UTC(y, mo - 1, d);
  const dt = new Date(t);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return { y, mo, d, day: Math.round(t / 86400000), iso: s.trim() };
}

/** Whole completed calendar months between a birth date and a visit date. A birth on the 31st counts the month on the last day of a shorter month. */
function completedMonths(b, v) {
  let m = (v.y - b.y) * 12 + (v.mo - b.mo);
  const dim = new Date(Date.UTC(v.y, v.mo, 0)).getUTCDate();
  if (v.d < b.d && !(v.d === dim && b.d > dim)) m--;
  return m;
}

// ─── Reading the request ────────────────────────────────────────────────────

const FIELD_SPECS = {
  weight: [["weight_kg", 1], ["weight_g", 1000]],
  height: [["length_cm", 1], ["height_cm", 1], ["length_mm", 10], ["height_mm", 10]],
  muac: [["muac_cm", 1], ["muac_mm", 10]],
  hc: [["hc_cm", 1], ["hc_mm", 10]],
};

function readField(raw, key, path) {
  const given = FIELD_SPECS[key].filter(([f]) => !absent(raw[f]));
  if (given.length === 0) return { value: null };
  if (given.length > 1) return { error: `${path}: send only one of ${given.map(([f]) => f).join(", ")}` };
  const [f, div] = given[0];
  const n = num(raw[f]);
  if (!(n > 0)) return { error: `${path}.${f} must be a positive number` };
  return { value: n / div, field: f };
}

function readNumericMap(raw, path, keys) {
  if (absent(raw)) return { map: {} };
  if (!isObj(raw)) return { error: `${path} must be an object of numbers` };
  const map = {};
  for (const [k, val] of Object.entries(raw)) {
    const key = k.trim().toLowerCase();
    if (!/^[a-z][a-z0-9_]{0,39}$/.test(key)) return { error: `${path}.${k}: names are lower-case letters, digits and underscores, starting with a letter (up to 40 characters)` };
    if (absent(val)) continue;
    const n = num(val);
    if (!Number.isFinite(n)) return { error: `${path}.${k} must be a number` };
    keys.add(`${path}.${key}`);
    if (keys.size > LONGITUDINAL_LIMITS.max_custom_variables) return { error: `at most ${LONGITUDINAL_LIMITS.max_custom_variables} intake and measures variables per request` };
    map[key] = n;
  }
  return { map };
}

function readOptions(raw) {
  const o = { ...DEFAULTS };
  if (absent(raw)) return { options: o };
  if (!isObj(raw)) return { error: "'options' must be an object" };
  const bad = (m) => ({ error: `options.${m}` });
  if (!absent(raw.z_change_threshold)) {
    const n = num(raw.z_change_threshold);
    if (!(n >= 0.1 && n <= 3)) return bad("z_change_threshold must be between 0.1 and 3");
    o.z_change_threshold = n;
  }
  if (!absent(raw.recovery_consecutive_visits)) {
    const n = num(raw.recovery_consecutive_visits);
    if (!Number.isInteger(n) || n < 1 || n > 10) return bad("recovery_consecutive_visits must be a whole number from 1 to 10");
    o.recovery_consecutive_visits = n;
  }
  if (!absent(raw.implausible)) {
    if (!["exclude", "keep"].includes(raw.implausible)) return bad("implausible must be exclude or keep");
    o.implausible = raw.implausible;
  }
  if (!absent(raw.muac_scheme)) {
    if (!["impow", "cmam", "who_hiv_2008"].includes(raw.muac_scheme)) return bad("muac_scheme must be impow, cmam or who_hiv_2008");
    o.muac_scheme = raw.muac_scheme;
  }
  if (!absent(raw.population)) {
    if (!["child", "adult"].includes(raw.population)) return bad("population must be child or adult");
    o.population = raw.population;
  }
  if (!absent(raw.schedule_days)) {
    const s = raw.schedule_days;
    if (!Array.isArray(s) || s.length === 0 || s.length > LONGITUDINAL_LIMITS.max_schedule_points || s.some((d) => !Number.isInteger(d) || d < 0 || d > 14600)) {
      return bad(`schedule_days must be 1 to ${LONGITUDINAL_LIMITS.max_schedule_points} whole numbers of days since each participant's first visit (0 to 14600)`);
    }
    o.schedule_days = [...new Set(s)].sort((a, b) => a - b);
  }
  if (!absent(raw.schedule_tolerance_days)) {
    const n = num(raw.schedule_tolerance_days);
    if (!Number.isInteger(n) || n < 0 || n > 180) return bad("schedule_tolerance_days must be a whole number from 0 to 180");
    o.schedule_tolerance_days = n;
  }
  for (const k of ["include_visits", "include_table"]) {
    if (!absent(raw[k])) {
      if (typeof raw[k] !== "boolean") return bad(`${k} must be true or false`);
      o[k] = raw[k];
    }
  }
  return { options: o };
}

/** Range-check a visit's raw measurements. Out of range is flagged and left out, never changed. Sets v.weightKg, heightCm, muacCm and hcCm. */
function applyRanges(v) {
  for (const [key, name, prop] of [["weight", "weight_kg", "weightKg"], ["height", "height_cm", "heightCm"], ["muac", "muac_cm", "muacCm"], ["hc", "hc_cm", "hcCm"]]) {
    const raw = v.raw[key];
    const [lo, hi] = PLAUSIBLE_RANGE[name];
    if (raw !== null && (raw < lo || raw > hi)) {
      v.flags.push(flag("out_of_range", `${name} ${rnd(raw, 3)} is outside ${lo} to ${hi} (wrong unit?); left out of the analysis`, { variable: name }));
      v[prop] = null;
    } else v[prop] = raw;
  }
}

/** One participant: { id, group?, sex?, birth_date?, baseline_age_months?, measured?, visits:[...] }. Returns { ok, p } or { ok: false, error }. */
function parseParticipant(raw, fallbackId, single = false) {
  if (!isObj(raw)) return fail("each participant must be an object");
  const id = absent(raw.id) ? fallbackId : String(raw.id).trim().slice(0, 64);
  if (!id) return fail("'id' must not be empty");
  const p = { id, group: null, sex: null, birth: null, baselineAge: null, visits: [], flags: [], customKeys: new Set() };
  const pre = single ? "" : `participant ${id}: `;
  if (!absent(raw.group)) p.group = String(raw.group).trim().slice(0, 40) || null;
  if (!absent(raw.sex)) {
    p.sex = normalizeSex(raw.sex);
    if (!p.sex) return fail(`${pre}'sex' must be girls/boys (or female/male)`);
  }
  if (!absent(raw.birth_date)) {
    p.birth = parseDate(raw.birth_date);
    if (!p.birth) return fail(`${pre}'birth_date' must be a real date written YYYY-MM-DD`);
  }
  if (!absent(raw.baseline_age_months)) {
    const n = num(raw.baseline_age_months);
    if (!Number.isInteger(n) || n < 0 || n > 1500) return fail(`${pre}'baseline_age_months' must be a whole number of completed months`);
    p.baselineAge = n;
  }
  let measuredDefault = null;
  if (!absent(raw.measured)) {
    measuredDefault = String(raw.measured).toLowerCase();
    if (!["lying", "standing"].includes(measuredDefault)) return fail(`${pre}'measured' must be lying or standing`);
  }
  if (!Array.isArray(raw.visits) || raw.visits.length === 0) return fail(`${pre}'visits' must be an array with at least one visit`);
  if (raw.visits.length > LONGITUDINAL_LIMITS.max_visits_per_participant) return fail(`${pre}at most ${LONGITUDINAL_LIMITS.max_visits_per_participant} visits per participant`);

  for (const [i, rv] of raw.visits.entries()) {
    const path = `${pre}visits[${i}]`;
    if (!isObj(rv)) return fail(`${path} must be an object`);
    const date = parseDate(rv.date);
    if (!date) return fail(`${path}.date must be a real date written YYYY-MM-DD`);
    const v = { input_index: i, date, ageMonths: null, ageSource: null, raw: {}, flags: [], oedema: null, pregnant: false, measured: measuredDefault, intake: {}, measures: {} };
    for (const key of ["weight", "height", "muac", "hc"]) {
      const r = readField(rv, key, path);
      if (r.error) return fail(r.error);
      v.raw[key] = r.value;
      v[`${key}Field`] = r.field ?? null;
    }
    if (!absent(rv.measured)) {
      v.measured = String(rv.measured).toLowerCase();
      if (!["lying", "standing"].includes(v.measured)) return fail(`${path}.measured must be lying or standing`);
    }
    for (const k of ["oedema", "pregnant"]) {
      if (!absent(rv[k])) {
        if (typeof rv[k] !== "boolean") return fail(`${path}.${k} must be true or false`);
        v[k] = rv[k];
      }
    }
    if (!absent(rv.age_months)) {
      const n = num(rv.age_months);
      if (!Number.isInteger(n) || n < 0 || n > 1500) return fail(`${path}.age_months must be a whole number of completed months`);
      v.explicitAge = n;
    }
    const intake = readNumericMap(rv.intake, "intake", p.customKeys);
    if (intake.error) return fail(`${path}: ${intake.error}`);
    const measures = readNumericMap(rv.measures, "measures", p.customKeys);
    if (measures.error) return fail(`${path}: ${measures.error}`);
    v.intake = intake.map;
    v.measures = measures.map;
    applyRanges(v);
    p.visits.push(v);
  }

  p.visits.sort((a, b) => a.date.day - b.date.day || a.input_index - b.input_index);
  for (let i = 1; i < p.visits.length; i++) {
    if (p.visits[i].date.day === p.visits[i - 1].date.day) return fail(`${pre}two visits share the date ${p.visits[i].date.iso}. Send one per date (average repeat measurements first).`);
  }
  const span = p.visits[p.visits.length - 1].date.day - p.visits[0].date.day;
  if (span > LONGITUDINAL_LIMITS.max_follow_up_years * 366) return fail(`${pre}follow-up longer than ${LONGITUDINAL_LIMITS.max_follow_up_years} years (check the dates)`);

  // Age at each visit: birth_date wins, then the visit's own age_months, then baseline_age_months moved forward by the elapsed time.
  for (const v of p.visits) {
    if (p.birth) {
      const m = completedMonths(p.birth, v.date);
      if (m < 0) return fail(`${pre}visit ${v.date.iso} is before birth_date`);
      if (m > 1500) return fail(`${pre}age at ${v.date.iso} is not plausible (check birth_date)`);
      if (v.explicitAge !== undefined && Math.abs(v.explicitAge - m) > 1) v.flags.push(flag("age_mismatch", `age_months ${v.explicitAge} differs from the ${m} months worked out from birth_date; birth_date was used`));
      v.ageMonths = m;
      v.ageSource = "birth_date";
    } else if (v.explicitAge !== undefined) {
      v.ageMonths = v.explicitAge;
      v.ageSource = "visit";
    } else if (p.baselineAge !== null) {
      v.ageMonths = p.baselineAge + Math.floor((v.date.day - p.visits[0].date.day) / DAYS_PER_MONTH);
      v.ageSource = "estimated_from_baseline";
    }
  }
  if (p.visits.some((v) => v.ageSource === "estimated_from_baseline")) p.flags.push(flag("age_estimated", "Age was moved forward from baseline_age_months; send birth_date for exact ages (a z-score can shift by a month of age)."));
  return { ok: true, p };
}

// ─── Reference rows (WHO tables), read once per request ─────────────────────

const REF = {
  wfa: { table: "who_weight_for_age", col: "age_months" },
  lhfa: { table: "who_length_height_for_age", col: "age_months", multi: true },
  hc: { table: "who_hc_for_age", col: "age_months" },
  muac: { table: "who_muac_for_age", col: "age_months" },
  bmi519: { table: "bmi_for_age", col: "age_months" },
  bmi5: { table: "who_bmi_for_age_under_5", col: "age_months", measured: true },
  wflh: { table: "who_weight_for_length_height", col: "length_height_cm", measured: true },
};
const refKey = (...parts) => parts.join("|");

function addNeed(needs, kind, sex, value, measured) {
  const gk = refKey(kind, sex, measured ?? "");
  if (!needs.has(gk)) needs.set(gk, new Set());
  needs.get(gk).add(value);
}

/** What one visit needs from the WHO tables. Returns { lookups, notAssessed } where each lookup names its key. */
function planVisit(p, v, opts) {
  const plan = { child: false, adult: false, keys: {}, notAssessed: [] };
  const a = v.ageMonths;
  const sex = p.sex;
  const adultByAge = a !== null && a >= ADULT_FROM_MONTHS;
  const childByAge = a !== null && a < ADULT_FROM_MONTHS;
  plan.adult = adultByAge || (a === null && opts.population === "adult");
  plan.child = childByAge && !(opts.population === "adult");
  if (a === null && opts.population !== "adult") plan.notAssessed.push({ indicator: "who_growth", reason: "needs birth_date, age_months or baseline_age_months (or options.population: adult for adults)" });
  if (!plan.child) return plan;
  if (!sex) { plan.notAssessed.push({ indicator: "who_growth", reason: "needs sex for the WHO reference" }); plan.child = false; return plan; }
  const w = v.weightKg, h = v.heightCm;
  const measured = v.measured || defaultMeasured(a);
  const needs = plan.needs = [];
  if (w !== null && a <= 120) { plan.keys.waz = refKey("wfa", sex, a); needs.push(["wfa", sex, a]); }
  if (h !== null) { plan.keys.haz = refKey("lhfa", sex, a); needs.push(["lhfa", sex, a]); }
  if (w !== null && h !== null && a <= 60) {
    const lk = resolveLookup(a, measured, h);
    if (lk.lookupCm >= lk.range.min && lk.lookupCm <= lk.range.max) {
      plan.keys.whz = refKey("wflh", sex, lk.table, lk.lookupCm.toFixed(1));
      plan.wflh = lk;
      needs.push(["wflh", sex, lk.lookupCm.toFixed(1), lk.table]);
    } else plan.notAssessed.push({ indicator: "whz", reason: `length/height ${lk.lookupCm} cm is outside the WHO table (${lk.range.min} to ${lk.range.max} cm) for this age` });
  }
  if (w !== null && h !== null) {
    if (a <= 60) {
      const r = resolveBmi({ ageMonths: a, measured, weightKg: w, lengthHeightCm: h });
      if (Number.isFinite(r.bmi) && r.bmi >= 5 && r.bmi <= 40) {
        plan.keys.baz = refKey("bmi5", sex, a, r.table);
        plan.bmi5 = r;
        needs.push(["bmi5", sex, a, r.table]);
      } else plan.notAssessed.push({ indicator: "baz", reason: "computed BMI is not plausible (check the units)" });
    } else {
      const adj = measured === "lying" ? h - LYING_STANDING_DIFF_CM : h;
      plan.bmi519 = { bmi: w / ((adj / 100) ** 2), adjusted: measured === "lying" };
      plan.keys.baz = refKey("bmi519", sex, a);
      needs.push(["bmi519", sex, a]);
    }
  }
  if (v.hcCm !== null && a <= 60) { plan.keys.hcz = refKey("hc", sex, a); needs.push(["hc", sex, a]); }
  if (v.muacCm !== null && a >= 3 && a <= 60) { plan.keys.muacz = refKey("muac", sex, a); needs.push(["muac", sex, a]); }
  return plan;
}

function collectNeeds(plans) {
  const needs = new Map();
  for (const plan of plans) for (const [kind, sex, value, measured] of plan.needs ?? []) addNeed(needs, kind, sex, value, measured);
  return needs;
}

async function loadReferences(needs, fetchRows) {
  const store = new Map();
  const failed = new Set();
  let errors = 0;
  const jobs = [];
  for (const [gk, set] of needs) {
    const [kind, sex, measured] = gk.split("|");
    const spec = REF[kind];
    const values = [...set];
    for (let i = 0; i < values.length; i += REF_CHUNK) {
      const chunk = values.slice(i, i + REF_CHUNK);
      jobs.push((async () => {
        try {
          const filters = { sex: `eq.${sex}`, [spec.col]: `in.(${chunk.join(",")})` };
          if (spec.measured) filters.measured = `eq.${measured}`;
          const rows = await fetchRows(spec.table, filters, 1000);
          for (const r of rows) {
            let k;
            if (kind === "wflh") k = refKey(kind, sex, r.measured, Number(r.length_height_cm).toFixed(1));
            else if (kind === "bmi5") k = refKey(kind, sex, r.age_months, r.measured);
            else k = refKey(kind, sex, r.age_months);
            if (spec.multi) store.set(k, [...(store.get(k) ?? []), r]); else store.set(k, r);
          }
        } catch {
          errors++;
          for (const val of chunk) failed.add(kind === "wflh" ? refKey(kind, sex, measured, val) : kind === "bmi5" ? refKey(kind, sex, val, measured) : refKey(kind, sex, val));
        }
      })());
    }
  }
  await Promise.all(jobs);
  return { store, failed, errors };
}

// ─── Z-scores for single measurements (used by the data quality engine) ─────

/**
 * WHO z-scores for a list of single child measurements, with the reference rows read in a few batched queries.
 * items: [{ sex: 'boys'|'girls', ageMonths, weightKg?, heightCm?, hcCm?, muacCm?, measured?: 'lying'|'standing' }]
 * Returns { results: [{ ind, na }], referenceErrors } in the same order; ind holds waz, haz, whz, baz, hcz, muacz and muac_class
 * exactly as the longitudinal engine and GET /growth/assess compute them. No implausible-value filtering happens here.
 */
export async function childZScores(items, fetchRows, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const visits = items.map((it) => ({
    ageMonths: Number.isInteger(it.ageMonths) ? it.ageMonths : null,
    weightKg: it.weightKg ?? null, heightCm: it.heightCm ?? null, hcCm: it.hcCm ?? null, muacCm: it.muacCm ?? null, measured: it.measured ?? null,
  }));
  const plans = items.map((it, i) => planVisit({ sex: it.sex ?? null }, visits[i], o));
  const refs = await loadReferences(collectNeeds(plans), fetchRows);
  return { results: items.map((_, i) => computeIndicators(visits[i], plans[i], refs, o)), referenceErrors: refs.errors };
}

// ─── One participant ────────────────────────────────────────────────────────

const zOf = (r) => (isNum(r?.z_score) ? r.z_score : isNum(r?.z) ? r.z : null);

function indicator(key, result, extra = {}) {
  const z = zOf(result);
  const out = { status: result.status };
  if (z !== null) out.z = z;
  if (isNum(result.percentile)) out.percentile = result.percentile;
  Object.assign(out, extra);
  const lim = IMPLAUSIBLE_Z[key];
  if (lim && z !== null && (z < lim[0] || z > lim[1])) out.implausible = true;
  return out;
}

function computeIndicators(v, plan, refs, opts) {
  const ind = {};
  const na = [...plan.notAssessed];
  const miss = (name, key) => {
    na.push({ indicator: name, reason: refs.failed.has(key) ? "reference lookup failed" : "reference row not found (is the table seeded?)" });
  };
  const a = v.ageMonths;
  const measured = v.measured || (a !== null ? defaultMeasured(a) : null);
  if (plan.child) {
    if (v.weightKg !== null && a > 120) na.push({ indicator: "waz", reason: "WHO weight-for-age ends at 120 months; see baz" });
    if (plan.keys.waz) {
      const row = refs.store.get(plan.keys.waz);
      if (row) ind.waz = indicator("waz", classifyWeightForAge(row, v.weightKg)); else miss("waz", plan.keys.waz);
    }
    if (plan.keys.haz) {
      const picked = pickRowAndValue(refs.store.get(plan.keys.haz), measured, v.heightCm);
      if (picked) ind.haz = indicator("haz", classifyLhfa(picked.row, picked.valueCm), picked.adjustment ? { position_adjusted: true } : {}); else miss("haz", plan.keys.haz);
    }
    if (plan.keys.whz) {
      const row = refs.store.get(plan.keys.whz);
      if (row) ind.whz = indicator("whz", classifyWflh(row, v.weightKg), plan.wflh.adjustment ? { position_adjusted: true } : {}); else miss("whz", plan.keys.whz);
    }
    if (plan.keys.baz) {
      const row = refs.store.get(plan.keys.baz);
      if (!row) miss("baz", plan.keys.baz);
      else if (plan.bmi5) ind.baz = indicator("baz", classifyBmiUnder5(row, plan.bmi5.bmi), plan.bmi5.adjustment ? { position_adjusted: true } : {});
      else {
        const c = classifyBmiForAge(row, plan.bmi519.bmi);
        const pz = percentileFromSdCutoffs(row, plan.bmi519.bmi);
        ind.baz = indicator("baz", { status: c.status, z: pz?.z ?? null, percentile: pz?.percentile ?? null }, { z_method: "interpolated between the WHO -3 to +3 SD cut-offs", ...(plan.bmi519.adjusted ? { position_adjusted: true } : {}) });
      }
    }
    if (v.hcCm !== null && a > 60) na.push({ indicator: "hcz", reason: "WHO head circumference-for-age covers birth to 5 years" });
    if (plan.keys.hcz) {
      const row = refs.store.get(plan.keys.hcz);
      if (row) ind.hcz = indicator("hcz", classifyHcForAge(row, v.hcCm)); else miss("hcz", plan.keys.hcz);
    }
    if (v.muacCm !== null && (a < 3 || a > 60)) na.push({ indicator: "muacz", reason: "WHO arm circumference-for-age covers 3 to 60 months; see muac_class" });
    if (plan.keys.muacz) {
      const row = refs.store.get(plan.keys.muacz);
      if (row) ind.muacz = indicator("muacz", classifyMuacForAge(row, v.muacCm)); else miss("muacz", plan.keys.muacz);
    }
  }
  // Fixed MUAC cut-offs. With no age but options.population = adult, the adult group applies.
  const muacAge = a !== null ? a : plan.adult ? 360 : null;
  if (v.muacCm !== null && muacAge !== null && muacAge >= 6) {
    const scheme = opts.muac_scheme === "cmam" && muacAge > 59 ? "impow" : opts.muac_scheme;
    const c = classifyMuacFixed(muacAge, v.muacCm, scheme);
    ind.muac_class = { status: c.status, scheme: c.scheme, age_group: c.age_group };
  }
  if (plan.adult && v.weightKg !== null && v.heightCm !== null) {
    const bmi = v.weightKg / ((v.heightCm / 100) ** 2);
    if (v.pregnant) na.push({ indicator: "bmi_class", reason: "adult BMI classes do not apply in pregnancy" });
    else ind.bmi_class = { status: whoAdultBmiClass(bmi).code, bmi: rnd(bmi, 1) };
  }
  if (a === null && !plan.adult && v.muacCm !== null) na.push({ indicator: "muac_class", reason: "needs age (fixed MUAC cut-offs depend on age group)" });
  return { ind, na };
}

function deficitState(z) { return z < -3 ? 2 : z < -2 ? 1 : 0; }

function visitConditions(v, ind) {
  const out = {};
  const ok = (k) => ind[k] && !ind[k].excluded && isNum(ind[k].z);
  const oedemaHides = v.oedema === true;
  for (const name of COND_NAMES) out[name] = null;
  if (ok("haz")) out.stunting = deficitState(ind.haz.z);
  if (ok("waz") && !oedemaHides) out.underweight = deficitState(ind.waz.z);
  if (ok("whz") && !oedemaHides) out.wasting = deficitState(ind.whz.z);
  if (ok("baz") && !oedemaHides) {
    out.thinness = deficitState(ind.baz.z);
    out.overweight_obesity = ind.baz.status === "obesity" ? 2 : ind.baz.status === "overweight" ? 1 : 0;
  }
  if (ok("muacz")) out.low_muac_for_age = deficitState(ind.muacz.z);
  if (ind.muac_class) out.low_muac = ind.muac_class.status === "severe" ? 2 : ind.muac_class.status === "moderate" ? 1 : 0;
  if (v.oedema !== null) out.nutritional_oedema = v.oedema ? 1 : 0;
  if (ind.bmi_class && !ind.bmi_class.excluded && !oedemaHides) {
    // from the class code, not the rounded BMI shown beside it, so 18.46 is not read as 18.5
    const s = ind.bmi_class.status;
    out.adult_undernutrition = s === "severe-thinness" ? 2 : s.endsWith("thinness") ? 1 : 0;
    out.adult_overweight_obesity = s.startsWith("obesity") ? 2 : s === "overweight" ? 1 : 0;
  }
  return out;
}

const changeOf = (to, from, days, isZ) => {
  const c = { from_date: from.date, days, change: rnd(to - from.value, 3) };
  if (!isZ && from.value !== 0) c.percent_change = rnd(((to - from.value) / Math.abs(from.value)) * 100, 2);
  if (days >= 1) c.per_30d = sig(((to - from.value) / days) * DAYS_PER_MONTH, 4);
  return c;
};

function analyseParticipant(p, plans, refs, opts) {
  const visits = p.visits;
  const baselineDay = visits[0].date.day;
  const dq = [...p.flags];
  const warnings = [];
  const excludedCounts = { implausible: 0, out_of_range: visits.reduce((a, v) => a + v.flags.filter((f) => f.code === "out_of_range").length, 0), oedema_weight: 0 };

  // 1. Per-visit values, indicators and conditions
  const rows = visits.map((v, i) => {
    const plan = plans[i];
    const { ind, na } = computeIndicators(v, plan, refs, opts);
    const bmi = v.weightKg !== null && v.heightCm !== null ? v.weightKg / ((v.heightCm / 100) ** 2) : null;
    let bmiPlausible = bmi;
    if (bmi !== null && (bmi < 8 || bmi > 100)) {
      v.flags.push(flag("bmi_implausible", `BMI ${rnd(bmi, 1)} is not plausible; weight or height may be wrong`, { variable: "bmi" }));
      bmiPlausible = null;
    }
    // oedema makes weight-based values unreliable
    const oedema = v.oedema === true;
    if (oedema) {
      v.flags.push(flag("oedema_weight_unreliable", "Oedema is recorded: weight, BMI and the weight-based z-scores are shown but left out of the trends and conditions", { variable: "weight_kg" }));
      excludedCounts.oedema_weight++;
      for (const k of ["waz", "whz", "baz"]) if (ind[k]) ind[k].excluded = "oedema";
    }
    for (const [k, r] of Object.entries(ind)) {
      if (r.implausible) {
        v.flags.push(flag("biologically_implausible", `${k} z-score ${r.z} is outside the WHO plausible range; usually a measurement or recording error`, { variable: k }));
        if (opts.implausible === "exclude" && !r.excluded) { r.excluded = "implausible"; excludedCounts.implausible++; }
      }
    }
    if (ind.bmi_class && (bmiPlausible === null || oedema)) ind.bmi_class.excluded = bmiPlausible === null ? "implausible" : "oedema";

    const vals = {
      weight_kg: v.weightKg !== null && !oedema ? v.weightKg : null,
      height_cm: v.heightCm,
      bmi: bmiPlausible !== null && !oedema ? bmiPlausible : null,
      muac_cm: v.muacCm,
      hc_cm: v.hcCm,
    };
    for (const k of Object.keys(Z_VARS)) vals[k] = ind[k] && !ind[k].excluded && isNum(ind[k].z) ? ind[k].z : null;
    for (const [k, x] of Object.entries(v.intake)) vals[`intake.${k}`] = x;
    for (const [k, x] of Object.entries(v.measures)) vals[`measures.${k}`] = x;
    const states = visitConditions(v, ind);
    return { v, ind, na, vals, states, bmiRaw: bmi };
  });

  // 2. Series, per-visit changes, trajectories
  const names = new Set();
  for (const r of rows) for (const [k, x] of Object.entries(r.vals)) if (x !== null) names.add(k);
  const order = [...Object.keys(MEASUREMENT_VARS), ...Object.keys(Z_VARS), ...[...names].filter((n) => n.includes(".")).sort()].filter((n) => names.has(n));
  const series = {};
  for (const name of order) series[name] = rows.map((r, i) => ({ i, day: visits[i].date.day, date: visits[i].date.iso, value: r.vals[name] })).filter((s) => isNum(s.value));

  const sincePrev = rows.map(() => ({}));
  const sinceBase = rows.map(() => ({}));
  for (const name of order) {
    const s = series[name];
    const isZ = ZSET.has(name);
    for (let k = 1; k < s.length; k++) {
      sincePrev[s[k].i][name] = changeOf(s[k].value, { date: s[k - 1].date, value: s[k - 1].value }, s[k].day - s[k - 1].day, isZ);
      sinceBase[s[k].i][name] = changeOf(s[k].value, { date: s[0].date, value: s[0].value }, s[k].day - s[0].day, isZ);
    }
  }

  // 3. Weight-loss significance for adults (standard intervals only)
  rows.forEach((r, i) => {
    const adult = r.v.ageMonths !== null ? r.v.ageMonths >= ADULT_FROM_MONTHS : opts.population === "adult";
    if (!adult || !sincePrev[i].weight_kg) return;
    for (const [target, ch] of [[sincePrev[i], sincePrev[i].weight_kg], [sinceBase[i], sinceBase[i].weight_kg]]) {
      if (!ch || !(ch.change < 0) || ch.percent_change === undefined) continue;
      if (target === sinceBase[i] && sincePrev[i].weight_loss_significance?.from_date === ch.from_date) continue; // same pair of visits as since_previous
      const sg = weightLossSignificance(-ch.percent_change, ch.days);
      if (sg && sg.interval) target.weight_loss_significance = { ...sg, loss_percent: rnd(-ch.percent_change, 2), days: ch.days, from_date: ch.from_date };
    }
  });

  // 4. Data-quality flags that need the series
  for (const name of Object.keys(Z_VARS)) {
    const s = series[name] ?? [];
    for (let k = 1; k < s.length; k++) {
      if (Math.abs(s[k].value - s[k - 1].value) >= 3) rows[s[k].i].v.flags.push(flag("large_z_change", `${name} changed by ${rnd(s[k].value - s[k - 1].value, 2)} z since ${s[k - 1].date}; check both measurements`, { variable: name }));
    }
  }
  const hs = series.height_cm ?? [];
  for (let k = 1; k < hs.length; k++) {
    const growing = rows[hs[k].i].v.ageMonths !== null && rows[hs[k].i].v.ageMonths < ADULT_FROM_MONTHS;
    const limit = growing ? 1 : 2;
    if (hs[k - 1].value - hs[k].value > limit) rows[hs[k].i].v.flags.push(flag("height_decreased", `height fell by ${rnd(hs[k - 1].value - hs[k].value, 1)} cm since ${hs[k - 1].date} (more than ${limit} cm); check the measurement`, { variable: "height_cm" }));
  }
  const ws = series.weight_kg ?? [];
  for (let k = 1; k < ws.length; k++) {
    const days = ws[k].day - ws[k - 1].day;
    const adult = rows[ws[k].i].v.ageMonths !== null && rows[ws[k].i].v.ageMonths >= ADULT_FROM_MONTHS;
    if (adult && days <= 30 && Math.abs(ws[k].value - ws[k - 1].value) / ws[k - 1].value > 0.2) rows[ws[k].i].v.flags.push(flag("weight_change_large", `weight changed by more than 20% in ${days} days; check for a recording error (or fluid shifts)`, { variable: "weight_kg" }));
  }

  // 5. Trajectory per variable
  const trajectory = {};
  for (const name of order) {
    const s = series[name];
    const isZ = ZSET.has(name);
    const values = s.map((x) => x.value);
    const t = { n: s.length, first: { date: s[0].date, value: rnd(s[0].value, 3) }, last: { date: s[s.length - 1].date, value: rnd(s[s.length - 1].value, 3) } };
    if (MEASUREMENT_VARS[name]) t.unit = MEASUREMENT_VARS[name];
    t.min = rnd(Math.min(...values), 3);
    t.max = rnd(Math.max(...values), 3);
    t.mean = rnd(mean(values), 3);
    if (s.length >= 2) {
      const span = s[s.length - 1].day - s[0].day;
      const change = s[s.length - 1].value - s[0].value;
      t.span_days = span;
      t.change = rnd(change, 3);
      if (!isZ && s[0].value !== 0) t.percent_change = rnd((change / Math.abs(s[0].value)) * 100, 2);
      const fit = ols(s.map((x) => x.day), values);
      if (fit) {
        t.slope_per_30d = sig(fit.slope * DAYS_PER_MONTH, 4);
        if (fit.ci95) { t.slope_se_per_30d = sig(fit.se * DAYS_PER_MONTH, 4); t.slope_ci95_per_30d = fit.ci95.map((x) => sig(x * DAYS_PER_MONTH, 4)); }
        if (fit.r2 !== null) t.r2 = rnd(fit.r2, 3);
      }
      if (isZ) {
        t.direction = Math.abs(change) < opts.z_change_threshold ? "stable" : change > 0 ? "rising" : "falling";
        if (t.direction !== "stable") {
          const f = s[0].value, l = s[s.length - 1].value;
          t.moving = Math.sign(f) * Math.sign(l) < 0 ? "crossed_median" : Math.abs(l) < Math.abs(f) ? "toward_median" : "away_from_median";
        }
      }
    }
    trajectory[name] = t;
  }

  // 6. Conditions over time
  const conditions = {};
  for (const name of COND_NAMES) {
    const seq = rows.map((r, i) => ({ i, state: r.states[name], date: visits[i].date.iso, day: visits[i].date.day })).filter((x) => x.state !== null);
    if (!seq.length) continue;
    const def = CONDITIONS[name];
    const first = seq[0], last = seq[seq.length - 1];
    const c = { assessed_visits: seq.length, baseline: def.labels[first.state], last: def.labels[last.state], worst: def.labels[Math.max(...seq.map((x) => x.state))] };
    if (seq.length < 2) c.pattern = "single_assessment";
    else if (first.state > 0) {
      const later = seq.slice(1);
      if (last.state === 0) {
        c.pattern = "recovered";
        const fr = later.find((x) => x.state === 0);
        c.first_recovery_date = fr.date;
        c.days_to_first_recovery = fr.day - first.day;
        let run = 0;
        for (let k = seq.length - 1; k >= 0 && seq[k].state === 0; k--) run++;
        c.sustained_recovery = run >= opts.recovery_consecutive_visits;
      } else c.pattern = later.some((x) => x.state === 0) ? "relapsed" : "persistent";
    } else {
      const onset = seq.slice(1).find((x) => x.state > 0);
      if (onset) { c.pattern = "incident"; c.first_onset_date = onset.date; c.days_to_onset = onset.day - first.day; c.resolved = last.state === 0; }
      else c.pattern = "never";
    }
    conditions[name] = c;
  }

  // 7. Visit-level data-quality flags
  const gaps = [];
  for (let i = 1; i < visits.length; i++) gaps.push(visits[i].date.day - visits[i - 1].date.day);
  const usable = rows.filter((r) => Object.values(r.vals).some((x) => x !== null)).length;
  rows.forEach((r) => { if (!Object.values(r.vals).some((x) => x !== null) && r.v.oedema === null) r.v.flags.push(flag("no_measurements", "no usable measurement on this visit")); });
  if (visits.length === 1) dq.push(flag("single_visit", "One visit only: indicators are shown, but change over time cannot be read"));
  if (gaps.length >= 3 && Math.max(...gaps) > 3 * median(gaps)) dq.push(flag("irregular_spacing", `The longest gap (${Math.max(...gaps)} days) is more than 3 times the median gap (${rnd(median(gaps), 0)} days)`));

  const visitOut = rows.map((r, i) => {
    const v = r.v;
    const o = { index: i + 1, date: v.date.iso, days_since_baseline: v.date.day - baselineDay };
    if (v.ageMonths !== null) { o.age_months = v.ageMonths; o.age_source = v.ageSource; }
    const meas = {};
    if (v.weightKg !== null) meas.weight_kg = rnd(v.weightKg, 3);
    if (v.heightCm !== null) meas.height_cm = rnd(v.heightCm, 2);
    if (r.bmiRaw !== null) meas.bmi = rnd(r.bmiRaw, 2);
    if (v.muacCm !== null) meas.muac_cm = rnd(v.muacCm, 2);
    if (v.hcCm !== null) meas.hc_cm = rnd(v.hcCm, 2);
    o.measurements = meas;
    if (v.oedema !== null) o.oedema = v.oedema;
    if (v.pregnant) o.pregnant = true;
    if (Object.keys(r.ind).length) o.indicators = r.ind;
    const cs = {};
    for (const n of COND_NAMES) if (r.states[n] !== null) cs[n] = CONDITIONS[n].labels[r.states[n]];
    if (Object.keys(cs).length) o.conditions = cs;
    if (Object.keys(v.intake).length) o.intake = v.intake;
    if (Object.keys(v.measures).length) o.measures = v.measures;
    if (Object.keys(sincePrev[i]).length) o.since_previous = sincePrev[i];
    if (Object.keys(sinceBase[i]).length) o.since_baseline = sinceBase[i];
    if (r.na.length) o.not_assessed = r.na;
    if (v.flags.length) o.flags = v.flags;
    return o;
  });

  const allFlags = [...dq, ...rows.flatMap((r, i) => r.v.flags.map((f) => ({ ...f, visit: i + 1, date: visits[i].date.iso })))];
  const ageless = visits.every((v) => v.ageMonths === null);
  if (ageless && opts.population !== "adult") warnings.push("No age was given (birth_date, age_months or baseline_age_months): WHO z-scores, BMI classes and MUAC cut-offs were not computed. Measurement changes and trends were.");

  return {
    id: p.id,
    ...(p.group ? { group: p.group } : {}),
    ...(p.sex ? { sex: p.sex } : {}),
    ...(p.birth ? { birth_date: p.birth.iso } : {}),
    summary: {
      visits: visits.length,
      visits_with_usable_measurements: usable,
      first_date: visits[0].date.iso,
      last_date: visits[visits.length - 1].date.iso,
      follow_up_days: visits[visits.length - 1].date.day - baselineDay,
      median_interval_days: gaps.length ? rnd(median(gaps), 1) : null,
      max_gap_days: gaps.length ? Math.max(...gaps) : null,
      excluded_values: excludedCounts,
    },
    trajectory,
    conditions,
    visits: visitOut,
    flags: allFlags,
    warnings,
    _rows: rows,
    _series: series,
  };
}

// ─── Cohort summaries ───────────────────────────────────────────────────────

const spread = (xs) => (xs.length ? { n: xs.length, median: rnd(median(xs), 1), q1: rnd(quantile(xs, 0.25), 1), q3: rnd(quantile(xs, 0.75), 1), min: Math.min(...xs), max: Math.max(...xs) } : { n: 0 });
const ciOut = (s, d = 3) => ({ n: s.n, mean: rnd(s.mean, d), sd: rnd(s.sd, d), se: rnd(s.se, d), ci95: s.ci95 ? s.ci95.map((x) => rnd(x, d)) : null });
const pct = (a, b) => (b > 0 ? rnd((a / b) * 100, 1) : null);

function outcomeSummary(results, name) {
  const withChange = results.map((r) => r.trajectory[name]).filter((t) => t && t.n >= 2);
  const baseline = results.map((r) => r.trajectory[name]?.first.value).filter(isNum);
  const last = results.map((r) => r.trajectory[name]?.last.value).filter(isNum);
  const changes = withChange.map((t) => t.change);
  const slopes = withChange.map((t) => t.slope_per_30d).filter(isNum);
  const o = {
    participants_with_value: results.filter((r) => r.trajectory[name]).length,
    participants_with_change: withChange.length,
    baseline: ciOut(meanSummary(baseline)),
    last: ciOut(meanSummary(last)),
    change: ciOut(meanSummary(changes)),
  };
  if (changes.length) { o.change_median = rnd(median(changes), 3); o.change_iqr = [rnd(quantile(changes, 0.25), 3), rnd(quantile(changes, 0.75), 3)]; }
  if (slopes.length) o.mean_slope_per_30d = ciOut(meanSummary(slopes), 4);
  if (ZSET.has(name)) o.direction = { rising: withChange.filter((t) => t.direction === "rising").length, stable: withChange.filter((t) => t.direction === "stable").length, falling: withChange.filter((t) => t.direction === "falling").length };
  return o;
}

function conditionSummary(results, name) {
  const def = CONDITIONS[name];
  const cs = results.map((r) => r.conditions[name]).filter(Boolean);
  if (!cs.length) return null;
  const lab = (l) => def.labels.indexOf(l);
  const n = cs.length;
  const two = cs.filter((c) => c.pattern !== "single_assessment");
  const matrix = def.labels.map(() => def.labels.map(() => 0));
  for (const c of two) matrix[lab(c.baseline)][lab(c.last)]++;
  const atRisk = two.filter((c) => c.baseline === "none");
  const affected = two.filter((c) => c.baseline !== "none");
  const incident = atRisk.filter((c) => c.pattern === "incident");
  const recovered = affected.filter((c) => c.pattern === "recovered");
  const toRecover = recovered.map((c) => c.days_to_first_recovery).filter(isNum);
  const toOnset = incident.map((c) => c.days_to_onset).filter(isNum);
  const s = {
    label: def.definition,
    assessed_participants: n,
    baseline_prevalence: { n: cs.filter((c) => c.baseline !== "none").length, percent: pct(cs.filter((c) => c.baseline !== "none").length, n) },
    last_prevalence: { n: cs.filter((c) => c.last !== "none").length, percent: pct(cs.filter((c) => c.last !== "none").length, n) },
    followed_participants: two.length,
    incidence: { at_risk: atRisk.length, new_cases: incident.length, percent: pct(incident.length, atRisk.length), resolved_by_last_visit: incident.filter((c) => c.resolved).length, median_days_to_onset: toOnset.length ? rnd(median(toOnset), 0) : null },
    recovery: {
      affected_at_baseline: affected.length, recovered: recovered.length, percent: pct(recovered.length, affected.length),
      sustained: recovered.filter((c) => c.sustained_recovery).length, relapsed: affected.filter((c) => c.pattern === "relapsed").length, persistent: affected.filter((c) => c.pattern === "persistent").length,
      median_days_to_first_recovery: toRecover.length ? rnd(median(toRecover), 0) : null,
    },
    transitions: { labels: def.labels, baseline_by_last: matrix },
  };
  return s;
}

function retention(results, opts) {
  const sched = opts.schedule_days;
  if (!sched) return null;
  const tol = opts.schedule_tolerance_days;
  const n = results.length;
  return {
    tolerance_days: tol,
    note: "Every analysed participant is counted as due at every scheduled day; participants whose follow-up legitimately ended earlier (or who joined late) lower the percentages.",
    points: sched.map((d) => {
      const seen = results.filter((r) => r._rows.some((row) => Math.abs(row.v.date.day - r._rows[0].v.date.day - d) <= tol)).length;
      const still = results.filter((r) => r._rows[r._rows.length - 1].v.date.day - r._rows[0].v.date.day >= d - tol).length;
      return { day: d, seen, percent_seen: pct(seen, n), still_in_follow_up: still, percent_still_in_follow_up: pct(still, n) };
    }),
  };
}

function groupBlock(results, varNames) {
  const outcomes = {};
  for (const name of varNames) outcomes[name] = outcomeSummary(results, name);
  const conds = {};
  for (const name of COND_NAMES) { const s = conditionSummary(results, name); if (s) conds[name] = s; }
  return { n: results.length, outcomes, conditions: conds };
}

function compareTwoGroups(results, groups, varNames) {
  const [a, b] = groups;
  const out = {};
  for (const name of varNames) {
    const ch = (g) => results.filter((r) => r.group === g).map((r) => r.trajectory[name]).filter((t) => t && t.n >= 2).map((t) => t.change);
    const x = ch(a), y = ch(b);
    const w = welchDifference(x, y);
    if (w) out[name] = { n: [x.length, y.length], mean_change: [rnd(mean(x), 3), rnd(mean(y), 3)], difference: rnd(w.difference, 3), se: rnd(w.se, 3), df: w.df === null ? null : rnd(w.df, 1), ci95: w.ci95.map((v) => rnd(v, 3)) };
  }
  return { groups: [a, b], note: `Difference in mean change (${a} minus ${b}) with a Welch 95% interval. Unadjusted and descriptive: no allowance for baseline differences, follow-up length, clustering or missing visits.`, outcomes: out };
}

// ─── Public entry points ────────────────────────────────────────────────────

async function prepare(participants, opts, fetchRows) {
  const plans = participants.map((p) => p.visits.map((v) => planVisit(p, v, opts)));
  const refs = await loadReferences(collectNeeds(plans.flat()), fetchRows);
  return { plans, refs };
}

function visitCountOf(list) { return list.reduce((a, p) => a + (Array.isArray(p?.visits) ? p.visits.length : 0), 0); }

/** body: one participant { id?, sex?, birth_date?, visits:[...], options? }. fetchRows(table, filters, limit) -> rows (may throw). */
export async function analyseParticipantRequest(body, fetchRows) {
  if (!isObj(body)) return fail("body must be a JSON object");
  const o = readOptions(body.options);
  if (o.error) return fail(o.error);
  const parsed = parseParticipant(body, "participant", true);
  if (!parsed.ok) return fail(parsed.error);
  const { plans, refs } = await prepare([parsed.p], o.options, fetchRows);
  const result = analyseParticipant(parsed.p, plans[0], refs, o.options);
  const { _rows, _series, ...participant } = result;
  const warnings = [...participant.warnings];
  if (refs.errors) warnings.push(`${refs.errors} WHO reference lookup(s) failed; the affected indicators are listed under not_assessed.`);
  delete participant.warnings;
  return { ok: true, data: { participant, warnings, options: publicOptions(o.options), source: SOURCE, disclaimer: DISCLAIMER } };
}

const DISCLAIMER = "Screening and research aid, not a diagnosis. Trends, statuses and flags describe the numbers sent; they do not replace clinical assessment, and values are never corrected.";

function publicOptions(o) {
  const { include_visits, include_table, schedule_days, ...rest } = o;
  return { ...rest, ...(schedule_days ? { schedule_days } : {}) };
}

/** body: { participants:[...], options? } */
export async function analyseCohortRequest(body, fetchRows) {
  if (!isObj(body)) return fail("body must be a JSON object");
  const o = readOptions(body.options);
  if (o.error) return fail(o.error);
  const opts = o.options;
  if (!Array.isArray(body.participants) || body.participants.length === 0) return fail("'participants' must be an array with at least one participant");
  if (body.participants.length > LONGITUDINAL_LIMITS.max_participants) return fail(`at most ${LONGITUDINAL_LIMITS.max_participants} participants per request`);
  if (visitCountOf(body.participants) > LONGITUDINAL_LIMITS.max_total_visits) return fail(`at most ${LONGITUDINAL_LIMITS.max_total_visits} visits in all`);

  const parsed = [];
  const excluded = [];
  const seen = new Set();
  body.participants.forEach((raw, i) => {
    const fallback = `P${String(i + 1).padStart(3, "0")}`;
    const r = parseParticipant(raw, fallback);
    if (!r.ok) { excluded.push({ id: isObj(raw) && !absent(raw.id) ? String(raw.id).slice(0, 64) : fallback, reason: r.error }); return; }
    if (seen.has(r.p.id)) { excluded.push({ id: r.p.id, reason: `duplicate participant id ${r.p.id}` }); return; }
    seen.add(r.p.id);
    parsed.push(r.p);
  });
  if (!parsed.length) return fail(`no participant could be analysed. First problem: ${excluded[0].reason}`);
  const groups = [...new Set(parsed.map((p) => p.group).filter(Boolean))];
  if (groups.length > LONGITUDINAL_LIMITS.max_groups) return fail(`at most ${LONGITUDINAL_LIMITS.max_groups} groups`);

  const { plans, refs } = await prepare(parsed, opts, fetchRows);
  const results = parsed.map((p, i) => analyseParticipant(p, plans[i], refs, opts));

  const warnings = [];
  if (refs.errors) warnings.push(`${refs.errors} WHO reference lookup(s) failed; the affected indicators are listed under not_assessed in each participant's visits.`);
  const ageless = results.filter((r) => r._rows.every((x) => x.v.ageMonths === null)).length;
  if (ageless && opts.population !== "adult") warnings.push(`${ageless} participant(s) had no age (birth_date, age_months or baseline_age_months): no WHO z-scores or BMI classes for them.`);
  const sexless = results.filter((r) => !r.sex && r._rows.some((x) => x.v.ageMonths !== null && x.v.ageMonths < ADULT_FROM_MONTHS)).length;
  if (sexless) warnings.push(`${sexless} child participant(s) had no sex: no WHO z-scores for them.`);
  if (excluded.length) warnings.push(`${excluded.length} participant(s) were left out; see excluded.`);
  const withTwo = results.filter((r) => r.summary.visits >= 2).length;
  if (withTwo < results.length) warnings.push(`${results.length - withTwo} participant(s) have one visit only and contribute no change.`);

  const varNames = [...Object.keys(MEASUREMENT_VARS), ...Object.keys(Z_VARS)].filter((n) => results.some((r) => r.trajectory[n]));
  const custom = [...new Set(results.flatMap((r) => Object.keys(r.trajectory)).filter((n) => n.includes(".")))].sort();
  const allVars = [...varNames, ...custom];

  const fu = results.map((r) => r.summary.follow_up_days);
  const vp = results.map((r) => r.summary.visits);
  const totals = results.reduce((a, r) => { for (const k of Object.keys(a)) a[k] += r.summary.excluded_values[k]; return a; }, { implausible: 0, out_of_range: 0, oedema_weight: 0 });
  const flagCounts = {};
  for (const r of results) for (const f of r.flags) flagCounts[f.code] = (flagCounts[f.code] ?? 0) + 1;

  const cohort = {
    participants: { submitted: body.participants.length, analysed: results.length, with_two_or_more_visits: withTwo, excluded: excluded.length },
    visits: { total: vp.reduce((a, b) => a + b, 0), per_participant: spread(vp), excluded_values: totals },
    follow_up: { days: spread(fu), ...(opts.schedule_days ? { retention: retention(results, opts) } : {}) },
    data_quality_flags: flagCounts,
    outcomes: Object.fromEntries(allVars.map((n) => [n, outcomeSummary(results, n)])),
    conditions: Object.fromEntries(COND_NAMES.map((n) => [n, conditionSummary(results, n)]).filter(([, s]) => s)),
  };
  if (groups.length) {
    cohort.groups = groups.map((g) => ({ group: g, ...groupBlock(results.filter((r) => r.group === g), allVars) }));
    const ungrouped = results.filter((r) => !r.group).length;
    if (ungrouped) warnings.push(`${ungrouped} participant(s) have no group and are left out of by-group results.`);
    if (groups.length === 2) cohort.comparison = compareTwoGroups(results, groups, allVars);
  }

  const participants = results.map((r) => {
    const { _rows, _series, warnings: w, visits, ...rest } = r;
    const brief = {
      id: rest.id, ...(rest.group ? { group: rest.group } : {}), ...(rest.sex ? { sex: rest.sex } : {}),
      visits: rest.summary.visits, follow_up_days: rest.summary.follow_up_days,
      z_scores: Object.fromEntries(Object.keys(Z_VARS).filter((k) => rest.trajectory[k]).map((k) => [k, { baseline: rest.trajectory[k].first.value, last: rest.trajectory[k].last.value, direction: rest.trajectory[k].direction ?? null }])),
      conditions: Object.fromEntries(Object.entries(rest.conditions).map(([k, c]) => [k, c.pattern])),
      flags: rest.flags.length,
    };
    return opts.include_visits ? { ...rest, visits, warnings: w } : brief;
  });

  const data = { cohort, participants, excluded, warnings, options: publicOptions(opts), source: SOURCE, disclaimer: DISCLAIMER };
  if (opts.include_table) {
    const cols = new Set();
    const lines = [];
    for (const r of results) r._rows.forEach((row, i) => {
      const rec = { participant_id: r.id, group: r.group ?? null, sex: r.sex ?? null, visit: i + 1, date: row.v.date.iso, days_since_baseline: row.v.date.day - r._rows[0].v.date.day, age_months: row.v.ageMonths };
      for (const [k, x] of Object.entries(row.vals)) { rec[k] = isNum(x) ? rnd(x, 3) : null; cols.add(k); }
      for (const n of COND_NAMES) if (row.states[n] !== null) { rec[`cond_${n}`] = row.states[n]; cols.add(`cond_${n}`); }
      lines.push(rec);
    });
    if (lines.length > LONGITUDINAL_LIMITS.max_table_rows) return fail(`the table is limited to ${LONGITUDINAL_LIMITS.max_table_rows} rows`);
    const base = ["participant_id", "group", "sex", "visit", "date", "days_since_baseline", "age_months"];
    const preferred = [...Object.keys(MEASUREMENT_VARS), ...Object.keys(Z_VARS)];
    const rest = [...cols].sort((a, b) => {
      const ia = preferred.indexOf(a), ib = preferred.indexOf(b);
      if (ia !== -1 || ib !== -1) return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
      return a.localeCompare(b);
    });
    const columns = [...base, ...rest.filter((c) => lines.some((rec) => rec[c] !== null && rec[c] !== undefined))];
    data.table = { columns, note: "One row per participant-visit. Values left out of the analysis (implausible, out of range, oedema) are null. cond_* columns are condition states: 0 none, 1 present, 2 severe (or obesity); see GET /longitudinal/reference?section=conditions.", rows: lines.map((rec) => columns.map((c) => rec[c] ?? null)) };
  }
  return { ok: true, data };
}

// ─── Reference ──────────────────────────────────────────────────────────────

const SECTIONS = {
  input: () => ({
    analyse: "POST /longitudinal/analyse: { id?, sex?, birth_date?, baseline_age_months?, measured?, visits: [...], options? }",
    cohort: "POST /longitudinal/cohort: { participants: [ { id, group?, sex?, birth_date?, ... , visits } ], options? }",
    visit: {
      date: "YYYY-MM-DD (required, one visit per date)",
      age_months: "whole completed months; used when there is no birth_date",
      measurements: "weight_kg or weight_g; length_cm, height_cm (or _mm); muac_cm or muac_mm; hc_cm or hc_mm. Send only one spelling of each",
      measured: "lying or standing (default: lying under 24 months, standing from 24); also settable per participant",
      oedema: "true or false: bilateral pitting oedema",
      pregnant: "true: adult BMI classes are not given",
      intake: "{ energy_kcal: 1450, protein_g: 38 }: daily intake totals, any names (lower-case letters, digits, underscores)",
      measures: "{ hemoglobin_g_dl: 9.8, dds: 5 }: any other numeric outcome",
    },
    age: "Age comes from birth_date, else the visit's age_months, else baseline_age_months moved forward by the elapsed time (flagged as estimated). Without any age, WHO z-scores and classes are not computed; changes and trends still are.",
    options: {
      implausible: "exclude (default) leaves WHO-implausible z-scores out of trends and conditions; keep includes them. Flagged either way",
      muac_scheme: "impow (default: Malawi IMPOW 2025 to under 15 years, adult cut-offs after), cmam (115/125 mm, 6-59 months) or who_hiv_2008",
      z_change_threshold: `a z-score trend is rising or falling when the change from first to last exceeds this (default ${DEFAULTS.z_change_threshold}; 0.1 to 3)`,
      recovery_consecutive_visits: `visits in a row without the condition that count as sustained recovery (default ${DEFAULTS.recovery_consecutive_visits}; 1 to 10)`,
      population: "child or adult: only needed when no age is given",
      schedule_days: "cohort: scheduled visit days since each participant's first visit, e.g. [0, 90, 180, 365], for retention",
      schedule_tolerance_days: `cohort: days either side of a scheduled day that count as seen (default ${DEFAULTS.schedule_tolerance_days})`,
      include_visits: "cohort: return every participant's full visit-by-visit detail (default: a one-line summary each)",
      include_table: "cohort: also return a flat participant-visit table",
    },
  }),
  variables: () => ({
    measurements: MEASUREMENT_VARS,
    z_scores: Z_VARS,
    ranges: { plausible_input: PLAUSIBLE_RANGE, biologically_implausible_z: IMPLAUSIBLE_Z, bmi: [8, 100] },
    custom: "intake.<name> and measures.<name> are tracked like any other series: first, last, change, percent change, slope and interval",
  }),
  conditions: () => ({ states: "0 none, 1 present, 2 severe (obesity for overweight_obesity)", conditions: Object.fromEntries(COND_NAMES.map((n) => [n, { labels: CONDITIONS[n].labels, definition: CONDITIONS[n].definition, applies_to: CONDITIONS[n].population }])) }),
  patterns: () => ({ patterns: PATTERNS, cohort: "Incidence = new cases / participants without the condition at their first assessed visit. Recovery = recovered / participants with it at their first assessed visit. Both need 2 or more assessed visits and only see what happened at visit dates, so the true onset and recovery times lie between visits. days_to_onset and days_to_first_recovery are the days from the first assessed visit to the first visit showing the change." }),
  thresholds: () => ({
    z_change_threshold: `${DEFAULTS.z_change_threshold} z from first to last value (adjustable). An engine default for describing direction, not a WHO cut-off`,
    stunting_wasting_underweight: "z < -2 moderate, z < -3 severe (WHO)",
    height_decrease_flag: "more than 1 cm fall between visits in anyone under 19 years, more than 2 cm in adults",
    large_z_change_flag: "a z-score change of 3 or more between consecutive visits",
    weight_change_flag: "adults only: a weight change of more than 20% within 30 days",
    weight_loss_significance: "adults: % loss against the standard intervals (1 week, 1 month, 3, 6 months), only when the gap between visits matches one of them",
    flags_are_not_corrections: "Flags ask for a second look. A flagged value is never changed; WHO-implausible z-scores are left out of trends by default (options.implausible).",
  }),
  limits: () => ({ ...LONGITUDINAL_LIMITS }),
};
export const REFERENCE_SECTION_IDS = Object.keys(SECTIONS);

export function longitudinalReference(section) {
  if (section !== undefined && section !== null && section !== "") {
    if (!SECTIONS[section]) return fail(`'section' must be one of: ${REFERENCE_SECTION_IDS.join(", ")}`);
    return { ok: true, data: { section, [section]: SECTIONS[section]() } };
  }
  return { ok: true, data: { sections: REFERENCE_SECTION_IDS, ...Object.fromEntries(REFERENCE_SECTION_IDS.map((s) => [s, SECTIONS[s]()])), source: SOURCE, disclaimer: DISCLAIMER } };
}
