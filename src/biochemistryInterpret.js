// Biochemistry lookup and interpretation
//   POST /biochemistry/interpret   one result or a panel of results -> low / normal / high (or a category) against the stored range
//   GET  /biochemistry/lookup      the range(s) that apply to a patient for one analyte, optionally shown in another unit
//   GET  /biochemistry/analytes    the analytes the API knows, their aliases, accepted units and selectors
//   GET  /biochemistry/reference   the stored rows (sections per set)
//
// Reads clinical_reference_values, conditions 'biochemistry_adult' (sql/045, Ampath Desk Reference 2016, SI units) and
// 'biochemistry_paediatric' (sql/046, Harriet Lane / Lexicomp compilation, conventional units). The Worker loads the rows in index.js and passes them in as `ref`.
//
// Rules, in short:
//  - Age 18 years or more uses the adult set; younger uses the paediatric set. If an adult has no adult row for an analyte, a paediatric row labelled
//    'All ages', 'Adult' or '18 years and older' is used and the result says so. The adult set has no paediatric ranges: a child with an adult-only analyte gets no_reference.
//  - Paediatric rows carry age bounds in days (half-open: min <= age < max). Rows with only a label get a window from LABEL_WINDOWS (stated as 'label_assumed').
//    An age that falls in a gap between two stored bands uses the nearest band when it is within 35 days, and says so. Cord-blood rows are never used.
//  - Ranges differ by sex, assay platform, altitude, blood-gas sample, CVD risk class, diabetes target, population (elderly) and maturity (premature). Where the patient
//    request does not settle one of these, every candidate range is evaluated: if they agree the answer is given, otherwise status is 'indeterminate' and `needs` names what to send.
//  - The unit is required (labs report the same analyte in different units; the API does not guess). Common conversions are built in (creatinine, glucose, calcium, urea/BUN, ...).
//  - Reference/educational use. The range on the patient's own lab report always wins. No critical (panic) values are stored, so none are flagged.

const SET_ADULT = "adult";
const SET_PAED = "paediatric";
const CONDITIONS = { [SET_ADULT]: "biochemistry_adult", [SET_PAED]: "biochemistry_paediatric" };
const SQL_FILES = { [SET_ADULT]: "sql/045_add_biochemistry_reference_values.sql", [SET_PAED]: "sql/046_add_biochemistry_paediatric_reference_values.sql" };
const REF_TTL_MS = 5 * 60 * 1000;
const ADULT_AGE_DAYS = 6570; // 18 years x 365, the paediatric seed's own convention
const GAP_TOLERANCE_DAYS = 35;
const MAX_PANEL = 40;

export const SOURCE = "Adult: Ampath (South Africa) Desk Reference, 2nd ed. 2016 (SI units). Paediatric: PedSAP compilation of Harriet Lane Handbook 21st ed. 2018, Lexicomp Pediatric & Neonatal Dosage Handbook 21st ed. 2014 and others (conventional units). Rows live in clinical_reference_values.";

const present = (v) => v !== undefined && v !== null && v !== "";
const fail = (error, status = 400) => ({ ok: false, error, status });
const isObj = (x) => x && typeof x === "object" && !Array.isArray(x);
const sig = (x) => (Number.isFinite(x) ? Number(x.toPrecision(6)) : x);
const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "");

// ── units ────────────────────────────────────────────────────────────────────

const UNIT_ALIAS = {
  "units/l": "u/l", "iu/l": "u/l", "mcg/dl": "ug/dl", "mcg/l": "ug/l", "mcg/ml": "ug/ml",
  "10^3cells/mm3": "10^9/l", "10^3/ul": "10^9/l", "10^3/mm3": "10^9/l", "x10^9/l": "10^9/l", "10e9/l": "10^9/l",
  "10^6cells/mm3": "10^12/l", "10^6/ul": "10^12/l", "x10^12/l": "10^12/l", "10e12/l": "10^12/l",
  "pg/cell": "pg", "mmol/kg": "mosm/kg", "mm/hr": "mm/h", "mmhg": "mmhg",
};
export const canonUnit = (u) => {
  if (!present(u)) return null;
  const k = String(u).toLowerCase().replace(/\s+/g, "").replace(/[µμ]/g, "u").replace(/²/g, "2").replace(/³/g, "3");
  return UNIT_ALIAS[k] ?? k;
};
const UNITLESS = new Set([null, "ratio", "none"]);

// Families: factor to the first (base) unit, or {to, from} for non-linear conversions.
const mono = { "mmol/l": 1, "meq/l": 1 };
const UF = {
  mono,
  crea: { "umol/l": 1, "mg/dl": 88.4 },
  glucose: { "mmol/l": 1, "mg/dl": 1 / 18.016 },
  calcium: { "mmol/l": 1, "mg/dl": 0.2495, "meq/l": 0.5 },
  phosphate: { "mmol/l": 1, "mg/dl": 0.3229 },
  magnesium: { "mmol/l": 1, "meq/l": 0.5, "mg/dl": 0.4114 },
  // Urea and BUN (blood urea nitrogen) are two analytes. BUN counts only the nitrogen: BUN (mg/dL) = urea (mg/dL) / 2.14.
  // "as bun" / "as urea" is the unit of a stored range that is for the other one.
  urea: { "mmol/l": 1, "mg/dl": 0.357 / 2.14, "mg/dl as bun": 0.357 },
  bun: { "mmol/l": 1, "mg/dl": 0.357, "mg/dl as urea": 0.357 / 2.14 },
  urate: { "mmol/l": 1, "umol/l": 0.001, "mg/dl": 0.05948 },
  protein: { "g/l": 1, "g/dl": 10 },
  fibrinogen: { "g/l": 1, "mg/dl": 0.01, "g/dl": 10 },
  prealb: { "mg/l": 1, "mg/dl": 10 },
  bili: { "umol/l": 1, "mg/dl": 17.104 },
  ammonia: { "umol/l": 1, "ug/dl": 0.5872 },
  hb: { "g/dl": 1, "g/l": 0.1 },
  crp: { "mg/l": 1, "mg/dl": 10 },
  chol: { "mmol/l": 1, "mg/dl": 1 / 38.67 },
  tg: { "mmol/l": 1, "mg/dl": 1 / 88.57 },
  iron: { "umol/l": 1, "ug/dl": 0.1791 },
  transferrin: { "g/l": 1, "mg/dl": 0.01 },
  ferritin: { "ng/ml": 1, "ug/l": 1 },
  b12: { "pmol/l": 1, "pg/ml": 0.7378, "ng/l": 0.7378 },
  folate: { "nmol/l": 1, "ng/ml": 2.266, "ug/l": 2.266 },
  vitd: { "ng/ml": 1, "nmol/l": 1 / 2.496 },
  pth: { "pmol/l": 1, "pg/ml": 0.106, "ng/l": 0.106 },
  tsh: { "miu/l": 1, "uiu/ml": 1 },
  ft4: { "pmol/l": 1, "ng/dl": 12.87 },
  ft3: { "pmol/l": 1, "pg/ml": 1.536 },
  hba1c: { "%": 1, "mmol/mol": { to: (v) => v / 10.929 + 2.15, from: (v) => (v - 2.15) * 10.929 } },
};
const toBase = (fam, u, v) => { const f = fam[u]; return typeof f === "number" ? v * f : f.to(v); };
const fromBase = (fam, u, v) => { const f = fam[u]; return typeof f === "number" ? v / f : f.from(v); };

/** Convert v from unit `from` to unit `to` (both canonical). Returns null if not possible. */
export function convertUnit(family, v, from, to) {
  if (from === to) return v;
  const fam = family ? UF[family] : null;
  if (!fam || !(from in fam) || !(to in fam)) return null;
  return fromBase(fam, to, toBase(fam, from, v));
}

// ── analyte registry ─────────────────────────────────────────────────────────
// adult/paed: regex on item_key (null = none stored). kind: range (default) | category | lowzone. goal: report within/above goal.
// notes: [set, item_key, 'always'|'abnormal'] rows whose text is attached. flags: category item_key -> low|normal|high.

const A = (id, label, aliases, adult, paed, o = {}) => ({ id, label, aliases, adult, paed, kind: "range", ...o });
const LIPID_NOTES = [[SET_ADULT, "fasting_conditions", "always"], [SET_ADULT, "secondary_causes_note", "always"]];
const LFT_NOTE = [[SET_ADULT, "alt_ast_isolated_elevation_note", "abnormal"]];

export const ANALYTES = [
  A("sodium", "Sodium", ["na"], /^sodium$/, /^sodium_/, { u: "mono" }),
  A("potassium", "Potassium", ["k"], /^potassium$/, /^potassium_/, { u: "mono" }),
  A("chloride", "Chloride", ["cl"], /^chloride$/, /^chloride_/, { u: "mono" }),
  A("bicarbonate", "Bicarbonate / total CO2", ["hco3", "co2", "total co2", "carbon dioxide"], /^bicarbonate$/, /^co2_venous_all$/, { u: "mono" }),
  // These two share the stored ranges: the adult table has urea, the paediatric one BUN.
  A("urea", "Urea", ["serum urea", "blood urea"], /^urea$/, /^bun_all$/, { u: "urea" }),
  A("bun", "Blood urea nitrogen (BUN)", ["blood urea nitrogen", "urea nitrogen", "serum urea nitrogen"], /^urea$/, /^bun_all$/, { u: "bun" }),
  A("creatinine", "Creatinine", ["serum creatinine", "scr"], /^creatinine_(male|female)$/, /^creatinine_(cord|newborn|child|adolescent|adult_male|adult_female)$/, { u: "crea" }),
  A("creatinine_clearance", "Creatinine clearance", ["crcl"], /^creatinine_clearance_(male|female)$/, /^creatinine_clearance_all$/),
  A("egfr", "eGFR (CKD G-category)", ["gfr", "estimated gfr", "ckd stage"], /^gfr_g\d[ab]?$/, null, { kind: "category", flags: { gfr_g1: "normal", gfr_g2: "low", gfr_g3a: "low", gfr_g3b: "low", gfr_g4: "low", gfr_g5: "low" } }),
  A("acr", "Albumin-to-creatinine ratio (CKD A-category)", ["uacr", "urine acr", "albumin creatinine ratio"], /^acr_a\d$/, null, { kind: "category", flags: { acr_a1: "normal", acr_a2: "high", acr_a3: "high" } }),
  A("osmolality", "Osmolality (serum)", ["serum osmolality", "osmolarity"], /^osmolality$/, /^osmolality_all$/),
  A("urine_protein_24h", "Urine protein (24 h)", ["24h urine protein"], /^urine_protein_24h$/, null),
  A("urate", "Urate / uric acid", ["uric acid"], /^urate_(male|female)$/, /^uric_acid_/, { u: "urate" }),
  A("calcium", "Calcium (total)", ["ca", "total calcium", "serum calcium"], /^calcium$/, /^calcium_total_/, { u: "calcium" }),
  A("calcium_ionized", "Calcium (ionised)", ["ionised calcium", "ionized calcium", "ica"], null, /^calcium_ionized_/, { u: "calcium" }),
  A("magnesium", "Magnesium", ["mg"], /^magnesium$/, /^magnesium_all$/, { u: "magnesium" }),
  A("phosphate", "Phosphate / phosphorus", ["phosphorus", "po4", "inorganic phosphate"], /^phosphate$/, /^phosphorus_/, { u: "phosphate" }),
  A("vitamin_d", "25(OH) vitamin D", ["vitamin d", "25ohd", "25 hydroxyvitamin d"], /^vitamin_d_/, null, { kind: "category", u: "vitd", flags: { vitamin_d_severe_deficiency: "low", vitamin_d_mild_moderate_deficiency: "low", vitamin_d_optimal: "normal" } }),
  A("pth", "Parathyroid hormone", ["parathyroid hormone"], /^pth$/, null, { u: "pth" }),
  A("total_protein", "Total protein", ["tp"], /^total_protein$/, null, { u: "protein" }),
  A("albumin", "Albumin", ["alb"], /^albumin$/, /^albumin_/, { u: "protein" }),
  A("prealbumin", "Prealbumin (transthyretin)", ["transthyretin"], /^prealbumin$/, /^prealbumin_/, { u: "prealb" }),
  A("bilirubin_total", "Bilirubin (total)", ["total bilirubin", "bilirubin", "tbil"], /^bilirubin_total$/, /^bilirubin_total_/, { u: "bili" }),
  A("bilirubin_direct", "Bilirubin (direct / conjugated)", ["direct bilirubin", "conjugated bilirubin"], /^bilirubin_conjugated$/, /^bilirubin_direct_/, { u: "bili" }),
  A("bilirubin_indirect", "Bilirubin (unconjugated)", ["indirect bilirubin", "unconjugated bilirubin"], /^bilirubin_unconjugated$/, null, { u: "bili" }),
  A("alp", "Alkaline phosphatase", ["alkaline phosphatase"], /^alp_(male|female)$/, /^alp_/),
  A("ggt", "Gamma-glutamyltransferase", ["gamma gt", "gamma glutamyl transferase", "gamma glutamyl transpeptidase"], /^ggt_(male|female)$/, /^ggt_/),
  A("alt", "ALT (alanine aminotransferase)", ["sgpt", "alanine aminotransferase", "alanine transaminase"], /^alt_(male|female)$/, /^alt_/, { notes: LFT_NOTE }),
  A("ast", "AST (aspartate aminotransferase)", ["sgot", "aspartate aminotransferase", "aspartate transaminase"], /^ast_(male|female)$/, /^ast_/, { notes: LFT_NOTE }),
  A("ldh", "Lactate dehydrogenase", ["ld", "lactate dehydrogenase"], /^ldh$/, /^ldh_/),
  A("cholinesterase", "Serum cholinesterase", ["pseudocholinesterase"], /^cholinesterase_male$/, null),
  A("ammonia", "Ammonia", ["nh3"], /^ammonia_(male|female)$/, /^ammonia_/, { u: "ammonia" }),
  A("ck", "Creatine kinase", ["cpk", "creatine kinase", "creatine phosphokinase"], null, /^ck_/),
  A("amylase", "Amylase", [], /^amylase$/, /^amylase_/),
  A("lipase", "Lipase", [], /^lipase_(beckman|roche)$/, /^lipase_/),
  A("faecal_elastase", "Faecal elastase", ["stool elastase", "fecal elastase", "pancreatic elastase"], /^stool_elastase$/, null),
  A("crp", "C-reactive protein", ["c reactive protein"], /^crp$/, /^crp_all$/, { u: "crp" }),
  A("esr", "ESR", ["erythrocyte sedimentation rate"], /^esr_(male|female)$/, null),
  A("glucose", "Glucose", ["fasting glucose", "blood glucose", "plasma glucose", "fpg", "fbg", "blood sugar"], /^fasting_glucose$/, /^glucose_/, { u: "glucose", augment: "glucoseDx" }),
  A("hba1c", "HbA1c", ["glycated haemoglobin", "glycosylated haemoglobin", "a1c", "haemoglobin a1c"], /^hba1c_(biorad|roche)$/, /^hba1c_all$/, { u: "hba1c", notes: [[SET_ADULT, "hba1c_interference_note", "always"]] }),
  A("hba1c_target", "HbA1c treatment target", ["diabetes target"], /^hba1c_target_/, null, { u: "hba1c", goal: true }),
  A("fructosamine", "Fructosamine", [], /^fructosamine$/, null),
  A("fasting_insulin", "Fasting insulin", ["insulin"], /^insulin_fasting_abbott$/, null),
  A("total_cholesterol", "Total cholesterol (treatment goal)", ["cholesterol", "tc"], /^goal_(low|moderate|high)_risk_tc$/, null, { u: "chol", goal: true, notes: LIPID_NOTES }),
  A("ldl", "LDL cholesterol (treatment goal)", ["ldl c", "ldl cholesterol"], /^goal_(low|moderate|high)_risk_ldl$/, null, { u: "chol", goal: true, notes: LIPID_NOTES }),
  A("triglycerides", "Triglycerides", ["tg", "trigs"], /^triglycerides_(elevated|pancreatitis_risk)$/, null, { u: "tg", kind: "category", defaultStatus: "normal", flags: { triglycerides_elevated: "high", triglycerides_pancreatitis_risk: "high" }, notes: LIPID_NOTES }),
  A("hdl", "HDL cholesterol", ["hdl c"], /^hdl_low_(male|female)$/, null, { u: "chol", kind: "lowzone", notes: LIPID_NOTES }),
  A("serum_iron", "Serum iron", ["iron", "fe"], /^serum_iron_(male|female)$/, null, { u: "iron" }),
  A("transferrin", "Transferrin", [], /^transferrin_(male|female)$/, null, { u: "transferrin" }),
  A("transferrin_saturation", "Transferrin saturation", ["tsat", "iron saturation"], /^transferrin_saturation_(male|female)$/, /^transferrin_saturation_all$/),
  A("ferritin", "Ferritin", [], /^ferritin_(male|female)_(beckman|roche)$/, null, { u: "ferritin", notes: [[SET_ADULT, "ferritin_inflammation_rule", "always"]] }),
  A("serum_folate", "Serum folate", ["folate", "folic acid"], /^serum_folate_/, null, { u: "folate" }),
  A("rbc_folate", "Red cell folate", ["erythrocyte folate"], /^rbc_folate_/, null, { u: "folate" }),
  A("vitamin_b12", "Vitamin B12", ["b12", "cobalamin"], /^vitamin_b12_/, null, { u: "b12" }),
  A("homocysteine", "Homocysteine", [], /^homocysteine_/, null),
  A("haemoglobin", "Haemoglobin", ["hemoglobin", "hb", "hgb"], /^hb_(male|female)_/, /^hb_/, { u: "hb" }),
  A("haematocrit", "Haematocrit", ["hematocrit", "hct", "pcv"], /^hct_(male|female)_/, /^hct_/),
  A("rbc", "Red cell count", ["red blood cell count"], /^rbc_(male|female)_/, /^rbc_/),
  A("mcv", "MCV", ["mean cell volume", "mean corpuscular volume"], /^mcv$/, /^mcv_/),
  A("mch", "MCH", [], /^mch$/, /^mch_/),
  A("mchc", "MCHC", [], /^mchc$/, /^mchc_/, { u: "hb" }),
  A("rdw", "RDW", [], /^rdw_(male|female)$/, null),
  A("platelets", "Platelets", ["plt", "platelet count"], /^platelets$/, /^plt_/, { unitOverride: { [SET_PAED]: "10^9/l" } }), // the paediatric rows are labelled cells/mm3 but hold x10^3 values (= 10^9/l)
  A("wbc", "White cell count", ["wcc", "white blood cell count", "leucocytes", "leukocytes"], /^wcc$/, /^wbc_/),
  A("lymphocytes", "Lymphocytes", [], /^lymphocytes$/, null),
  A("neutrophils", "Neutrophils", [], /^neutrophils$/, null),
  A("eosinophils", "Eosinophils", [], /^eosinophils$/, null),
  A("pt", "Prothrombin time", ["prothrombin time"], /^pt$/, null),
  A("aptt", "APTT", ["activated partial thromboplastin time", "ptt"], /^aptt$/, null),
  A("fibrinogen", "Fibrinogen", [], /^fibrinogen$/, null, { u: "fibrinogen" }),
  A("inr_on_warfarin", "INR target on warfarin", ["inr on warfarin", "warfarin inr"], /^inr_warfarin_target$/, null),
  A("tsh", "TSH", ["thyroid stimulating hormone"], /^tsh_roche$/, null, { u: "tsh" }),
  A("free_t4", "Free T4", ["ft4", "free thyroxine"], /^ft4_roche$/, null, { u: "ft4" }),
  A("free_t3", "Free T3", ["ft3"], /^ft3_roche$/, null, { u: "ft3" }),
  A("ph", "pH (blood gas)", [], null, /^ph_/),
  A("pco2", "PCO2 (blood gas)", ["paco2"], null, /^pco2_/),
  A("po2", "PO2 (blood gas)", ["pao2"], null, /^po2_/),
  A("sao2", "Oxygen saturation (SaO2, blood gas)", ["spo2 blood gas", "o2 saturation"], null, /^sao2_/),
  A("hco3_blood_gas", "Bicarbonate (blood gas)", ["blood gas bicarbonate"], null, /^hco3_/, { u: "mono" }),
];

const ALIAS_INDEX = new Map();
for (const d of ANALYTES) for (const a of [d.id, d.label, ...d.aliases]) ALIAS_INDEX.set(norm(a), d);
const BY_ID = new Map(ANALYTES.map((d) => [d.id, d]));

function findAnalyte(name) {
  if (!present(name)) return { error: "'analyte' is required" };
  const d = ALIAS_INDEX.get(norm(name));
  if (d) return { def: d };
  const q = norm(name);
  const hints = ANALYTES.filter((x) => q.length >= 2 && (norm(x.id).includes(q) || norm(x.label).includes(q) || x.aliases.some((a) => norm(a).includes(q)))).slice(0, 6).map((x) => x.id);
  return { error: `Unknown analyte '${String(name).slice(0, 60)}'.${hints.length ? ` Did you mean: ${hints.join(", ")}?` : ""} GET /biochemistry/analytes lists the analytes.` };
}

// ── rows ─────────────────────────────────────────────────────────────────────

// Windows (in days, [min, max)) for paediatric rows that carry only an age label.
const LABEL_WINDOWS = [
  [/^all ages$/i, [0, null]],
  [/^adolescent to adult$/i, [4380, null]],
  [/^adolescent$/i, [4380, ADULT_AGE_DAYS]],
  [/^child$/i, [365, 4380]],
  [/^adult$/i, [ADULT_AGE_DAYS, null]],
  [/^newborn to child$/i, [0, 4380]],
  [/^newborn$/i, [0, 28]],
  [/^premature$/i, [0, 28]],
];

function parseRow(r, set) {
  const value = typeof r.value === "string" ? JSON.parse(r.value) : r.value ?? {};
  const key = r.item_key;
  const label = value.age_label ?? null;
  let ageMin = present(value.age_min_days) ? Number(value.age_min_days) : null;
  let ageMax = present(value.age_max_days) ? Number(value.age_max_days) : null;
  let ageBasis = set === SET_ADULT ? "none" : ageMin !== null || ageMax !== null ? "row" : "none";
  if (set === SET_PAED && ageBasis === "none" && label) {
    const w = LABEL_WINDOWS.find(([re]) => re.test(label));
    if (w) { [ageMin, ageMax] = w[1]; ageBasis = "label_assumed"; }
  }
  const cord = label !== null && /^cord blood$/i.test(label);
  const m = (re) => key.match(re)?.[1] ?? null;
  return {
    set, topic: r.topic, item_key: key,
    min: present(r.band_min) ? Number(r.band_min) : null,
    max: present(r.band_max) ? Number(r.band_max) : null,
    minInc: r.min_inclusive !== false, maxInc: r.max_inclusive === true,
    value, unit: r.unit ?? null, source: r.source ?? null, notes: r.notes ?? null, sort_order: Number(r.sort_order) || 0,
    ageLabel: label, ageMin, ageMax, ageBasis, cord,
    dims: {
      sex: value.sex ? String(value.sex).toLowerCase() : null,
      method: m(/(?:^|_)(beckman|roche|biorad|abbott)(?:_|$)/),
      altitude: m(/_(inland|sea_level)(?:_|$)/),
      sample: m(/_(arterial|capillary|venous)$/),
      risk: m(/^goal_(low|moderate|high)_risk_/),
      target: m(/^hba1c_target_(general|strict|relaxed|gdm)$/),
      population: m(/_(adult|elderly)$/) && /^homocysteine_/.test(key) ? m(/_(adult|elderly)$/) : null,
      maturity: label && /^premature/i.test(label) ? "premature" : label && /^full-term/i.test(label) ? "fullterm" : null,
    },
  };
}
const DIM_PARAM = { sex: "sex", method: "method", altitude: "altitude", sample: "sample", risk: "cvd_risk", target: "diabetes_target", population: "elderly", maturity: "premature" };

/** rows: clinical_reference_values rows for both conditions. */
export function indexBiochemistry(rows) {
  const sets = { [SET_ADULT]: [], [SET_PAED]: [] };
  const meta = {};
  for (const r of rows) {
    const set = r.condition === CONDITIONS[SET_ADULT] ? SET_ADULT : r.condition === CONDITIONS[SET_PAED] ? SET_PAED : null;
    if (!set) continue;
    const row = parseRow(r, set);
    if (row.topic === "meta") { if (row.item_key === "disclaimer") meta[set] = row.value.text; continue; }
    sets[set].push(row);
  }
  for (const s of Object.values(sets)) s.sort((a, b) => a.topic.localeCompare(b.topic) || a.sort_order - b.sort_order);
  return { sets, meta, cache: new Map() };
}

const rowsFor = (ref, def, set) => {
  const ck = `${def.id}/${set}`;
  if (ref.cache.has(ck)) return ref.cache.get(ck);
  const re = set === SET_ADULT ? def.adult : def.paed;
  const rows = re ? ref.sets[set].filter((r) => re.test(r.item_key)) : [];
  ref.cache.set(ck, rows);
  return rows;
};
const noteRow = (ref, set, key) => ref.sets[set].find((r) => r.item_key === key);
/** "bun" when the stored range is for BUN and the result is urea, "urea" the other way round, else null. */
const otherAnalyte = (def, row) => {
  const other = { urea: "bun", bun: "urea" }[def.id];
  return other && row.item_key.startsWith(other) ? other : null;
};
const rowUnit = (def, row) => {
  const unit = canonUnit(def.unitOverride?.[row.set] ?? row.unit);
  const other = otherAnalyte(def, row);
  return other && unit === "mg/dl" ? `mg/dl as ${other}` : unit;
};

// ── interval maths ───────────────────────────────────────────────────────────

const aboveMin = (r, v) => r.min === null || (r.minInc ? v >= r.min : v > r.min);
const belowMax = (r, v) => r.max === null || (r.maxInc ? v <= r.max : v < r.max);
const inBand = (r, v) => aboveMin(r, v) && belowMax(r, v);
const rangeStatus = (r, v) => (!aboveMin(r, v) ? "low" : !belowMax(r, v) ? "high" : "normal");

const fmt = (x) => String(sig(x));
function rangeOf(r, unit) {
  const u = unit ? ` ${unit}` : "";
  let display;
  if (r.min !== null && r.max !== null) display = `${fmt(r.min)}${r.minInc ? "" : " (excl.)"} to ${fmt(r.max)}${r.maxInc ? "" : " (excl.)"}${u}`;
  else if (r.max !== null) display = `${r.maxInc ? "<=" : "<"} ${fmt(r.max)}${u}`;
  else if (r.min !== null) display = `${r.minInc ? ">=" : ">"} ${fmt(r.min)}${u}`;
  else display = "no numeric limits stored";
  return { min: r.min, max: r.max, min_inclusive: r.minInc, max_inclusive: r.maxInc, display };
}

function ageFit(r, ageDays) {
  const lo = r.ageMin ?? 0;
  const hi = r.ageMax ?? Infinity;
  if (ageDays < lo) return lo - ageDays;
  if (ageDays >= hi) return Math.max(ageDays - hi, 0.0001);
  return 0;
}

// ── patient and selectors ────────────────────────────────────────────────────

const parseBool = (v) => (v === true || v === "true" || v === "1" || v === "yes" ? true : v === false || v === "false" || v === "0" || v === "no" ? false : undefined);
const SELECTOR_ENUMS = {
  method: { beckman: "beckman", roche: "roche", biorad: "biorad", "bio-rad": "biorad", abbott: "abbott" },
  altitude: { inland: "inland", sea_level: "sea_level", "sea level": "sea_level", "sea-level": "sea_level", sealevel: "sea_level" },
  sample: { arterial: "arterial", capillary: "capillary", venous: "venous" },
  cvd_risk: { low: "low", moderate: "moderate", high: "high" },
  diabetes_target: { general: "general", strict: "strict", relaxed: "relaxed", gdm: "gdm" },
};

function readSelectors(inp) {
  const out = {};
  for (const [k, allowed] of Object.entries(SELECTOR_ENUMS)) {
    if (!present(inp[k])) continue;
    const v = allowed[String(inp[k]).toLowerCase().trim()];
    if (!v) return { error: `'${k}' must be one of: ${[...new Set(Object.values(allowed))].join(", ")}` };
    out[k] = v;
  }
  for (const k of ["elderly"]) {
    if (!present(inp[k])) continue;
    const b = parseBool(inp[k]);
    if (b === undefined) return { error: `'${k}' must be true or false` };
    out[k] = b;
  }
  return { value: out };
}

function ageLabel(days) {
  if (days < 60) return `${sig(days)} day${days === 1 ? "" : "s"}`;
  if (days < 730) return `${sig(days / 30)} months`;
  return `${sig(days / 365)} years`;
}

function parsePatient(inp) {
  if (!isObj(inp)) return { error: "Send a JSON object" };
  const keys = ["age_years", "age_months", "age_days"].filter((k) => present(inp[k]));
  if (keys.length !== 1) return { error: "Send exactly one of age_years, age_months or age_days" };
  const n = Number(inp[keys[0]]);
  const caps = { age_years: 120, age_months: 1440, age_days: 43800 };
  if (!Number.isFinite(n) || n < 0 || n > caps[keys[0]]) return { error: `'${keys[0]}' must be a number between 0 and ${caps[keys[0]]}` };
  const ageDays = keys[0] === "age_days" ? n : keys[0] === "age_months" ? n * 30 : n * 365;
  let sex;
  if (present(inp.sex)) {
    const s = String(inp.sex).toLowerCase().trim();
    sex = s === "m" || s === "male" ? "male" : s === "f" || s === "female" ? "female" : null;
    if (!sex) return { error: "'sex' must be male or female" };
  }
  const sel = readSelectors(inp);
  if (sel.error) return { error: sel.error };
  let premature;
  if (present(inp.premature)) {
    premature = parseBool(inp.premature);
    if (premature === undefined) return { error: "'premature' must be true or false" };
  }
  return { patient: { ageDays, sex, premature, selectors: sel.value, set: ageDays >= ADULT_AGE_DAYS ? SET_ADULT : SET_PAED, ageLabel: ageLabel(ageDays) } };
}

function selectorValues(patient, item) {
  const s = { ...patient.selectors, ...item };
  return {
    sex: patient.sex, method: s.method, altitude: s.altitude, sample: s.sample, risk: s.cvd_risk, target: s.diabetes_target,
    population: s.elderly === undefined ? undefined : s.elderly ? "elderly" : "adult",
    maturity: patient.premature === undefined ? undefined : patient.premature ? "premature" : "fullterm",
  };
}

// ── candidate resolution ─────────────────────────────────────────────────────

const distinct = (rows, dim) => [...new Set(rows.map((r) => r.dims[dim]).filter((x) => x !== null))];

/** Picks the rows that apply to the patient. Returns { rows, set, fallback, needs, gap } or { none: message }. */
function resolveRows(ref, def, patient, sel) {
  let set = patient.set;
  let fallback = false;
  if (!ref.sets[set].length) return { none: `The ${set} reference set is not loaded. Run ${SQL_FILES[set]} in Supabase.`, code: "reference_set_missing" };
  let rows = rowsFor(ref, def, set).filter((r) => !r.cord);
  if (!rows.length && set === SET_ADULT) {
    rows = rowsFor(ref, def, SET_PAED).filter((r) => !r.cord);
    if (rows.length) { set = SET_PAED; fallback = true; }
  }
  if (!rows.length) {
    return set === SET_ADULT
      ? { none: `No adult reference range is stored for ${def.label}.`, code: "no_reference" }
      : { none: `No paediatric reference range is stored for ${def.label}. The adult ranges do not apply to patients under 18 years.`, code: "no_reference" };
  }
  for (const dim of Object.keys(DIM_PARAM)) {
    const vals = distinct(rows, dim);
    if (!vals.length || sel[dim] === undefined) continue;
    const kept = rows.filter((r) => r.dims[dim] === null || r.dims[dim] === sel[dim]);
    if (!kept.length) {
      return { none: `No ${def.label} range is stored for ${DIM_PARAM[dim]} = ${sel[dim]} (stored: ${vals.join(", ")}).`, code: "no_reference" };
    }
    rows = kept;
  }
  let gap = false;
  if (set === SET_PAED) {
    const fits = rows.map((r) => [r, ageFit(r, patient.ageDays)]);
    const exact = fits.filter(([, f]) => f === 0).map(([r]) => r);
    if (exact.length) rows = exact;
    else {
      const best = Math.min(...fits.map(([, f]) => f));
      if (best > GAP_TOLERANCE_DAYS) {
        const labels = [...new Set(rows.map((r) => r.ageLabel).filter(Boolean))];
        return { none: `No ${def.label} range is stored for age ${patient.ageLabel}.${labels.length ? ` Stored age bands: ${labels.join("; ")}.` : ""}`, code: "no_reference_for_age" };
      }
      rows = fits.filter(([, f]) => f === best).map(([r]) => r);
      gap = true;
    }
  }
  const differs = (d) => new Set(rows.map((r) => r.dims[d])).size > 1; // includes rows that carry no value for the dimension
  const needs = Object.keys(DIM_PARAM).filter((d) => sel[d] === undefined && differs(d)).map((d) => DIM_PARAM[d]);
  return { rows, set, fallback, needs, gap };
}

// ── evaluation ───────────────────────────────────────────────────────────────

function evalCategory(def, bands, v) {
  const sorted = [...bands].sort((a, b) => (a.min ?? -Infinity) - (b.min ?? -Infinity) || a.sort_order - b.sort_order);
  let chosen = null;
  for (const b of sorted) if (aboveMin(b, v)) chosen = b;
  if (!chosen) return { status: def.defaultStatus ?? "low", band: null, note: def.defaultStatus ? "Below the stored cut-points." : "Below the lowest stored band." };
  const top = sorted[sorted.length - 1];
  if (chosen === top && !belowMax(chosen, v)) return { status: "high", band: chosen, beyond: true, note: `Above the highest stored band (${rangeOf(chosen, chosen.unit).display}).` };
  const gap = !belowMax(chosen, v);
  return { status: def.flags?.[chosen.item_key] ?? "normal", band: chosen, note: gap ? "Falls between two stored bands; reported against the lower band." : null };
}

function pickCauses(rows, row, status) {
  const field = status === "high" ? "raised_in" : status === "low" ? "lowered_in" : null;
  if (!field) return null;
  return row?.value?.[field] ?? rows.map((r) => r.value?.[field]).find(Boolean) ?? null;
}

function matchOf(r) {
  const m = { item_key: r.item_key, topic: r.topic };
  if (r.ageLabel) m.age_label = r.ageLabel;
  for (const [d, v] of Object.entries(r.dims)) if (v !== null) m[d === "risk" ? "cvd_risk" : d === "target" ? "diabetes_target" : d] = v;
  if (r.ageBasis === "label_assumed") m.age_window_basis = "label_assumed";
  return m;
}

function describeRow(def, r) {
  // So that nobody reads a BUN range as one for the urea result beside it.
  const other = otherAnalyte(def, r);
  const range = rangeOf(r, r.unit ?? undefined);
  return { reference_set: r.set, ...matchOf(r), range: other ? { ...range, display: `${range.display} (as ${other === "bun" ? "BUN" : "urea"})` } : range, ...(other ? { range_analyte: other } : {}), unit: r.unit ?? null, source: r.source, ...(r.notes ? { row_notes: r.notes } : {}), ...(r.value.text && def.kind !== "category" ? { comment: r.value.text } : {}) };
}

/** The unit the request value is in, converted to the row's unit. Returns { value, converted } or { error }. */
function toRowUnit(def, row, v, userUnit) {
  const ru = rowUnit(def, row);
  if (UNITLESS.has(ru)) return { value: v, converted: false };
  if (!userUnit) return { error: "unit" };
  if (userUnit === ru) return { value: v, converted: false };
  const c = convertUnit(def.u, v, userUnit, ru);
  return c === null ? { error: "unit", ru } : { value: c, converted: true };
}

function acceptedUnits(def, rows) {
  const out = new Set(rows.map((r) => rowUnit(def, r)).filter((u) => u && !UNITLESS.has(u)));
  if (def.u) for (const k of Object.keys(UF[def.u])) out.add(k);
  return [...new Set([...out].map((u) => u.replace(/ as (bun|urea)$/, "")))];
}

/** How a urea result was compared with a BUN range, or the other way round; else null. The result itself never changes. */
function ureaAndBun(def, row, inUnit, v, unit) {
  const other = otherAnalyte(def, row);
  if (!other) return null;
  const a = def.id === "urea" ? "Urea" : "BUN", b = def.id === "urea" ? "BUN" : "Urea";
  const mass = canonUnit(unit) === "mg/dl", toMass = canonUnit(row.unit) === "mg/dl";
  const formula = mass && toMass ? (a === "Urea" ? "BUN (mg/dL) = Urea (mg/dL) / 2.14" : "Urea (mg/dL) = BUN (mg/dL) x 2.14")
    : toMass ? (b === "BUN" ? "BUN (mg/dL) = Urea (mmol/L) / 0.357" : "Urea (mg/dL) = BUN (mmol/L) / 0.357 x 2.14")
      : mass ? (a === "BUN" ? "Urea (mmol/L) = BUN (mg/dL) x 0.357" : "BUN (mmol/L) = Urea (mg/dL) / 2.14 x 0.357")
        : `${b} (mmol/L) = ${a} (mmol/L), since each counts molecules of urea`;
  return {
    from: { analyte: def.id, value: v, unit: unit ?? null }, to: { analyte: other, value: sig(inUnit), unit: row.unit ?? null }, formula,
    note: "Only to compare with the stored range. The result that was sent is unchanged.",
  };
}

const DX_KEYS = ["dx_normal", "dx_ifg", "dx_diabetes"];
function augment(def, ref, set, v) {
  if (def.augment !== "glucoseDx" || set !== SET_ADULT) return null;
  const bands = DX_KEYS.map((k) => noteRow(ref, SET_ADULT, k)).filter(Boolean);
  if (!bands.length) return null;
  const e = evalCategory({ flags: {} }, bands, v);
  if (!e.band) return null;
  return { diagnostic_category: { key: e.band.item_key, label: e.band.value.analyte.replace(/^Diagnostic category: /, ""), criteria: e.band.value.text ?? null }, note: "Fasting plasma glucose category only. One value does not diagnose diabetes; the stored criteria call for confirmation." };
}

function errorResult(def, input, code, message, extra = {}) {
  return { analyte: def?.id ?? null, label: def?.label ?? null, input, status: code === "no_reference" || code === "no_reference_for_age" || code === "reference_set_missing" ? "no_reference" : "error", code, message, ...extra };
}

function interpretItem(ref, patient, item) {
  const input = { analyte: item?.analyte ?? null, value: item?.value ?? null, unit: item?.unit ?? null };
  if (!isObj(item)) return { analyte: null, input, status: "error", code: "invalid_item", message: "Each result must be an object with analyte, value and unit" };
  const f = findAnalyte(item.analyte);
  if (f.error) return { analyte: null, input, status: "error", code: "unknown_analyte", message: f.error };
  const def = f.def;
  if (!present(item.value)) return errorResult(def, input, "invalid_value", "'value' is required");
  const v = typeof item.value === "number" ? item.value : Number(item.value);
  if (!Number.isFinite(v) || v < 0 || v > 1e9) return errorResult(def, input, "invalid_value", "'value' must be a number of 0 or more");
  const s = readSelectors(item);
  if (s.error) return errorResult(def, input, "invalid_selector", s.error);
  const sel = selectorValues(patient, s.value);

  const res = resolveRows(ref, def, patient, sel);
  if (res.none) return errorResult(def, input, res.code, res.none);
  const userUnit = canonUnit(item.unit);
  const base = { analyte: def.id, label: def.label, input: { value: v, unit: item.unit ?? null } };
  const notes = [];
  const pushNote = (n) => { if (n && !notes.includes(n)) notes.push(n); };

  // unit check against the first row (all candidates of one analyte share a unit family)
  const probe = toRowUnit(def, res.rows[0], v, userUnit);
  if (probe.error) {
    const acc = acceptedUnits(def, res.rows);
    return errorResult(def, input, userUnit ? "unit_not_supported" : "unit_required",
      userUnit ? `Cannot convert '${item.unit}' for ${def.label}. Accepted units: ${acc.join(", ")}` : `'unit' is required for ${def.label} (the API does not guess). Accepted units: ${acc.join(", ")}`, { accepted_units: acc });
  }

  let cands;
  if (def.kind === "category") {
    const conv = toRowUnit(def, res.rows[0], v, userUnit);
    const e = evalCategory(def, res.rows, conv.value);
    cands = [{
      reference_set: res.set, status: e.status, value_in_reference_unit: sig(conv.value), reference_unit: res.rows[0].unit ?? null, converted: conv.converted,
      category: e.band ? { key: e.band.item_key, label: e.band.value.text ?? e.band.value.analyte, range: rangeOf(e.band, e.band.unit ?? undefined) } : null,
      ...(pickCauses(res.rows, e.band, e.status) ? { possible_causes: pickCauses(res.rows, e.band, e.status) } : {}),
      source: res.rows[0].source,
    }];
    pushNote(e.note);
    pushNote(e.band?.notes);
  } else {
    cands = res.rows.map((r) => {
      const conv = toRowUnit(def, r, v, userUnit);
      const status = def.kind === "lowzone" ? (inBand(r, conv.value) ? "low" : "normal") : rangeStatus(r, conv.value);
      const out = { ...describeRow(def, r), status, value_in_reference_unit: sig(conv.value), reference_unit: r.unit ?? null, converted: conv.converted };
      if (def.goal) out.goal_status = status === "normal" ? "within_goal" : "above_goal";
      const lim = status === "high" ? r.max : status === "low" ? r.min : null;
      if (lim) out.deviation = { limit: lim, direction: status === "high" ? "above" : "below", percent: sig(Math.abs(conv.value - lim) / lim * 100) };
      const c = pickCauses(res.rows, r, status);
      if (c) out.possible_causes = c;
      return out;
    });
  }

  for (const [nset, key, when] of def.notes ?? []) {
    const nr = noteRow(ref, nset, key);
    if (nr?.value?.text && (when === "always" || cands.some((c) => c.status !== "normal"))) pushNote(nr.value.text);
  }
  if (res.fallback) pushNote("No adult row is stored for this analyte; a paediatric-table row labelled for adults or all ages was used (conventional units).");
  if (res.gap) pushNote("The age falls between two stored age bands; the nearest band was used.");
  if (cands.some((c) => c.age_window_basis === "label_assumed")) pushNote("The age window for this row comes from its label (assumed: child = 1 to <12 years, adolescent = 12 to <18 years), not from stored bounds.");
  if (res.set === SET_PAED && !res.fallback) pushNote("Paediatric ranges are in conventional units and depend on age, sex and method; use the range on the patient's lab report where one exists.");
  if (def.id === "glucose" && res.set === SET_ADULT) pushNote("The adult range is for fasting glucose.");
  for (const c of cands) { const a = augment(def, ref, res.set, c.value_in_reference_unit); if (a) { c.diagnostic_category = a.diagnostic_category; pushNote(a.note); } }

  const statuses = new Set(cands.map((c) => c.status));
  const overall = statuses.size === 1 ? [...statuses][0] : "indeterminate";
  const conversion = ureaAndBun(def, res.rows[0], probe.value, v, item.unit);
  const result = { ...base, status: overall, reference_set: res.set, ...(conversion ? { conversion } : {}) };
  if (def.goal && overall !== "indeterminate") result.goal_status = overall === "normal" ? "within_goal" : "above_goal";
  if (cands.length === 1) Object.assign(result, cands[0]);
  else {
    result.candidates = cands;
    if (overall === "indeterminate") {
      result.needs = res.needs;
      result.message = `The stored ranges disagree${res.needs.length ? `; send ${res.needs.join(" and ")} to settle it` : ""}.`;
    } else if (res.needs.length) pushNote(`All ${cands.length} stored ranges give the same answer (they differ by ${res.needs.join(", ")}).`);
  }
  if (res.fallback) result.reference_set_note = "paediatric table (adult-labelled row)";
  if (notes.length) result.notes = notes;
  return result;
}

// ── POST /biochemistry/interpret ─────────────────────────────────────────────

export function biochemistryInterpret(body, ref) {
  if (!isObj(body)) return fail("Body must be a JSON object");
  const p = parsePatient(body);
  if (p.error) return fail(p.error);
  const patient = p.patient;
  let items;
  if (Array.isArray(body.results)) items = body.results;
  else if (present(body.analyte)) items = [body];
  else return fail("Send 'results': [{analyte, value, unit}, ...] (up to 40), or analyte, value and unit for one result");
  if (!items.length) return fail("'results' must not be empty");
  if (items.length > MAX_PANEL) return fail(`At most ${MAX_PANEL} results per request`);

  const results = items.map((it) => interpretItem(ref, patient, it));
  const group = (st) => results.filter((r) => r.status === st).map((r) => r.analyte ?? r.input?.analyte);
  const summary = { low: group("low"), high: group("high"), normal: group("normal"), indeterminate: group("indeterminate"), no_reference: group("no_reference"), errors: group("error") };
  const abnormal = summary.low.length + summary.high.length;
  summary.headline = `${results.length} result${results.length === 1 ? "" : "s"}: ${abnormal} outside range (${summary.low.length} low, ${summary.high.length} high), ${summary.normal.length} within range${summary.indeterminate.length ? `, ${summary.indeterminate.length} indeterminate` : ""}${summary.no_reference.length ? `, ${summary.no_reference.length} without a stored range` : ""}${summary.errors.length ? `, ${summary.errors.length} could not be read` : ""}.`;

  const usedSets = new Set(results.map((r) => r.reference_set).filter(Boolean));
  const disclaimers = {};
  for (const s of usedSets) if (ref.meta[s]) disclaimers[s] = ref.meta[s];
  return {
    ok: true,
    data: {
      patient: { age_days: sig(patient.ageDays), age: patient.ageLabel, sex: patient.sex ?? null, reference_set: patient.set, ...(patient.premature !== undefined ? { premature: patient.premature } : {}) },
      count: results.length, summary, results,
      notes: [
        "Reference and educational use. The reference range printed on the patient's own lab report takes precedence, and results need clinical context.",
        "No critical (panic) values are stored, so none are flagged. A value near a limit should be read with the lab's method, sample type and the clinical picture.",
      ],
      disclaimers, source: SOURCE,
    },
  };
}

// ── GET /biochemistry/lookup ─────────────────────────────────────────────────

export function biochemistryLookup(q, ref) {
  const p = parsePatient(q ?? {});
  if (p.error) return fail(p.error);
  const patient = p.patient;
  const f = findAnalyte(q?.analyte);
  if (f.error) return fail(f.error);
  const def = f.def;
  const s = readSelectors(q);
  if (s.error) return fail(s.error);
  const sel = selectorValues(patient, s.value);
  const res = resolveRows(ref, def, patient, sel);
  if (res.none) return { ok: true, data: { analyte: def.id, label: def.label, patient: { age: patient.ageLabel, sex: patient.sex ?? null, reference_set: patient.set }, status: "no_reference", message: res.none, source: SOURCE } };
  const unit = canonUnit(q?.unit);
  const ranges = res.rows.map((r) => {
    const d = describeRow(def, r);
    if (def.kind === "category") d.category_label = r.value.text ?? r.value.analyte;
    if (unit) {
      const ru = rowUnit(def, r);
      const conv = (x) => (x === null ? null : UNITLESS.has(ru) ? x : convertUnit(def.u, x, ru, unit));
      const lo = conv(r.min), hi = conv(r.max);
      d.range_in_requested_unit = (r.min !== null && lo === null) || (r.max !== null && hi === null)
        ? { unit: q.unit, error: "cannot convert to that unit" }
        : { unit: q.unit, min: lo === null ? null : sig(lo), max: hi === null ? null : sig(hi) };
    }
    return d;
  });
  const notes = [];
  if (res.fallback) notes.push("No adult row is stored for this analyte; paediatric-table rows labelled for adults or all ages are shown.");
  if (res.gap) notes.push("The age falls between two stored age bands; the nearest band is shown.");
  if (ranges.some((r) => r.age_window_basis === "label_assumed")) notes.push("The age window for some rows comes from their label (assumed: child = 1 to <12 years, adolescent = 12 to <18 years).");
  for (const [nset, key] of (def.notes ?? []).map((n) => [n[0], n[1]])) { const nr = noteRow(ref, nset, key); if (nr?.value?.text) notes.push(nr.value.text); }
  return {
    ok: true,
    data: {
      analyte: def.id, label: def.label, patient: { age: patient.ageLabel, sex: patient.sex ?? null, reference_set: res.set },
      kind: def.kind, count: ranges.length, ranges, ...(res.needs.length ? { needs: res.needs, message: `Several ranges apply; send ${res.needs.join(" and ")} to narrow it.` } : {}),
      ...(notes.length ? { notes } : {}), disclaimer: ref.meta[res.set] ?? null, source: SOURCE,
    },
  };
}

// ── GET /biochemistry/analytes and /reference ────────────────────────────────

export function biochemistryAnalytes(q, ref) {
  const set = present(q?.set) ? String(q.set).toLowerCase() : null;
  if (set && ![SET_ADULT, SET_PAED, "pediatric"].includes(set)) return fail("'set' must be adult or paediatric");
  const want = set === "pediatric" ? SET_PAED : set;
  const text = present(q?.q) ? norm(q.q) : null;
  const list = ANALYTES.map((d) => {
    const a = rowsFor(ref, d, SET_ADULT).length, p = rowsFor(ref, d, SET_PAED).filter((r) => !r.cord).length;
    const all = [...rowsFor(ref, d, SET_ADULT), ...rowsFor(ref, d, SET_PAED)];
    const selectors = Object.keys(DIM_PARAM).filter((dim) => distinct(all, dim).length > 0).map((dim) => DIM_PARAM[dim]);
    return { id: d.id, label: d.label, aliases: d.aliases, kind: d.kind, available_in: [...(a ? [SET_ADULT] : []), ...(p ? [SET_PAED] : [])], accepted_units: acceptedUnits(d, all.filter((r) => !r.cord)), selectors, rows: a + p };
  }).filter((x) => x.rows > 0 && (!want || x.available_in.includes(want)) && (!text || norm(`${x.id} ${x.label} ${x.aliases.join(" ")}`).includes(text)));
  return {
    ok: true,
    data: {
      count: list.length, analytes: list,
      selectors: { sex: "male | female", method: "beckman | roche | biorad | abbott (assay platform)", altitude: "inland | sea_level (adult haemoglobin, haematocrit, red cell count)", sample: "arterial | capillary | venous (blood gases)", cvd_risk: "low | moderate | high (cholesterol goals)", diabetes_target: "general | strict | relaxed | gdm (HbA1c target)", elderly: "true | false (homocysteine)", premature: "true | false (newborn ranges)" },
      note: "POST /biochemistry/interpret takes age_years | age_months | age_days, sex, and results [{analyte, value, unit}]. Ranges are chosen by age (18 or more = adult set). The unit is required.",
      source: SOURCE,
    },
  };
}

const publicRow = (r) => ({ item_key: r.item_key, band_min: r.min, band_max: r.max, min_inclusive: r.minInc, max_inclusive: r.maxInc, value: r.value, unit: r.unit, source: r.source, notes: r.notes });

export function biochemistryReferenceCatalog(ref, q = {}) {
  const set = present(q.set) ? String(q.set).toLowerCase().replace("pediatric", "paediatric") : null;
  if (set && ![SET_ADULT, SET_PAED].includes(set)) return fail("'set' must be adult or paediatric");
  const section = present(q.section) ? String(q.section) : null;
  const sets = set ? [set] : [SET_ADULT, SET_PAED];
  if (section) {
    if (!set) return fail("Send 'set' (adult or paediatric) together with 'section'");
    const rows = ref.sets[set].filter((r) => r.topic === section);
    if (!rows.length) return fail(`Unknown section '${section.slice(0, 60)}' in the ${set} set. Sections: ${[...new Set(ref.sets[set].map((r) => r.topic))].join(", ")}`);
    return { ok: true, data: { set, section, rows: rows.map(publicRow) } };
  }
  const out = {};
  for (const s of sets) {
    const topics = {};
    for (const r of ref.sets[s]) topics[r.topic] = (topics[r.topic] ?? 0) + 1;
    out[s] = { condition: CONDITIONS[s], loaded: ref.sets[s].length > 0, rows: ref.sets[s].length, sections: topics, disclaimer: ref.meta[s] ?? null };
  }
  return { ok: true, data: { sets: out, note: "GET /biochemistry/reference?set=adult|paediatric&section=<name> returns the rows of one section. Rows live in clinical_reference_values and can be edited in Supabase." } };
}

// ── loading from the table ───────────────────────────────────────────────────

let cache = { at: 0, ref: null };
export const clearBiochemistryReferenceCache = () => { cache = { at: 0, ref: null }; };

/** Loads both biochemistry sets (cached per Worker instance for five minutes). Needs at least one set; a missing set is reported per result. */
export async function loadBiochemistryReference(db, { now = Date.now() } = {}) {
  if (cache.ref && now - cache.at < REF_TTL_MS) return { ok: true, ref: cache.ref };
  const res = await db.select("clinical_reference_values", { filters: { condition: `in.(${CONDITIONS[SET_ADULT]},${CONDITIONS[SET_PAED]})`, active: "eq.true" }, limit: 1000, order: "condition.asc,topic.asc,sort_order.asc" });
  if (!res.ok || !Array.isArray(res.body)) {
    if (cache.ref) return { ok: true, ref: cache.ref, stale: true };
    return fail("Could not read clinical_reference_values. Run sql/039, sql/045 and sql/046 in Supabase if the table or the biochemistry rows do not exist yet.", 503);
  }
  const ref = indexBiochemistry(res.body);
  if (!ref.sets[SET_ADULT].length && !ref.sets[SET_PAED].length) return fail("clinical_reference_values has no biochemistry rows. Run sql/045 (adult) and sql/046 (paediatric) in Supabase to seed them.", 503);
  cache = { at: now, ref };
  return { ok: true, ref };
}
