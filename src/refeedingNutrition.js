// ASPEN refeeding syndrome calculators (POST /refeeding/*, GET /refeeding/reference), moved from the MCP server's aspenRefeedingTools.
//
// Same design as burns: the logic lives here, every cut-off, band, dose and text comes from clinical_reference_values
// (condition = 'refeeding', seeded by sql/040). The Worker loads the rows in index.js and passes them in as `ref`.
//
// Source: da Silva JSV, Seres DS, Sabino K, et al. ASPEN Consensus Recommendations for Refeeding Syndrome.
// Nutr Clin Pract 2020;35(2):178-195. doi:10.1002/ncp.10474 (Tables 3, 5, 6, 7 and the RS definition).
// Criteria that the tables describe in words (intake pattern, electrolyte abnormality, physical exam, comorbidity) are taken as an
// already-assessed level; only criteria with clean numeric thresholds are classified from numbers.

import { indexReference } from "./burnNutrition.js";

const CONDITION = "refeeding";
const REF_TTL_MS = 5 * 60 * 1000;

const round = (x, d = 0) => { const f = 10 ** d; return Math.round((x + Number.EPSILON) * f) / f; };
const present = (v) => v !== undefined && v !== null && v !== "";
const readBool = (v) => v === true || v === "true" || v === 1 || v === "1" || v === "yes";
const fail = (error, status = 400) => ({ ok: false, error, status });
const isObj = (x) => x && typeof x === "object" && !Array.isArray(x);
const RANK = { none: 0, mild: 1, moderate: 2, significant: 3 };

class RefError extends Error {}

function num(inp, key, { min = null, minExclusive = false, max = null, required = false } = {}) {
  if (!present(inp[key])) return required ? { error: `'${key}' is required` } : { value: undefined };
  const v = typeof inp[key] === "number" ? inp[key] : Number(inp[key]);
  if (!Number.isFinite(v)) return { error: `'${key}' must be a number` };
  if (min !== null && (minExclusive ? v <= min : v < min)) return { error: `'${key}' must be ${minExclusive ? "greater than" : "at least"} ${min}` };
  if (max !== null && v > max) return { error: `'${key}' must be at most ${max}` };
  return { value: v };
}
function readAll(inp, spec) {
  if (!isObj(inp)) return { error: "Send a JSON object" };
  const values = {};
  for (const [key, opts] of Object.entries(spec)) {
    const r = num(inp, key, opts);
    if (r.error) return { error: r.error };
    values[key] = r.value;
  }
  return { values };
}
function readEnum(inp, key, allowed) {
  if (!present(inp[key])) return { value: undefined };
  const v = String(inp[key]).toLowerCase();
  if (!allowed.includes(v)) return { error: `'${key}' must be one of: ${allowed.join(", ")}` };
  return { value: v };
}
function readEnums(inp, spec) {
  const values = {};
  for (const [key, allowed] of Object.entries(spec)) {
    const r = readEnum(inp, key, allowed);
    if (r.error) return { error: r.error };
    values[key] = r.value;
  }
  return { values };
}

// ── reference rows ───────────────────────────────────────────────────────────

export { indexReference };

const inBand = (row, x) => {
  if (row.band_min !== null && !(row.min_inclusive ? x >= row.band_min : x > row.band_min)) return false;
  if (row.band_max !== null && !(row.max_inclusive ? x <= row.band_max : x < row.band_max)) return false;
  return true;
};
const topicRows = (ref, topic) => ref.byTopic.get(topic) ?? [];

function need(ref, topic, key) {
  const row = topicRows(ref, topic).find((r) => r.item_key === key);
  if (!row) throw new RefError(`Reference value refeeding/${topic}/${key} is missing from clinical_reference_values. Run sql/040_add_refeeding_reference_values.sql in Supabase (or restore the row).`);
  return row.value;
}
/** Level of x on a banded ladder. Bands are ordered worst first, so a value on a shared edge takes the worse level. */
function ladder(ref, topic, x, field = "level", otherwise = "none") {
  const rows = topicRows(ref, topic);
  if (!rows.length) throw new RefError(`refeeding/${topic} has no rows in clinical_reference_values.`);
  const hit = rows.find((r) => inBand(r, x));
  return hit ? hit.value[field] : otherwise;
}
const text = (ref, key, x, extra = {}) => need(ref, "criteria_basis", key).text.replace("{x}", String(x)).replace(/\{(\w+)\}/g, (m, k) => (k in extra ? String(extra[k]) : m));
const lines = (ref, key) => need(ref, "guidance_text", key).lines;

const guard = (fn) => (inp, ref) => {
  try { return fn(inp, ref); } catch (e) { if (e instanceof RefError) return fail(e.message, 503); throw e; }
};
const finish = (ref, data) => ({ ok: true, data: { ...data, disclaimer: need(ref, "meta", "disclaimer").text, citation: need(ref, "citation", "aspen").text } });

const LEVELS3 = ["none", "moderate", "significant"];
const LEVELS4 = ["none", "mild", "moderate", "significant"];

// ── Table 3: adult risk ──────────────────────────────────────────────────────

export const computeRefeedingRiskAdult = guard((inp, ref) => {
  const n = readAll(inp, { bmi: { min: 0, minExclusive: true }, weight_loss_percent: {} });
  if (n.error) return fail(n.error);
  const e = readEnums(inp, {
    weight_loss_timeframe: ["1_month", "3_months", "6_months"],
    caloric_intake_level: LEVELS3, prefeeding_electrolyte_abnormality_level: LEVELS3,
    subcutaneous_fat_loss: LEVELS3, muscle_mass_loss: LEVELS3, comorbidity_severity: LEVELS3,
  });
  if (e.error) return fail(e.error);
  const { bmi, weight_loss_percent } = n.values;
  const v = e.values;
  if ((weight_loss_percent !== undefined) !== (v.weight_loss_timeframe !== undefined)) return fail("'weight_loss_percent' and 'weight_loss_timeframe' must be sent together");

  const criteria = [];
  if (bmi !== undefined) criteria.push({ criterion: "bmi", level: ladder(ref, "adult_bmi", bmi), basis: text(ref, "adult_bmi", bmi) });
  if (weight_loss_percent !== undefined) {
    const rule = need(ref, "adult_weight_loss", v.weight_loss_timeframe);
    const hit = rule.comparison === "gt" ? weight_loss_percent > rule.min_percent : weight_loss_percent >= rule.min_percent;
    criteria.push({ criterion: "weight_loss", level: hit ? rule.level : "none", basis: text(ref, "adult_weight_loss", weight_loss_percent, { timeframe: v.weight_loss_timeframe.replace("_", " ") }) });
  }
  const assessed = [["caloric_intake", v.caloric_intake_level, "adult_caloric_intake"], ["prefeeding_electrolyte_abnormality", v.prefeeding_electrolyte_abnormality_level, "adult_electrolytes"],
    ["subcutaneous_fat_loss", v.subcutaneous_fat_loss, "adult_fat_loss"], ["muscle_mass_loss", v.muscle_mass_loss, "adult_muscle_loss"], ["comorbidity_severity", v.comorbidity_severity, "adult_comorbidity"]];
  for (const [criterion, level, key] of assessed) if (level) criteria.push({ criterion, level, basis: text(ref, key, "") });
  if (!criteria.length) return fail("Provide at least one criterion.");

  const rule = need(ref, "rules", "adult");
  const sig = criteria.filter((c) => c.level === "significant").length;
  const mod = criteria.filter((c) => RANK[c.level] >= RANK.moderate).length;
  const overallRisk = sig >= rule.significant_min ? "significant" : mod >= rule.moderate_min ? "moderate" : "not_at_risk_by_these_criteria";
  return finish(ref, { population: rule.population, criteria, overallRisk, rule: rule.text });
});

// ── Table 5: pediatric risk ──────────────────────────────────────────────────

export const computeRefeedingRiskPediatric = guard((inp, ref) => {
  const n = readAll(inp, { z_score_change_from_baseline: {}, weight_gain_percent_of_expected: {}, low_intake_days: { min: 0 }, muac_z_score: {} });
  if (n.error) return fail(n.error);
  const e = readEnums(inp, {
    prefeeding_electrolyte_abnormality_level: LEVELS4, comorbidity_severity: LEVELS4, subcutaneous_fat_loss: LEVELS4, muscle_mass_loss: LEVELS3,
  });
  if (e.error) return fail(e.error);
  const { z_score_change_from_baseline: zc, weight_gain_percent_of_expected: wg, low_intake_days: days, muac_z_score: muac } = n.values;
  const v = e.values;

  const criteria = [];
  if (zc !== undefined) criteria.push({ criterion: "z_score_change", level: ladder(ref, "ped_z_score_change", zc), basis: text(ref, "ped_z_score_change", zc) });
  if (wg !== undefined) criteria.push({ criterion: "weight_gain_vs_expected", level: ladder(ref, "ped_weight_gain_pct", wg), basis: text(ref, "ped_weight_gain", wg) });
  if (days !== undefined) criteria.push({ criterion: "low_intake_duration", level: ladder(ref, "ped_low_intake_days", days), basis: text(ref, "ped_low_intake", days) });
  if (v.prefeeding_electrolyte_abnormality_level) criteria.push({ criterion: "prefeeding_electrolyte_abnormality", level: v.prefeeding_electrolyte_abnormality_level, basis: text(ref, "ped_electrolytes", "") });
  if (v.comorbidity_severity) criteria.push({ criterion: "comorbidity_severity", level: v.comorbidity_severity, basis: text(ref, "ped_comorbidity", "") });
  if (v.subcutaneous_fat_loss) criteria.push({ criterion: "subcutaneous_fat_loss", level: v.subcutaneous_fat_loss, basis: text(ref, "ped_fat_loss_direct", "") });
  else if (muac !== undefined) criteria.push({ criterion: "subcutaneous_fat_loss", level: ladder(ref, "ped_muac_fat", muac), basis: text(ref, "ped_fat_loss_muac", muac) });
  if (v.muscle_mass_loss) criteria.push({ criterion: "muscle_mass_loss", level: v.muscle_mass_loss, basis: text(ref, "ped_muscle_loss_direct", "") });
  else if (muac !== undefined) criteria.push({ criterion: "muscle_mass_loss", level: ladder(ref, "ped_muac_muscle", muac), basis: text(ref, "ped_muscle_loss_muac", muac) });
  if (!criteria.length) return fail("Provide at least one criterion.");

  const rule = need(ref, "rules", "pediatric");
  const sig = criteria.filter((c) => c.level === "significant").length;
  const mod = criteria.filter((c) => RANK[c.level] >= RANK.moderate).length;
  const mild = criteria.filter((c) => c.level !== "none").length;
  const overallRisk = sig >= rule.significant_min ? "significant" : mod >= rule.moderate_min ? "moderate" : mild >= rule.mild_min ? "mild" : "not_at_risk_by_these_criteria";
  return finish(ref, { population: rule.population, criteria, overallRisk, rule: rule.text, note: rule.note });
});

// ── RS severity ──────────────────────────────────────────────────────────────

export const computeRefeedingSeverity = guard((inp, ref) => {
  const spec = {};
  for (const el of ["phosphorus", "potassium", "magnesium"]) {
    spec[`${el}_baseline`] = { min: 0, minExclusive: true }; spec[`${el}_current`] = { min: 0, minExclusive: true }; spec[`${el}_percent_decrease`] = {};
  }
  const n = readAll(inp, spec);
  if (n.error) return fail(n.error);
  const flag = (key) => (present(inp[key]) ? readBool(inp[key]) : undefined);
  const organ = flag("organ_dysfunction_from_electrolyte_decrease");
  const thiamin = flag("thiamin_deficiency");
  const within5 = flag("within_5_days_of_refeeding");

  const electrolytes = [];
  for (const el of ["phosphorus", "potassium", "magnesium"]) {
    const direct = n.values[`${el}_percent_decrease`], b = n.values[`${el}_baseline`], c = n.values[`${el}_current`];
    const raw = direct !== undefined ? direct : b !== undefined && c !== undefined ? ((b - c) / b) * 100 : undefined;
    // Classified on the value as reported (2 decimals), so 1 -> 0.9 is exactly 10% and not 9.999999999999998.
    const pct = raw === undefined ? undefined : round(raw, 2);
    if (pct !== undefined) electrolytes.push({ electrolyte: el, percentDecrease: pct, classification: ladder(ref, "severity_electrolyte_decrease", pct, "classification", "normal_or_increased") });
  }
  if (!electrolytes.length && organ === undefined && thiamin === undefined) return fail("Provide at least one electrolyte's baseline+current (or percent_decrease), or organ_dysfunction_from_electrolyte_decrease, or thiamin_deficiency.");

  const order = { normal_or_increased: 0, mild: 1, moderate: 2, severe: 3 };
  let severity = electrolytes.reduce((w, x) => (order[x.classification] > order[w] ? x.classification : w), "normal_or_increased");
  const reasons = [];
  if (severity !== "normal_or_increased") reasons.push(`electrolyte decrease (${severity})`);
  if (organ) { severity = "severe"; reasons.push("organ dysfunction from electrolyte decrease"); }
  if (thiamin) { severity = "severe"; reasons.push("thiamin deficiency"); }

  const def = need(ref, "severity_rules", "definition");
  return finish(ref, {
    electrolytes,
    organDysfunctionFromElectrolyteDecrease: organ ?? null,
    thiaminDeficiency: thiamin ?? null,
    severityClassification: severity,
    severityBasis: reasons.length ? reasons : ["no qualifying decrease/finding provided"],
    meetsAspenRsDefinition: severity !== "normal_or_increased" && within5 !== false,
    note: within5 === undefined ? def.note_timing_unspecified : within5 === false ? def.note_timing_false : undefined,
  });
});

// ── Tables 6 / 7: initiation and advancement ─────────────────────────────────

export const computeRefeedingInitiation = guard((inp, ref) => {
  const p = readEnum(inp, "population", ["adult", "pediatric"]);
  if (p.error) return fail(p.error);
  if (!p.value) return fail("'population' is required (adult or pediatric)");
  const n = readAll(inp, { weight_kg: { required: true, min: 0, minExclusive: true } });
  if (n.error) return fail(n.error);
  const { weight_kg } = n.values;
  const atRisk = present(inp.at_risk_for_rs) ? readBool(inp.at_risk_for_rs) : undefined;
  const severelyLow = present(inp.prefeeding_electrolytes_severely_low) ? readBool(inp.prefeeding_electrolytes_severely_low) : undefined;

  const standard = atRisk === false;
  const electrolytes = [...lines(ref, "electrolytes_before"), ...lines(ref, standard ? "electrolytes_monitor_standard" : "electrolytes_monitor_at_risk"), ...lines(ref, "electrolytes_after")];
  const monitoring = [...lines(ref, standard ? "monitoring_vitals_standard" : "monitoring_vitals_at_risk"), ...lines(ref, "monitoring_common")];
  const delayInitiationNote = severelyLow ? lines(ref, "delay_initiation")[0] : undefined;

  if (p.value === "adult") {
    const c = need(ref, "initiation_adult", "calories");
    return finish(ref, {
      population: c.population,
      initialCalories: {
        rangeKcalPerKgPerDay: [c.kcal_per_kg_low, c.kcal_per_kg_high],
        rangeTotalKcalFirst24h: [Math.round(weight_kg * c.kcal_per_kg_low), Math.round(weight_kg * c.kcal_per_kg_high)],
        alternativeAbsoluteDextroseGramsFirst24h: [c.dextrose_g_low, c.dextrose_g_high],
        note: c.dextrose_note,
      },
      advancement: c.advancement,
      fluidSodiumProteinRestriction: c.fluid_sodium_protein_restriction,
      electrolytes,
      thiamin: lines(ref, "thiamin_adult"),
      monitoring,
      delayInitiationNote,
    });
  }

  const c = need(ref, "initiation_pediatric", "nutrition");
  const t = need(ref, "initiation_pediatric", "thiamin_dose");
  const gPerDay = (gir) => round((gir * weight_kg * 1440) / 1000, 1);
  const doseMg = round(Math.min(Math.max(t.mg_per_kg * weight_kg, t.min_mg), t.max_mg), 1);
  return finish(ref, {
    population: c.population,
    initialNutrition: {
      maxPercentOfGoal: [c.max_percent_of_goal_low, c.max_percent_of_goal_high],
      glucoseInfusionRateMgKgMin: { start: [c.gir_start_low, c.gir_start_high], advanceDailyBy: [c.gir_advance_low, c.gir_advance_high], max: [c.gir_max_low, c.gir_max_high] },
      derivedDextroseGramsPerDay: { atStartGir: [gPerDay(c.gir_start_low), gPerDay(c.gir_start_high)], atMaxGir: [gPerDay(c.gir_max_low), gPerDay(c.gir_max_high)], note: c.derived_note },
      note: c.note,
    },
    fluidSodiumProteinRestriction: c.fluid_sodium_protein_restriction,
    electrolytes,
    thiamin: lines(ref, "thiamin_pediatric").map((l) => l.replace("{dose_mg}", String(doseMg))),
    monitoring: [...monitoring, ...lines(ref, "monitoring_pediatric_extra")],
    delayInitiationNote,
  });
});

// ── GET /refeeding/reference ─────────────────────────────────────────────────

const publicRow = (r) => ({ item_key: r.item_key, band_min: r.band_min, band_max: r.band_max, min_inclusive: r.min_inclusive, max_inclusive: r.max_inclusive, value: r.value, unit: r.unit ?? null, source: r.source, notes: r.notes ?? null });

export function refeedingReferenceCatalog(ref, section) {
  const topics = [...ref.byTopic.keys()].sort();
  if (section !== undefined && section !== null && section !== "") {
    if (!ref.byTopic.has(section)) return fail(`Unknown section '${section}'. Sections: ${topics.join(", ")}`);
    return { ok: true, data: { section, rows: ref.byTopic.get(section).map(publicRow) } };
  }
  return { ok: true, data: { condition: CONDITION, sections: topics, note: "GET /refeeding/reference?section=<name> returns the rows of one section. Rows live in clinical_reference_values and can be edited in Supabase.", counts: Object.fromEntries(topics.map((t) => [t, ref.byTopic.get(t).length])) } };
}

// ── loading from the table ───────────────────────────────────────────────────

let cache = { at: 0, ref: null };
export const clearRefeedingReferenceCache = () => { cache = { at: 0, ref: null }; };

/** Loads the refeeding rows (cached per Worker instance for five minutes). No built-in fallback: nothing readable means a 503 that says what to run. */
export async function loadRefeedingReference(db, { now = Date.now() } = {}) {
  if (cache.ref && now - cache.at < REF_TTL_MS) return { ok: true, ref: cache.ref };
  const res = await db.select("clinical_reference_values", { filters: { condition: `eq.${CONDITION}`, active: "eq.true" }, limit: 1000, order: "topic.asc,sort_order.asc" });
  if (!res.ok || !Array.isArray(res.body)) {
    if (cache.ref) return { ok: true, ref: cache.ref, stale: true };
    return fail("Could not read clinical_reference_values. Run sql/039 and sql/040 in Supabase if the table or the refeeding rows do not exist yet.", 503);
  }
  if (!res.body.length) return fail("clinical_reference_values has no refeeding rows. Run sql/040_add_refeeding_reference_values.sql in Supabase to seed them.", 503);
  const ref = indexReference(res.body);
  cache = { at: now, ref };
  return { ok: true, ref };
}
