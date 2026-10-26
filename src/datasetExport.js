// Research Dataset Export Engine (POST /export/dataset, POST /export/verify, GET /export/reference).
// Turns a research dataset into analysis-ready files that can be shared:
//  - standardised variables: one name and one unit per variable, from the research engine (src/researchEngine.js), so exports from different studies stack
//  - de-identification: direct identifiers never leave, IDs become keyed pseudonyms, dates become days from each participant's baseline (or the year),
//    age is generalised and top-coded at 90, and the residual risk is measured as k-anonymity on the quasi-identifiers (and optionally enforced by suppression)
//  - a data dictionary (CSV and JSON), a Frictionless Data Package descriptor, and loader scripts for R, Python (pandas) and Stata
//  - provenance: what was done to the data, with SHA-256 hashes of every file, so a recipient can check that nothing changed (POST /export/verify)
// Nothing is stored. The request is processed in memory and the files come back in the response. Pure functions apart from Web Crypto and the clock the route passes in.
//
// What this is not: a certificate of anonymity. It applies the listed transformations and measures what is left. Whether a dataset may be released is a decision
// for the data custodian and the ethics approval that covers it.

import { harmonise, variableMeta, RESEARCH_LIMITS, SOURCE as RESEARCH_SOURCE } from "./researchEngine.js";
import { toCsv, dictionaryCsv, rScript, pythonScript, stataScript, dataPackage, safeText } from "./datasetExportScripts.js";

export const SCHEMA = { provenance: "chakudya-export-provenance/1", dictionary: "chakudya-export-dictionary/1" };

export const EXPORT_LIMITS = {
  max_records: RESEARCH_LIMITS.max_records, max_include_columns: 20, max_pseudonymise_columns: 5, max_quasi_identifiers: 8,
  k_min: 2, k_max: 50, k_default: 5, max_text_length: 200, max_description_length: 2000, max_list_items: 20, max_verify_files: 12, max_verify_bytes: 5_000_000,
};

export const SOURCE = `Variable names, units, plausibility limits and derived indices from the clinical nutrition research engine (src/researchEngine.js). ${RESEARCH_SOURCE}. De-identification measures are modelled on common practice for research data release (pseudonymisation with a keyed hash, dates reduced to relative days or years, age top-coding at 90, k-anonymity on quasi-identifiers) and are not a legal certification. File layouts follow RFC 4180 (CSV) and the Frictionless Data Package and Table Schema specifications.`;

const fail = (error) => ({ ok: false, error });
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const isNum = (x) => typeof x === "number" && Number.isFinite(x);
const sig = (v, n = 5) => (isNum(v) ? Number(v.toPrecision(n)) : v);
const clip = (s, n = EXPORT_LIMITS.max_text_length) => String(s).trim().slice(0, n);
const missingCell = (v) => v === null || v === undefined || (typeof v === "string" && v.trim() === "");

// ─── Hashing ────────────────────────────────────────────────────────────────

const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
export async function sha256Hex(text) { return hex(await crypto.subtle.digest("SHA-256", enc.encode(text))); }
const hmacKey = (secret) => crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
const hmacHex = async (key, msg) => hex(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));

/** JSON with object keys sorted, so the same data always gives the same text (and the same hash). */
export function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (isObj(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(",")}}`;
  return JSON.stringify(v) ?? "null";
}

// ─── Names ──────────────────────────────────────────────────────────────────
// One naming rule for every tool: lower-case letters, digits and underscores, starting with a letter, at most 32 characters (Stata's limit),
// never a Stata reserved word, never repeated.

const MAX_NAME = 32;
const STATA_RESERVED = new Set(["_all", "_b", "byte", "_coef", "_cons", "double", "float", "if", "in", "int", "long", "_n", "_N", "_pi", "_pred", "_rc", "_skip", "strl", "using", "with", "_weight", "_se", "_id"]);

export const snake = (s) => {
  let t = String(s).normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  if (!t) t = "col";
  if (/^[0-9]/.test(t)) t = `x_${t}`;
  return t;
};

function fitName(base, used, suffix = "") {
  const stem = snake(base).slice(0, MAX_NAME - suffix.length).replace(/_+$/, "");
  let name = `${stem}${suffix}`;
  if (STATA_RESERVED.has(name) || /^str\d+$/.test(name)) name = `${name}_`;
  const first = name;
  for (let i = 2; used.has(name); i++) { const tail = `_${i}`; name = `${first.slice(0, MAX_NAME - tail.length)}${tail}`; }
  used.add(name);
  return name;
}

// ─── Direct identifiers and free text ───────────────────────────────────────

const DIRECT_TOKENS = new Set(["name", "names", "firstname", "lastname", "surname", "forename", "fullname", "initials", "phone", "telephone", "tel", "mobile", "msisdn", "email", "emails", "address", "street", "village", "hamlet", "postcode", "postal", "zip", "zipcode", "gps", "latitude", "longitude", "lat", "lon", "lng", "coordinates", "coords", "geolocation", "nid", "ssn", "passport", "mrn", "ip", "url", "photo", "image", "signature", "fingerprint", "biometric", "dob", "birthdate", "birthday"]);
const DIRECT_PHRASE = /(^|_)(national_?id|id_?(number|no|num)|identity|medical_?record|hospital_?(number|no)|health_?id|next_?of_?kin|home_?address|date_?of_?birth|mother_?name|father_?name|caregiver_?name)(_|$)/;
const ID_LIKE = /(^|_)(id|ids|hhid|pid|uid|uuid|guid)(_|$)/;
const FREE_TEXT_TOKENS = new Set(["note", "notes", "comment", "comments", "remark", "remarks", "memo", "narrative", "description", "details", "text", "specify", "observation", "observations"]);

/** Why a column name must not be copied through as it is, or null. */
export function identifierReason(columnName) {
  const s = snake(columnName);
  if (s.split("_").some((t) => DIRECT_TOKENS.has(t)) || DIRECT_PHRASE.test(s)) return "direct_identifier";
  if (ID_LIKE.test(s)) return "looks_like_identifier";
  if (s.split("_").some((t) => FREE_TEXT_TOKENS.has(t))) return "free_text_column";
  return null;
}

const EMAIL_RE = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const PHONE_RE = /\+?\d[\d\s().-]{7,}\d/;
const URL_RE = /\bhttps?:\/\/|\bwww\./i;
const DATEISH_RE = /^\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}(?:[T ].*)?$/;
const MAX_KEPT_TEXT = 40; // characters
const MAX_KEPT_WORDS = 4;

/** Looks at the values of a column the caller wants copied through. Returns { type, values } or { drop: reason }. */
function vetKeptValues(raw) {
  const present = raw.filter((v) => !missingCell(v));
  if (present.some((v) => isObj(v) || Array.isArray(v))) return { drop: "not_a_single_value" };
  if (present.length && present.every((v) => typeof v === "boolean")) return { type: "boolean", values: raw.map((v) => (missingCell(v) ? null : v ? 1 : 0)) };
  if (present.length && present.every(isNum)) {
    if (present.every(Number.isInteger) && present.some((v) => Math.abs(v) >= 1e8)) return { drop: "long_number_looks_like_identifier" };
    return { type: present.every(Number.isInteger) ? "integer" : "number", values: raw.map((v) => (missingCell(v) ? null : v)) };
  }
  const strs = raw.map((v) => (missingCell(v) ? null : String(v).trim()));
  const s = strs.filter((v) => v !== null);
  if (s.some((v) => v.length > MAX_KEPT_TEXT || v.split(/\s+/).length > MAX_KEPT_WORDS)) return { drop: "free_text" };
  if (s.some((v) => DATEISH_RE.test(v))) return { drop: "contains_dates" }; // before the phone pattern, which a date would also match
  if (s.some((v) => EMAIL_RE.test(v) || URL_RE.test(v) || PHONE_RE.test(v))) return { drop: "contains_identifier_pattern" };
  if (s.length >= 5 && new Set(s).size === s.length) return { drop: "unique_per_record" };
  return { type: "string", values: strs };
}

const DROP_TEXT = {
  direct_identifier: "the column name looks like a direct identifier (name, contact detail, address, precise location, national ID)",
  looks_like_identifier: "the column name looks like an identifier. To export it as a pseudonym, list it in deidentify.pseudonymise_columns",
  not_a_single_value: "values are not single numbers, texts or yes/no values",
  long_number_looks_like_identifier: "whole numbers of 9 or more digits look like phone or ID numbers",
  free_text: `values longer than ${MAX_KEPT_TEXT} characters or ${MAX_KEPT_WORDS} words look like free text, which can contain names. Only short coded values are copied through`,
  free_text_column: "the column name (notes, comments, remarks, description...) says it holds free text, which can contain names",
  contains_identifier_pattern: "values contain an email address, web address or phone-number pattern",
  contains_dates: "values look like dates. Map the column to a date variable (GET /research/variables) so it can be made relative or reduced to a year",
  unique_per_record: "every record has a different value, which behaves like an identifier",
  not_in_records: "no record has this column",
  exported_as_variable: "the column is already exported as a standard variable",
  is_id_column: "this is the identifier column, which is exported as a pseudonym",
  not_a_registered_variable: "not a registered variable, so it was left out (list it in include_columns to copy it through)",
};

// ─── Derived variables the research engine computes (not in its registry) ───

const BMI_LEVELS = ["severe-thinness", "moderate-thinness", "mild-thinness", "normal", "overweight", "obesity-class-1", "obesity-class-2", "obesity-class-3"];
export const DERIVED_META = {
  "bmi-category": { kind: "category", domain: "anthropometry", label: "WHO adult BMI class", levels: BMI_LEVELS, rule: "WHO adult classes from BMI; adults only, not in pregnancy" },
  "weight-loss-significance": { kind: "category", domain: "anthropometry", label: "Significance of weight loss (Blackburn intervals)", levels: ["not-significant", "significant", "severe", "no-standard-threshold"], rule: "percent weight loss against the standard interval; only at 1 week, 1, 3 or 6 months" },
  "muac-status": { kind: "category", domain: "anthropometry", label: "MUAC status", levels: ["normal", "moderate", "severe"], rule: "fixed MUAC cut-offs (CMAM 6-59 months, WHO 2008 above)" },
  "glim-status": { kind: "category", domain: "clinical", label: "GLIM malnutrition status (adults)", levels: ["screen-negative", "criteria-not-met", "insufficient-data", "malnutrition-moderate", "malnutrition-severe"], rule: "GLIM (Cederholm 2019): one phenotypic and one etiologic criterion after a positive screen" },
  "mortality-28d": { kind: "boolean", domain: "outcome", label: "Died within 28 days of the index date", rule: "empty when follow-up is too short to know" },
  "mortality-90d": { kind: "boolean", domain: "outcome", label: "Died within 90 days of the index date", rule: "empty when follow-up is too short to know" },
  "protein-percent-energy": { kind: "number", domain: "dietary", label: "Protein as percent of energy intake", unit: "% energy", rule: "g x 4 kcal / energy x 100" },
  "fat-percent-energy": { kind: "number", domain: "dietary", label: "Fat as percent of energy intake", unit: "% energy", rule: "g x 9 kcal / energy x 100" },
  "carbohydrate-percent-energy": { kind: "number", domain: "dietary", label: "Carbohydrate as percent of energy intake", unit: "% energy", rule: "g x 4 kcal / energy x 100" },
  "protein-intake-g-per-kg": { kind: "number", domain: "dietary", label: "Protein intake per kg body weight", unit: "g/kg/d", rule: "protein intake / current weight" },
  "energy-intake-kcal-per-kg": { kind: "number", domain: "dietary", label: "Energy intake per kg body weight", unit: "kcal/kg/d", rule: "energy intake / current weight" },
};

const DOMAIN_ORDER = ["demographic", "anthropometry", "biochemical", "dietary", "clinical", "nfpe", "outcome"];
const domainRank = (d) => { const i = DOMAIN_ORDER.indexOf(d); return i === -1 ? DOMAIN_ORDER.length : i; };

// ─── Age ────────────────────────────────────────────────────────────────────

export const AGE_BAND_LEVELS = ["<6m", "6-11m", "12-23m", "24-59m", "5-9y", "10-14y", "15-19y", "20-29y", "30-39y", "40-49y", "50-59y", "60-69y", "70-79y", "80-89y", "90+y"];
const TOP_CODE_YEARS = 90;

/** Completed months between two ISO dates. */
function completedMonths(fromIso, toIso) {
  const [y1, m1, d1] = fromIso.split("-").map(Number);
  const [y2, m2, d2] = toIso.split("-").map(Number);
  return (y2 - y1) * 12 + (m2 - m1) - (d2 < d1 ? 1 : 0);
}

export function ageBand(months) {
  if (months < 6) return "<6m";
  if (months < 12) return "6-11m";
  if (months < 24) return "12-23m";
  if (months < 60) return "24-59m";
  const y = Math.floor(months / 12);
  if (y < 10) return "5-9y";
  if (y < 15) return "10-14y";
  if (y < 20) return "15-19y";
  if (y >= TOP_CODE_YEARS) return "90+y";
  return `${Math.floor(y / 10) * 10}-${Math.floor(y / 10) * 10 + 9}y`;
}

// ─── Options ────────────────────────────────────────────────────────────────

const HARMONISE_KEYS = ["records", "studies", "study_id", "columns", "units", "target_units", "unit_system", "date_format", "missing_codes", "population", "glim_bmi_cutoffs", "muac_scheme", "implausible", "assume_alive_without_death_date"];
const BODY_KEYS = new Set([...HARMONISE_KEYS, "dataset", "deidentify", "include", "include_columns", "include_qc"]);
const DEID_KEYS = new Set(["ids", "id_column", "salt", "dates", "age", "k", "on_violation", "quasi_identifiers", "pseudonymise_columns"]);
const DATASET_KEYS = new Set(["id", "title", "description", "creators", "licence", "version", "contact", "keywords", "funding", "ethics_approval", "access_conditions"]);
const FILE_ROLES = ["data", "dictionary", "dictionary_json", "datapackage", "provenance", "r", "python", "stata"];
const oneOf = (v, list, name) => (v === undefined || list.includes(v) ? null : `'${name}' must be one of: ${list.join(", ")}`);
const strList = (v, name, max = EXPORT_LIMITS.max_list_items) => (v === undefined || (Array.isArray(v) && v.length <= max && v.every((x) => typeof x === "string" && x.trim() !== "")) ? null : `'${name}' must be an array of up to ${max} non-empty texts.`);

function parseDataset(d) {
  if (d === undefined) return { ok: true, value: { id: "chakudya-dataset" } };
  if (!isObj(d)) return fail("'dataset' must be an object.");
  for (const k of Object.keys(d)) if (!DATASET_KEYS.has(k)) return fail(`dataset.${k} is not a known field. Known: ${[...DATASET_KEYS].join(", ")}.`);
  for (const k of ["id", "title", "licence", "version", "contact", "funding", "ethics_approval", "access_conditions"]) if (d[k] !== undefined && (typeof d[k] !== "string" || d[k].trim() === "")) return fail(`dataset.${k} must be a non-empty text.`);
  if (d.description !== undefined && typeof d.description !== "string") return fail("dataset.description must be text.");
  const e = strList(d.creators, "dataset.creators") ?? strList(d.keywords, "dataset.keywords");
  if (e) return fail(e);
  const v = {};
  for (const k of ["title", "licence", "version", "contact", "funding", "ethics_approval", "access_conditions"]) if (d[k] !== undefined) v[k] = clip(d[k]);
  if (d.description !== undefined) v.description = clip(d.description, EXPORT_LIMITS.max_description_length);
  if (d.creators) v.creators = d.creators.map((x) => clip(x));
  if (d.keywords) v.keywords = d.keywords.map((x) => clip(x, 60));
  v.id = d.id !== undefined ? snake(d.id).replace(/_/g, "-").slice(0, 40) : "chakudya-dataset";
  return { ok: true, value: v };
}

function parseDeid(d, body) {
  if (d !== undefined && !isObj(d)) return fail("'deidentify' must be an object.");
  d ??= {};
  for (const k of Object.keys(d)) if (!DEID_KEYS.has(k)) return fail(`deidentify.${k} is not a known option. Known: ${[...DEID_KEYS].join(", ")}.`);
  const e = oneOf(d.ids, ["pseudonymise", "drop"], "deidentify.ids") ?? oneOf(d.dates, ["relative", "year", "drop"], "deidentify.dates") ?? oneOf(d.age, ["months", "years", "band", "exact", "drop"], "deidentify.age") ?? oneOf(d.on_violation, ["report", "suppress"], "deidentify.on_violation") ?? strList(d.quasi_identifiers, "deidentify.quasi_identifiers", EXPORT_LIMITS.max_quasi_identifiers) ?? strList(d.pseudonymise_columns, "deidentify.pseudonymise_columns", EXPORT_LIMITS.max_pseudonymise_columns);
  if (e) return fail(e);
  if (d.k !== undefined && (!Number.isInteger(d.k) || d.k < EXPORT_LIMITS.k_min || d.k > EXPORT_LIMITS.k_max)) return fail(`'deidentify.k' must be a whole number from ${EXPORT_LIMITS.k_min} to ${EXPORT_LIMITS.k_max}.`);
  if (d.salt !== undefined && (typeof d.salt !== "string" || d.salt.length < 16 || d.salt.length > 200)) return fail("'deidentify.salt' must be a text of 16 to 200 characters. It is a secret: keep it, and it is never returned or stored.");
  if (d.id_column !== undefined && (typeof d.id_column !== "string" || d.id_column.trim() === "")) return fail("'deidentify.id_column' must be the name of a column.");
  return { ok: true, value: { ids: d.ids ?? "pseudonymise", id_column: d.id_column, salt: d.salt, dates: d.dates ?? "relative", age: d.age ?? (body.population === "adult" ? "years" : "months"), k: d.k ?? EXPORT_LIMITS.k_default, on_violation: d.on_violation ?? "report", quasi_identifiers: d.quasi_identifiers ?? [], pseudonymise_columns: d.pseudonymise_columns ?? [] } };
}

// ─── k-anonymity ────────────────────────────────────────────────────────────
// A row's equivalence class is the set of rows with the same values on the quasi-identifiers. A row with every quasi-identifier empty carries no
// quasi-identifying information and is counted as protected. Suppression blanks the most distinctive quasi-identifier first, only for rows in classes smaller than k.

function classSizes(qis, n) {
  const key = (i) => qis.map((q) => (q.values[i] === null ? "\u2205" : String(q.values[i]))).join("\u0001");
  const sizes = new Map();
  const keys = [];
  for (let i = 0; i < n; i++) { const k = key(i); keys.push(k); sizes.set(k, (sizes.get(k) ?? 0) + 1); }
  return { keys, sizes };
}

function riskMetrics(qis, n, k) {
  if (!qis.length || n === 0) return null;
  const { keys, sizes } = classSizes(qis, n);
  let below = 0, unique = 0, minSize = Infinity, assessed = 0;
  for (let i = 0; i < n; i++) {
    if (qis.every((q) => q.values[i] === null)) continue;
    assessed++;
    const s = sizes.get(keys[i]);
    if (s < minSize) minSize = s;
    if (s < k) below++;
    if (s === 1) unique++;
  }
  return { records_assessed: assessed, min_class_size: assessed ? minSize : null, records_below_k: below, unique_records: unique, percent_below_k: assessed ? Math.round((below / assessed) * 1000) / 10 : 0 };
}

function suppressToK(qis, n, k) {
  const order = qis.map((q, i) => ({ i, d: new Set(q.values.filter((v) => v !== null)).size })).sort((a, b) => b.d - a.d || a.i - b.i).map((x) => x.i);
  const cells = Object.fromEntries(qis.map((q) => [q.name, 0]));
  for (const qi of order) {
    const { keys, sizes } = classSizes(qis, n);
    for (let r = 0; r < n; r++) {
      if (qis.every((q) => q.values[r] === null)) continue;
      if (sizes.get(keys[r]) < k && qis[qi].values[r] !== null) { qis[qi].values[r] = null; cells[qis[qi].name]++; }
    }
  }
  return cells;
}

// ─── Main ───────────────────────────────────────────────────────────────────

const describeNums = (nums) => {
  if (!nums.length) return {};
  const n = nums.length, mean = nums.reduce((s, x) => s + x, 0) / n;
  const sd = n > 1 ? Math.sqrt(nums.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1)) : null;
  return { min: sig(Math.min(...nums)), max: sig(Math.max(...nums)), mean: sig(mean), sd: sd === null ? null : sig(sd) };
};

export async function exportDataset(body, ctx = {}) {
  if (!isObj(body)) return fail("Send a JSON object with a 'records' array (or 'studies').");
  for (const k of Object.keys(body)) if (!BODY_KEYS.has(k)) return fail(`'${clip(k, 60)}' is not a known field. ${k === "keep" ? "Use 'include_columns' to copy columns through." : "See GET /export/reference."}`);
  const ds = parseDataset(body.dataset); if (!ds.ok) return ds;
  const dz = parseDeid(body.deidentify, body); if (!dz.ok) return dz;
  const dataset = ds.value, opt = dz.value;
  if (body.include !== undefined && (!Array.isArray(body.include) || body.include.some((r) => !FILE_ROLES.includes(r)))) return fail(`'include' must be an array of: ${FILE_ROLES.join(", ")}.`);
  if (body.include_qc !== undefined && typeof body.include_qc !== "boolean") return fail("'include_qc' must be true or false.");
  const includeQc = body.include_qc !== false;
  const roles = new Set(["data", ...(body.include ?? FILE_ROLES)]);
  if (body.include_columns !== undefined && (!Array.isArray(body.include_columns) || body.include_columns.length > EXPORT_LIMITS.max_include_columns || body.include_columns.some((c) => typeof c !== "string" || c === ""))) return fail(`'include_columns' must be an array of up to ${EXPORT_LIMITS.max_include_columns} column names.`);
  if (isObj(body.target_units)) for (const k of Object.keys(body.target_units)) if (variableMeta(k)?.name === "age-years") return fail("target_units cannot set the unit of age: use deidentify.age (months, years, band or exact).");

  // The raw records, grouped by study, for the identifier column and the columns copied through.
  const rawGroups = Array.isArray(body.studies) ? body.studies.map((s) => (isObj(s) ? s.records : undefined)) : [body.records];
  const rawFlat = rawGroups.flatMap((r) => (Array.isArray(r) ? r : []));
  if (opt.id_column !== undefined && !rawFlat.some((r) => isObj(r) && Object.hasOwn(r, opt.id_column))) return fail(`deidentify.id_column '${clip(opt.id_column, 60)}' is not a column in the records.`);

  // Columns to copy through: name checks first (the values are checked after standardisation).
  const dropped = []; // { column, reason }
  const keepCols = [];
  const pseudoCols = [];
  const present = (c) => rawFlat.some((r) => isObj(r) && Object.hasOwn(r, c));
  for (const c of body.deidentify?.pseudonymise_columns ?? []) { if (!present(c)) return fail(`deidentify.pseudonymise_columns: '${clip(c, 60)}' is not a column in the records.`); pseudoCols.push(c); }
  for (const c of body.include_columns ?? []) {
    if (pseudoCols.includes(c)) continue; // listed in both: the pseudonym wins, the raw value is never copied
    if (!present(c)) { dropped.push({ column: c, reason: "not_in_records" }); continue; }
    if (c === opt.id_column) { dropped.push({ column: c, reason: "is_id_column" }); continue; }
    const why = identifierReason(c);
    if (why) { dropped.push({ column: c, reason: why }); continue; }
    keepCols.push(c);
  }

  const hbody = { ...Object.fromEntries(HARMONISE_KEYS.filter((k) => body[k] !== undefined).map((k) => [k, body[k]])), keep: keepCols.slice(0, 20) };
  const h = harmonise(hbody, ctx);
  if (!h.ok) return h;
  const hd = h.data;
  const groups = hd.studies ? hd.studies.map((d, i) => ({ study: d.study_id, d, raw: rawGroups[i] })) : [{ study: hd.study_id, d: hd, raw: rawGroups[0] }];
  const pooled = Boolean(hd.studies);
  const rows = groups.flatMap((g) => g.d.records.map((out) => ({ study: g.study, out, raw: g.raw[out.index] })));
  const n = rows.length;
  const warnings = [];
  // harmonise lists unrecognised columns as "left out"; this engine reports each column's fate itself (columns_dropped), including those it exports as pseudonyms.
  for (const w of hd.warnings ?? []) if (!/column\(s\) were not recognised/.test(w)) warnings.push(w);

  // ── Identifier: pseudonym ──
  const saltSupplied = opt.salt !== undefined;
  const salt = saltSupplied ? opt.salt : hex(crypto.getRandomValues(new Uint8Array(32)));
  const key = await hmacKey(salt);
  const rawId = (r) => { const v = opt.id_column !== undefined ? r.raw?.[opt.id_column] : r.out.id; return missingCell(v) ? null : String(v).trim(); };
  const pseudo = new Map();
  const pseudonym = async (scope, value) => { const k = `${scope}\u0000${value}`; if (!pseudo.has(k)) pseudo.set(k, `P${(await hmacHex(key, `id\u0000${k}`)).slice(0, 16)}`); return pseudo.get(k); };
  const pid = rows.map(() => null);
  let hasIdColumn = false;
  if (opt.ids === "pseudonymise") for (let i = 0; i < n; i++) { const v = rawId(rows[i]); if (v !== null) { hasIdColumn = true; pid[i] = await pseudonym(rows[i].study ?? "", v); } }
  if (opt.ids === "pseudonymise" && !hasIdColumn) warnings.push("No identifier column was found (id, record_id, subject_id, participant_id, patient_id or pid, or deidentify.id_column), so there is no participant_id and every row is treated as a different participant. Repeated visits cannot be linked.");
  const pseudoDistinct = new Set(pid.filter((x) => x !== null));
  const rawDistinct = new Set(rows.map((r, i) => (pid[i] === null ? null : `${r.study ?? ""}\u0000${rawId(r)}`)).filter((x) => x !== null));
  if (pseudoDistinct.size !== rawDistinct.size) return fail("Two different identifiers produced the same pseudonym. This should not happen; retry with a different salt.");

  // ── Participant groups for relative dates ──
  const person = rows.map((r, i) => (pid[i] !== null ? `${r.study ?? ""}\u0000${pid[i]}` : `row\u0000${i}`));

  // ── Columns ──
  const used = new Set();
  const cols = []; // { spec, values[] }
  const addCol = (spec, values) => { cols.push({ spec, values }); return cols[cols.length - 1]; };
  const transformations = [];
  const droppedCols = [...dropped];

  if (opt.ids === "pseudonymise" && hasIdColumn) addCol({ name: fitName("participant_id", used), label: "Participant pseudonym (keyed hash of the original identifier)", type: "string", role: "identifier", notes: "HMAC-SHA-256 of the original identifier, first 16 hex characters, prefixed P. Repeated visits of one participant share the pseudonym." }, pid);
  if (pooled) addCol({ name: fitName("study_id", used), label: "Study", type: "string", role: "study" }, rows.map((r) => r.study ?? null));

  const cellOf = (r, name) => r.out.standardised[name] ?? r.out.derived[name];
  const varNames = new Set();
  for (const r of rows) { for (const k of Object.keys(r.out.standardised)) varNames.add(k); for (const k of Object.keys(r.out.derived)) varNames.add(k); }
  const metaOf = (name) => {
    const m = variableMeta(name);
    if (m) return m.kind === "quantity" ? { ...m, kind: "number" } : { ...m, kind: m.kind };
    const d = DERIVED_META[name];
    return d ? { name, domain: d.domain, kind: d.kind, label: d.label, unit: d.unit ?? null, options: d.levels?.map((c) => ({ code: c, display: c })) ?? null, loinc: null, ncp_domain: null, rule: d.rule } : null;
  };

  const dateNames = [], seriesNames = [];
  for (const name of [...varNames].sort()) {
    const m = metaOf(name);
    if (m?.kind === "date") { dateNames.push(name); continue; }
    if (name === "age-years") continue;
    seriesNames.push(name);
  }
  seriesNames.sort((a, b) => domainRank(metaOf(a)?.domain) - domainRank(metaOf(b)?.domain) || a.localeCompare(b));

  const derivedFlag = (name) => rows.some((r) => r.out.derived[name] !== undefined && r.out.standardised[name] === undefined);

  // Age first (it is a quasi-identifier), after sex.
  const ageCells = rows.map((r) => cellOf(r, "age-years"));
  let ageCol = null, topCoded = 0;
  if (opt.age !== "drop" && ageCells.some((c) => c && isNum(c.value))) {
    const vals = rows.map((r, i) => {
      const c = ageCells[i];
      if (!c || !isNum(c.value)) return null;
      const d = r.out.derived["age-years"];
      let months;
      const from = d?.derived_from;
      if (from && from[0] === "date-of-birth" && r.out.standardised["date-of-birth"] && r.out.standardised[from[1]]) months = completedMonths(r.out.standardised["date-of-birth"].value, r.out.standardised[from[1]].value);
      else months = Math.floor(c.value * 12 + 0.05);
      const years = c.value;
      const top = years >= TOP_CODE_YEARS || months >= TOP_CODE_YEARS * 12;
      if (top) topCoded++;
      if (opt.age === "months") return top ? TOP_CODE_YEARS * 12 : months;
      if (opt.age === "years") return top ? TOP_CODE_YEARS : Math.floor(months / 12);
      if (opt.age === "band") return ageBand(top ? TOP_CODE_YEARS * 12 : months);
      return top ? TOP_CODE_YEARS : Math.round(years * 100) / 100;
    });
    const spec = { months: { name: "age_months", label: "Age in completed months (90 years and over shown as 1080)", type: "integer", unit: "months" }, years: { name: "age_years", label: "Age in completed years (90 years and over shown as 90)", type: "integer", unit: "years" }, exact: { name: "age_years", label: "Age in years, 2 decimals (90 years and over shown as 90)", type: "number", unit: "years" }, band: { name: "age_band", label: "Age band (90 years and over grouped)", type: "category", levels: AGE_BAND_LEVELS.map((c) => ({ code: c, label: c })) } }[opt.age];
    ageCol = { spec: { ...spec, name: fitName(spec.name, used), role: "demographic", variable: "age-years", derived: derivedFlag("age-years"), plausible_range: opt.age === "exact" ? { min: 0, max: 120 } : undefined, notes: opt.age === "band" ? "bands: <6m, 6-11m, 12-23m, 24-59m, 5-9y, 10-14y, 15-19y, then 10-year bands to 80-89y, 90+y" : "Where the age was worked out from a date of birth, months are completed calendar months between the dates." }, values: vals };
  }

  let ageInserted = false;
  const flushAge = () => { if (ageCol && !ageInserted) { cols.push(ageCol); ageInserted = true; } };

  for (const name of seriesNames) {
    const m = metaOf(name);
    const cellsAll = rows.map((r) => cellOf(r, name));
    const live = cellsAll.filter((c) => c && c.value !== null && c.value !== undefined);
    let kind = m?.kind;
    if (!kind) kind = live.every((c) => typeof c.value === "number") ? "number" : live.every((c) => typeof c.value === "boolean") ? "boolean" : "category";
    const exportName = fitName(name, used);
    const unit = kind === "number" || kind === "integer" ? (live.find((c) => c.unit)?.unit ?? m?.unit ?? null) : null;
    const spec = { name: exportName, label: m?.label ?? name, type: kind === "number" ? "number" : kind, role: m?.domain === "demographic" ? "demographic" : m?.domain === "outcome" ? "outcome" : derivedFlag(name) ? "derived" : "measurement", variable: name, domain: m?.domain ?? "derived", derived: derivedFlag(name), loinc: m?.loinc ?? undefined, ncp_domain: m?.ncp_domain ?? undefined };
    if (unit) spec.unit = unit;
    if (kind === "number" && isNum(m?.min) && isNum(m?.max)) {
      if (unit === m.unit) spec.plausible_range = { min: m.min, max: m.max };
      else spec.notes = `Plausibility limits are defined in ${m.unit}, not in ${unit}.`;
    }
    if (m?.rule) spec.notes = [spec.notes, m.rule].filter(Boolean).join(" ");
    let values;
    if (kind === "boolean") values = cellsAll.map((c) => (c && typeof c.value === "boolean" ? (c.value ? 1 : 0) : null));
    else if (kind === "category") {
      values = cellsAll.map((c) => (c && c.value !== null && c.value !== undefined ? String(c.value) : null));
      const defined = m?.options ?? [];
      const seen = [...new Set(values.filter((v) => v !== null))];
      spec.levels = defined.length ? defined.map((o) => ({ code: o.code, label: o.display })) : seen.sort().map((c) => ({ code: c, label: c }));
      for (const s of seen) if (!spec.levels.some((l) => l.code === s)) spec.levels.push({ code: s, label: s });
    } else values = cellsAll.map((c) => (c && isNum(c.value) ? c.value : null));
    const col = { spec, values };
    if (name === "sex") { cols.push(col); flushAge(); } else cols.push(col);
    if (kind === "number" || kind === "integer") {
      const cens = cellsAll.map((c) => (c && c.censored ? c.censored : null));
      if (cens.some((x) => x !== null)) {
        const levels = ["<", "<=", ">", ">="].filter((l) => cens.includes(l)).map((l) => ({ code: l, label: { "<": "below the stated limit", "<=": "at or below the stated limit", ">": "above the stated limit", ">=": "at or above the stated limit" }[l] }));
        cols.push({ spec: { name: fitName(name, used, "_cens"), label: `Censoring of ${m?.label ?? name} (the value is the stated limit)`, type: "category", role: "qc", levels, companion_of: exportName }, values: cens });
      }
    }
  }
  flushAge();

  // Dates
  const dateTransforms = [];
  if (dateNames.length) {
    const base = new Map();
    const dayMs = (iso) => Date.parse(`${iso}T00:00:00Z`);
    for (let i = 0; i < n; i++) for (const dn of dateNames) {
      if (dn === "date-of-birth") continue;
      const c = rows[i].out.standardised[dn];
      if (c?.value) base.set(person[i], Math.min(base.get(person[i]) ?? Infinity, dayMs(c.value)));
    }
    for (const dn of dateNames) {
      if (dn === "date-of-birth") { dateTransforms.push({ variable: dn, action: "removed", reason: "an exact date of birth is a direct identifier; age is exported instead" }); continue; }
      if (opt.dates === "drop") { dateTransforms.push({ variable: dn, action: "removed", reason: "deidentify.dates is 'drop'" }); continue; }
      const m = metaOf(dn);
      const stem = dn.replace(/-date$/, "");
      const spec = opt.dates === "year"
        ? { name: fitName(stem, used, "_year"), label: `${m.label} (year only)`, type: "integer", unit: "calendar year" }
        : { name: fitName(stem, used, "_day"), label: `${m.label} (days from the participant's baseline)`, type: "integer", unit: "days from baseline", notes: "Baseline (day 0) is the participant's earliest date in this export. Negative values are before it." };
      const values = rows.map((r, i) => {
        const c = r.out.standardised[dn];
        if (!c?.value) return null;
        return opt.dates === "year" ? Number(c.value.slice(0, 4)) : Math.round((dayMs(c.value) - base.get(person[i])) / 864e5);
      });
      if (values.some((v) => v !== null)) { cols.push({ spec: { ...spec, role: "timeline", variable: dn, domain: "timeline" }, values }); dateTransforms.push({ variable: dn, action: opt.dates === "year" ? "reduced_to_year" : "made_relative", column: spec.name }); }
    }
  }

  // Diagnosis concepts
  if (rows.some((r) => r.out.diagnoses)) {
    addCol({ name: fitName("diagnosis_concepts", used), label: "Nutrition-related diagnosis concepts (separated by ;). Free text is not exported.", type: "string", role: "diagnosis", variable: "diagnosis", domain: "diagnosis" }, rows.map((r) => (r.out.diagnosis_concepts?.length ? [...r.out.diagnosis_concepts].sort().join(";") : null)));
  }

  // Columns copied through, and pseudonymised columns
  const kept = [];
  const exportedVars = new Set(groups.flatMap((g) => g.d.columns.filter((c) => c.variable).map((c) => c.column)));
  const guarded = { n: 0 };
  for (const c of keepCols) {
    if (exportedVars.has(c)) { droppedCols.push({ column: c, reason: "exported_as_variable" }); continue; }
    const raw = rows.map((r) => r.raw?.[c]);
    const v = vetKeptValues(raw);
    if (v.drop) { droppedCols.push({ column: c, reason: v.drop }); continue; }
    let values = v.values;
    if (v.type === "string") values = values.map((s) => { if (s !== null && (/^[=+@]/.test(s) || /^-[^\d.]/.test(s))) { guarded.n++; return `'${s}`; } return s; });
    const spec = { name: fitName(c, used), label: `${clip(c, 80)} (copied through from the input)`, type: v.type, role: "kept", variable: undefined, notes: "Copied through unchanged after checks for identifiers and free text. Not standardised." };
    kept.push({ column: c, name: spec.name });
    addCol(spec, values);
  }
  for (const c of pseudoCols) {
    const values = [];
    for (let i = 0; i < n; i++) { const v = rows[i].raw?.[c]; values.push(missingCell(v) ? null : `H${(await hmacHex(key, `col\u0000${c}\u0000${String(v).trim()}`)).slice(0, 16)}`); }
    const spec = { name: fitName(c, used), label: `${clip(c, 80)} (pseudonym)`, type: "string", role: "pseudonym", notes: "HMAC-SHA-256 of the original value, first 16 hex characters, prefixed H. Equal values give equal pseudonyms." };
    kept.push({ column: c, name: spec.name, pseudonymised: true });
    addCol(spec, values);
  }

  // QC flags
  if (includeQc) {
    const qc = rows.map((r) => {
      const codes = (r.out.flags ?? []).filter((f) => f.severity !== "info").map((f) => `${snake(f.variable ?? f.column ?? "record")}:${f.code}`);
      return codes.length ? [...new Set(codes)].sort().join(";") : null;
    });
    if (qc.some((x) => x !== null)) addCol({ name: fitName("qc_flags", used), label: "Quality flags raised while standardising this row (variable:code, separated by ;)", type: "string", role: "qc", notes: "Flagged values are kept, not altered, unless implausible='null' was set. Codes only; see GET /research/reference." }, qc);
  }

  // ── Quasi-identifiers: k-anonymity ──
  const byRole = (f) => cols.find(f);
  const qiNames = new Set();
  const sexCol = byRole((c) => c.spec.variable === "sex");
  if (sexCol) qiNames.add(sexCol.spec.name);
  if (ageCol && cols.includes(ageCol)) qiNames.add(ageCol.spec.name);
  for (const q of opt.quasi_identifiers) {
    const sq = snake(q);
    const target = cols.find((c) => c.spec.name === sq)
      ?? (sq === "age" ? ageCol : undefined)
      ?? cols.find((c) => c.spec.variable && c.spec.variable === variableMeta(q)?.name)
      ?? kept.map((k) => (k.column === q ? cols.find((c) => c.spec.name === k.name) : undefined)).find(Boolean);
    if (!target) return fail(`deidentify.quasi_identifiers: '${clip(q, 60)}' is not a column in the export. Exported columns: ${cols.map((c) => c.spec.name).join(", ")}.`);
    qiNames.add(target.spec.name);
  }
  const qis = cols.filter((c) => qiNames.has(c.spec.name)).map((c) => ({ name: c.spec.name, values: c.values }));
  const before = riskMetrics(qis, n, opt.k);
  let suppressedCells = null;
  let status = "not_assessed";
  if (before) {
    if (before.records_below_k === 0) status = "meets_k";
    else if (opt.on_violation === "suppress") { suppressedCells = suppressToK(qis, n, opt.k); status = "suppressed_to_meet_k"; }
    else status = "below_k_reported";
  }
  const after = before ? riskMetrics(qis, n, opt.k) : null;
  if (status === "below_k_reported") warnings.push(`${before.records_below_k} of ${before.records_assessed} records are in a group smaller than k=${opt.k} on ${qis.map((q) => q.name).join(", ")} (smallest group ${before.min_class_size}). Nothing was changed. To reduce the risk: use deidentify.age 'band' or 'years', drop or coarsen the quasi-identifiers, or set deidentify.on_violation to 'suppress'.`);
  if (status === "suppressed_to_meet_k") warnings.push(`To reach k=${opt.k}, ${Object.values(suppressedCells).reduce((a, b) => a + b, 0)} quasi-identifier value(s) were removed (${Object.entries(suppressedCells).filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join(", ")}). They are empty in the data.`);
  if (!before) warnings.push("No quasi-identifiers were available (sex and age are both absent or dropped), so re-identification risk was not assessed.");
  if (n < opt.k) warnings.push(`The export has ${n} record(s), fewer than k=${opt.k}. A dataset this small cannot be made k-anonymous.`);

  // Rare categories (reported, not changed)
  const rare = [];
  for (const c of cols) if ((c.spec.type === "category" || c.spec.type === "boolean") && c.spec.role !== "qc") {
    const counts = new Map();
    for (const v of c.values) if (v !== null) counts.set(v, (counts.get(v) ?? 0) + 1);
    for (const [v, cnt] of counts) if (cnt < opt.k) rare.push({ column: c.spec.name, level: String(v), count: cnt });
  }
  if (rare.length) warnings.push(`${rare.length} category level(s) have fewer than ${opt.k} records (see disclosure_risk.rare_categories). Rare values can identify people; consider merging them.`);
  if (dateNames.includes("date-of-birth")) warnings.push("date-of-birth was removed; age is exported instead.");

  // ── Dictionary statistics ──
  for (const c of cols) {
    const s = c.spec;
    const live = c.values.filter((v) => v !== null);
    s.n_valid = live.length; s.n_missing = n - live.length;
    if (s.type === "number" || s.type === "integer") Object.assign(s, describeNums(live.filter(isNum)));
  }
  const specs = cols.map((c) => { const s = { ...c.spec }; for (const k of Object.keys(s)) if (s[k] === undefined) delete s[k]; return s; });

  // ── Files ──
  const dataRows = Array.from({ length: n }, (_, i) => cols.map((c) => c.values[i]));
  const prefix = dataset.id.replace(/-/g, "_");
  const dataName = `${prefix}_data.csv`;
  const dataText = toCsv(specs.map((s) => s.name), dataRows);
  const dataHash = await sha256Hex(dataText);
  const generatedAt = ctx.now ?? new Date().toISOString();
  const exportId = `exp_${(await sha256Hex(`${dataHash}|${generatedAt}`)).slice(0, 16)}`;
  const files = [];
  const add = async (role, name, media, text) => { const f = { name, role, media_type: media, bytes: enc.encode(text).length, sha256: await sha256Hex(text), content: text }; files.push(f); return f; };

  await add("data", dataName, "text/csv", dataText);
  const common = { dataFile: dataName, cols: specs, title: dataset.title, exportId, sha256: dataHash };
  if (roles.has("dictionary")) await add("dictionary", `${prefix}_dictionary.csv`, "text/csv", dictionaryCsv(specs));
  if (roles.has("dictionary_json")) await add("dictionary_json", `${prefix}_dictionary.json`, "application/json", `${JSON.stringify({ schema: SCHEMA.dictionary, dataset_id: dataset.id, export_id: exportId, missing_value: "(empty field)", boolean_coding: { 0: "No", 1: "Yes" }, columns: specs }, null, 2)}\n`);
  if (roles.has("r")) await add("r", `${prefix}_load.R`, "text/x-r-source", rScript(common));
  if (roles.has("python")) await add("python", `${prefix}_load.py`, "text/x-python", pythonScript(common));
  if (roles.has("stata")) await add("stata", `${prefix}_load.do`, "text/plain", stataScript(common));
  if (roles.has("datapackage")) {
    const pkg = dataPackage({ name: dataset.id, title: dataset.title, description: dataset.description, version: dataset.version, licences: dataset.licence ? [dataset.licence] : [], dataFile: dataName, bytes: files[0].bytes, sha256: dataHash, cols: specs, keywords: dataset.keywords, sources: [{ title: "Chakudya Nutrition Registry research dataset export", path: "https://chakudya-api.edisontaimu9.workers.dev" }] });
    await add("datapackage", "datapackage.json", "application/json", `${JSON.stringify(pkg, null, 2)}\n`);
  }

  // ── Provenance ──
  const inputHash = await sha256Hex(canonicalJson(Array.isArray(body.studies) ? body.studies.map((s) => ({ study_id: s.study_id, records: s.records })) : body.records));
  const stepCounts = (hd.summary ?? {});
  transformations.push({ step: "standardise", engine: "research engine (src/researchEngine.js)", unit_system: hd.summary?.unit_system ?? body.unit_system ?? "conventional", values_converted: stepCounts.values_converted ?? 0, out_of_range_values: stepCounts.out_of_range_values ?? 0, invalid_values: stepCounts.invalid_values ?? 0, implausible: body.implausible ?? "flag", missing_codes: body.missing_codes ?? [] });
  transformations.push({ step: "identifier", mode: opt.ids, ...(opt.ids === "pseudonymise" && hasIdColumn ? { method: "HMAC-SHA-256 keyed with a secret salt; first 16 hex characters, prefixed P", salt: saltSupplied ? "supplied by the caller; not stored or returned. The same salt gives the same pseudonyms in another export" : "random; discarded after this export. The pseudonyms cannot be reproduced or linked to another export", distinct_participants: pseudoDistinct.size } : {}), ...(pseudoCols.length ? { pseudonymised_columns: pseudoCols.map((c) => snake(c)) } : {}) });
  transformations.push({ step: "dates", mode: opt.dates, variables: dateTransforms });
  transformations.push({ step: "age", mode: opt.age, top_coded_at_years: TOP_CODE_YEARS, top_coded_records: topCoded });
  transformations.push({ step: "k_anonymity", k: opt.k, quasi_identifiers: qis.map((q) => q.name), on_violation: opt.on_violation, status, before, after: status === "suppressed_to_meet_k" ? after : undefined, suppressed_values: suppressedCells ?? undefined });
  const mapped = groups.flatMap((g) => g.d.columns.filter((c) => c.variable).map((c) => ({ ...(pooled ? { study: g.study } : {}), column: c.column, variable: c.variable, matched_by: c.matched_by })));
  const exportedByName = new Set([...keepCols, ...pseudoCols, ...(opt.id_column !== undefined ? [opt.id_column] : [])]);
  const unmapped = groups.flatMap((g) => g.d.columns.filter((c) => c.role === "unmapped" && !exportedByName.has(c.column)).map((c) => ({ column: c.column, reason: identifierReason(c.column) ?? "not_a_registered_variable" })));
  const allDropped = [...droppedCols, ...unmapped].filter((d, i, a) => a.findIndex((x) => x.column === d.column) === i);
  if (allDropped.length) warnings.push(`${allDropped.length} input column(s) were not exported: ${allDropped.map((d) => d.column).join(", ")}. See columns_dropped for why. Add a column to include_columns to copy it through once it passes the checks.`);
  const provenance = {
    schema: SCHEMA.provenance,
    export: { id: exportId, generated_at: generatedAt, engine: "Chakudya Research Dataset Export Engine", api_version: ctx.apiVersion ?? null },
    dataset: { ...Object.fromEntries(Object.entries(dataset).filter(([, v]) => v !== undefined)), ...(hd.study_id ? { study_id: hd.study_id } : {}) },
    input: { records: n, ...(pooled ? { studies: groups.map((g) => ({ study_id: g.study, records: g.d.records.length })) } : {}), columns_mapped: mapped, sha256_canonical_json: inputHash, hash_method: "SHA-256 of the records as JSON with object keys sorted (the 'records' array, or for several studies [{study_id, records}])" },
    transformations,
    columns_dropped: allDropped,
    columns_kept: kept,
    output: { rows: n, columns: specs.length, missing_value: "(empty field)", encoding: "UTF-8", line_ending: "LF", ...(guarded.n ? { csv_formula_guard: `${guarded.n} text value(s) starting with = + - or @ were prefixed with ' so spreadsheets do not run them as formulas` } : {}) },
    sources: [{ name: "variable registry and standardisation", reference: RESEARCH_SOURCE }],
    limitations: [
      "The listed transformations were applied and the remaining k-anonymity was measured. This is not a certificate of anonymity: whether the data may be released is for the data custodian and the approving ethics committee.",
      "k-anonymity covers only the quasi-identifiers listed here. Other columns, rare combinations of them and outside knowledge can still identify a person.",
      "Values are standardised to 5 significant digits. Out-of-range values are flagged (qc_flags) and not corrected unless implausible='null' was set.",
    ],
    files: files.map((f) => ({ name: f.name, role: f.role, bytes: f.bytes, sha256: f.sha256 })),
    verify: "POST /export/verify with this file and the files to check, or compute SHA-256 of each file's exact bytes.",
  };
  if (roles.has("provenance")) await add("provenance", `${prefix}_provenance.json`, "application/json", `${JSON.stringify(provenance, null, 2)}\n`);

  return {
    ok: true,
    data: {
      export_id: exportId, dataset_id: dataset.id,
      summary: { records: n, columns: specs.length, ...(pooled ? { studies: groups.length } : {}), participants: pseudoDistinct.size || undefined, columns_dropped: allDropped.length, files: files.length, k_anonymity: status },
      disclosure_risk: { status, k: opt.k, quasi_identifiers: qis.map((q) => q.name), before, ...(status === "suppressed_to_meet_k" ? { after, suppressed_values: suppressedCells } : {}), rare_categories: rare, note: "Measured on the listed quasi-identifiers only. Not a guarantee of anonymity." },
      columns_dropped: allDropped.map((d) => ({ ...d, why: DROP_TEXT[d.reason] ?? d.reason })),
      warnings,
      files,
      notes: [
        "Missing values are empty fields in every file and every loader. Yes/no variables are stored as 1 / 0.",
        "Keep the salt, if you supplied one. It lets you reproduce the pseudonyms; without it nobody can.",
        "Check the files against provenance with POST /export/verify. Do not edit line endings: the hashes are of the exact bytes.",
      ],
      source: SOURCE,
    },
  };
}

// ─── POST /export/verify ────────────────────────────────────────────────────

export async function verifyExport(body) {
  if (!isObj(body)) return fail("Send {files: [{name, content}], provenance?}.");
  if (!Array.isArray(body.files) || body.files.length === 0 || body.files.length > EXPORT_LIMITS.max_verify_files) return fail(`'files' must hold 1 to ${EXPORT_LIMITS.max_verify_files} items of {name, content}.`);
  let total = 0;
  for (const [i, f] of body.files.entries()) {
    if (!isObj(f) || typeof f.name !== "string" || f.name === "" || typeof f.content !== "string") return fail(`files[${i}] must be {name, content} with the file's text.`);
    total += enc.encode(f.content).length;
  }
  if (total > EXPORT_LIMITS.max_verify_bytes) return fail(`The files are ${total} bytes together; the limit is ${EXPORT_LIMITS.max_verify_bytes}.`);
  let prov = body.provenance;
  if (typeof prov === "string") { try { prov = JSON.parse(prov); } catch { return fail("'provenance' is not valid JSON."); } }
  if (prov === undefined) {
    const pf = body.files.find((f) => /_provenance\.json$/i.test(f.name));
    if (!pf) return fail("Send the provenance file as 'provenance', or include a file named *_provenance.json in 'files'.");
    try { prov = JSON.parse(pf.content); } catch { return fail(`${clip(pf.name, 80)} is not valid JSON.`); }
  }
  if (!isObj(prov) || prov.schema !== SCHEMA.provenance || !Array.isArray(prov.files)) return fail(`That is not a ${SCHEMA.provenance} file.`);
  const byName = new Map(body.files.map((f) => [f.name, f]));
  const results = [];
  for (const e of prov.files) {
    if (!isObj(e) || typeof e.name !== "string" || typeof e.sha256 !== "string") continue;
    const f = byName.get(e.name);
    if (!f) { results.push({ name: e.name, status: "missing" }); continue; }
    const actual = await sha256Hex(f.content);
    results.push({ name: e.name, status: actual === e.sha256 ? "match" : "mismatch", expected_sha256: e.sha256, actual_sha256: actual, ...(isNum(e.bytes) ? { expected_bytes: e.bytes, actual_bytes: enc.encode(f.content).length } : {}) });
  }
  const listed = new Set(prov.files.map((e) => e?.name));
  for (const f of body.files) if (!listed.has(f.name) && !/_provenance\.json$/i.test(f.name)) results.push({ name: f.name, status: "not_listed" });
  const count = (s) => results.filter((r) => r.status === s).length;
  const verified = results.length > 0 && count("mismatch") === 0 && count("missing") === 0 && count("match") > 0;
  return { ok: true, data: { verified, export_id: prov.export?.id ?? null, matched: count("match"), mismatched: count("mismatch"), missing: count("missing"), not_listed: count("not_listed"), results, note: verified ? "Every file listed in the provenance matches." : "At least one listed file is missing or differs from the provenance. Hashes are of the exact bytes, so a changed line ending counts as a difference.", source: SOURCE } };
}

// ─── GET /export/reference ──────────────────────────────────────────────────

const SECTIONS = ["request", "deidentification", "files", "naming", "provenance", "limits"];
export function exportReference(section) {
  if (section && !SECTIONS.includes(section)) return fail(`'section' must be one of: ${SECTIONS.join(", ")}`);
  const all = {
    request: {
      endpoint: "POST /export/dataset {records: [...] | studies: [{study_id, records, columns?, units?}], dataset?, deidentify?, include?, include_columns?, include_qc?, ...standardisation options}",
      standardisation: "The same options as POST /research/harmonise: columns, units, target_units, unit_system, date_format, missing_codes, population, glim_bmi_cutoffs, muac_scheme, implausible, assume_alive_without_death_date. See GET /research/reference.",
      dataset: "Metadata for the provenance and Data Package: id, title, description, creators[], licence, version, contact, keywords[], funding, ethics_approval, access_conditions. Nothing is invented: a field you leave out is left out.",
      include: `Which files to return. Any of: ${FILE_ROLES.join(", ")}. The data file is always returned. Default: all.`,
      include_columns: "Up to 20 input columns to copy through unchanged (not standardised). Each is checked: names that look like direct identifiers, free text, emails, phone numbers, dates and values that are different in every record are refused and reported.",
      include_qc: "Add a qc_flags column with the codes of quality flags raised for each row (default true). Codes only, no values.",
      verify: "POST /export/verify {files: [{name, content}], provenance?} checks files against the hashes in a provenance file.",
    },
    deidentification: {
      always: "Columns that are not registered variables are left out unless listed in include_columns. date-of-birth is never exported (age is). Free-text diagnoses are mapped to concepts; the text is not exported. Raw identifiers never appear in the response.",
      ids: "'pseudonymise' (default) or 'drop'. The identifier is the id, record_id, subject_id, participant_id, patient_id or pid column, or deidentify.id_column. participant_id = P + first 16 hex characters of HMAC-SHA-256(salt, study + identifier). Repeated visits of a participant share the pseudonym. In pooled studies the same identifier in two studies is two participants.",
      salt: "deidentify.salt (16 to 200 characters, a secret). With a salt, the same input gives the same pseudonyms in later exports, so you can link them; without one a random salt is used and discarded. The salt is never returned or stored, and it is not in the provenance.",
      pseudonymise_columns: "Up to 5 further identifier-like columns (household_id, cluster_id) exported as keyed hashes, prefixed H, so clusters stay intact.",
      dates: "'relative' (default): days from each participant's earliest date, which becomes day 0. 'year': the calendar year only. 'drop': no dates. Intervals within a participant survive 'relative'; calendar time and season do not. Exact dates are never exported.",
      age: `'months' (default; 'years' when population is 'adult'): completed months or years. 'band': ${AGE_BAND_LEVELS.join(", ")}. 'exact': years to 2 decimals. 'drop'. Ages of ${TOP_CODE_YEARS} years and over are top-coded in every mode.`,
      k_anonymity: `k (${EXPORT_LIMITS.k_min} to ${EXPORT_LIMITS.k_max}, default ${EXPORT_LIMITS.k_default}) is measured on sex, age and any deidentify.quasi_identifiers (exported column names such as a district you copied through). on_violation 'report' (default) changes nothing and warns; 'suppress' blanks the most distinctive quasi-identifier, only in rows whose group is smaller than k, until none is. A row with every quasi-identifier blank is counted as protected.`,
      limits_of_the_method: "Measures and reduces risk on the quasi-identifiers you declare. It is not a certificate of anonymity, and it does not look at values in other columns. With few records and fine quasi-identifiers (exact age, district) most rows are unique: use age 'band'.",
    },
    files: {
      data: "<id>_data.csv: UTF-8, comma-separated, LF line ends, header row, missing = empty field. Yes/no = 1/0. Coded variables are text codes.",
      dictionary: "<id>_dictionary.csv and <id>_dictionary.json: for every column its name, label, type, role, unit, levels, source variable, LOINC code where the registry has one, plausible range, counts and summary.",
      datapackage: "datapackage.json: a Frictionless Data tabular Data Package (schema, missing values, file hash). Plausible ranges are not constraints, because out-of-range values are kept and flagged.",
      loaders: "<id>_load.R (base R), <id>_load.py (pandas), <id>_load.do (Stata 14+): read the file with the right types, make coded variables factors / categoricals / value-labelled numerics, and attach labels and units.",
      provenance: "<id>_provenance.json: see the provenance section.",
    },
    naming: {
      rule: "One name per variable in every file: lower-case letters, digits and underscores, starting with a letter, at most 32 characters (Stata's limit), never a Stata reserved word, unique. Registry names have hyphens changed to underscores (energy-intake-kcal -> energy_intake_kcal).",
      companions: "A below/above-detection-limit value (<5) keeps the stated number and gets a <name>_cens column (<, <=, >, >=). Names are shortened to fit 32 characters, so check the 'name' column of the dictionary.",
      dates: "<name>_day (days from baseline) or <name>_year. Age: age_months, age_years or age_band.",
    },
    provenance: {
      contents: "dataset metadata you gave; export id and time; engine and API version; input record count, column mapping and a SHA-256 of the canonical input JSON; every transformation with its parameters and counts (standardisation, identifiers, dates, age, k-anonymity); columns dropped and why; columns copied through; limitations; name, size and SHA-256 of every other file.",
      never_contains: "identifiers, values, salts, or free text from the records.",
      hashes: "SHA-256 of each file's exact bytes (UTF-8). The provenance file lists the hash of every file except itself.",
    },
    limits: EXPORT_LIMITS,
  };
  const data = section ? { [section]: all[section] } : all;
  return { ok: true, data: { sections: section ? [section] : SECTIONS, ...data, disclaimer: "Prepares datasets for sharing and measures what is left. It does not decide whether they may be shared.", source: SOURCE } };
}

export { safeText };
