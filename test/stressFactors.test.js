import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  indexReference, computeHarrisBenedict, computeFever, stressFactorConditions, adjustmentReference,
  stressReferenceCatalog, loadStressFactorReference, clearStressFactorReferenceCache,
} from "../src/stressFactors.js";

const seed = JSON.parse(readFileSync(new URL("../scripts/stress_factor_reference_seed.json", import.meta.url), "utf8"));
const ref = indexReference(seed);
const d = (r) => { assert.equal(r.ok, true, r.error); return r.data; };

describe("seed", () => {
  test("keys are unique, every row has a source, SQL carries every row", () => {
    const keys = seed.map((r) => `${r.condition}/${r.topic}/${r.item_key}`);
    assert.equal(new Set(keys).size, keys.length);
    assert.ok(seed.every((r) => r.source && r.condition === "stress_factors"));
    const sql = readFileSync(new URL("../sql/041_add_stress_factor_reference_values.sql", import.meta.url), "utf8");
    assert.equal(sql.split("\n").filter((l) => l.startsWith("('stress_factors',")).length, seed.length);
  });
  test("26 stress factor conditions", () => {
    assert.equal(seed.filter((r) => r.topic === "stress_factor").length, 26);
  });
});

describe("Harris-Benedict", () => {
  test("male and female BEE", () => {
    const m = d(computeHarrisBenedict({ sex: "male", weight_kg: 70, height_cm: 175, age_years: 40 }, ref));
    assert.equal(m.bee_kcal_per_day, Math.round(66.5 + 13.8 * 70 + 5 * 175 - 6.8 * 40));
    assert.equal(m.formula, "66.5 + 13.8(Wt kg) + 5.0(Ht cm) - 6.8(Age)");
    assert.equal(m.adjustments_applied, "none");
    assert.equal(m.adjusted_kcal_per_day, m.bee_kcal_per_day);
    const f = d(computeHarrisBenedict({ sex: "female", weight_kg: 60, height_cm: 160, age_years: 30 }, ref));
    assert.equal(f.bee_kcal_per_day, Math.round(655.1 + 9.6 * 60 + 1.9 * 160 - 4.7 * 30));
  });
  test("stress, adjustment and temperature apply in order", () => {
    const r = d(computeHarrisBenedict({ sex: "male", weight_kg: 70, height_cm: 175, age_years: 40, stress_factor: 1.3, adjustment_factor: 0.95, body_temp_c: 38 }, ref));
    const bee = 66.5 + 13.8 * 70 + 5 * 175 - 6.8 * 40;
    assert.equal(r.adjusted_kcal_per_day, Math.round(bee * 1.3 * 0.95 * 1.13));
    assert.equal(r.adjustments_applied.length, 3);
    assert.match(r.adjustments_applied[2], /^\+13%/);
  });
  test("temperature below 37 subtracts", () => {
    const r = d(computeHarrisBenedict({ sex: "female", weight_kg: 60, height_cm: 160, age_years: 30, body_temp_c: 36 }, ref));
    assert.match(r.adjustments_applied[0], /^-13%/);
  });
  test("disclaimer and citation come from the stored rows", () => {
    const r = d(computeHarrisBenedict({ sex: "male", weight_kg: 70, height_cm: 175, age_years: 40 }, ref));
    assert.match(r.citation, /Barak et al, 2002/); assert.match(r.disclaimer, /highest one/);
  });
  test("bad input", () => {
    assert.equal(computeHarrisBenedict({}, ref).ok, false);
    assert.equal(computeHarrisBenedict({ sex: "x", weight_kg: 70, height_cm: 175, age_years: 40 }, ref).ok, false);
    assert.equal(computeHarrisBenedict({ sex: "male", weight_kg: -1, height_cm: 175, age_years: 40 }, ref).ok, false);
    assert.equal(computeHarrisBenedict({ sex: "male", weight_kg: 70, height_cm: 175, age_years: 40, stress_factor: 0 }, ref).ok, false);
    assert.equal(computeHarrisBenedict({ sex: "male", weight_kg: 1, height_cm: 1, age_years: 150 }, ref).ok, false);
  });
  test("changing a stored coefficient changes the answer", () => {
    const edited = seed.map((r) => (r.topic === "harris_benedict" && r.item_key === "male" ? { ...r, value: { ...r.value, intercept: 100 } } : r));
    const r = d(computeHarrisBenedict({ sex: "male", weight_kg: 70, height_cm: 175, age_years: 40 }, indexReference(edited)));
    assert.equal(r.bee_kcal_per_day, Math.round(100 + 13.8 * 70 + 5 * 175 - 6.8 * 40));
  });
});

describe("fever", () => {
  test("Celsius and Fahrenheit", () => {
    const c = d(computeFever({ ree_kcal_per_day: 1500, body_temp_c: 39 }, ref));
    assert.equal(c.percent_increase, 26); assert.equal(c.adjusted_ree_kcal_per_day, 1890);
    const f = d(computeFever({ ree_kcal_per_day: 1500, body_temp_f: 102.6 }, ref));
    assert.equal(f.percent_increase, 28); assert.equal(f.adjusted_ree_kcal_per_day, 1920);
    assert.match(c.basis, /°C above 37°C x 13%/);
  });
  test("normal or low temperature gives 0%", () => {
    const r = d(computeFever({ ree_kcal_per_day: 1500, body_temp_c: 36.5 }, ref));
    assert.equal(r.percent_increase, 0); assert.equal(r.adjusted_ree_kcal_per_day, 1500);
  });
  test("needs a temperature and a positive REE", () => {
    assert.equal(computeFever({ ree_kcal_per_day: 1500 }, ref).ok, false);
    assert.equal(computeFever({ ree_kcal_per_day: 0, body_temp_c: 38 }, ref).ok, false);
  });
});

describe("tables", () => {
  test("conditions: full table and one key", () => {
    const all = d(stressFactorConditions({}, ref));
    assert.equal(all.conditions.length, 26); assert.equal(all.conditions[0].key, "starvation_refeeding");
    const one = d(stressFactorConditions({ condition_key: "wound_healing" }, ref));
    assert.equal(one.factor_low, 1.5); assert.equal(one.key, "wound_healing");
    const sci = d(stressFactorConditions({ condition_key: "acute_spinal_cord_injury" }, ref));
    assert.equal(sci.factor_low, 0.5); assert.equal(sci.factor_high, 0.85); assert.match(sci.note, /tetraplegia 0.5/);
    assert.equal(stressFactorConditions({ condition_key: "nope" }, ref).ok, false);
  });
  test("adjustments", () => {
    const a = d(adjustmentReference({}, ref));
    assert.equal(a.ventilation.factor, 0.95); assert.equal(a.activity_very_restless.factor_high, 1.45);
    assert.equal(a.body_temperature.per_degree_c_above_37, "+13%"); assert.match(a.instruction, /multiply/);
  });
  test("reference catalog", () => {
    const c = d(stressReferenceCatalog(ref));
    assert.ok(c.sections.includes("stress_factor")); assert.equal(c.counts.stress_factor, 26);
    assert.equal(d(stressReferenceCatalog(ref, "fever")).rows.length, 2);
    assert.equal(stressReferenceCatalog(ref, "nope").ok, false);
  });
  test("a missing row is a 503 that names the SQL file", () => {
    const thin = indexReference(seed.filter((r) => r.topic !== "harris_benedict"));
    const r = computeHarrisBenedict({ sex: "male", weight_kg: 70, height_cm: 175, age_years: 40 }, thin);
    assert.equal(r.ok, false); assert.equal(r.status, 503); assert.match(r.error, /041/);
  });
});

describe("loading", () => {
  const db = (res) => ({ select: async () => res });
  test("reads rows, caches, falls back to the cache, 503 when empty or unreadable", async () => {
    clearStressFactorReferenceCache();
    assert.equal((await loadStressFactorReference(db({ ok: false })) ).status, 503);
    assert.equal((await loadStressFactorReference(db({ ok: true, body: [] }))).status, 503);
    const ok = await loadStressFactorReference(db({ ok: true, body: seed }), { now: 1000 });
    assert.equal(ok.ok, true);
    const stale = await loadStressFactorReference(db({ ok: false }), { now: 1000 + 6 * 60 * 1000 });
    assert.equal(stale.ok, true); assert.equal(stale.stale, true);
    clearStressFactorReferenceCache();
  });
});
