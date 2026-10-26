import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  indexReference, computeCarbContent, computeMealtimeInsulinDose, carbFoodsReference, handyCarbMeasuresReference,
  insulinTypesReference, doseAdjustmentReference, carbCountingReferenceCatalog, loadCarbCountingReference, clearCarbCountingReferenceCache,
} from "../src/carbCounting.js";

const seed = JSON.parse(readFileSync(new URL("../scripts/carb_counting_reference_seed.json", import.meta.url), "utf8"));
const ref = indexReference(seed);
const d = (r) => { assert.equal(r.ok, true, r.error); return r.data; };

describe("seed", () => {
  test("keys are unique, every row has a source, SQL carries every row", () => {
    const keys = seed.map((r) => `${r.condition}/${r.topic}/${r.item_key}`);
    assert.equal(new Set(keys).size, keys.length);
    assert.ok(seed.every((r) => r.source && r.condition === "carb_counting"));
    const sql = readFileSync(new URL("../sql/042_add_carb_counting_reference_values.sql", import.meta.url), "utf8");
    assert.equal(sql.split("\n").filter((l) => l.startsWith("('carb_counting',")).length, seed.length);
  });
  test("counts match the MCP tools they replace", () => {
    const n = (t) => seed.filter((r) => r.topic === t).length;
    assert.equal(n("foods_affecting_glucose"), 13);
    assert.equal(n("foods_not_affecting_glucose"), 14);
    assert.equal(n("handy_measure"), 12);
    assert.equal(n("weighing_rule"), 3);
    assert.equal(n("background_insulin"), 7);
    assert.equal(n("quick_acting_insulin"), 4);
    assert.equal(n("stepwise_step"), 7);
    assert.equal(n("adjustment_checklist"), 6);
  });
});

describe("carbohydrate content", () => {
  test("portion weight gives carbs", () => {
    const r = d(computeCarbContent({ carb_per_100g: 60, portion_weight_g: 150 }, ref));
    assert.equal(r.carb_in_portion_g, 90);
    assert.equal(r.formula, "(carb_per_100g / 100) x portion_weight_g");
    assert.match(r.disclaimer, /diabetes team/); assert.match(r.citation, /UK diabetes network/);
  });
  test("target carbs gives the portion weight", () => {
    const r = d(computeCarbContent({ carb_per_100g: 25, target_carb_g: 50 }, ref));
    assert.equal(r.required_portion_weight_g, 200);
  });
  test("exactly one of portion_weight_g and target_carb_g", () => {
    assert.equal(computeCarbContent({ carb_per_100g: 25 }, ref).ok, false);
    assert.equal(computeCarbContent({ carb_per_100g: 25, portion_weight_g: 100, target_carb_g: 20 }, ref).ok, false);
  });
  test("zero density cannot solve for a weight, but can give zero carbs", () => {
    assert.equal(computeCarbContent({ carb_per_100g: 0, target_carb_g: 10 }, ref).ok, false);
    assert.equal(d(computeCarbContent({ carb_per_100g: 0, portion_weight_g: 100 }, ref)).carb_in_portion_g, 0);
  });
  test("bad input", () => {
    assert.equal(computeCarbContent({}, ref).ok, false);
    assert.equal(computeCarbContent({ carb_per_100g: -1, portion_weight_g: 10 }, ref).ok, false);
    assert.equal(computeCarbContent({ carb_per_100g: 150, portion_weight_g: 10 }, ref).ok, false);
    assert.equal(computeCarbContent({ carb_per_100g: "x", portion_weight_g: 10 }, ref).ok, false);
    assert.equal(computeCarbContent(null, ref).ok, false);
  });
});

describe("mealtime insulin dose", () => {
  test("carb dose only", () => {
    const r = d(computeMealtimeInsulinDose({ total_carb_g: 50, icr_units_per_10g: 1 }, ref));
    assert.equal(r.carb_dose_units, 5); assert.equal(r.correction_dose_units, 0); assert.equal(r.total_qa_dose_units, 5);
  });
  test("worked example: 50 g at 1u:10g plus BG 12 vs 6-8 at ISF 2.5 = 5 + 2 = 7 units", () => {
    const r = d(computeMealtimeInsulinDose({ total_carb_g: 50, icr_units_per_10g: 1, current_bg_mmol_l: 12, target_bg_low_mmol_l: 6, target_bg_high_mmol_l: 8, isf_mmol_l_per_unit: 2.5 }, ref));
    assert.equal(r.carb_dose_units, 5); assert.equal(r.correction_dose_units, 2); assert.equal(r.total_qa_dose_units, 7);
    assert.equal(r.target_bg_midpoint_mmol_l, 7);
    assert.match(r.note, /4\+ hours/);
  });
  test("ISF defaults to the stored value", () => {
    const r = d(computeMealtimeInsulinDose({ total_carb_g: 50, icr_units_per_10g: 1, current_bg_mmol_l: 12, target_bg_low_mmol_l: 6, target_bg_high_mmol_l: 8 }, ref));
    assert.equal(r.isf_mmol_l_per_unit, 2.5); assert.match(r.isf_source, /default/);
    const edited = indexReference(seed.map((x) => (x.topic === "dose" && x.item_key === "isf_default" ? { ...x, value: { ...x.value, value: 5 } } : x)));
    const e = d(computeMealtimeInsulinDose({ total_carb_g: 50, icr_units_per_10g: 1, current_bg_mmol_l: 12, target_bg_low_mmol_l: 6, target_bg_high_mmol_l: 8 }, edited));
    assert.equal(e.isf_mmol_l_per_unit, 5); assert.equal(e.correction_dose_units, 1);
  });
  test("a glucose below target gives no negative correction", () => {
    const r = d(computeMealtimeInsulinDose({ total_carb_g: 50, icr_units_per_10g: 1, current_bg_mmol_l: 4, target_bg_low_mmol_l: 6, target_bg_high_mmol_l: 8 }, ref));
    assert.equal(r.correction_dose_units, 0); assert.equal(r.total_qa_dose_units, 5); assert.match(r.note, /floored at 0/);
  });
  test("rounds to the stored step (half a unit)", () => {
    assert.equal(d(computeMealtimeInsulinDose({ total_carb_g: 37, icr_units_per_10g: 1 }, ref)).carb_dose_units, 3.5);
    assert.equal(d(computeMealtimeInsulinDose({ total_carb_g: 33, icr_units_per_10g: 1 }, ref)).carb_dose_units, 3.5);
    const whole = indexReference(seed.map((x) => (x.item_key === "rounding_step" ? { ...x, value: { units: 1 } } : x)));
    assert.equal(d(computeMealtimeInsulinDose({ total_carb_g: 37, icr_units_per_10g: 1 }, whole)).carb_dose_units, 4);
  });
  test("a correction needs all three glucose values and a valid range", () => {
    assert.equal(computeMealtimeInsulinDose({ total_carb_g: 50, icr_units_per_10g: 1, current_bg_mmol_l: 12 }, ref).ok, false);
    assert.equal(computeMealtimeInsulinDose({ total_carb_g: 50, icr_units_per_10g: 1, current_bg_mmol_l: 12, target_bg_low_mmol_l: 8, target_bg_high_mmol_l: 6 }, ref).ok, false);
  });
  test("bad input", () => {
    assert.equal(computeMealtimeInsulinDose({}, ref).ok, false);
    assert.equal(computeMealtimeInsulinDose({ total_carb_g: -5, icr_units_per_10g: 1 }, ref).ok, false);
    assert.equal(computeMealtimeInsulinDose({ total_carb_g: 50, icr_units_per_10g: 0 }, ref).ok, false);
    assert.equal(computeMealtimeInsulinDose({ total_carb_g: 5000, icr_units_per_10g: 1 }, ref).ok, false);
  });
});

describe("reference lookups", () => {
  test("foods: both lists with tips, or one list", () => {
    const all = d(carbFoodsReference({}, ref));
    assert.equal(all.affects_blood_glucose.length, 13); assert.equal(all.does_not_affect_blood_glucose.length, 14); assert.equal(all.tips.length, 2);
    assert.deepEqual(Object.keys(d(carbFoodsReference({ list: "affects_blood_glucose" }, ref))).filter((k) => k.endsWith("glucose")), ["affects_blood_glucose"]);
    assert.equal(carbFoodsReference({ list: "x" }, ref).ok, false);
  });
  test("handy measures and weighing rules keep the original values", () => {
    const r = d(handyCarbMeasuresReference({}, ref));
    assert.equal(r.handy_measures.length, 12);
    assert.deepEqual(r.handy_measures.at(-1), { measure: "1 thick slice bread", carb_g: 20 });
    assert.equal(r.weighing_rules_of_thumb.map((w) => w.divide_cooked_weight_by).join(","), "2,3,5");
  });
  test("insulin types", () => {
    const all = d(insulinTypesReference({}, ref));
    assert.equal(all.background_insulins.length, 7); assert.equal(all.quick_acting_insulins.length, 4);
    assert.equal(all.quick_acting_insulins.find((q) => q.name === "Fiasp").onset_minutes, "5-10");
    assert.match(all.timing_note, /15 minutes/);
    assert.deepEqual(Object.keys(d(insulinTypesReference({ category: "background" }, ref))).filter((k) => k.endsWith("insulins")), ["background_insulins"]);
    assert.equal(insulinTypesReference({ category: "x" }, ref).ok, false);
  });
  test("dose adjustment sections", () => {
    const all = d(doseAdjustmentReference({}, ref));
    assert.equal(all.stepwise_approach.length, 7); assert.equal(all.dose_adjustment_checklist.length, 6);
    assert.equal(d(doseAdjustmentReference({ section: "stepwise_approach" }, ref)).dose_adjustment_checklist, undefined);
    assert.equal(doseAdjustmentReference({ section: "x" }, ref).ok, false);
  });
  test("a missing stored row is a 503 that names the SQL file", () => {
    const stripped = indexReference(seed.filter((r) => r.topic !== "foods_affecting_glucose"));
    const r = carbFoodsReference({}, stripped);
    assert.equal(r.ok, false); assert.equal(r.status, 503); assert.match(r.error, /042_add_carb_counting_reference_values/);
    const noDefault = indexReference(seed.filter((r2) => r2.item_key !== "isf_default"));
    assert.equal(computeMealtimeInsulinDose({ total_carb_g: 50, icr_units_per_10g: 1, current_bg_mmol_l: 12, target_bg_low_mmol_l: 6, target_bg_high_mmol_l: 8 }, noDefault).status, 503);
  });
  test("catalog lists sections, or one section's rows", () => {
    const c = d(carbCountingReferenceCatalog(ref));
    assert.ok(c.sections.includes("handy_measure") && c.sections.includes("dose")); assert.equal(c.counts.handy_measure, 12);
    assert.equal(d(carbCountingReferenceCatalog(ref, "quick_acting_insulin")).rows.length, 4);
    assert.equal(carbCountingReferenceCatalog(ref, "nope").ok, false);
  });
});

describe("loading", () => {
  beforeEach(() => clearCarbCountingReferenceCache());
  const dbWith = (res, calls) => ({ select: async (table, opts) => { calls.push({ table, opts }); return res; } });
  test("reads condition carb_counting, caches for five minutes, serves stale on failure", async () => {
    const calls = [];
    const ok = await loadCarbCountingReference(dbWith({ ok: true, body: seed }, calls), { now: 1000 });
    assert.equal(ok.ok, true); assert.equal(calls[0].table, "clinical_reference_values"); assert.equal(calls[0].opts.filters.condition, "eq.carb_counting");
    await loadCarbCountingReference(dbWith({ ok: true, body: [] }, calls), { now: 1000 + 60_000 });
    assert.equal(calls.length, 1);
    const stale = await loadCarbCountingReference(dbWith({ ok: false, body: null }, calls), { now: 1000 + 6 * 60_000 });
    assert.equal(stale.ok, true); assert.equal(stale.stale, true);
  });
  test("empty or unreadable with no cache is a 503", async () => {
    const e = await loadCarbCountingReference(dbWith({ ok: true, body: [] }, []));
    assert.equal(e.ok, false); assert.equal(e.status, 503); assert.match(e.error, /042_add_carb_counting_reference_values/);
    clearCarbCountingReferenceCache();
    const u = await loadCarbCountingReference(dbWith({ ok: false, body: null }, []));
    assert.equal(u.status, 503);
  });
});
