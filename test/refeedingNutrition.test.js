import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  indexReference, computeRefeedingRiskAdult, computeRefeedingRiskPediatric, computeRefeedingSeverity, computeRefeedingInitiation,
  refeedingReferenceCatalog, loadRefeedingReference, clearRefeedingReferenceCache,
} from "../src/refeedingNutrition.js";

const seed = JSON.parse(readFileSync(new URL("../scripts/refeeding_reference_seed.json", import.meta.url), "utf8"));
const ref = indexReference(seed);
const d = (r) => { assert.equal(r.ok, true, r.error); return r.data; };

describe("seed", () => {
  test("keys are unique, every row has a source, SQL carries every row", () => {
    const keys = seed.map((r) => `${r.condition}/${r.topic}/${r.item_key}`);
    assert.equal(new Set(keys).size, keys.length);
    assert.ok(seed.every((r) => r.source && r.condition === "refeeding"));
    const sql = readFileSync(new URL("../sql/040_add_refeeding_reference_values.sql", import.meta.url), "utf8");
    assert.equal(sql.split("\n").filter((l) => l.startsWith("('refeeding',")).length, seed.length);
  });
});

describe("adult risk (Table 3)", () => {
  test("BMI bands", () => {
    const lvl = (bmi) => d(computeRefeedingRiskAdult({ bmi }, ref)).criteria[0].level;
    assert.equal(lvl(15.9), "significant"); assert.equal(lvl(16), "significant"); assert.equal(lvl(16.1), "moderate"); assert.equal(lvl(18.5), "moderate"); assert.equal(lvl(18.6), "none");
  });
  test("weight loss rules", () => {
    const lvl = (p, t) => d(computeRefeedingRiskAdult({ weight_loss_percent: p, weight_loss_timeframe: t }, ref)).criteria[0].level;
    assert.equal(lvl(5, "1_month"), "moderate"); assert.equal(lvl(4.9, "1_month"), "none"); assert.equal(lvl(7.5, "3_months"), "significant");
    assert.equal(lvl(10, "6_months"), "none"); assert.equal(lvl(10.1, "6_months"), "significant");
  });
  test("overall rule: one significant, or two moderate", () => {
    assert.equal(d(computeRefeedingRiskAdult({ bmi: 15, comorbidity_severity: "none" }, ref)).overallRisk, "significant");
    assert.equal(d(computeRefeedingRiskAdult({ bmi: 17, caloric_intake_level: "moderate" }, ref)).overallRisk, "moderate");
    assert.equal(d(computeRefeedingRiskAdult({ bmi: 17 }, ref)).overallRisk, "not_at_risk_by_these_criteria");
  });
  test("bad input", () => {
    assert.equal(computeRefeedingRiskAdult({}, ref).ok, false);
    assert.equal(computeRefeedingRiskAdult({ caloric_intake_level: "high" }, ref).ok, false);
    assert.equal(computeRefeedingRiskAdult({ weight_loss_percent: 6 }, ref).ok, false);
    assert.equal(computeRefeedingRiskAdult({ bmi: -2 }, ref).ok, false);
  });
  test("carries disclaimer and citation", () => {
    const x = d(computeRefeedingRiskAdult({ bmi: 15 }, ref));
    assert.match(x.disclaimer, /expert consensus/); assert.match(x.citation, /da Silva/);
  });
});

describe("pediatric risk (Table 5)", () => {
  test("ladders", () => {
    const lvl = (k, v, c = 0) => d(computeRefeedingRiskPediatric({ [k]: v }, ref)).criteria[c].level;
    assert.equal(lvl("z_score_change_from_baseline", -0.5), "none"); assert.equal(lvl("z_score_change_from_baseline", -1), "mild");
    assert.equal(lvl("z_score_change_from_baseline", -2.5), "moderate"); assert.equal(lvl("z_score_change_from_baseline", -3), "significant");
    assert.equal(lvl("weight_gain_percent_of_expected", 80), "none"); assert.equal(lvl("weight_gain_percent_of_expected", 60), "mild");
    assert.equal(lvl("weight_gain_percent_of_expected", 40), "moderate"); assert.equal(lvl("weight_gain_percent_of_expected", 20), "significant");
  });
  test("low intake days, with exactly 7 days moderate (not significant)", () => {
    const lvl = (n) => d(computeRefeedingRiskPediatric({ low_intake_days: n }, ref)).criteria[0].level;
    assert.deepEqual([2, 3, 4, 5, 6, 7, 7.5, 8].map(lvl), ["none", "mild", "mild", "moderate", "moderate", "moderate", "significant", "significant"]);
  });
  test("MUAC feeds both fat and muscle criteria", () => {
    const x = d(computeRefeedingRiskPediatric({ muac_z_score: -2.4 }, ref));
    assert.deepEqual(x.criteria.map((c) => [c.criterion, c.level]), [["subcutaneous_fat_loss", "moderate"], ["muscle_mass_loss", "moderate"]]);
    assert.equal(x.overallRisk, "moderate");
    const m = d(computeRefeedingRiskPediatric({ muac_z_score: -1.5 }, ref));
    assert.deepEqual(m.criteria.map((c) => c.level), ["mild", "none"]);
  });
  test("direct assessment overrides MUAC; mild needs three", () => {
    const x = d(computeRefeedingRiskPediatric({ muac_z_score: -3.5, subcutaneous_fat_loss: "none", muscle_mass_loss: "none" }, ref));
    assert.equal(x.overallRisk, "not_at_risk_by_these_criteria");
    assert.equal(d(computeRefeedingRiskPediatric({ z_score_change_from_baseline: -1, weight_gain_percent_of_expected: 70, low_intake_days: 3 }, ref)).overallRisk, "mild");
    assert.equal(d(computeRefeedingRiskPediatric({ z_score_change_from_baseline: -1, weight_gain_percent_of_expected: 70 }, ref)).overallRisk, "not_at_risk_by_these_criteria");
    assert.match(d(computeRefeedingRiskPediatric({ low_intake_days: 9 }, ref)).note, /44 weeks/);
  });
  test("bad input", () => {
    assert.equal(computeRefeedingRiskPediatric({}, ref).ok, false);
    assert.equal(computeRefeedingRiskPediatric({ muscle_mass_loss: "mild" }, ref).ok, false);
  });
});

describe("severity", () => {
  test("bands from baseline and current", () => {
    const sev = (b, c) => d(computeRefeedingSeverity({ phosphorus_baseline: b, phosphorus_current: c, within_5_days_of_refeeding: true }, ref));
    assert.equal(sev(1, 0.95).severityClassification, "normal_or_increased");
    assert.equal(sev(1, 0.9).severityClassification, "mild"); assert.equal(sev(1, 0.8).severityClassification, "moderate");
    assert.equal(sev(1, 0.7).severityClassification, "moderate"); assert.equal(sev(1, 0.69).severityClassification, "severe");
    assert.equal(sev(1, 1.2).electrolytes[0].percentDecrease, -20);
  });
  test("worst electrolyte, organ dysfunction and thiamin escalate to severe", () => {
    const x = d(computeRefeedingSeverity({ phosphorus_percent_decrease: 12, potassium_percent_decrease: 25, within_5_days_of_refeeding: true }, ref));
    assert.equal(x.severityClassification, "moderate"); assert.equal(x.meetsAspenRsDefinition, true);
    assert.equal(d(computeRefeedingSeverity({ potassium_percent_decrease: 12, thiamin_deficiency: true }, ref)).severityClassification, "severe");
    assert.deepEqual(d(computeRefeedingSeverity({ organ_dysfunction_from_electrolyte_decrease: true }, ref)).severityBasis, ["organ dysfunction from electrolyte decrease"]);
  });
  test("timing note and definition flag", () => {
    assert.match(d(computeRefeedingSeverity({ potassium_percent_decrease: 15 }, ref)).note, /not specified/);
    const late = d(computeRefeedingSeverity({ potassium_percent_decrease: 15, within_5_days_of_refeeding: false }, ref));
    assert.equal(late.meetsAspenRsDefinition, false); assert.match(late.note, /timing criterion/);
  });
  test("needs input", () => {
    assert.equal(computeRefeedingSeverity({}, ref).ok, false);
    assert.equal(computeRefeedingSeverity({ phosphorus_baseline: 0, phosphorus_current: 1 }, ref).ok, false);
  });
});

describe("initiation", () => {
  test("adult 70 kg", () => {
    const x = d(computeRefeedingInitiation({ population: "adult", weight_kg: 70 }, ref));
    assert.deepEqual(x.initialCalories.rangeTotalKcalFirst24h, [700, 1400]);
    assert.deepEqual(x.initialCalories.alternativeAbsoluteDextroseGramsFirst24h, [100, 150]);
    assert.match(x.advancement, /33%/); assert.equal(x.electrolytes.length, 5); assert.match(x.electrolytes[1], /every 12 hours/);
    assert.match(x.monitoring[0], /every 4 hours/); assert.equal(x.thiamin.length, 4); assert.equal(x.delayInitiationNote, undefined);
  });
  test("at_risk false uses the standard cadence; severely low electrolytes adds the delay note", () => {
    const x = d(computeRefeedingInitiation({ population: "adult", weight_kg: 60, at_risk_for_rs: false, prefeeding_electrolytes_severely_low: true }, ref));
    assert.match(x.electrolytes[1], /institutional standards/); assert.match(x.monitoring[0], /institutional standards/); assert.match(x.delayInitiationNote, /delayed until corrected/);
  });
  test("pediatric 20 kg", () => {
    const x = d(computeRefeedingInitiation({ population: "pediatric", weight_kg: 20 }, ref));
    assert.deepEqual(x.initialNutrition.maxPercentOfGoal, [40, 50]);
    assert.deepEqual(x.initialNutrition.glucoseInfusionRateMgKgMin, { start: [4, 6], advanceDailyBy: [1, 2], max: [14, 18] });
    assert.deepEqual(x.initialNutrition.derivedDextroseGramsPerDay.atStartGir, [115.2, 172.8]);
    assert.match(x.thiamin[0], /≈100 mg/); assert.equal(x.thiamin.length, 5); assert.match(x.monitoring.at(-1), /oral feeding/);
  });
  test("bad input", () => {
    assert.equal(computeRefeedingInitiation({ weight_kg: 70 }, ref).ok, false);
    assert.equal(computeRefeedingInitiation({ population: "infant", weight_kg: 5 }, ref).ok, false);
    assert.equal(computeRefeedingInitiation({ population: "adult" }, ref).ok, false);
  });
});

describe("a missing stored row is a 503", () => {
  test("names the row and the SQL file", () => {
    const thin = indexReference(seed.filter((r) => r.topic !== "adult_bmi"));
    const r = computeRefeedingRiskAdult({ bmi: 20 }, thin);
    assert.equal(r.ok, false); assert.equal(r.status, 503); assert.match(r.error, /adult_bmi/);
    const noText = indexReference(seed.filter((r2) => r2.item_key !== "aspen"));
    assert.equal(computeRefeedingRiskAdult({ bmi: 20 }, noText).status, 503);
  });
});

describe("catalog and loading", () => {
  beforeEach(() => clearRefeedingReferenceCache());
  test("catalog lists sections and one section's rows", () => {
    const c = d(refeedingReferenceCatalog(ref));
    assert.ok(c.sections.includes("adult_bmi") && c.sections.includes("guidance_text")); assert.equal(c.counts.adult_bmi, 2);
    assert.equal(d(refeedingReferenceCatalog(ref, "adult_bmi")).rows.length, 2);
    assert.equal(refeedingReferenceCatalog(ref, "nope").ok, false);
  });
  test("loads once per window, uses the stale copy if the table goes down, 503 when empty", async () => {
    let reads = 0, mode = "seed";
    const db = { select: async () => { reads++; return mode === "down" ? { ok: false } : { ok: true, body: mode === "empty" ? [] : seed }; } };
    assert.equal((await loadRefeedingReference(db, { now: 1000 })).ok, true);
    await loadRefeedingReference(db, { now: 2000 }); assert.equal(reads, 1);
    mode = "down"; const stale = await loadRefeedingReference(db, { now: 1000 + 6 * 60 * 1000 }); assert.equal(stale.ok, true); assert.equal(stale.stale, true);
    clearRefeedingReferenceCache(); const dead = await loadRefeedingReference(db); assert.equal(dead.status, 503);
    mode = "empty"; assert.equal((await loadRefeedingReference(db)).status, 503);
  });
});
