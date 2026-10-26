// Clinical Nutrition Research Engine (POST /research/harmonise, POST /research/convert,
// GET /research/variables, GET /research/reference).
// Pure functions, no I/O. Standardises the variables that differ between clinical nutrition studies so datasets can be pooled:
//  - anthropometry, dietary intake, biochemical indicators and clinical signs: one canonical unit per variable (or SI on request),
//    unit conversion, plausibility limits, below/above-detection-limit values, derived indices (BMI, % weight change, MUAC status, GLIM)
//  - nutrition diagnoses: free text, ICD-10 or NCP codes mapped to a fixed concept list, never guessed
//  - outcomes: yes/no, durations, dates and CMAM treatment outcomes put on one definition
// Variable names, canonical units, LOINC codes and plausibility limits come from the assessment registry (ITEMS in ./fhirAssessment.js),
// so this engine and the FHIR operations agree. Cut-offs come from the existing modules (whoAdultBmiClass, weightLossSignificance,
// evaluateGlim in ./fhirNcp.js; classifyMuacFixed in ./muacFixed.js). NCP term names are passed in by the route (ctx.ncpTerms), read from
// the ncp_diagnosis_terms table the FHIR facade already uses.

import { ITEMS } from "./fhirAssessment.js";
import { whoAdultBmiClass, weightLossSignificance, evaluateGlim } from "./fhirNcp.js";
import { classifyMuacFixed } from "./muacFixed.js";

export const SOURCE = "Variable names, canonical units, LOINC codes and plausibility limits from the assessment registry in src/fhirAssessment.js; WHO adult BMI classes and weight-loss intervals, GLIM (Cederholm 2019) from src/fhirNcp.js; fixed MUAC cut-offs from src/muacFixed.js; NCP diagnostic terms (2006 edition) from the ncp_diagnosis_terms table";

export const RESEARCH_LIMITS = { max_records: 500, max_columns: 150, max_convert_items: 100, max_diagnoses_per_record: 20, max_text_length: 200 };

const fail = (error) => ({ ok: false, error });
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const isNum = (x) => typeof x === "number" && Number.isFinite(x);
const sig = (v, n = 5) => (isNum(v) ? Number(v.toPrecision(n)) : v);
const rnd = (v, d = 2) => { const f = 10 ** d; return Math.round(v * f) / f; };
const slug = (s) => String(s).trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
const clip = (s) => String(s).trim().slice(0, RESEARCH_LIMITS.max_text_length);
const mkFlag = (variable, code, message, extra = {}) => ({ variable, code, message, ...extra });

// ─── Units ──────────────────────────────────────────────────────────────────
// Each unit of a variable has to() into the canonical unit and from() back. Units are never guessed: a unit the variable does not list is
// reported as unrecognised and the value is left out.

const lin = (f) => ({ to: (v) => v * f, from: (v) => v / f });
const DISPLAY = { "[lb_av]": "lb", "[in_i]": "in", "mm[Hg]": "mmHg", Cel: "°C", "[degF]": "°F", "umol/L": "µmol/L", "ug/L": "µg/L", "ug/dL": "µg/dL" };
const show = (u) => DISPLAY[u] ?? u;

// Lower-case spelling (after "µ" -> "u" and "mcg" -> "ug") -> unit code.
const UNIT_WORDS = {
  kg: "kg", kgs: "kg", kilogram: "kg", kilograms: "kg", g: "g", gram: "g", grams: "g", lb: "[lb_av]", lbs: "[lb_av]", pound: "[lb_av]", pounds: "[lb_av]", "[lb_av]": "[lb_av]",
  cm: "cm", centimetre: "cm", centimetres: "cm", centimeter: "cm", centimeters: "cm", m: "m", metre: "m", metres: "m", meter: "m", meters: "m", mm: "mm",
  in: "[in_i]", inch: "[in_i]", inches: "[in_i]", "[in_i]": "[in_i]",
  "%": "%", percent: "%", pct: "%", mmhg: "mm[Hg]", "mm[hg]": "mm[Hg]", "/min": "/min", bpm: "/min",
  c: "Cel", "°c": "Cel", cel: "Cel", degc: "Cel", f: "[degF]", "°f": "[degF]", "[degf]": "[degF]", degf: "[degF]",
  "g/dl": "g/dL", "g/l": "g/L", "mg/dl": "mg/dL", "mg/l": "mg/L", "mmol/l": "mmol/L", "umol/l": "umol/L", "nmol/l": "nmol/L", "pmol/l": "pmol/L", "meq/l": "meq/L",
  "ng/ml": "ng/mL", "ug/l": "ug/L", "ug/dl": "ug/dL", "pg/ml": "pg/mL", "mmol/mol": "mmol/mol",
  "kcal/d": "kcal/d", "kcal/day": "kcal/d", kcal: "kcal/d", "kj/d": "kJ/d", "kj/day": "kJ/d", kj: "kJ/d", "mj/d": "MJ/d", "mj/day": "MJ/d", mj: "MJ/d",
  "g/d": "g/d", "g/day": "g/d", "ml/d": "mL/d", "ml/day": "mL/d", ml: "mL/d", "l/d": "L/d", "l/day": "L/d", l: "L/d",
  d: "d", day: "d", days: "d", h: "h", hr: "h", hrs: "h", hour: "h", hours: "h", wk: "wk", wks: "wk", week: "wk", weeks: "wk",
  mo: "mo", mos: "mo", month: "mo", months: "mo", y: "y", yr: "y", yrs: "y", year: "y", years: "y", "kg/m2": "kg/m2", "kg/m²": "kg/m2",
};
const normUnit = (raw) => String(raw).trim().toLowerCase().replace(/[µμ]/g, "u").replace(/\s+/g, "").replace(/mcg/g, "ug");

function resolveUnit(def, raw) {
  const n = normUnit(raw);
  const direct = UNIT_WORDS[n];
  for (const c of [direct, direct && `${direct}/d`, n]) if (c && def.units[c]) return c;
  for (const u of Object.keys(def.units)) if (u.toLowerCase() === n) return u;
  return null;
}
const acceptedUnits = (def) => Object.keys(def.units).map(show);

const DURATION = { d: 1, h: 1 / 24, wk: 7, mo: 30.4375, y: 365.25 };
const SPECIAL = {
  temperature: { "[degF]": { to: (v) => ((v - 32) * 5) / 9, from: (v) => (v * 9) / 5 + 32 } },
  // IFCC mmol/mol <-> NGSP % (Hoelzel 2004): NGSP = 0.09148 x IFCC + 2.152
  hba1c: { "mmol/mol": { to: (v) => 0.09148 * v + 2.152, from: (v) => (v - 2.152) / 0.09148 } },
};
// Units the registry does not list but studies report. Factors are into the registry's canonical (first) unit.
const EXTRA_UNITS = {
  creatinine: { "umol/L": 1 / 88.4 }, // exact; the registry factor is rounded to 0.011312
  hemoglobin: { "mmol/L": 1.6114 },
  hba1c: { "mmol/mol": 1 },
  "energy-intake-kcal": { "kJ/d": 1 / 4.184, "MJ/d": 1000 / 4.184 },
};
const unitDefs = (units, special = {}) => Object.fromEntries(Object.entries(units).map(([u, f]) => [u, special[u] ?? lin(f)]));

// ─── Variable registry ──────────────────────────────────────────────────────

const VARS = new Map();
const register = (def) => {
  if (VARS.has(def.name)) throw new Error(`duplicate research variable ${def.name}`);
  VARS.set(def.name, { aliases: [], loinc: null, ncp_domain: null, ...def });
};
const AREA_NCP = { anthropometry: "AD", biochemical: "BD", clinical: "PD", dietary: "FH", nfpe: "PD" };

for (const [name, it] of Object.entries(ITEMS)) {
  if (it.kind === "string") continue;
  const base = { name, domain: it.area, label: it.display, loinc: it.loinc ?? null, ncp_domain: AREA_NCP[it.area] ?? null, source: "registry" };
  if (it.kind === "quantity") register({ ...base, kind: "quantity", canonical: Object.keys(it.units)[0], units: unitDefs({ ...it.units, ...(EXTRA_UNITS[name] ?? {}) }, SPECIAL[name]), min: it.min, max: it.max });
  else if (it.kind === "integer") register({ ...base, kind: "integer", min: it.min, max: it.max });
  else if (it.kind === "boolean") register({ ...base, kind: "boolean" });
  else if (it.kind === "coded") register({ ...base, kind: "category", options: it.options.map((o) => ({ code: o.code, display: o.display })) });
}

const ext = (name, domain, kind, label, extra = {}) => register({ name, domain, kind, label, source: "extension", ...extra });
const quant = (name, domain, label, units, min, max, extra = {}) => ext(name, domain, "quantity", label, { canonical: Object.keys(units)[0], units: unitDefs(units), min, max, ...extra });
const WEIGHT_UNITS = ITEMS.weight.units;

// Biochemical indicators not in the registry. No LOINC code is given: codes are only carried for items the API already registers.
quant("prealbumin", "biochemical", "Prealbumin (transthyretin)", { "mg/dL": 1, "mg/L": 0.1, "g/L": 100 }, 1, 100, { ncp_domain: "BD", aliases: ["transthyretin", "pre-albumin"] });
quant("urea-nitrogen", "biochemical", "Blood urea nitrogen (BUN). mmol/L is read as urea: 1 mmol/L urea = 2.801 mg/dL urea nitrogen", { "mg/dL": 1, "mmol/L": 2.801 }, 1, 300, { ncp_domain: "BD", aliases: ["bun", "blood-urea-nitrogen"] });
quant("vitamin-d-25oh", "biochemical", "25-hydroxyvitamin D", { "ng/mL": 1, "nmol/L": 0.4006, "ug/L": 1 }, 1, 300, { ncp_domain: "BD", aliases: ["vitamin-d", "vit-d", "25ohd", "25-oh-d", "25-hydroxyvitamin-d"] });
quant("serum-iron", "biochemical", "Serum iron", { "ug/dL": 1, "umol/L": 5.585 }, 1, 1000, { ncp_domain: "BD", aliases: ["iron-serum", "fe"] });
quant("transferrin-saturation", "biochemical", "Transferrin saturation", { "%": 1 }, 0, 100, { ncp_domain: "BD", aliases: ["tsat", "tfs"] });
quant("serum-zinc", "biochemical", "Serum or plasma zinc", { "ug/dL": 1, "umol/L": 6.538 }, 5, 500, { ncp_domain: "BD", aliases: ["zinc-serum", "plasma-zinc"] });
quant("serum-retinol", "biochemical", "Serum retinol (vitamin A)", { "ug/dL": 1, "umol/L": 28.65 }, 1, 200, { ncp_domain: "BD", aliases: ["retinol", "retinol-serum"] });
quant("serum-calcium", "biochemical", "Serum calcium", { "mg/dL": 1, "mmol/L": 4.008 }, 2, 20, { ncp_domain: "BD", aliases: ["calcium-serum"] });
quant("serum-magnesium", "biochemical", "Serum magnesium", { "mg/dL": 1, "mmol/L": 2.431 }, 0.2, 10, { ncp_domain: "BD", aliases: ["magnesium-serum"] });
quant("serum-phosphate", "biochemical", "Serum phosphate (as phosphorus)", { "mg/dL": 1, "mmol/L": 3.097 }, 0.3, 20, { ncp_domain: "BD", aliases: ["phosphate-serum", "serum-phosphorus"] });

// Derived-or-supplied indices, and the inputs the derivations need.
quant("bmi", "anthropometry", "Body mass index", { "kg/m2": 1 }, 5, 100, { ncp_domain: "AD", loinc: "39156-5", aliases: ["body-mass-index"] });
quant("waist-to-height-ratio", "anthropometry", "Waist-to-height ratio", { ratio: 1 }, 0.2, 1.5, { ncp_domain: "AD", aliases: ["whtr"] });
quant("weight-previous", "anthropometry", "Earlier or usual weight (for % weight change)", WEIGHT_UNITS, 0.2, 500, { ncp_domain: "AD", aliases: ["usual-weight", "previous-weight", "baseline-weight"] });
quant("weight-change-interval", "anthropometry", "Time between the earlier weight and the current weight", DURATION, 0, 3650, { ncp_domain: "AD", aliases: ["weight-interval"] });
quant("intake-reduction-duration", "dietary", "How long food intake has been reduced", DURATION, 0, 3650, { ncp_domain: "FH" });

// Demographics and clinical context.
quant("age-years", "demographic", "Age at assessment", { y: 1, mo: 1 / 12, wk: 7 / 365.2425, d: 1 / 365.2425 }, 0, 120, { ncp_domain: "CH", aliases: ["age"], assumeOk: true });
ext("sex", "demographic", "category", "Sex", {
  ncp_domain: "CH", aliases: ["gender"],
  options: [{ code: "male", display: "Male" }, { code: "female", display: "Female" }, { code: "other", display: "Other" }, { code: "unknown", display: "Unknown" }],
  synonyms: { male: ["m", "man", "men", "boy", "boys"], female: ["f", "woman", "women", "girl", "girls"], other: ["intersex", "non-binary", "nonbinary"], unknown: ["u", "unk", "not-stated", "unspecified"] },
});
ext("pregnant", "demographic", "boolean", "Currently pregnant", { ncp_domain: "CH" });
ext("muscle-mass-reduction", "nfpe", "category", "Reduced muscle mass (GLIM phenotypic criterion)", {
  ncp_domain: "PD", options: [{ code: "none", display: "None" }, { code: "mild-moderate", display: "Mild to moderate" }, { code: "severe", display: "Severe" }],
  synonyms: { none: ["normal", "absent", "no"], "mild-moderate": ["mild", "moderate", "mild-to-moderate"] },
});
ext("inflammation-status", "clinical", "category", "Inflammation (GLIM etiologic criterion)", {
  ncp_domain: "PD", options: [{ code: "none", display: "None" }, { code: "acute-disease-or-injury", display: "Acute disease or injury" }, { code: "chronic-disease", display: "Chronic disease" }],
  synonyms: { none: ["no", "absent"], "acute-disease-or-injury": ["acute", "acute-disease", "acute-illness", "injury"], "chronic-disease": ["chronic", "chronic-illness"] },
});
ext("malabsorption", "clinical", "boolean", "Malabsorption or reduced assimilation (GLIM etiologic criterion)", { ncp_domain: "PD" });
ext("malnutrition-screen-positive", "clinical", "boolean", "Positive result on a validated malnutrition screen", { ncp_domain: "PD", aliases: ["screen-positive", "must-positive", "nrs-positive"] });

// Outcomes and timeline.
const WORDS = (t, f) => ({ trueWords: t, falseWords: f });
ext("died-in-hospital", "outcome", "boolean", "Died during the hospital admission", { aliases: ["in-hospital-mortality", "hospital-mortality", "death-in-hospital"], ...WORDS(["died", "dead", "deceased", "death", "expired"], ["alive", "survived", "survivor", "discharged-alive"]) });
ext("readmission-30d", "outcome", "boolean", "Unplanned readmission within 30 days of discharge", { aliases: ["readmitted-30d", "30-day-readmission"] });
ext("icu-admission", "outcome", "boolean", "Admitted to intensive care during the stay", { aliases: ["icu"] });
ext("hospital-acquired-infection", "outcome", "boolean", "Infection acquired during the stay", { aliases: ["infection", "nosocomial-infection", "hai"] });
quant("length-of-stay", "outcome", "Length of hospital stay (calendar days, same-day discharge = 0)", DURATION, 0, 3650, { aliases: ["los", "hospital-los"] });
quant("icu-length-of-stay", "outcome", "Length of intensive care stay", DURATION, 0, 3650, { aliases: ["icu-los"] });
ext("cmam-outcome", "outcome", "category", "Treatment outcome in community-based management of acute malnutrition", {
  aliases: ["treatment-outcome", "discharge-outcome", "program-outcome", "sam-outcome"],
  options: [{ code: "cured", display: "Cured / recovered" }, { code: "died", display: "Died" }, { code: "defaulted", display: "Defaulted / lost to follow-up" }, { code: "non-responder", display: "Non-responder / not recovered" }, { code: "transferred", display: "Transferred / referred" }],
  synonyms: {
    cured: ["cure", "recovered", "recovery", "discharged-cured"], died: ["death", "dead", "deceased", "mortality"],
    defaulted: ["default", "defaulter", "defaulters", "lost-to-follow-up", "ltfu", "absent", "abandoned"],
    "non-responder": ["non-recovered", "nonresponder", "non-response", "no-response", "failure", "non-cured", "not-cured", "not-recovered", "treatment-failure"],
    transferred: ["transfer", "transferred-out", "transfer-out", "referred", "referral", "medical-transfer"],
  },
});
for (const [name, label, aliases] of [
  ["admission-date", "Date of hospital or programme admission", ["date-of-admission", "admit-date", "admission"]],
  ["discharge-date", "Date of discharge", ["date-of-discharge", "discharge"]],
  ["index-date", "Index date for time-to-event outcomes (defaults to the admission date)", ["baseline-date", "enrolment-date", "enrollment-date"]],
  ["death-date", "Date of death", ["date-of-death"]],
  ["last-followup-date", "Last date the participant was known alive", ["last-contact-date", "last-follow-up-date"]],
  ["date-of-birth", "Date of birth", ["dob", "birth-date"]],
  ["assessment-date", "Date of the nutrition assessment", ["visit-date", "measurement-date"]],
]) ext(name, "timeline", "date", label, { aliases });
ext("diagnosis", "diagnosis", "diagnosis", "Nutrition-related diagnoses: free text, ICD-10 codes or NCP codes; several separated by ; or | or sent as an array", { aliases: ["diagnoses", "dx", "medical-diagnosis", "nutrition-diagnosis", "primary-diagnosis", "icd10", "icd-10"] });

// Aliases for registry variables (common column names in datasets).
const ALIASES = {
  weight: ["wt", "body-weight", "bodyweight", "bw"], height: ["ht", "stature", "standing-height"], length: ["recumbent-length", "supine-length"],
  hc: ["head-circumference", "ofc"], muac: ["mid-upper-arm-circumference", "mac"], waist: ["waist-circumference", "wc"],
  hemoglobin: ["hb", "hgb", "haemoglobin"], albumin: ["alb", "serum-albumin"], "total-protein": ["tp", "serum-total-protein"],
  glucose: ["blood-glucose", "random-glucose"], "glucose-fasting": ["fbg", "fpg", "fasting-glucose", "fasting-blood-glucose"],
  hba1c: ["a1c", "hb-a1c", "glycated-hemoglobin", "glycated-haemoglobin"], creatinine: ["creat", "serum-creatinine"], crp: ["c-reactive-protein"],
  "cholesterol-total": ["total-cholesterol", "tc", "cholesterol"], triglycerides: ["tg", "trig", "triglyceride"], ldl: ["ldl-c", "ldl-cholesterol"], hdl: ["hdl-c", "hdl-cholesterol"],
  "vitamin-b12": ["b12", "cobalamin"], ferritin: ["serum-ferritin"], "systolic-bp": ["sbp", "systolic"], "diastolic-bp": ["dbp", "diastolic"],
  "energy-intake-kcal": ["energy", "energy-intake", "calories", "kcal", "energy-kcal"], "protein-intake-g": ["protein", "protein-intake", "protein-g"],
  "fat-intake-g": ["fat", "fat-intake", "fat-g"], "carbohydrate-intake-g": ["carbohydrate", "carbohydrate-intake", "carbs", "cho", "carbohydrate-g"],
  "fluid-intake": ["fluids", "fluid"], "intake-percent-of-requirement": ["intake-percent", "percent-of-requirement"], "weight-change-percent": ["weight-loss-percent", "percent-weight-change"],
};
for (const [name, list] of Object.entries(ALIASES)) VARS.get(name).aliases.push(...list);

// Unit system used when the request asks for SI. The default is each variable's canonical (registry) unit.
const SI_UNITS = {
  hemoglobin: "g/L", albumin: "g/L", "total-protein": "g/L", glucose: "mmol/L", "glucose-fasting": "mmol/L", hba1c: "mmol/mol", creatinine: "umol/L",
  "cholesterol-total": "mmol/L", ldl: "mmol/L", hdl: "mmol/L", triglycerides: "mmol/L", "vitamin-b12": "pmol/L", folate: "nmol/L", ferritin: "ug/L", crp: "mg/L",
  prealbumin: "mg/L", "urea-nitrogen": "mmol/L", "vitamin-d-25oh": "nmol/L", "serum-iron": "umol/L", "serum-zinc": "umol/L", "serum-retinol": "umol/L",
  "serum-calcium": "mmol/L", "serum-magnesium": "mmol/L", "serum-phosphate": "mmol/L", "energy-intake-kcal": "kJ/d",
};
for (const [n, u] of Object.entries(SI_UNITS)) if (!VARS.get(n)?.units?.[u]) throw new Error(`SI unit ${u} is not defined for ${n}`);

// Column-name lookup: slug of a variable name or alias -> variable.
const NAME_INDEX = new Map();
for (const def of VARS.values()) {
  for (const k of [def.name, ...def.aliases].map(slug)) {
    if (NAME_INDEX.has(k) && NAME_INDEX.get(k) !== def) throw new Error(`research alias '${k}' is used by ${NAME_INDEX.get(k).name} and ${def.name}`);
    NAME_INDEX.set(k, def);
  }
}
const PREFIXES = [...NAME_INDEX.keys()].sort((a, b) => b.length - a.length);
const ID_KEYS = new Set(["id", "record-id", "subject-id", "participant-id", "patient-id", "pid"]);
const lookupVariable = (raw) => NAME_INDEX.get(slug(raw)) ?? null;

// ─── Cell parsing ───────────────────────────────────────────────────────────

const NA_TOKENS = new Set(["na", "n/a", "nan", "null", "missing", ".", "-", "--"]);
const TRUE_WORDS = new Set(["true", "t", "yes", "y", "1", "present", "positive", "pos"]);
const FALSE_WORDS = new Set(["false", "f", "no", "n", "0", "absent", "negative", "neg"]);

function isMissing(v, missingCodes) {
  if (v === null || v === undefined) return true;
  if (isObj(v) && "value" in v) return isMissing(v.value, missingCodes);
  if (typeof v === "string") { const t = v.trim().toLowerCase(); if (t === "" || NA_TOKENS.has(t)) return true; }
  return missingCodes.some((c) => c === v || (typeof v === "string" && String(c) === v.trim()) || (typeof c === "string" && typeof v === "number" && Number(c) === v));
}

// "12.5", 12.5, "12.5 g/dL", {value, unit}, "<5" -> { value, unit?, censored? } or { error }.
function parseNumeric(v) {
  let value = v, unit;
  if (isObj(v)) { value = v.value; unit = v.unit ?? v.code; }
  if (typeof value === "number") return isNum(value) ? { value, unit } : { error: "not_numeric" };
  if (typeof value !== "string") return { error: "not_numeric" };
  const m = value.trim().match(/^(<=|>=|<|>|≤|≥)?\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s*(.*)$/);
  if (!m || /^[,\d]/.test(m[3])) return { error: "not_numeric" };
  const censored = m[1] ? ({ "≤": "<=", "≥": ">=" }[m[1]] ?? m[1]) : undefined;
  return { value: Number(m[2]), unit: unit ?? (m[3] || undefined), censored };
}

function parseDate(raw, fmt) {
  const s = String(raw).trim();
  let y, mo, d, m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ].*)?$/);
  if (m) [y, mo, d] = [m[1], m[2], m[3]];
  else if (fmt === "ymd" && (m = s.match(/^(\d{4})[/.-](\d{1,2})[/.-](\d{1,2})$/))) [y, mo, d] = [m[1], m[2], m[3]];
  else if ((fmt === "dmy" || fmt === "mdy") && (m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/))) [y, mo, d] = fmt === "dmy" ? [m[3], m[2], m[1]] : [m[3], m[1], m[2]];
  else return null;
  [y, mo, d] = [Number(y), Number(mo), Number(d)];
  const ms = Date.UTC(y, mo - 1, d);
  const t = new Date(ms);
  if (y < 1900 || y > 2100 || t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d) return null;
  return { iso: t.toISOString().slice(0, 10), ms };
}
const diffDays = (later, earlier) => Math.round((later - earlier) / 864e5);

const catKey = (s) => String(s).trim().toLowerCase().replace(/[\s_]+/g, "-");
function categoryLookup(def) {
  if (def._lookup) return def._lookup;
  const map = new Map();
  for (const o of def.options) { map.set(catKey(o.code), o.code); map.set(catKey(o.display), o.code); }
  for (const [code, list] of Object.entries(def.synonyms ?? {})) for (const s of list) map.set(catKey(s), code);
  def._lookup = map;
  return map;
}

// One cell -> { missing } | { value, cell, flags, ... }. `o` carries the column's unit, target unit and study options.
function standardiseValue(def, raw, o) {
  const flags = [];
  let v = raw;
  if (o.valueMap && v !== null && v !== undefined && !isObj(v)) { const k = String(v).trim().toLowerCase(); if (Object.hasOwn(o.valueMap, k)) v = o.valueMap[k]; }
  if (isMissing(v, o.missingCodes ?? [])) return { missing: true, flags };
  const bad = (code, message) => { flags.push(mkFlag(def.name, code, message)); return { invalid: true, cell: null, flags }; };

  if (def.kind === "boolean") {
    if (typeof v === "boolean") return { value: v, cell: { value: v }, flags };
    const w = catKey(isObj(v) ? v.value : v);
    if (TRUE_WORDS.has(w) || def.trueWords?.includes(w)) return { value: true, cell: { value: true, ...(typeof v === "string" ? { original: v } : {}) }, flags };
    if (FALSE_WORDS.has(w) || def.falseWords?.includes(w)) return { value: false, cell: { value: false, ...(typeof v === "string" ? { original: v } : {}) }, flags };
    return bad("invalid_value", `'${clip(v)}' is not a yes/no value for ${def.name}. Send true/false, yes/no, 1/0, or map your codes in 'columns'.`);
  }
  if (def.kind === "category") {
    const code = categoryLookup(def).get(catKey(isObj(v) ? v.value : v));
    if (!code) return bad("unrecognised_category", `'${clip(v)}' is not a recognised ${def.name} value. Accepted: ${def.options.map((x) => x.code).join(", ")}. Map your codes with 'value_map' in 'columns'.`);
    return { value: code, cell: { value: code, ...(typeof v === "string" && v !== code ? { original: v } : {}) }, flags };
  }
  if (def.kind === "date") {
    const d = parseDate(v, o.dateFormat);
    if (!d) return bad("invalid_date", `'${clip(v)}' is not a valid date for ${def.name}. Use YYYY-MM-DD, or set 'date_format' (dmy, mdy, ymd) for other layouts; day/month order is never guessed.`);
    return { value: d.iso, date: d, cell: { value: d.iso, ...(String(v) !== d.iso ? { original: String(v) } : {}) }, flags };
  }

  const p = parseNumeric(v);
  if (p.error) return bad("not_numeric", `'${clip(isObj(v) ? v.value : v)}' is not a number for ${def.name}. Decimal commas and thousands separators are not guessed.`);
  if (def.kind === "integer") {
    if (p.unit) return bad("unexpected_unit", `${def.name} is a count and takes no unit.`);
    if (!Number.isInteger(p.value)) return bad("not_integer", `${def.name} must be a whole number.`);
    if (p.value < def.min || p.value > def.max) { flags.push(mkFlag(def.name, "out_of_range", `${p.value} is outside ${def.min} to ${def.max} for ${def.name}.`)); return { outOfRange: true, cell: o.implausible === "null" ? { value: null, excluded: "out_of_range" } : { value: p.value }, value: o.implausible === "null" ? undefined : p.value, flags }; }
    return { value: p.value, cell: { value: p.value }, flags };
  }

  // quantity
  const rawUnit = p.unit ?? o.unit ?? o.studyUnit ?? null;
  const unitSource = p.unit ? "cell" : o.unit ? (o.unitSource ?? "column") : o.studyUnit ? "study_units" : "assumed_canonical";
  const code = rawUnit ? resolveUnit(def, rawUnit) : def.canonical;
  if (!code) { const r = bad("unrecognised_unit", `Unit '${clip(rawUnit)}' is not accepted for ${def.name}. Accepted: ${acceptedUnits(def).join(", ")}.`); return { ...r, unitSource }; }
  const canon = def.units[code].to(p.value);
  let outOfRange = false;
  if (canon < def.min || canon > def.max) {
    outOfRange = true;
    const possible = Object.keys(def.units).filter((u) => u !== code && def.units[u].to(p.value) >= def.min && def.units[u].to(p.value) <= def.max).map(show);
    flags.push(mkFlag(def.name, "out_of_range", `${sig(p.value)} ${show(code)} is outside the plausible range for ${def.name} (${def.min} to ${def.max} ${show(def.canonical)}).${possible.length ? ` It would be plausible in ${possible.join(" or ")}. Nothing was changed.` : ""}`, possible.length ? { possible_units: possible } : {}));
    if (o.implausible === "null") return { outOfRange, unitSource, cell: { value: null, excluded: "out_of_range" }, flags };
  }
  if (p.censored) flags.push(mkFlag(def.name, "censored_value", `Reported as ${p.censored}${sig(p.value)}: the number is used as stated and marked censored.`, { severity: "info" }));
  const target = o.targetCode && def.units[o.targetCode] ? o.targetCode : def.canonical;
  const cell = { value: sig(def.units[target].from(canon)), unit: show(target) };
  const converted = code !== target;
  if (converted) cell.original = { value: sig(p.value), unit: show(code) };
  if (p.censored) cell.censored = p.censored;
  return { value: canon, cell, converted, outOfRange, unitSource, flags };
}

// ─── Column plan ────────────────────────────────────────────────────────────

function resolveColumn(key, mapping) {
  const m = mapping && Object.hasOwn(mapping, key) ? mapping[key] : null;
  if (m) return { type: "var", def: VARS.get(m._variable), unit: m.unit, unitSource: "mapping", valueMap: m._valueMap, via: "columns" };
  const k = slug(key);
  if (ID_KEYS.has(k)) return { type: "id" };
  const hit = NAME_INDEX.get(k);
  if (hit) return { type: "var", def: hit, via: hit.name === k ? "name" : "alias" };
  for (const prefix of PREFIXES) {
    if (!k.startsWith(`${prefix}-`)) continue;
    const def = NAME_INDEX.get(prefix);
    if (def.kind !== "quantity") continue;
    const rest = k.slice(prefix.length + 1);
    const unit = resolveUnit(def, rest.replace(/-/g, "/")) ?? resolveUnit(def, rest.replace(/-/g, ""));
    if (unit) return { type: "var", def, unit, unitSource: "column_name", via: "unit_suffix" };
  }
  return { type: "unmapped" };
}

// ─── Diagnoses ──────────────────────────────────────────────────────────────
// A fixed concept list. A concept is assigned only on explicit evidence: a text pattern, an ICD-10 code prefix, or an NCP code.
// Negation, uncertainty ("suspected", "history of") and several conditions in one text are sent to review, never mapped silently.
// ncp lists the NCP diagnostic terms a dietitian would consider for the concept. They are candidates, not a diagnosis.

const CONCEPTS = [
  { key: "severe-malnutrition", label: "Severe malnutrition (including severe acute malnutrition, kwashiorkor, marasmus)", category: "malnutrition", re: /severe acute malnutrition|severe acute malnourish|severe malnutrition|severe malnourish|severe protein energy malnutrition|\bsam\b|kwashiorkor|marasm/, icd10: ["E40", "E41", "E42", "E43"], ncp: ["NI-5.2"], suppress: ["protein-energy-malnutrition"] },
  { key: "moderate-malnutrition", label: "Moderate malnutrition (including moderate acute malnutrition)", category: "malnutrition", re: /moderate acute malnutrition|moderate acute malnourish|moderate malnutrition|moderate malnourish|\bmam\b/, icd10: ["E44.0"], ncp: ["NI-5.2"], suppress: ["protein-energy-malnutrition"] },
  { key: "mild-malnutrition", label: "Mild malnutrition", category: "malnutrition", re: /mild malnutrition|mild malnourish/, icd10: ["E44.1"], ncp: ["NI-5.2"], suppress: ["protein-energy-malnutrition"] },
  { key: "protein-energy-malnutrition", label: "Protein-energy malnutrition, degree not stated", category: "malnutrition", re: /protein energy malnutrition|\bpem\b|malnutrition|malnourish|undernutrition|undernourish/, icd10: ["E44", "E46"], ncp: ["NI-5.2"] },
  { key: "stunting", label: "Stunting (low height-for-age)", category: "growth", re: /stunt/, icd10: [], ncp: [] },
  { key: "wasting", label: "Wasting (low weight-for-height)", category: "growth", re: /(?<!muscle )(?<!tissue )\bwast(?:ing|ed)\b/, icd10: [], ncp: [] },
  { key: "underweight", label: "Underweight", category: "weight", re: /underweight|under weight|thinness|low body weight|low bmi/, icd10: [], ncp: ["NC-3.1"] },
  { key: "overweight-obesity", label: "Overweight and obesity (stated together)", category: "weight", re: /overweight (?:and|or|&) obes|overweight obes|overweight\/obes/, icd10: [], ncp: ["NC-3.3"], suppress: ["overweight", "obesity"] },
  { key: "overweight", label: "Overweight", category: "weight", re: /\boverweight\b/, icd10: [], ncp: ["NC-3.3"] },
  { key: "obesity", label: "Obesity", category: "weight", re: /\bobes(?:e|ity)\b/, icd10: ["E66"], ncp: ["NC-3.3"] },
  { key: "involuntary-weight-loss", label: "Involuntary weight loss", category: "weight", re: /(?:unintentional|involuntary|unintended|unexplained|abnormal) weight loss/, icd10: ["R63.4"], ncp: ["NC-3.2"] },
  { key: "cachexia", label: "Cachexia", category: "weight", re: /cachexi|cachectic/, icd10: ["R64"], ncp: ["NC-3.2"] },
  { key: "iron-deficiency-anaemia", label: "Iron-deficiency anaemia", category: "micronutrient", re: /iron deficiency an(?:a)?emia|\bida\b/, icd10: ["D50"], ncp: ["NC-2.2", "NI-55.1"], suppress: ["anaemia", "iron-deficiency"] },
  { key: "iron-deficiency", label: "Iron deficiency", category: "micronutrient", re: /iron deficien/, icd10: ["E61.1"], ncp: ["NC-2.2", "NI-55.1"] },
  { key: "anaemia", label: "Anaemia, cause not stated", category: "micronutrient", re: /\ban(?:a)?emi(?:a|c)\b/, icd10: ["D64"], ncp: ["NC-2.2"] },
  { key: "vitamin-b12-deficiency", label: "Vitamin B12 deficiency", category: "micronutrient", re: /b ?12 deficien|cobalamin deficien/, icd10: ["D51"], ncp: ["NI-54.1", "NC-2.2"] },
  { key: "folate-deficiency", label: "Folate deficiency", category: "micronutrient", re: /folate deficien|folic acid deficien/, icd10: ["D52"], ncp: ["NI-54.1", "NC-2.2"] },
  { key: "vitamin-a-deficiency", label: "Vitamin A deficiency", category: "micronutrient", re: /vitamin a deficien|xerophthalm|night blind/, icd10: ["E50"], ncp: ["NI-54.1", "NC-2.2"] },
  { key: "vitamin-d-deficiency", label: "Vitamin D deficiency (including rickets)", category: "micronutrient", re: /vitamin d deficien|rickets/, icd10: ["E55"], ncp: ["NI-54.1", "NC-2.2"] },
  { key: "zinc-deficiency", label: "Zinc deficiency", category: "micronutrient", re: /zinc deficien/, icd10: ["E60"], ncp: ["NI-55.1", "NC-2.2"] },
  { key: "iodine-deficiency", label: "Iodine deficiency", category: "micronutrient", re: /iodine deficien/, icd10: ["E00", "E01", "E02"], ncp: ["NI-55.1", "NC-2.2"] },
  { key: "scurvy", label: "Vitamin C deficiency (scurvy)", category: "micronutrient", re: /scurvy|vitamin c deficien/, icd10: ["E54"], ncp: ["NI-54.1"] },
  { key: "pellagra", label: "Niacin deficiency (pellagra)", category: "micronutrient", re: /pellagra|niacin deficien/, icd10: ["E52"], ncp: ["NI-54.1"] },
  { key: "thiamine-deficiency", label: "Thiamine deficiency (beriberi)", category: "micronutrient", re: /beri ?beri|thiamin(?:e)? deficien/, icd10: ["E51"], ncp: ["NI-54.1"] },
  { key: "dehydration", label: "Dehydration", category: "fluid", re: /dehydrat|volume depletion/, icd10: ["E86"], ncp: ["NI-3.1"] },
  { key: "dysphagia", label: "Dysphagia", category: "gastrointestinal", re: /dysphagia|swallowing difficult/, icd10: ["R13"], ncp: ["NC-1.1"] },
  { key: "malabsorption", label: "Intestinal malabsorption", category: "gastrointestinal", re: /malabsorp/, icd10: ["K90"], ncp: ["NC-1.4"] },
  { key: "type-1-diabetes", label: "Type 1 diabetes", category: "comorbidity", re: /type 1 diabetes|type i diabetes|\bt1dm\b|\biddm\b/, icd10: ["E10"], ncp: [], suppress: ["diabetes-unspecified"] },
  { key: "type-2-diabetes", label: "Type 2 diabetes", category: "comorbidity", re: /type 2 diabetes|type ii diabetes|\bt2dm\b|\bniddm\b/, icd10: ["E11"], ncp: [], suppress: ["diabetes-unspecified"] },
  { key: "gestational-diabetes", label: "Gestational diabetes", category: "comorbidity", re: /gestational diabetes|\bgdm\b/, icd10: ["O24.4"], ncp: [], suppress: ["diabetes-unspecified"] },
  { key: "diabetes-unspecified", label: "Diabetes mellitus, type not stated", category: "comorbidity", re: /diabetes/, icd10: ["E14"], ncp: [] },
  { key: "hypertension", label: "Hypertension", category: "comorbidity", re: /hypertensi/, icd10: ["I10"], ncp: [] },
  { key: "dyslipidaemia", label: "Dyslipidaemia", category: "comorbidity", re: /dyslipid|hyperlipid|hypercholesterol/, icd10: ["E78"], ncp: [] },
  { key: "chronic-kidney-disease", label: "Chronic kidney disease", category: "comorbidity", re: /chronic kidney disease|chronic renal|\bckd\b/, icd10: ["N18"], ncp: [] },
  { key: "hiv-infection", label: "HIV disease", category: "comorbidity", re: /\bhiv\b|\baids\b/, icd10: ["B20", "B21", "B22", "B23", "B24"], ncp: [] },
  { key: "tuberculosis", label: "Tuberculosis", category: "comorbidity", re: /tubercul|\btb\b/, icd10: ["A15", "A16", "A17", "A18", "A19"], ncp: [] },
];
const CONCEPT_BY_KEY = new Map(CONCEPTS.map((c) => [c.key, c]));
const ICD_PREFIXES = CONCEPTS.flatMap((c) => c.icd10.map((p) => [p, c.key])).sort((a, b) => b[0].length - a[0].length);
const NEGATION = /\b(?:no|not|non|without|negative|nil|absent|denies|excluded|ruled out|rule out|resolved|history of|hx of|suspected|possible|probable|query|r\/o)\b|\?/;
const ICD_SHAPE = /^[A-TV-Z]\d{2}(?:\.\d{1,4})?$/;
const NCP_SHAPE = /^N[IBC]-\d+(?:\.\d+)?$/;

const ncpRef = (code, terms) => ({ code, term: terms?.[code]?.term ?? null });

function normaliseOneDiagnosis(item, terms) {
  const text = item.text !== undefined && item.text !== null ? clip(item.text) : null;
  const codeRaw = item.code !== undefined && item.code !== null ? clip(item.code).toUpperCase().replace(/\s+/g, "") : null;
  const out = { input: text ?? codeRaw, status: "unmapped", concept: null, flags: [] };
  const withConcept = (key, matchedBy) => {
    const c = CONCEPT_BY_KEY.get(key);
    return { ...out, status: "mapped", matched_by: matchedBy, concept: key, label: c.label, category: c.category, icd10: c.icd10, ncp_candidates: c.ncp.map((x) => ncpRef(x, terms)) };
  };
  if (codeRaw) {
    if (NCP_SHAPE.test(codeRaw)) {
      if (terms && !terms[codeRaw]) return { ...out, status: "invalid_code", code: codeRaw, flags: [mkFlag("diagnosis", "unknown_ncp_code", `${codeRaw} is not in the NCP diagnostic terminology (2006 edition).`)] };
      return { ...out, status: "mapped", matched_by: "ncp_code", code: codeRaw, ncp: ncpRef(codeRaw, terms), concepts_listing_this_code: CONCEPTS.filter((c) => c.ncp.includes(codeRaw)).map((c) => c.key) };
    }
    if (ICD_SHAPE.test(codeRaw)) {
      const hit = ICD_PREFIXES.find(([p]) => codeRaw.startsWith(p));
      return hit ? { ...withConcept(hit[1], "icd10"), code: codeRaw } : { ...out, code: codeRaw, icd10_input: codeRaw, flags: [mkFlag("diagnosis", "icd10_not_in_concept_list", `${codeRaw} is not one of the ICD-10 codes this engine maps; it is kept as given.`, { severity: "info" })] };
    }
    if (!text) return { ...out, status: "invalid_code", code: codeRaw, flags: [mkFlag("diagnosis", "unrecognised_code", `'${codeRaw}' is neither an ICD-10 code (for example E43) nor an NCP code (for example NI-5.2).`)] };
  }
  if (!text) return { ...out, status: "unmapped", flags: [mkFlag("diagnosis", "empty_diagnosis", "No text or code was given.")] };
  const norm = text.toLowerCase().replace(/[^a-z0-9/&?]+/g, " ").replace(/\s+/g, " ").trim();
  let hits = CONCEPTS.filter((c) => c.re.test(norm));
  const suppressed = new Set(hits.flatMap((c) => c.suppress ?? []));
  hits = hits.filter((c) => !suppressed.has(c.key));
  if (hits.length === 0) return out;
  if (NEGATION.test(text.toLowerCase())) return { ...out, status: "review", candidates: hits.map((c) => c.key), flags: [mkFlag("diagnosis", "possible_negation_or_uncertainty", `'${text}' contains negation or uncertainty wording, so it was not mapped. Review it.`)] };
  if (hits.length > 1) return { ...out, status: "review", candidates: hits.map((c) => c.key), flags: [mkFlag("diagnosis", "several_conditions", `'${text}' names more than one condition. Separate them with ';' or send an array.`)] };
  return withConcept(hits[0].key, "text");
}

function normaliseDiagnoses(raw, terms) {
  let items;
  if (typeof raw === "string") items = raw.split(/[;|\n]/).map((s) => s.trim()).filter(Boolean).map((s) => (ICD_SHAPE.test(s.toUpperCase()) || NCP_SHAPE.test(s.toUpperCase()) ? { code: s } : { text: s }));
  else if (Array.isArray(raw)) items = raw.map((x) => (typeof x === "string" ? (ICD_SHAPE.test(x.trim().toUpperCase()) || NCP_SHAPE.test(x.trim().toUpperCase()) ? { code: x } : { text: x }) : isObj(x) ? { text: x.text ?? x.label ?? x.display ?? x.description, code: x.code } : { text: null }));
  else if (isObj(raw)) items = [{ text: raw.text ?? raw.label ?? raw.display ?? raw.description, code: raw.code }];
  else items = [];
  const flags = [];
  if (items.length > RESEARCH_LIMITS.max_diagnoses_per_record) { flags.push(mkFlag("diagnosis", "too_many_diagnoses", `Only the first ${RESEARCH_LIMITS.max_diagnoses_per_record} diagnoses were read.`)); items = items.slice(0, RESEARCH_LIMITS.max_diagnoses_per_record); }
  return { list: items.map((i) => normaliseOneDiagnosis(i, terms)), flags };
}

// ─── Derived variables ──────────────────────────────────────────────────────

const GLIM_INPUTS = ["muscle-mass-reduction", "inflammation-status", "malabsorption", "intake-percent-of-requirement", "intake-reduction-duration", "malnutrition-screen-positive"];

function derive(vals, dates, o) {
  const d = {};
  const flags = [];
  const put = (name, value, extra = {}) => { d[name] = { value, ...extra }; };

  let age = vals["age-years"];
  if (!isNum(age) && dates["date-of-birth"]) {
    const ref = dates["assessment-date"] ?? dates["admission-date"] ?? dates["index-date"];
    if (ref) {
      const years = (ref.ms - dates["date-of-birth"].ms) / (365.2425 * 864e5);
      if (years < 0 || years > 120) flags.push(mkFlag("age-years", "age_from_dates_implausible", "Age worked out from date of birth is outside 0 to 120 years."));
      else { age = years; put("age-years", rnd(years, 2), { unit: "y", derived_from: ["date-of-birth", dates["assessment-date"] ? "assessment-date" : dates["admission-date"] ? "admission-date" : "index-date"] }); }
    }
  }
  const adult = isNum(age) ? age >= 18 : o.population === "adult" ? true : o.population === "paediatric" ? false : undefined;

  // Anthropometry
  const w = vals.weight, h = vals.height;
  let bmi = vals.bmi;
  if (isNum(w) && isNum(h)) {
    const calc = w / (h / 100) ** 2;
    if (!isNum(bmi)) { bmi = calc; put("bmi", rnd(calc, 2), { unit: "kg/m²", derived_from: ["weight", "height"] }); }
    else if (Math.abs(calc - bmi) > 0.5) flags.push(mkFlag("bmi", "bmi_mismatch", `Supplied BMI ${rnd(bmi, 1)} differs from weight and height (${rnd(calc, 1)}).`));
  }
  if (isNum(bmi)) {
    if (vals.pregnant === true) flags.push(mkFlag("bmi-category", "not_applicable_pregnancy", "WHO adult BMI classes do not apply in pregnancy; no category was assigned.", { severity: "info" }));
    else if (adult === false) flags.push(mkFlag("bmi-category", "needs_growth_reference", "Under 18 years: BMI classes need an age- and sex-specific growth reference. Use GET /growth/assess (WHO BMI-for-age z-scores). No category was assigned.", { severity: "info" }));
    else if (adult === true) put("bmi-category", whoAdultBmiClass(bmi).code, { system: "WHO adult BMI classes" });
    else flags.push(mkFlag("bmi-category", "age_needed", "Age is needed to choose between adult BMI classes and a child growth reference. Send age, or set 'population' to adult or paediatric.", { severity: "info" }));
  }
  if (isNum(vals.waist) && isNum(h) && !isNum(vals["waist-to-height-ratio"])) put("waist-to-height-ratio", rnd(vals.waist / h, 3), { unit: "ratio", derived_from: ["waist", "height"] });

  let pct = vals["weight-change-percent"];
  const prev = vals["weight-previous"];
  if (!isNum(pct) && isNum(prev) && isNum(w) && prev > 0) { pct = ((prev - w) / prev) * 100; put("weight-change-percent", rnd(pct, 2), { unit: "%", note: "positive = loss", derived_from: ["weight-previous", "weight"] }); }
  const interval = vals["weight-change-interval"];
  if (isNum(pct) && isNum(interval)) { const s = weightLossSignificance(pct, interval); if (s) put("weight-loss-significance", s.level, { interval: s.interval }); }

  if (isNum(vals.muac) && isNum(age)) {
    const months = Math.floor(age * 12);
    if (months < 6) flags.push(mkFlag("muac-status", "muac_under_6_months", "Fixed MUAC cut-offs start at 6 months; no status was assigned.", { severity: "info" }));
    else {
      const scheme = o.muac_scheme ?? (months <= 59 ? "cmam" : "who_hiv_2008");
      if (scheme === "cmam" && months > 59) flags.push(mkFlag("muac-status", "cmam_scheme_age", "The CMAM MUAC scheme covers 6 to 59 months only; no status was assigned.", { severity: "info" }));
      else { const c = classifyMuacFixed(months, vals.muac, scheme); put("muac-status", c.status, { scheme: c.scheme, age_group: c.age_group, cutoffs_cm: c.cutoffs_cm }); }
    }
  }

  // Dietary
  const e = vals["energy-intake-kcal"];
  if (isNum(e) && e > 0) for (const [src, name, factor] of [["protein-intake-g", "protein-percent-energy", 4], ["fat-intake-g", "fat-percent-energy", 9], ["carbohydrate-intake-g", "carbohydrate-percent-energy", 4]]) {
    if (isNum(vals[src])) put(name, rnd((vals[src] * factor * 100) / e, 1), { unit: "% energy", note: "Atwater general factors (protein 4, fat 9, carbohydrate 4 kcal/g); alcohol and fibre are not counted", derived_from: [src, "energy-intake-kcal"] });
  }
  if (isNum(w) && w > 0) {
    if (isNum(vals["protein-intake-g"])) put("protein-intake-g-per-kg", rnd(vals["protein-intake-g"] / w, 2), { unit: "g/kg/d", derived_from: ["protein-intake-g", "weight"] });
    if (isNum(e)) put("energy-intake-kcal-per-kg", rnd(e / w, 1), { unit: "kcal/kg/d", derived_from: ["energy-intake-kcal", "weight"] });
  }

  // Malnutrition (GLIM): only when the dataset carries GLIM inputs, and only for adults.
  if (GLIM_INPUTS.some((n) => vals[n] !== undefined)) {
    if (adult === false) flags.push(mkFlag("glim-status", "glim_adult_only", "GLIM criteria are for adults; no status was assigned under 18 years.", { severity: "info" }));
    else if (vals["malnutrition-screen-positive"] === false) put("glim-status", "screen-negative", { note: "GLIM applies after a positive screen" });
    else {
      const g = evaluateGlim({ bmi, age, bmiSet: o.glim_bmi_cutoffs, lossPct: pct, lossPeriodDays: interval, muscle: vals["muscle-mass-reduction"], inflammation: vals["inflammation-status"], intakePct: vals["intake-percent-of-requirement"], intakeDays: vals["intake-reduction-duration"], malabsorption: vals.malabsorption });
      const status = g.diagnosed ? (g.severity === "severe" ? "malnutrition-severe" : "malnutrition-moderate") : g.notAssessed.length === 0 ? "criteria-not-met" : "insufficient-data";
      put("glim-status", status, { phenotypic: g.phenotypic, etiologic: g.etiologic, not_assessed: g.notAssessed, bmi_cutoffs: o.glim_bmi_cutoffs });
    }
  }

  // Outcomes
  const adm = dates["admission-date"], dis = dates["discharge-date"];
  if (!isNum(vals["length-of-stay"]) && adm && dis) {
    const days = diffDays(dis.ms, adm.ms);
    if (days < 0) flags.push(mkFlag("length-of-stay", "discharge_before_admission", "Discharge date is before the admission date."));
    else put("length-of-stay", days, { unit: "d", derived_from: ["admission-date", "discharge-date"], note: "calendar days; same-day discharge = 0" });
  }
  const idx = dates["index-date"] ?? adm, death = dates["death-date"], last = dates["last-followup-date"];
  if (idx && (death || last || o.hasDeathColumn || o.hasFollowUpColumn)) for (const n of [28, 90]) {
    let value = null, reason;
    if (death) {
      const days = diffDays(death.ms, idx.ms);
      if (days < 0) { flags.push(mkFlag(`mortality-${n}d`, "death_before_index", "Death date is before the index date.")); continue; }
      value = days <= n;
    } else if (last && diffDays(last.ms, idx.ms) >= n) value = false;
    else if (o.assume_alive_without_death_date) { value = false; reason = "assumed_alive_no_death_date"; }
    else reason = last ? "follow_up_shorter_than_window" : "no_death_date_and_no_follow_up_date";
    put(`mortality-${n}d`, value, { index: idx.iso, ...(reason ? { reason } : {}) });
  }
  return { derived: d, flags };
}

// ─── Statistics ─────────────────────────────────────────────────────────────

function describe(nums) {
  const a = nums.filter(isNum).sort((x, y) => x - y);
  if (!a.length) return null;
  const n = a.length, mean = a.reduce((s, x) => s + x, 0) / n;
  const sd = n > 1 ? Math.sqrt(a.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1)) : null;
  const mid = n % 2 ? a[(n - 1) / 2] : (a[n / 2 - 1] + a[n / 2]) / 2;
  return { n, mean: sig(mean, 4), sd: sd === null ? null : sig(sd, 4), median: sig(mid, 4), min: sig(a[0], 4), max: sig(a[n - 1], 4) };
}

// ─── POST /research/harmonise ───────────────────────────────────────────────

const oneOf = (v, list, name) => (v === undefined || list.includes(v) ? null : `'${name}' must be one of: ${list.join(", ")}`);

/** True when the request carries diagnoses, so the route can read the NCP terms before calling harmonise(). */
export function needsNcpTerms(body) {
  if (!isObj(body)) return false;
  const groups = Array.isArray(body.studies) ? body.studies.filter(isObj).map((s) => ({ records: s.records, columns: s.columns ?? body.columns })) : [{ records: body.records, columns: body.columns }];
  return groups.some(({ records, columns }) => {
    if (!Array.isArray(records)) return false;
    const keys = new Set();
    for (const r of records.slice(0, RESEARCH_LIMITS.max_records)) if (isObj(r)) for (const k of Object.keys(r)) keys.add(k);
    return [...keys].slice(0, RESEARCH_LIMITS.max_columns).some((k) => {
      const m = isObj(columns) && Object.hasOwn(columns, k) ? columns[k] : null;
      return m && typeof m.variable === "string" ? lookupVariable(m.variable)?.name === "diagnosis" : resolveColumn(k).def?.name === "diagnosis";
    });
  });
}

function harmoniseOne(body, ctx = {}) {
  if (!isObj(body)) return fail("Send a JSON object with a 'records' array.");
  const { records } = body;
  if (!Array.isArray(records) || records.length === 0) return fail("'records' must be a non-empty array of objects, one per participant or visit.");
  if (records.length > RESEARCH_LIMITS.max_records) return fail(`'records' is limited to ${RESEARCH_LIMITS.max_records} per request. Split larger datasets.`);
  if (!records.every(isObj)) return fail("Every item in 'records' must be an object.");
  const optErr = oneOf(body.unit_system, ["conventional", "si"], "unit_system") ?? oneOf(body.date_format, ["dmy", "mdy", "ymd"], "date_format") ?? oneOf(body.population, ["adult", "paediatric", "mixed"], "population")
    ?? oneOf(body.glim_bmi_cutoffs, ["default", "asian"], "glim_bmi_cutoffs") ?? oneOf(body.muac_scheme, ["cmam", "who_hiv_2008"], "muac_scheme") ?? oneOf(body.implausible, ["flag", "null"], "implausible");
  if (optErr) return fail(optErr);
  if (body.missing_codes !== undefined && (!Array.isArray(body.missing_codes) || body.missing_codes.length > 20)) return fail("'missing_codes' must be an array of up to 20 values, for example [-99, 999].");
  if (body.keep !== undefined && (!Array.isArray(body.keep) || body.keep.length > 20 || !body.keep.every((k) => typeof k === "string"))) return fail("'keep' must be an array of up to 20 column names to copy through unchanged.");
  for (const k of ["columns", "units", "target_units"]) if (body[k] !== undefined && !isObj(body[k])) return fail(`'${k}' must be an object.`);
  const unitSystem = body.unit_system ?? "conventional";

  const allKeys = new Set();
  for (const r of records) for (const k of Object.keys(r)) allKeys.add(k);
  if (allKeys.size > RESEARCH_LIMITS.max_columns) return fail(`Records have ${allKeys.size} distinct columns; the limit is ${RESEARCH_LIMITS.max_columns}.`);

  // Validate and normalise the column mapping, study units and target units.
  const mapping = Object.create(null);
  for (const [col, m] of Object.entries(body.columns ?? {})) {
    if (!isObj(m) || typeof m.variable !== "string") return fail(`columns.${col} must be an object with a 'variable' name. See GET /research/variables.`);
    const def = lookupVariable(m.variable);
    if (!def) return fail(`columns.${col}: unknown variable '${clip(m.variable)}'. See GET /research/variables.`);
    if (m.unit !== undefined && (def.kind !== "quantity" || !resolveUnit(def, m.unit))) return fail(`columns.${col}: unit '${clip(m.unit)}' is not accepted for ${def.name}${def.kind === "quantity" ? ` (accepted: ${acceptedUnits(def).join(", ")})` : ""}.`);
    if (m.value_map !== undefined && !isObj(m.value_map)) return fail(`columns.${col}.value_map must be an object, for example {"1": "male", "2": "female"}.`);
    mapping[col] = { _variable: def.name, unit: m.unit, _valueMap: m.value_map ? Object.fromEntries(Object.entries(m.value_map).map(([k, v]) => [String(k).trim().toLowerCase(), v])) : undefined };
  }
  const studyUnits = {};
  for (const [name, u] of Object.entries(body.units ?? {})) {
    const def = lookupVariable(name);
    if (!def || def.kind !== "quantity") return fail(`units.${name}: not a quantity variable. See GET /research/variables.`);
    const code = resolveUnit(def, u);
    if (!code) return fail(`units.${name}: '${clip(u)}' is not accepted (accepted: ${acceptedUnits(def).join(", ")}).`);
    studyUnits[def.name] = code;
  }
  const targets = {};
  for (const [name, def] of VARS) if (def.kind === "quantity") targets[name] = unitSystem === "si" ? (SI_UNITS[name] ?? def.canonical) : def.canonical;
  for (const [name, u] of Object.entries(body.target_units ?? {})) {
    const def = lookupVariable(name);
    if (!def || def.kind !== "quantity") return fail(`target_units.${name}: not a quantity variable. See GET /research/variables.`);
    const code = resolveUnit(def, u);
    if (!code) return fail(`target_units.${name}: '${clip(u)}' is not accepted (accepted: ${acceptedUnits(def).join(", ")}).`);
    targets[def.name] = code;
  }

  const plan = new Map();
  for (const k of allKeys) plan.set(k, resolveColumn(k, mapping));
  const keep = new Set(body.keep ?? []);
  const colNames = new Set([...plan.values()].filter((p) => p.type === "var").map((p) => p.def.name));
  const opts = { population: body.population ?? "mixed", glim_bmi_cutoffs: body.glim_bmi_cutoffs ?? "default", muac_scheme: body.muac_scheme, assume_alive_without_death_date: body.assume_alive_without_death_date === true, hasDeathColumn: colNames.has("death-date"), hasFollowUpColumn: colNames.has("last-followup-date") };

  const acc = new Map(); // variable -> accumulator
  const accOf = (def) => { if (!acc.has(def.name)) acc.set(def.name, { def, n: 0, converted: 0, outOfRange: 0, invalid: 0, units: {}, nums: [], counts: {} }); return acc.get(def.name); };
  const colUse = new Map([...allKeys].map((k) => [k, { n: 0, unitSources: {} }]));
  const unitsOut = {};
  let flagsTotal = 0;
  const dxCounts = {};
  const outRecords = [];

  records.forEach((rec, i) => {
    const out = { index: i, standardised: {}, derived: {}, flags: [] };
    const vals = {}, dates = {};
    let dxRaw;
    for (const [key, p] of plan) {
      const raw = rec[key];
      if (p.type === "id") { if (out.id === undefined && raw !== null && raw !== undefined && raw !== "") out.id = raw; continue; }
      if (p.type === "unmapped") { if (keep.has(key) && raw !== undefined) (out.kept ??= Object.create(null))[key] = raw; if (!isMissing(raw, body.missing_codes ?? [])) colUse.get(key).n++; continue; }
      const def = p.def;
      if (def.kind === "diagnosis") { if (!isMissing(raw, [])) { dxRaw = dxRaw === undefined ? raw : [].concat(dxRaw, raw); colUse.get(key).n++; } continue; }
      const r = standardiseValue(def, raw, { unit: p.unit, unitSource: p.unitSource, studyUnit: studyUnits[def.name] && !p.unit ? studyUnits[def.name] : undefined, targetCode: targets[def.name], valueMap: p.valueMap, dateFormat: body.date_format, implausible: body.implausible ?? "flag", missingCodes: body.missing_codes ?? [] });
      if (keep.has(key) && raw !== undefined) (out.kept ??= Object.create(null))[key] = raw;
      if (r.missing) continue;
      const a = accOf(def);
      colUse.get(key).n++;
      for (const f of r.flags) { out.flags.push({ column: key, ...f }); }
      if (r.unitSource) { const u = colUse.get(key).unitSources; u[r.unitSource] = (u[r.unitSource] ?? 0) + 1; }
      if (r.invalid) { a.invalid++; continue; }
      if (r.outOfRange) a.outOfRange++;
      if (out.standardised[def.name]) { out.flags.push(mkFlag(def.name, "duplicate_variable", `${def.name} was found in more than one column; the first value was kept (column '${key}' ignored).`)); continue; }
      out.standardised[def.name] = r.cell;
      a.n++;
      if (r.converted) a.converted++;
      if (r.cell.unit) { a.units[r.cell.unit] = (a.units[r.cell.unit] ?? 0) + 1; unitsOut[def.name] = r.cell.unit; }
      if (r.value !== undefined && r.cell.value !== null) {
        vals[def.name] = r.value;
        if (r.date) dates[def.name] = r.date;
        if (def.kind === "quantity" || def.kind === "integer") a.nums.push(r.cell.value);
        else if (def.kind === "boolean" || def.kind === "category") a.counts[String(r.value)] = (a.counts[String(r.value)] ?? 0) + 1;
      }
    }
    const dv = derive(vals, dates, opts);
    out.derived = dv.derived;
    for (const f of dv.flags) out.flags.push(f);
    for (const [name, x] of Object.entries(dv.derived)) {
      const def = VARS.get(name);
      const a = acc.get(name) ?? { def: def ?? { name, kind: typeof x.value === "number" ? "quantity" : "category", domain: "derived" }, n: 0, converted: 0, outOfRange: 0, invalid: 0, units: {}, nums: [], counts: {}, derived: true };
      a.n++;
      if (typeof x.value === "number") { a.nums.push(x.value); if (x.unit) unitsOut[name] = x.unit; } else if (x.value !== null) a.counts[String(x.value)] = (a.counts[String(x.value)] ?? 0) + 1;
      acc.set(name, a);
    }
    if (dxRaw !== undefined) {
      const dx = normaliseDiagnoses(dxRaw, ctx.ncpTerms);
      out.diagnoses = dx.list;
      for (const f of dx.flags) out.flags.push(f);
      out.diagnosis_concepts = [...new Set(dx.list.filter((x) => x.concept).map((x) => x.concept))];
      for (const x of dx.list) { const k = x.concept ?? (x.ncp ? `ncp:${x.ncp.code}` : `(${x.status})`); dxCounts[k] = (dxCounts[k] ?? 0) + 1; }
      for (const x of dx.list) for (const f of x.flags) out.flags.push(f);
    }
    flagsTotal += out.flags.filter((f) => f.severity !== "info").length;
    if (out.flags.length === 0) delete out.flags;
    outRecords.push(out);
  });

  // Dataset report
  const columns = [...plan].map(([col, p]) => {
    const use = colUse.get(col);
    if (p.type === "id") return { column: col, role: "identifier" };
    if (p.type === "unmapped") return { column: col, role: keep.has(col) ? "kept_unchanged" : "unmapped", records_with_value: use.n };
    const entry = { column: col, variable: p.def.name, matched_by: p.via, records_with_value: use.n };
    if (p.def.kind === "quantity") {
      entry.unit_sources = use.unitSources;
      if (use.unitSources.assumed_canonical && !p.def.assumeOk) entry.warning = `No unit was given for ${use.unitSources.assumed_canonical} value(s); the canonical unit (${show(p.def.canonical)}) was assumed. Declare it in 'units' or 'columns' to make this explicit.`;
    }
    return entry;
  });
  const variables = [...acc.values()].map((a) => {
    const row = { variable: a.def.name, domain: a.def.domain, kind: a.def.kind, n: a.n };
    if (a.derived) row.derived = true;
    if (a.def.kind === "quantity") Object.assign(row, { unit: unitsOut[a.def.name] ?? show(a.def.canonical), converted: a.converted, out_of_range: a.outOfRange, invalid: a.invalid, ...(describe(a.nums) ?? {}) });
    else if (a.nums.length) Object.assign(row, { out_of_range: a.outOfRange, invalid: a.invalid, ...(describe(a.nums) ?? {}) });
    else Object.assign(row, { invalid: a.invalid, counts: a.counts });
    return row;
  }).sort((x, y) => x.variable.localeCompare(y.variable));

  const tableCols = [...new Set(outRecords.flatMap((r) => [...Object.keys(r.standardised), ...Object.keys(r.derived)]))].sort();
  const hasDx = outRecords.some((r) => r.diagnoses);
  const table = {
    columns: ["id", ...tableCols, ...(hasDx ? ["diagnosis-concepts"] : [])],
    units: Object.fromEntries(tableCols.filter((c) => unitsOut[c]).map((c) => [c, unitsOut[c]])),
    rows: outRecords.map((r) => [r.id ?? null, ...tableCols.map((c) => (r.standardised[c] ?? r.derived[c])?.value ?? null), ...(hasDx ? [r.diagnosis_concepts?.length ? r.diagnosis_concepts.join(";") : null] : [])]),
  };
  const unmapped = columns.filter((c) => c.role === "unmapped");
  const warnings = columns.filter((c) => c.warning).map((c) => c.warning);
  if (unmapped.length) warnings.push(`${unmapped.length} column(s) were not recognised and were left out: ${unmapped.map((c) => c.column).join(", ")}. Map them in 'columns' (see GET /research/variables) or list them in 'keep'.`);
  if (ctx.ncpTermsError && hasDx) warnings.push(`NCP term names could not be read (${ctx.ncpTermsError}); NCP codes are shown without their term text and were not validated.`);

  const data = {
    study_id: body.study_id !== undefined ? clip(body.study_id) : undefined,
    summary: {
      records: records.length, unit_system: unitSystem,
      columns: { total: allKeys.size, mapped: columns.filter((c) => c.variable).length, unmapped: unmapped.length },
      values_converted: variables.reduce((s, v) => s + (v.converted ?? 0), 0),
      out_of_range_values: variables.reduce((s, v) => s + (v.out_of_range ?? 0), 0),
      invalid_values: variables.reduce((s, v) => s + (v.invalid ?? 0), 0),
      records_with_flags: outRecords.filter((r) => r.flags?.some((f) => f.severity !== "info")).length,
      ...(hasDx ? { diagnosis_concepts: dxCounts } : {}),
    },
    warnings, columns, variables, records: outRecords, table,
    notes: [
      "Values are standardised, not corrected: out-of-range values are flagged (or set to null if implausible='null') and are never altered. Units are never guessed; a column with no unit is reported as 'assumed_canonical'.",
      "Derived values are shown only when every input is present. Screening and classification aids, not diagnoses.",
    ],
    source: SOURCE,
  };
  if (data.study_id === undefined) delete data.study_id;
  return { ok: true, data };
}

// Several studies in one request: each keeps its own column mapping and units; everything lands in the same target units,
// so the pooled table can be stacked as it is. Options set at the top level are defaults for every study.
const POOL_SHARED = ["columns", "units", "date_format", "missing_codes", "population", "glim_bmi_cutoffs", "muac_scheme", "implausible", "keep", "assume_alive_without_death_date", "unit_system", "target_units"];

function harmoniseStudies(body, ctx) {
  const { studies } = body;
  if (body.records !== undefined) return fail("Send either 'records' (one study) or 'studies' (several), not both.");
  if (studies.length === 0 || studies.length > 10) return fail("'studies' must hold 1 to 10 studies.");
  const ids = new Set();
  let total = 0;
  for (const [i, s] of studies.entries()) {
    if (!isObj(s) || !Array.isArray(s.records)) return fail(`studies[${i}] must be an object with a 'records' array.`);
    if (s.study_id === undefined || s.study_id === null || String(s.study_id).trim() === "") return fail(`studies[${i}].study_id is required.`);
    const id = clip(s.study_id);
    if (ids.has(id)) return fail(`study_id '${id}' is used twice.`);
    ids.add(id);
    for (const k of ["unit_system", "target_units"]) if (s[k] !== undefined) return fail(`studies[${i}].${k} cannot differ between studies. Set it once at the top level so every study lands in the same units.`);
    total += s.records.length;
  }
  if (total > RESEARCH_LIMITS.max_records) return fail(`The studies hold ${total} records together; the limit is ${RESEARCH_LIMITS.max_records} per request.`);
  const shared = Object.fromEntries(POOL_SHARED.filter((k) => body[k] !== undefined).map((k) => [k, body[k]]));
  const results = [];
  for (const [i, s] of studies.entries()) {
    const r = harmoniseOne({ ...shared, ...s, study_id: clip(s.study_id) }, ctx);
    if (!r.ok) return fail(`studies[${i}] (${clip(s.study_id)}): ${r.error}`);
    results.push(r.data);
  }
  const cols = [...new Set(results.flatMap((d) => d.table.columns.slice(1)))].sort();
  const units = {};
  const warnings = [];
  for (const d of results) for (const [c, u] of Object.entries(d.table.units)) { if (units[c] && units[c] !== u) warnings.push(`${c} is in ${units[c]} in one study and ${u} in another; check target_units.`); units[c] ??= u; }
  const rows = results.flatMap((d) => {
    const at = new Map(d.table.columns.map((c, j) => [c, j]));
    return d.table.rows.map((row) => [d.study_id, row[0], ...cols.map((c) => (at.has(c) ? row[at.get(c)] : null))]);
  });
  const present = new Map(results.map((d) => [d.study_id, new Set(d.variables.filter((v) => v.n > 0).map((v) => v.variable))]));
  const everyVariable = [...new Set([...present.values()].flatMap((x) => [...x]))].sort();
  const studyIds = results.map((d) => d.study_id);
  const gaps = everyVariable.filter((v) => studyIds.some((id) => !present.get(id).has(v))).map((v) => ({ variable: v, present_in: studyIds.filter((id) => present.get(id).has(v)), absent_in: studyIds.filter((id) => !present.get(id).has(v)) }));
  for (const d of results) { for (const w of d.warnings) warnings.push(`${d.study_id}: ${w}`); delete d.table; delete d.source; delete d.notes; }
  const first = results[0];
  return {
    ok: true,
    data: {
      summary: { studies: results.length, records: total, unit_system: body.unit_system ?? "conventional", values_converted: results.reduce((a, d) => a + d.summary.values_converted, 0), out_of_range_values: results.reduce((a, d) => a + d.summary.out_of_range_values, 0), invalid_values: results.reduce((a, d) => a + d.summary.invalid_values, 0) },
      warnings,
      pooled: { table: { columns: ["study_id", "id", ...cols], units, rows }, coverage: { in_all_studies: everyVariable.filter((v) => !gaps.some((g) => g.variable === v)), gaps } },
      studies: results,
      notes: [first ? "Values are standardised, not corrected: out-of-range values are flagged and never altered. Units are never guessed." : "", "Variables with gaps cannot be pooled across every study; see pooled.coverage.gaps."].filter(Boolean),
      source: SOURCE,
    },
  };
}

/** POST /research/harmonise. One study ({records, ...}) or several ({studies: [{study_id, records, ...}], ...}). */
export function harmonise(body, ctx = {}) {
  return isObj(body) && Array.isArray(body.studies) ? harmoniseStudies(body, ctx) : harmoniseOne(body, ctx);
}

// ─── POST /research/convert ─────────────────────────────────────────────────

export function convertValues(body) {
  const items = isObj(body) && Array.isArray(body.conversions) ? body.conversions : isObj(body) && body.variable !== undefined ? [body] : null;
  if (!items || items.length === 0) return fail("Send {variable, value, from, to?} or {conversions: [...]} (up to 100). See GET /research/variables for variable names and units.");
  if (items.length > RESEARCH_LIMITS.max_convert_items) return fail(`'conversions' is limited to ${RESEARCH_LIMITS.max_convert_items} items.`);
  const systemErr = oneOf(body.unit_system, ["conventional", "si"], "unit_system");
  if (systemErr) return fail(systemErr);
  const results = [];
  for (const [i, it] of items.entries()) {
    if (!isObj(it)) return fail(`conversions[${i}] must be an object.`);
    const def = lookupVariable(it.variable ?? "");
    if (!def) return fail(`conversions[${i}]: unknown variable '${clip(it.variable ?? "")}'. See GET /research/variables.`);
    if (def.kind !== "quantity") return fail(`conversions[${i}]: ${def.name} is not a quantity, so it has no units to convert.`);
    if (it.from === undefined) return fail(`conversions[${i}]: 'from' (the unit of the value) is required.`);
    const system = it.unit_system ?? body.unit_system ?? "conventional";
    let targetCode = system === "si" ? (SI_UNITS[def.name] ?? def.canonical) : def.canonical;
    if (it.to !== undefined) { targetCode = resolveUnit(def, it.to); if (!targetCode) return fail(`conversions[${i}]: 'to' unit '${clip(it.to)}' is not accepted for ${def.name} (accepted: ${acceptedUnits(def).join(", ")}).`); }
    const r = standardiseValue(def, it.value, { unit: it.from, unitSource: "request", targetCode, implausible: "flag" });
    if (r.missing) return fail(`conversions[${i}]: 'value' is required.`);
    results.push({
      variable: def.name, input: { value: typeof it.value === "object" ? it.value?.value : it.value, unit: it.from },
      output: r.cell && r.cell.value !== null && r.cell.value !== undefined ? { value: r.cell.value, unit: r.cell.unit } : null,
      plausible: r.invalid ? null : !r.outOfRange, ...(r.flags.length ? { flags: r.flags } : {}),
    });
  }
  return { ok: true, data: { count: results.length, results, source: SOURCE } };
}

/** Registry metadata for one variable, by name or alias (used by the dataset export engine). Returns null when unknown. */
export function variableMeta(name) {
  const def = lookupVariable(name ?? "");
  if (!def) return null;
  return {
    name: def.name, domain: def.domain, kind: def.kind, label: def.label, loinc: def.loinc ?? null, ncp_domain: def.ncp_domain ?? null,
    unit: def.kind === "quantity" ? show(def.canonical) : null, min: def.min ?? null, max: def.max ?? null,
    options: def.options ? def.options.map((o) => ({ code: o.code, display: o.display })) : null,
  };
}

// ─── GET /research/variables and /research/reference ────────────────────────

const variableRow = (def) => ({
  name: def.name, domain: def.domain, kind: def.kind, label: def.label,
  ...(def.kind === "quantity" ? { canonical_unit: show(def.canonical), accepted_units: acceptedUnits(def), si_unit: SI_UNITS[def.name] ? show(SI_UNITS[def.name]) : null, range: { min: def.min, max: def.max } } : {}),
  ...(def.kind === "integer" ? { range: { min: def.min, max: def.max } } : {}),
  ...(def.kind === "category" ? { values: def.options.map((o) => o.code) } : {}),
  loinc: def.loinc, ncp_domain: def.ncp_domain, aliases: def.aliases, source: def.source ?? "registry",
});

const DERIVED_DOC = [
  { name: "bmi", requires: ["weight", "height"], rule: "weight (kg) / height (m) squared. A supplied bmi is kept and compared (flag bmi_mismatch above 0.5)." },
  { name: "bmi-category", requires: ["bmi", "age-years or population"], rule: "WHO adult classes (whoAdultBmiClass), age 18 and over, not in pregnancy. Under 18: not assigned, use GET /growth/assess." },
  { name: "waist-to-height-ratio", requires: ["waist", "height"], rule: "waist / height, both in cm." },
  { name: "weight-change-percent", requires: ["weight-previous", "weight"], rule: "(earlier - current) / earlier x 100. Positive = loss, as in the FHIR operations." },
  { name: "weight-loss-significance", requires: ["weight-change-percent", "weight-change-interval"], rule: "Blackburn intervals (1 week, 1, 3, 6 months) via weightLossSignificance; only at those intervals, never extrapolated." },
  { name: "muac-status", requires: ["muac", "age-years"], rule: "classifyMuacFixed: CMAM 11.5 / 12.5 cm for 6-59 months, WHO 2008 cut-offs above that. Override with muac_scheme." },
  { name: "protein-percent-energy / fat-percent-energy / carbohydrate-percent-energy", requires: ["energy-intake-kcal", "the macronutrient"], rule: "g x 4 / 9 / 4 kcal over energy, x 100." },
  { name: "protein-intake-g-per-kg / energy-intake-kcal-per-kg", requires: ["intake", "weight"], rule: "Intake per kg of current body weight." },
  { name: "glim-status", requires: ["at least one GLIM input", "age-years (adults)"], rule: "evaluateGlim (Cederholm 2019): one phenotypic and one etiologic criterion. 'insufficient-data' unless every criterion could be assessed or the criteria are already met." },
  { name: "length-of-stay", requires: ["admission-date", "discharge-date"], rule: "Calendar days between dates, same-day discharge = 0. A supplied value is kept." },
  { name: "mortality-28d / mortality-90d", requires: ["death-date or last-followup-date", "index-date or admission-date"], rule: "true if death within the window; false if death later or last known alive at or after the window; otherwise null with a reason." },
  { name: "age-years", requires: ["date-of-birth", "assessment-date or admission-date or index-date"], rule: "Fractional years between the dates. A supplied age is kept." },
];

export function researchVariables(q = {}) {
  let list = [...VARS.values()];
  if (q.name) {
    const def = lookupVariable(q.name);
    if (!def) return fail(`Unknown variable '${clip(q.name)}'. Omit 'name' to list all.`);
    return { ok: true, data: { count: 1, variables: [variableRow(def)], source: SOURCE } };
  }
  const domains = {};
  for (const d of list) domains[d.domain] = (domains[d.domain] ?? 0) + 1;
  if (q.domain) {
    const dom = String(q.domain).toLowerCase();
    if (!domains[dom]) return fail(`'domain' must be one of: ${Object.keys(domains).join(", ")}`);
    list = list.filter((d) => d.domain === dom);
  }
  if (q.q) {
    const needle = slug(q.q);
    list = list.filter((d) => [d.name, ...d.aliases].some((x) => slug(x).includes(needle)) || slug(d.label).includes(needle));
  }
  return { ok: true, data: { count: list.length, domains, variables: list.map(variableRow), derived: DERIVED_DOC, source: SOURCE } };
}

const SECTIONS = ["rules", "units", "diagnoses", "outcomes", "limits"];
export function researchReference(section) {
  if (section && !SECTIONS.includes(section)) return fail(`'section' must be one of: ${SECTIONS.join(", ")}`);
  const all = {
    rules: {
      request: "POST /research/harmonise {records: [...], unit_system?, units?, target_units?, columns?, missing_codes?, date_format?, population?, glim_bmi_cutoffs?, muac_scheme?, implausible?, keep?, study_id?}",
      column_matching: "A column is matched, in order, by 'columns' (your mapping), by a variable name or alias, then by name plus unit (weight_kg, albumin_g_l, energy_kj). Anything else is listed as unmapped, never dropped silently.",
      unit_resolution: "Unit on the cell ('12 g/dL' or {value, unit}), then 'columns' unit, then the unit in the column name, then 'units' (study default), then the canonical unit, reported as assumed_canonical.",
      values: "Numbers, numeric strings, '<5' / '>100' (kept as the stated number and marked censored), {value, unit}. Decimal commas are not guessed. Missing: null, empty, NA, N/A, and any 'missing_codes' you declare.",
      plausibility: "Each variable has limits in its canonical unit. Out-of-range values are flagged with the units in which they would be plausible, and left unchanged; implausible='null' sets them to null.",
      dates: "YYYY-MM-DD, or set date_format to dmy, mdy or ymd. Day and month order is never guessed.",
      codes: "Coded answers (sex, yes/no, outcomes) accept common words. Numeric codes (1/2) are not guessed: map them with columns.<col>.value_map.",
      glim: "Computed only when the dataset has GLIM inputs (muscle-mass-reduction, inflammation-status, malabsorption, intake-percent-of-requirement, intake-reduction-duration or malnutrition-screen-positive) and only for adults. 'asian' glim_bmi_cutoffs selects the Asian BMI thresholds.",
      limits: RESEARCH_LIMITS,
    },
    units: { default: "Canonical unit of each variable (GET /research/variables). unit_system 'si' switches to mmol/L, g/L, µmol/L, mmol/mol and kJ where defined; target_units overrides one variable.", conversions: "Factors are the standard molar-mass or definitional ones: glucose 18.016, cholesterol 38.67, triglycerides 88.57, creatinine 88.4, 25-OH vitamin D 2.496, calcium 4.008, magnesium 2.431, phosphate 3.097, iron 5.585, zinc 6.538, retinol 28.65, urea to BUN 2.801, haemoglobin mmol/L 1.6114, kJ 4.184, HbA1c NGSP = 0.09148 x IFCC + 2.152.", note: "Micronutrient intake is not standardised here; use POST /micronutrients/assess." },
    diagnoses: { how: "Free text, ICD-10 or NCP codes in the 'diagnosis' column (several separated by ; or | or sent as an array). A concept is assigned only on a text pattern, an ICD-10 prefix or an NCP code. Negation, uncertainty and several conditions in one text return status 'review'. Unmatched text is 'unmapped' and kept.", statuses: ["mapped", "review", "unmapped", "invalid_code"], ncp_candidates: "NCP terms listed for a concept are candidates for the dietitian, not a diagnosis. Term text is read from the NCP diagnostic terminology table (2006 edition).", concepts: CONCEPTS.map((c) => ({ key: c.key, label: c.label, category: c.category, icd10: c.icd10, ncp_candidates: c.ncp })) },
    outcomes: {
      variables: ["died-in-hospital", "readmission-30d", "icu-admission", "hospital-acquired-infection", "length-of-stay", "icu-length-of-stay", "cmam-outcome", "mortality-28d", "mortality-90d"],
      cmam_outcome: "cured, died, defaulted, non-responder, transferred. Common spellings are accepted (recovered, lost to follow-up, non-recovered, referred...). Numeric codes need a value_map.",
      length_of_stay: "Durations in hours, days, weeks or months become days. From dates: calendar days, same-day discharge = 0.",
      mortality: "mortality-28d and mortality-90d are true, false or null (unknown, with a reason). assume_alive_without_death_date=true treats a missing death date as alive; leave it off unless follow-up is complete.",
    },
    limits: RESEARCH_LIMITS,
  };
  const data = section ? { [section]: all[section] } : all;
  return { ok: true, data: { ...data, disclaimer: "Standardisation and screening aids for research datasets. Not a diagnosis.", source: SOURCE } };
}
