// Energy and stress factor calculators (POST /stress-factors/*, GET /stress-factors/conditions|adjustments|reference),
// moved from the MCP server's harrisBenedictStressFactorTools and fever_stress_ree_adjustment.
//
// Same design as burns and refeeding: the logic lives here, every coefficient, factor, percentage and text comes from
// clinical_reference_values (condition = 'stress_factors', seeded by sql/041). The Worker loads the rows in index.js and passes them in as `ref`.
//
// Sources: Harris-Benedict equation; Barak et al (2002) clinical stress factors and the 24-hour adjustment factors as compiled in a
// hospital dietetics "Predictive energy equations" reference sheet (section 1.2); fever per the Hardy and DuBois relationship as cited in
// Nelms/Ireton-Jones, Nutrition Therapy and Pathophysiology, Ch. 2.

import { indexReference } from "./burnNutrition.js";

const CONDITION = "stress_factors";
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

// ── reference rows ───────────────────────────────────────────────────────────

export { indexReference };

const topicRows = (ref, topic) => ref.byTopic.get(topic) ?? [];

function need(ref, topic, key) {
  const row = topicRows(ref, topic).find((r) => r.item_key === key);
  if (!row) throw new RefError(`Reference value stress_factors/${topic}/${key} is missing from clinical_reference_values. Run sql/041_add_stress_factor_reference_values.sql in Supabase (or restore the row).`);
  return row.value;
}

const guard = (fn) => (inp, ref) => {
  try { return fn(inp, ref); } catch (e) { if (e instanceof RefError) return fail(e.message, 503); throw e; }
};
const finish = (ref, data, citationKey, disclaimerKey = "disclaimer") => ({
  ok: true,
  data: { ...data, disclaimer: need(ref, "meta", disclaimerKey).text, citation: need(ref, "citation", citationKey).text },
});

// ── Harris-Benedict BEE with optional stress, adjustment and temperature factors ──

export const computeHarrisBenedict = guard((inp, ref) => {
  const n = readAll(inp, {
    weight_kg: { required: true, min: 0, minExclusive: true },
    height_cm: { required: true, min: 0, minExclusive: true },
    age_years: { required: true, min: 0, minExclusive: true },
    stress_factor: { min: 0, minExclusive: true },
    adjustment_factor: { min: 0, minExclusive: true },
    body_temp_c: {},
  });
  if (n.error) return fail(n.error);
  const sex = present(inp.sex) ? String(inp.sex).toLowerCase() : "";
  if (sex !== "male" && sex !== "female") return fail("'sex' must be one of: male, female");
  const { weight_kg, height_cm, age_years, stress_factor, adjustment_factor, body_temp_c } = n.values;

  const k = need(ref, "harris_benedict", sex);
  const bee = k.intercept + k.weight * weight_kg + k.height * height_cm - k.age * age_years;
  if (bee <= 0) return fail("Computed BEE is non-positive. Check the input values (weight, height, age).");

  let running = bee;
  const applied = [];
  if (stress_factor !== undefined) { running *= stress_factor; applied.push(`x ${stress_factor} (stress factor)`); }
  if (adjustment_factor !== undefined) { running *= adjustment_factor; applied.push(`x ${adjustment_factor} (24h adjustment factor)`); }
  if (body_temp_c !== undefined) {
    const t = need(ref, "adjustment", "body_temperature");
    const pctChange = (body_temp_c - t.reference_c) * t.percent_per_degree_c;
    running *= 1 + pctChange / 100;
    applied.push(`${pctChange >= 0 ? "+" : ""}${round(pctChange, 1)}% (body temp ${body_temp_c}°C vs ${t.reference_c}°C, ${t.percent_per_degree_c}%/°C)`);
  }

  return finish(ref, {
    sex, weight_kg, height_cm, age_years,
    bee_kcal_per_day: round(bee),
    formula: k.formula,
    adjustments_applied: applied.length ? applied : "none",
    adjusted_kcal_per_day: round(running),
    note: "If a clinical condition applies, look up its factor with GET /stress-factors/conditions and pass it as stress_factor; for 24h adjustments (ventilation, sedation, activity level) use GET /stress-factors/adjustments. " + need(ref, "rules", "stress_factor_usage").text,
  }, "harris_benedict");
});

// ── Fever adjustment of a baseline REE (Hardy and DuBois) ────────────────────

export const computeFever = guard((inp, ref) => {
  const n = readAll(inp, { ree_kcal_per_day: { required: true, min: 0, minExclusive: true }, body_temp_f: {}, body_temp_c: {} });
  if (n.error) return fail(n.error);
  const { ree_kcal_per_day, body_temp_f, body_temp_c } = n.values;
  if (body_temp_f === undefined && body_temp_c === undefined) return fail("Provide body_temp_f or body_temp_c.");

  let percentIncrease, basis;
  if (body_temp_f !== undefined) {
    const f = need(ref, "fever", "per_degree_f");
    const above = Math.max(0, body_temp_f - f.reference);
    percentIncrease = above * f.percent;
    basis = `${above.toFixed(1)}°F above ${f.reference}°F x ${f.percent}%/°F`;
  } else {
    const c = need(ref, "fever", "per_degree_c");
    const above = Math.max(0, body_temp_c - c.reference);
    percentIncrease = above * c.percent;
    basis = `${above.toFixed(1)}°C above ${c.reference}°C x ${c.percent}%/°C`;
  }
  return finish(ref, {
    ree_kcal_per_day,
    percent_increase: round(percentIncrease, 1),
    basis,
    adjusted_ree_kcal_per_day: round(ree_kcal_per_day * (1 + percentIncrease / 100)),
  }, "fever", "disclaimer_fever");
});

// ── GET /stress-factors/conditions ───────────────────────────────────────────

const stressRow = (r) => ({ key: r.item_key, ...r.value });

export const stressFactorConditions = guard((inp, ref) => {
  const rows = topicRows(ref, "stress_factor");
  if (!rows.length) throw new RefError("stress_factors/stress_factor has no rows in clinical_reference_values.");
  const key = present(inp?.condition_key) ? String(inp.condition_key) : "";
  const meta = { usage_note: need(ref, "rules", "stress_factor_usage").text };
  if (key) {
    const row = rows.find((r) => r.item_key === key);
    if (!row) return fail(`Unknown condition_key '${key.slice(0, 60)}'. Omit condition_key to see the full table of valid keys.`);
    return finish(ref, { ...stressRow(row), ...meta }, "barak");
  }
  return finish(ref, { conditions: rows.map(stressRow), ...meta }, "barak");
});

// ── GET /stress-factors/adjustments ──────────────────────────────────────────

export const adjustmentReference = guard((_inp, ref) => {
  const rows = topicRows(ref, "adjustment");
  if (!rows.length) throw new RefError("stress_factors/adjustment has no rows in clinical_reference_values.");
  const out = {};
  for (const r of rows) out[r.item_key] = r.item_key === "instruction" ? r.value.text : r.value;
  return finish(ref, out, "adjustments");
});

// ── GET /stress-factors/reference ────────────────────────────────────────────

const publicRow = (r) => ({ item_key: r.item_key, band_min: r.band_min, band_max: r.band_max, min_inclusive: r.min_inclusive, max_inclusive: r.max_inclusive, value: r.value, unit: r.unit ?? null, source: r.source, notes: r.notes ?? null });

export function stressReferenceCatalog(ref, section) {
  const topics = [...ref.byTopic.keys()].sort();
  if (section !== undefined && section !== null && section !== "") {
    if (!ref.byTopic.has(section)) return fail(`Unknown section '${section}'. Sections: ${topics.join(", ")}`);
    return { ok: true, data: { section, rows: ref.byTopic.get(section).map(publicRow) } };
  }
  return { ok: true, data: { condition: CONDITION, sections: topics, note: "GET /stress-factors/reference?section=<name> returns the rows of one section. Rows live in clinical_reference_values and can be edited in Supabase.", counts: Object.fromEntries(topics.map((t) => [t, ref.byTopic.get(t).length])) } };
}

// ── loading from the table ───────────────────────────────────────────────────

let cache = { at: 0, ref: null };
export const clearStressFactorReferenceCache = () => { cache = { at: 0, ref: null }; };

/** Loads the stress factor rows (cached per Worker instance for five minutes). No built-in fallback: nothing readable means a 503 that says what to run. */
export async function loadStressFactorReference(db, { now = Date.now() } = {}) {
  if (cache.ref && now - cache.at < REF_TTL_MS) return { ok: true, ref: cache.ref };
  const res = await db.select("clinical_reference_values", { filters: { condition: `eq.${CONDITION}`, active: "eq.true" }, limit: 1000, order: "topic.asc,sort_order.asc" });
  if (!res.ok || !Array.isArray(res.body)) {
    if (cache.ref) return { ok: true, ref: cache.ref, stale: true };
    return fail("Could not read clinical_reference_values. Run sql/039 and sql/041 in Supabase if the table or the stress factor rows do not exist yet.", 503);
  }
  if (!res.body.length) return fail("clinical_reference_values has no stress_factors rows. Run sql/041_add_stress_factor_reference_values.sql in Supabase to seed them.", 503);
  const ref = indexReference(res.body);
  cache = { at: now, ref };
  return { ok: true, ref };
}
