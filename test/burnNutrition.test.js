import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  indexReference, computeParkland, computeBurnEnergy, computeBurnProtein, computeBurnNitrogenBalance, computeBurnMicronutrients,
  computeBurnGlycemicTargets, computeMaintenanceFluid, computeIndirectCalorimetry, computePediatricEquations, computeBurnPharmacology,
  burnReferenceCatalog, loadBurnReference, clearBurnReferenceCache,
} from "../src/burnNutrition.js";

const seed = JSON.parse(readFileSync(new URL("../scripts/burn_reference_seed.json", import.meta.url), "utf8"));
const ref = indexReference(seed);
const d = (r) => { assert.equal(r.ok, true, r.error); return r.data; };

describe("seed", () => {
  test("keys are unique and every row has a source", () => {
    const keys = seed.map((r) => `${r.condition}/${r.topic}/${r.item_key}`);
    assert.equal(new Set(keys).size, keys.length);
    assert.ok(seed.every((r) => r.source && r.condition === "burns"));
  });
  test("the SQL migration carries every seed row", () => {
    const sql = readFileSync(new URL("../sql/039_add_clinical_reference_values.sql", import.meta.url), "utf8");
    assert.equal(sql.split("\n").filter((l) => l.startsWith("('burns',")).length, seed.length);
  });
});

describe("Parkland", () => {
  test("70 kg, 40% TBSA", () => {
    const x = d(computeParkland({ weight_kg: 70, tbsa_burned_percent: 40 }, ref));
    assert.equal(x.total_24h_ml, 11200); assert.equal(x.first_8h_ml, 5600); assert.equal(x.first_8h_rate_ml_per_hr, 700);
    assert.equal(x.next_16h_ml, 5600); assert.equal(x.next_16h_rate_ml_per_hr, 350); assert.deepEqual(x.notes, []);
    assert.match(x.citation, /Baxter/); assert.match(x.disclaimer, /Abillama/);
  });
  test("remaining volume in the current window", () => {
    assert.deepEqual(d(computeParkland({ weight_kg: 70, tbsa_burned_percent: 40, hours_since_burn: 4 }, ref)).remaining, { remaining_ml_in_first_8h_window: 2800, hours_remaining_in_first_8h_window: 4 });
    assert.deepEqual(d(computeParkland({ weight_kg: 70, tbsa_burned_percent: 40, hours_since_burn: 12 }, ref)).remaining, { remaining_ml_in_next_16h_window: 4200, hours_remaining_in_24h_period: 12 });
    assert.match(d(computeParkland({ weight_kg: 70, tbsa_burned_percent: 40, hours_since_burn: 30 }, ref)).notes[0], /elapsed/);
  });
  test("10% TBSA or less adds the note; bad input is a 400", () => {
    assert.match(d(computeParkland({ weight_kg: 70, tbsa_burned_percent: 10 }, ref)).notes[0], /indicated for burns >10%/);
    const bad = computeParkland({ weight_kg: -1, tbsa_burned_percent: 10 }, ref);
    assert.equal(bad.ok, false); assert.equal(bad.status, 400); assert.match(bad.error, /weight_kg/);
    assert.match(computeParkland({ weight_kg: 70, tbsa_burned_percent: 101 }, ref).error, /at most 100/);
  });
});

describe("energy", () => {
  test("child uses weight-only Schofield", () => {
    const x = d(computeBurnEnergy({ weight_kg: 8, height_cm: 70, age_years: 2, sex: "female" }, ref));
    assert.equal(x.population, "pediatric"); assert.equal(x.age_band, "female <3y"); assert.equal(x.estimated_kcal_per_day, 435);
    assert.equal(x.formula, "Schofield (weight-only, female <3y): (58.31 x weight_kg) - 31.1");
  });
  test("age 10 is in the 3-10 band, 10.1 in the next", () => {
    assert.equal(d(computeBurnEnergy({ weight_kg: 30, height_cm: 130, age_years: 10, sex: "male" }, ref)).age_band, "male 3-10y");
    assert.equal(d(computeBurnEnergy({ weight_kg: 30, height_cm: 130, age_years: 10.1, sex: "male" }, ref)).age_band, "male 10-18y");
  });
  test("adult Toronto", () => {
    const x = d(computeBurnEnergy({ weight_kg: 70, height_cm: 170, age_years: 35, sex: "male", tbsa_burned_percent: 20, kcal_intake_past_24h: 1500, body_temp_c: 37.5, days_post_burn: 3 }, ref));
    assert.equal(x.harris_benedict_basal_kcal, 1643); assert.equal(x.toronto_ree_kcal, 1854);
    assert.deepEqual(x.reference_only_rapid_formula_kcal_range.low, 1750); assert.equal(x.reference_only_curreri_kcal.value, 2550);
  });
  test("adult without the Toronto inputs is a 400 naming them", () => {
    const r = computeBurnEnergy({ weight_kg: 70, height_cm: 170, age_years: 35, sex: "male", tbsa_burned_percent: 20 }, ref);
    assert.equal(r.ok, false); assert.equal(r.status, 400);
    assert.equal(r.error, "Adult (Toronto equation) requires: kcal_intake_past_24h, body_temp_c, days_post_burn.");
  });
  test("sex must be male or female", () => assert.match(computeBurnEnergy({ weight_kg: 8, height_cm: 70, age_years: 2, sex: "x" }, ref).error, /sex/));
});

describe("protein", () => {
  const band = (t) => d(computeBurnProtein({ tbsa_burned_percent: t, weight_kg: 70 }, ref));
  test("band edges", () => {
    assert.equal(band(14.9).burn_size_band_percent, "<15");
    assert.equal(band(15).burn_size_band_percent, "15-30"); assert.equal(band(30).burn_size_band_percent, "15-30");
    assert.equal(band(30.01).burn_size_band_percent, "31-49"); assert.equal(band(49).burn_size_band_percent, "31-49");
    assert.equal(band(49.5).burn_size_band_percent, "50+");
  });
  test("35% TBSA, 70 kg", () => {
    const x = band(35);
    assert.deepEqual(x.protein_g_per_kg_per_day_range, { low: 1.5, high: 2 }); assert.deepEqual(x.total_grams_per_day_range, { low: 105, high: 140 });
    assert.equal(x.non_protein_calorie_to_nitrogen_ratio, "100:1"); assert.equal(x.adequacy_can_be_evaluated_by.length, 3);
  });
  test("pediatric range", () => {
    const x = d(computeBurnProtein({ tbsa_burned_percent: 30, weight_kg: 20, is_pediatric: true }, ref));
    assert.deepEqual(x.total_grams_per_day_range, { low: 30, high: 60 }); assert.match(x.citation, /Table 1/);
  });
});

describe("nitrogen balance", () => {
  test("balance and burned-tissue loss", () => {
    const x = d(computeBurnNitrogenBalance({ protein_intake_g: 100, uun_g: 10, open_wound_percent: 40, weight_kg: 70 }, ref));
    assert.equal(x.nitrogen_balance_g_per_day, -0.5); assert.equal(x.interpretation, "negative (catabolic)");
    assert.equal(x.estimated_burned_tissue_nitrogen_loss.band, ">31% open wound"); assert.equal(x.estimated_burned_tissue_nitrogen_loss.total_g_per_day, 8.4);
  });
  test("negative and band edges", () => {
    assert.equal(d(computeBurnNitrogenBalance({ protein_intake_g: 25, uun_g: 15 }, ref)).interpretation, "negative (catabolic)");
    const band = (o) => d(computeBurnNitrogenBalance({ protein_intake_g: 50, uun_g: 5, open_wound_percent: o }, ref)).estimated_burned_tissue_nitrogen_loss.g_nitrogen_per_kg_per_day;
    assert.deepEqual([band(9.99), band(10), band(30), band(30.5)], [0.02, 0.05, 0.05, 0.12]);
  });
});

describe("micronutrients", () => {
  test("duration bands and vitamin A halving", () => {
    const dur = (t) => d(computeBurnMicronutrients({ tbsa_burned_percent: t }, ref)).trace_elements_iv_repletion.duration_by_burn_size;
    assert.deepEqual([dur(19.9), dur(20), dur(40), dur(40.5), dur(60), dur(60.5)].map((s) => s.slice(0, 8)), ["Not spec", "7-8 days", "7-8 days", "2 weeks", "2 weeks", "30 days"]);
    const half = (o) => d(computeBurnMicronutrients({ tbsa_burned_percent: 30, ...o }, ref)).vitamin_a.half_dose_and_discontinue_recommended;
    assert.deepEqual([half({}), half({ bmi: 17.9 }), half({ bmi: 18 }), half({ age_years: 17 }), half({ chronically_malnourished: true })], [false, true, false, true, true]);
  });
});

describe("glycaemic targets", () => {
  test("ceiling and kcal range", () => {
    const x = d(computeBurnGlycemicTargets({ weight_kg: 70, total_energy_kcal_per_day: 2000 }, ref));
    assert.equal(x.carbohydrate_delivery.max_g_per_day, 504); assert.deepEqual(x.carbohydrate_delivery.kcal_per_day_range, { low: 1100, high: 1200 });
    assert.deepEqual(x.blood_glucose_target.mmol_per_l, { low: 5, high: 8 });
    assert.equal(d(computeBurnGlycemicTargets({}, ref)).carbohydrate_delivery.max_g_per_day, undefined);
  });
});

describe("maintenance fluid", () => {
  test("three Holliday-Segar tiers", () => {
    const f = (w) => d(computeMaintenanceFluid({ weight_kg: w }, ref));
    assert.equal(f(8).daily_maintenance_ml, 800); assert.equal(f(8).breakdown, "100 mL/kg x 8kg");
    assert.equal(f(15).daily_maintenance_ml, 1250); assert.equal(f(15).hourly_rate_ml_per_hr, 52.1); assert.equal(f(15).breakdown, "1000 mL + (50 mL/kg x 5kg over 10kg)");
    assert.equal(f(30).daily_maintenance_ml, 1700); assert.equal(f(10).daily_maintenance_ml, 1000); assert.equal(f(20).daily_maintenance_ml, 1500);
    assert.match(f(8).disclaimer, /Mrazek/);
  });
});

describe("indirect calorimetry", () => {
  test("Weir with activity factor, daytime adjustment and TBSA context", () => {
    const x = d(computeIndirectCalorimetry({ vo2_ml_per_min: 250, vco2_ml_per_min: 200, apply_activity_factor: true, daytime_variability_percent: 15, tbsa_burned_percent: 45 }, ref));
    assert.equal(x.measured_ree_kcal_per_day, 1721); assert.equal(x.total_energy_expenditure_kcal_per_day, 2409); assert.equal(x.daytime_adjusted_ree_kcal_per_day, 1979);
    assert.match(x.tbsa_context, /150%/);
  });
  test("daytime variability outside 10-20 is rejected", () => assert.match(computeIndirectCalorimetry({ vo2_ml_per_min: 250, vco2_ml_per_min: 200, daytime_variability_percent: 25 }, ref).error, /at most 20/));
});

describe("pediatric equations", () => {
  test("every equation side by side", () => {
    const x = d(computePediatricEquations({ sex: "female", age_years: 2, weight_kg: 10, tbsa_burned_percent: 20 }, ref));
    const by = Object.fromEntries(x.equations.map((e) => [e.equation, e]));
    assert.equal(by["Curreri Junior"].kcal_per_day, 1520); assert.equal(by["Curreri Junior"].age_band, "1-3y");
    assert.equal(by.Galveston.kcal_per_day, 968); assert.equal(by.Mayes.kcal_per_day, 866);
    assert.equal(by["Schofield (weight-only)"].kcal_per_day, 552); assert.equal(by.WHO.kcal_per_day, 559);
    assert.deepEqual(x.skipped_or_out_of_range, []);
  });
  test("no TBSA skips the three burn-specific equations; out-of-range ages are reported", () => {
    const x = d(computePediatricEquations({ sex: "male", age_years: 5, weight_kg: 18 }, ref));
    assert.equal(x.skipped_or_out_of_range.length, 3); assert.deepEqual(x.equations.map((e) => e.equation), ["Schofield (weight-only)", "WHO"]);
    const old = d(computePediatricEquations({ sex: "male", age_years: 16, weight_kg: 50, tbsa_burned_percent: 30 }, ref));
    assert.deepEqual(old.skipped_or_out_of_range, ["Curreri Junior (age >15y, outside source's RDA table)", "Mayes (age >10y, outside source's table)"]);
  });
});

describe("pharmacology", () => {
  test("scales weight-based doses and keeps the oxandrolone warning", () => {
    const x = d(computeBurnPharmacology({ weight_kg: 20 }, ref));
    assert.equal(x.growth_hormone_rhGH.dose_for_patient_mg_per_day, 4); assert.deepEqual(x.igf1_igfbp3.dose_range_for_patient_mg_per_day, { low: 10, high: 80 });
    assert.equal(x.propranolol.dose_for_patient_mg_per_dose, 20); assert.equal(x.oxandrolone.dose_for_patient_mg_per_dose, 2);
    assert.match(x.oxandrolone.REGULATORY_WARNING, /June 23, 2023/);
    assert.equal(d(computeBurnPharmacology({}, ref)).propranolol.dose_for_patient_mg_per_dose, undefined);
  });
});

describe("missing reference data", () => {
  test("a missing row is a 503 that says what to restore", () => {
    const thin = indexReference(seed.filter((r) => r.topic !== "parkland"));
    const r = computeParkland({ weight_kg: 70, tbsa_burned_percent: 40 }, thin);
    assert.equal(r.ok, false); assert.equal(r.status, 503); assert.match(r.error, /burns\/parkland\/formula/);
  });
  test("an edited row changes the answer (data, not code)", () => {
    const edited = indexReference(seed.map((r) => (r.topic === "parkland" ? { ...r, value: { ...r.value, ml_per_kg_per_percent_tbsa: 3 } } : r)));
    assert.equal(d(computeParkland({ weight_kg: 70, tbsa_burned_percent: 40 }, edited)).total_24h_ml, 8400);
  });
  test("inactive-style gaps: a band with no row is a 503", () => {
    const gap = indexReference(seed.filter((r) => !(r.topic === "protein_adult_by_tbsa" && r.item_key === "50_plus")));
    assert.equal(computeBurnProtein({ tbsa_burned_percent: 80 }, gap).status, 503);
  });
});

describe("reference catalog and loading", () => {
  test("catalog lists sections; one section returns rows; unknown section fails", () => {
    const all = d(burnReferenceCatalog(ref));
    assert.ok(all.sections.includes("parkland") && all.sections.includes("pharmacology"));
    assert.equal(d(burnReferenceCatalog(ref, "protein_adult_by_tbsa")).rows.length, 4);
    assert.equal(burnReferenceCatalog(ref, "nope").ok, false);
  });
  test("loader caches, serves stale on failure, and 503s with nothing", async () => {
    clearBurnReferenceCache();
    let calls = 0; let mode = "ok";
    const db = { select: async () => { calls++; return mode === "ok" ? { ok: true, status: 200, body: seed } : mode === "empty" ? { ok: true, status: 200, body: [] } : { ok: false, status: 500, body: null }; } };
    mode = "empty"; assert.equal((await loadBurnReference(db, { now: 0 })).status, 503);
    mode = "down"; assert.equal((await loadBurnReference(db, { now: 0 })).status, 503);
    mode = "ok"; assert.equal((await loadBurnReference(db, { now: 1000 })).ok, true);
    const before = calls; await loadBurnReference(db, { now: 2000 }); assert.equal(calls, before);
    mode = "down"; const stale = await loadBurnReference(db, { now: 1000 + 6 * 60 * 1000 });
    assert.equal(stale.ok, true); assert.equal(stale.stale, true);
    clearBurnReferenceCache();
  });
});
