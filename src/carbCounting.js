// Carbohydrate counting and mealtime insulin dose calculators (POST /carb-counting/*, GET /carb-counting/foods|handy-measures|insulin-types|dose-adjustment|reference),
// moved from the MCP server's carbCountingDoseAdjustmentTools (six tools).
//
// Same design as burns, refeeding and stress factors: the logic lives here, every list, measure, default, insulin profile and text comes from
// clinical_reference_values (condition = 'carb_counting', seeded by sql/042). The Worker loads the rows in index.js and passes them in as `ref`.
//
// Source: a UK diabetes network patient-education carbohydrate-counting and dose-adjustment guide (insulin-to-carbohydrate ratio dosing, correction/
// insulin-sensitivity factor dosing, background and quick-acting insulin profiles, stepwise dose adjustment). Units are mmol/L and units per 10 g.
// This is separate from /diabetes (Krause ch. 30 and ADA 2026, mg/dL and grams per unit); the two do not share data or formulas.
//
// Change from the MCP tool: a blood glucose below the target midpoint used to give a negative correction that reduced the total dose
// (while the note said not to correct below 0). The correction is now floored at 0, so the total is never below the carbohydrate dose.

import { indexReference } from "./burnNutrition.js";

const CONDITION = "carb_counting";
const REF_TTL_MS = 5 * 60 * 1000;

const round = (x, d = 0) => { const f = 10 ** d; return Math.round((x + Number.EPSILON) * f) / f; };
const present = (v) => v !== undefined && v !== null && v !== "";
const fail = (error, status = 400) => ({ ok: false, error, status });
const isObj = (x) => x && typeof x === "object" && !Array.isArray(x);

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
  if (!isObj(inp) || !present(inp[key])) return { value: undefined };
  const v = String(inp[key]);
  if (!allowed.includes(v)) return { error: `'${key}' must be one of: ${allowed.join(", ")}` };
  return { value: v };
}

// ── reference rows ───────────────────────────────────────────────────────────

export { indexReference };

const topicRows = (ref, topic) => ref.byTopic.get(topic) ?? [];

function need(ref, topic, key) {
  const row = topicRows(ref, topic).find((r) => r.item_key === key);
  if (!row) throw new RefError(`Reference value carb_counting/${topic}/${key} is missing from clinical_reference_values. Run sql/042_add_carb_counting_reference_values.sql in Supabase (or restore the row).`);
  return row.value;
}
function needTopic(ref, topic) {
  const rows = topicRows(ref, topic);
  if (!rows.length) throw new RefError(`carb_counting/${topic} has no rows in clinical_reference_values. Run sql/042_add_carb_counting_reference_values.sql in Supabase (or restore the rows).`);
  return rows;
}

const guard = (fn) => (inp, ref) => {
  try { return fn(inp, ref); } catch (e) { if (e instanceof RefError) return fail(e.message, 503); throw e; }
};
const finish = (ref, data) => ({
  ok: true,
  data: { ...data, disclaimer: need(ref, "meta", "disclaimer").text, citation: need(ref, "citation", "carb_counting").text },
});
const texts = (ref, topic) => needTopic(ref, topic).map((r) => r.value.text);

// ── carbohydrate content of a portion (or the portion weight for a carb target) ─────────────

export const computeCarbContent = guard((inp, ref) => {
  const n = readAll(inp, {
    carb_per_100g: { required: true, min: 0, max: 100 },
    portion_weight_g: { min: 0, minExclusive: true, max: 5000 },
    target_carb_g: { min: 0, minExclusive: true, max: 1000 },
  });
  if (n.error) return fail(n.error);
  const { carb_per_100g, portion_weight_g, target_carb_g } = n.values;
  if (portion_weight_g === undefined && target_carb_g === undefined) return fail("Provide either portion_weight_g or target_carb_g.");
  if (portion_weight_g !== undefined && target_carb_g !== undefined) return fail("Provide only one of portion_weight_g or target_carb_g, not both.");

  if (portion_weight_g !== undefined) {
    return finish(ref, {
      carb_per_100g, portion_weight_g,
      carb_in_portion_g: round((carb_per_100g / 100) * portion_weight_g, 1),
      formula: need(ref, "dose", "formula_carb_content").text,
    });
  }
  if (carb_per_100g === 0) return fail("carb_per_100g is 0 — cannot solve for a portion weight with zero carbohydrate density.");
  return finish(ref, {
    carb_per_100g, target_carb_g,
    required_portion_weight_g: round((target_carb_g / carb_per_100g) * 100, 1),
    formula: need(ref, "dose", "formula_portion_weight").text,
  });
});

// ── mealtime quick-acting insulin dose: carbohydrate dose plus optional correction ──────────

export const computeMealtimeInsulinDose = guard((inp, ref) => {
  const n = readAll(inp, {
    total_carb_g: { required: true, min: 0, max: 1000 },
    icr_units_per_10g: { required: true, min: 0, minExclusive: true, max: 10 },
    current_bg_mmol_l: { min: 0, minExclusive: true, max: 60 },
    target_bg_low_mmol_l: { min: 0, minExclusive: true, max: 60 },
    target_bg_high_mmol_l: { min: 0, minExclusive: true, max: 60 },
    isf_mmol_l_per_unit: { min: 0, minExclusive: true, max: 20 },
  });
  if (n.error) return fail(n.error);
  const { total_carb_g, icr_units_per_10g, current_bg_mmol_l, target_bg_low_mmol_l, target_bg_high_mmol_l, isf_mmol_l_per_unit } = n.values;

  const step = need(ref, "dose", "rounding_step").units;
  const toStep = (x) => round(Math.round(x / step) * step, 2);
  const carbDose = (total_carb_g / 10) * icr_units_per_10g;
  const formulaCarb = need(ref, "dose", "formula_carb_dose").text;

  const wantsCorrection = current_bg_mmol_l !== undefined || target_bg_low_mmol_l !== undefined || target_bg_high_mmol_l !== undefined;
  if (!wantsCorrection) {
    return finish(ref, {
      total_carb_g, icr_units_per_10g,
      carb_dose_units: toStep(carbDose), correction_dose_units: 0, total_qa_dose_units: toStep(carbDose),
      formula_carb_dose: formulaCarb,
    });
  }
  if (current_bg_mmol_l === undefined || target_bg_low_mmol_l === undefined || target_bg_high_mmol_l === undefined) {
    return fail("To include a correction dose, provide all three of current_bg_mmol_l, target_bg_low_mmol_l, and target_bg_high_mmol_l.");
  }
  if (target_bg_low_mmol_l >= target_bg_high_mmol_l) return fail("target_bg_low_mmol_l must be less than target_bg_high_mmol_l.");

  const isf = isf_mmol_l_per_unit ?? need(ref, "dose", "isf_default").value;
  const targetMidpoint = (target_bg_low_mmol_l + target_bg_high_mmol_l) / 2;
  const rawCorrection = (current_bg_mmol_l - targetMidpoint) / isf;
  const correctionDose = Math.max(0, rawCorrection);
  const totalDose = carbDose + correctionDose;

  return finish(ref, {
    total_carb_g, icr_units_per_10g,
    carb_dose_units: toStep(carbDose),
    current_bg_mmol_l,
    target_bg_range_mmol_l: [target_bg_low_mmol_l, target_bg_high_mmol_l],
    target_bg_midpoint_mmol_l: targetMidpoint,
    isf_mmol_l_per_unit: isf,
    isf_source: isf_mmol_l_per_unit === undefined ? "default from stored reference values" : "supplied",
    correction_dose_units: toStep(correctionDose),
    total_qa_dose_units: toStep(totalDose),
    formula_carb_dose: formulaCarb,
    formula_correction_dose: need(ref, "dose", "formula_correction_dose").text,
    note: rawCorrection < 0 ? need(ref, "dose", "note_correction_floored").text : need(ref, "dose", "note_correction_timing").text,
  });
});

// ── GET reference lookups ────────────────────────────────────────────────────

export const carbFoodsReference = guard((inp, ref) => {
  const e = readEnum(inp, "list", ["affects_blood_glucose", "does_not_affect_blood_glucose"]);
  if (e.error) return fail(e.error);
  const affects = () => texts(ref, "foods_affecting_glucose");
  const doesNot = () => texts(ref, "foods_not_affecting_glucose");
  if (e.value === "affects_blood_glucose") return finish(ref, { affects_blood_glucose: affects() });
  if (e.value === "does_not_affect_blood_glucose") return finish(ref, { does_not_affect_blood_glucose: doesNot() });
  return finish(ref, { affects_blood_glucose: affects(), does_not_affect_blood_glucose: doesNot(), tips: texts(ref, "food_tip") });
});

export const handyCarbMeasuresReference = guard((_inp, ref) => finish(ref, {
  handy_measures: needTopic(ref, "handy_measure").map((r) => ({ measure: r.value.measure, carb_g: r.value.carb_g })),
  weighing_rules_of_thumb: needTopic(ref, "weighing_rule").map((r) => ({ ...r.value })),
}));

export const insulinTypesReference = guard((inp, ref) => {
  const e = readEnum(inp, "category", ["background", "quick_acting"]);
  if (e.error) return fail(e.error);
  const background = () => needTopic(ref, "background_insulin").map((r) => r.value.name);
  const quick = () => needTopic(ref, "quick_acting_insulin").map((r) => ({ ...r.value }));
  const timing = need(ref, "insulin_timing", "quick_acting").text;
  if (e.value === "background") return finish(ref, { background_insulins: background() });
  if (e.value === "quick_acting") return finish(ref, { quick_acting_insulins: quick(), timing_note: timing });
  return finish(ref, { background_insulins: background(), quick_acting_insulins: quick(), timing_note: timing });
});

export const doseAdjustmentReference = guard((inp, ref) => {
  const e = readEnum(inp, "section", ["stepwise_approach", "dose_adjustment_checklist"]);
  if (e.error) return fail(e.error);
  const steps = () => texts(ref, "stepwise_step");
  const checklist = () => texts(ref, "adjustment_checklist");
  if (e.value === "stepwise_approach") return finish(ref, { stepwise_approach: steps() });
  if (e.value === "dose_adjustment_checklist") return finish(ref, { dose_adjustment_checklist: checklist() });
  return finish(ref, { stepwise_approach: steps(), dose_adjustment_checklist: checklist() });
});

// ── GET /carb-counting/reference ─────────────────────────────────────────────

const publicRow = (r) => ({ item_key: r.item_key, band_min: r.band_min, band_max: r.band_max, min_inclusive: r.min_inclusive, max_inclusive: r.max_inclusive, value: r.value, unit: r.unit ?? null, source: r.source, notes: r.notes ?? null });

export function carbCountingReferenceCatalog(ref, section) {
  const topics = [...ref.byTopic.keys()].sort();
  if (section !== undefined && section !== null && section !== "") {
    if (!ref.byTopic.has(section)) return fail(`Unknown section '${String(section).slice(0, 60)}'. Sections: ${topics.join(", ")}`);
    return { ok: true, data: { section, rows: ref.byTopic.get(section).map(publicRow) } };
  }
  return { ok: true, data: { condition: CONDITION, sections: topics, note: "GET /carb-counting/reference?section=<name> returns the rows of one section. Rows live in clinical_reference_values and can be edited in Supabase.", counts: Object.fromEntries(topics.map((t) => [t, ref.byTopic.get(t).length])) } };
}

// ── loading from the table ───────────────────────────────────────────────────

let cache = { at: 0, ref: null };
export const clearCarbCountingReferenceCache = () => { cache = { at: 0, ref: null }; };

/** Loads the carb counting rows (cached per Worker instance for five minutes). No built-in fallback: nothing readable means a 503 that says what to run. */
export async function loadCarbCountingReference(db, { now = Date.now() } = {}) {
  if (cache.ref && now - cache.at < REF_TTL_MS) return { ok: true, ref: cache.ref };
  const res = await db.select("clinical_reference_values", { filters: { condition: `eq.${CONDITION}`, active: "eq.true" }, limit: 1000, order: "topic.asc,sort_order.asc" });
  if (!res.ok || !Array.isArray(res.body)) {
    if (cache.ref) return { ok: true, ref: cache.ref, stale: true };
    return fail("Could not read clinical_reference_values. Run sql/039 and sql/042 in Supabase if the table or the carb counting rows do not exist yet.", 503);
  }
  if (!res.body.length) return fail("clinical_reference_values has no carb_counting rows. Run sql/042_add_carb_counting_reference_values.sql in Supabase to seed them.", 503);
  const ref = indexReference(res.body);
  cache = { at: now, ref };
  return { ok: true, ref };
}
