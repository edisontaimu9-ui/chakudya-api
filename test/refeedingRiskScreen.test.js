// Tests for src/refeedingRiskScreen.js and its use in POST /care-plan/adime (src/carePlan.js).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { screenAdultRefeedingRisk, bmiLevel, weightLossLevel, intakeLevel, electrolyteStatus } from "../src/refeedingRiskScreen.js";
import { parseCarePlanRequest, buildCarePlan } from "../src/carePlan.js";
import { computeEnergyRequirements } from "../src/energyEngine.js";
import { indexReference, computeRefeedingRiskAdult, computeRefeedingInitiation } from "../src/refeedingNutrition.js";

const ref = indexReference(JSON.parse(readFileSync(new URL("../scripts/refeeding_reference_seed.json", import.meta.url), "utf8")));
const parse = (b) => { const r = parseCarePlanRequest(b); assert.ok(r.ok, r.error); return r.data; };
const lab = (analyte, status, value = 1) => ({ analyte, status, value, unit: "mmol/L" });
const allLytes = (s = "normal") => [lab("potassium", s), lab("phosphate", s), lab("magnesium", s)];
const base = { ageYears: 34 };
const screen = (opts = {}, input = {}) => screenAdultRefeedingRisk({ ...base, ...opts }, input);
const NO_INTAKE = { days_negligible: null, days_below_75pct: null, days_below_50pct: null };

describe("parity with the stored ASPEN reference (sql/040 seed)", () => {
  test("BMI ladder gives the same level as computeRefeedingRiskAdult, including the edges", () => {
    for (const bmi of [14, 15.9, 16, 16.01, 17, 18.5, 18.51, 22, 31]) {
      const stored = computeRefeedingRiskAdult({ bmi }, ref).data.criteria.find((c) => c.criterion === "bmi").level;
      assert.equal(bmiLevel(bmi), stored, `BMI ${bmi}`);
    }
  });
  test("weight-loss thresholds match the stored rows for each timeframe", () => {
    const frames = [["1_month", 20], ["3_months", 80], ["6_months", 170]];
    for (const [tf, days] of frames) {
      for (const pct of [3, 4.9, 5, 7, 7.4, 7.5, 9, 10, 10.1, 15]) {
        const stored = computeRefeedingRiskAdult({ weight_loss_percent: pct, weight_loss_timeframe: tf }, ref).data.criteria.find((c) => c.criterion === "weight_loss").level;
        // the local check also counts a short interval toward longer windows, so it can only be equal or worse
        const local = weightLossLevel(pct, days).level;
        const rank = { none: 0, moderate: 1, significant: 2 };
        assert.ok(rank[local] >= rank[stored], `${pct}% ${tf}: local ${local} vs stored ${stored}`);
        if (tf === "6_months") assert.equal(local, stored, `${pct}% over 6 months`);
      }
    }
  });
  test("the overall rule matches: 1 significant, or 2 at moderate or higher", () => {
    const s = screen({ intake: { ...NO_INTAKE, days_negligible: 5 } }, { bmi: 17, lossPct: 3, lossDays: 60, results: allLytes() });
    const stored = computeRefeedingRiskAdult({ bmi: 17, caloric_intake_level: "moderate" }, ref).data.overallRisk;
    assert.equal(s.level, stored);
    assert.equal(stored, "moderate");
  });
});

describe("criteria", () => {
  test("BMI alone at 16 to 18.5 is one moderate criterion, not enough for risk", () => {
    const s = screen({}, { bmi: 17, results: allLytes() });
    assert.equal(s.level, "none");
    assert.equal(s.criteria.find((c) => c.criterion === "bmi").level, "moderate");
  });
  test("BMI under 16 is significant on its own", () => {
    const s = screen({}, { bmi: 14.8, results: allLytes() });
    assert.equal(s.level, "significant");
    assert.equal(s.status, "at_risk");
  });
  test("weight loss: 5% in 1 month moderate, 7.5% in 3 months significant, 10% in 6 months not enough, over 10% significant", () => {
    assert.equal(weightLossLevel(5, 28).level, "moderate");
    assert.equal(weightLossLevel(4.9, 28).level, "none");
    assert.equal(weightLossLevel(7.5, 90).level, "significant");
    assert.equal(weightLossLevel(10, 180).level, "none");
    assert.equal(weightLossLevel(10.5, 180).level, "significant");
    assert.equal(weightLossLevel(18, 91).level, "significant");
  });
  test("a loss longer than 6 months is not graded, and says so", () => {
    const s = screen({}, { bmi: 22, lossPct: 20, lossDays: 400, malnourished: true, results: allLytes() });
    assert.ok(s.not_graded.some((n) => n.criterion === "weight_loss" && /6-month/.test(n.reason)));
    assert.equal(s.criteria.some((c) => c.criterion === "weight_loss"), false);
    assert.equal(s.status, "cannot_exclude");
  });
  test("weight loss without its timeframe is reported missing, not graded", () => {
    const s = screen({}, { bmi: 17, lossPct: 12, lossDays: null, results: allLytes() });
    assert.ok(s.missing_information.some((m) => m.item === "weight_loss_timeframe"));
    assert.equal(s.criteria.some((c) => c.criterion === "weight_loss"), false);
  });
  test("two moderate criteria make moderate risk (BMI 17 plus 5 days without intake)", () => {
    const s = screen({ intake: { ...NO_INTAKE, days_negligible: 6 } }, { bmi: 17, results: allLytes() });
    assert.equal(s.level, "moderate");
  });
});

describe("duration of inadequate intake", () => {
  test("no or negligible intake: 5-6 days moderate, 7 or more significant, under 5 below threshold", () => {
    assert.equal(intakeLevel({ ...NO_INTAKE, days_negligible: 4 }, null).level, "none");
    assert.equal(intakeLevel({ ...NO_INTAKE, days_negligible: 5 }, null).level, "moderate");
    assert.equal(intakeLevel({ ...NO_INTAKE, days_negligible: 6 }, null).level, "moderate");
    assert.equal(intakeLevel({ ...NO_INTAKE, days_negligible: 8 }, null).level, "significant");
  });
  test("percent-of-requirement rows need the acute or chronic context", () => {
    const i = { ...NO_INTAKE, days_below_50pct: 6 };
    assert.equal(intakeLevel(i, "acute").level, "significant");
    assert.equal(intakeLevel(i, "chronic").level, "none");
    assert.equal(intakeLevel({ ...NO_INTAKE, days_below_50pct: 40 }, "chronic").level, "significant");
    assert.equal(intakeLevel({ ...NO_INTAKE, days_below_75pct: 8 }, "acute").level, "moderate");
    assert.equal(intakeLevel({ ...NO_INTAKE, days_below_75pct: 7 }, "acute").level, "none");
    const unknown = intakeLevel(i, null);
    assert.equal(unknown.level, "none");
    assert.equal(unknown.notGraded.length, 1);
  });
  test("intake duration not supplied is reported missing, and low reported intake alone is not scored", () => {
    const s = screen({ appetite: "poor" }, { bmi: 17, energyPct: 30, results: allLytes() });
    assert.ok(s.missing_information.some((m) => m.item === "intake_duration"));
    assert.ok(s.not_graded.some((n) => n.criterion === "caloric_intake"));
    assert.equal(s.criteria.some((c) => c.criterion === "caloric_intake"), false);
  });
});

describe("baseline potassium, phosphate and magnesium: never assumed normal", () => {
  test("no biochemistry at all: all three listed as missing, status cannot be 'not identified'", () => {
    const s = screen({}, { bmi: 17 });
    assert.deepEqual(s.missing_information.filter((m) => m.item.startsWith("baseline_")).map((m) => m.item), ["baseline_potassium", "baseline_phosphate", "baseline_magnesium"]);
    assert.equal(s.status, "cannot_exclude");
    assert.match(s.missing_information.find((m) => m.item === "baseline_potassium").message, /not assumed to be normal/);
  });
  test("only some electrolytes supplied: the rest are listed", () => {
    const s = screen({}, { bmi: 17, results: [lab("potassium", "normal"), lab("magnesium", "normal")] });
    assert.deepEqual(s.missing_information.filter((m) => m.item.startsWith("baseline_")).map((m) => m.item), ["baseline_phosphate"]);
    assert.match(s.criteria.find((c) => c.criterion === "prefeeding_electrolytes").basis, /not a normal result/);
  });
  test("all three normal and nothing else missing: not_identified, with the unscored criteria named", () => {
    const s = screen({ intake: { ...NO_INTAKE, days_negligible: 1 } }, { bmi: 17, lossPct: 2, lossDays: 60, results: allLytes() });
    assert.equal(s.status, "not_identified");
    assert.equal(s.missing_information.length, 0);
    assert.match(s.note, /muscle mass loss/);
  });
  test("a low electrolyte is one moderate criterion; with BMI 17 that makes moderate risk", () => {
    const s = screen({}, { bmi: 17, results: [lab("potassium", "normal"), lab("phosphate", "low", 0.5), lab("magnesium", "normal")] });
    assert.equal(s.level, "moderate");
    assert.ok(s.reasons.some((r) => /low phosphate/.test(r)));
  });
  test("severely low reported by the clinician is significant on its own, even with no labs", () => {
    const s = screen({ severelyLow: true }, { bmi: 22, malnourished: true });
    assert.equal(s.level, "significant");
    assert.ok(s.missing_information.some((m) => m.item === "baseline_potassium"));
  });
  test("an unusable result or a failed biochemistry engine counts as missing", () => {
    const e = electrolyteStatus([{ analyte: "potassium", status: "no_reference" }]);
    assert.equal(e.find((x) => x.id === "potassium").state, "not_usable");
    const s = screen({}, { bmi: 17, labsError: "reference could not be read" });
    assert.match(s.missing_information.find((m) => m.item === "baseline_potassium").message, /reference could not be read/);
  });
});

describe("relevance", () => {
  test("a well adult gets no refeeding screen at all", () => {
    assert.equal(screen({ appetite: "good" }, { bmi: 24, lossPct: null }), null);
  });
  test("a plain 'poor appetite' with no other data still prompts the screen (cannot exclude)", () => {
    assert.equal(screen({ appetite: "poor" }, { bmi: 22 }).status, "cannot_exclude");
  });
});

describe("POST /care-plan/adime integration", () => {
  const patient = { sex: "female", age_years: 34, setting: "hospital" };
  const anthropometry = { weight_kg: 41, height_cm: 160, usual_weight_kg: 50, weight_loss_days: 91 };
  const energy = computeEnergyRequirements({ sex: "female", age_months: 34 * 12, weight_kg: 41, height_cm: 160, pal_category: "sedentary" }).data;
  const init = (extra = {}) => computeRefeedingInitiation({ population: "adult", weight_kg: 41, at_risk_for_rs: true, ...extra }, ref).data;

  test("the ward example: significant risk, labs flagged missing, advice and monitoring from the ASPEN reference", () => {
    const req = parse({ patient, anthropometry, clinical: { conditions: ["advanced HIV"], appetite: "poor" } });
    const plan = buildCarePlan(req, { energy, refeedingInit: init(), errors: {} });
    const rr = plan.adime.assessment.refeeding_risk;
    assert.equal(rr.possible, true);
    assert.equal(rr.level, "significant");
    assert.deepEqual(rr.missing_information.filter((m) => m.item.startsWith("baseline_")).map((m) => m.item), ["baseline_potassium", "baseline_phosphate", "baseline_magnesium"]);
    assert.match(rr.advice, /Baseline potassium, phosphate, magnesium are missing/);
    assert.match(rr.advice, /33% of goal every 1-2 days/);
    assert.ok(plan.warnings.some((w) => /baseline potassium, phosphate, magnesium are missing/.test(w)));
    assert.match(plan.note.text, /Missing for the refeeding screen/);
    const mon = plan.adime.monitoring_evaluation.indicators.find((m) => m.indicator === "Potassium, phosphate, magnesium");
    assert.match(mon.frequency, /every 12 hours for the first 3 days/);
    assert.doesNotMatch(mon.frequency, /daily/);
    assert.ok(plan.adime.intervention.strategies.some((s) => /Thiamin \(ASPEN\): Supplement thiamin 100 mg before feeding/.test(s.text)));
    assert.ok(plan.adime.intervention.coordination.some((c) => /baseline potassium/.test(c.text)));
    const protein = plan.adime.intervention.goals.find((g) => g.indicator === "Protein intake");
    assert.match(protein.timeframe, /as energy is advanced/);
  });
  test("with normal labs supplied the missing-information list is empty for electrolytes", () => {
    const req = parse({ patient, anthropometry, biochemistry: [{ analyte: "potassium", value: 4, unit: "mmol/L" }] });
    const labs = { summary: {}, results: allLytes() };
    const plan = buildCarePlan(req, { energy, biochem: labs, refeedingInit: init(), errors: {} });
    const rr = plan.adime.assessment.refeeding_risk;
    assert.equal(rr.missing_information.filter((m) => m.item.startsWith("baseline_")).length, 0);
    assert.doesNotMatch(rr.advice, /missing/);
    assert.equal(plan.warnings.some((w) => /baseline/.test(w)), false);
  });
  test("severely low electrolytes: the advice leads with the stored delay note and puts the starting target after correction", () => {
    const req = parse({ patient, anthropometry, clinical: { prefeeding_electrolytes_severely_low: true } });
    const plan = buildCarePlan(req, { energy, biochem: { summary: {}, results: [lab("phosphate", "low", 0.3), lab("potassium", "normal"), lab("magnesium", "normal")] }, refeedingInit: init({ prefeeding_electrolytes_severely_low: true }), errors: {} });
    const advice = plan.adime.assessment.refeeding_risk.advice;
    assert.ok(advice.indexOf("delayed until corrected") > -1 && advice.indexOf("delayed until corrected") < advice.indexOf("Starting target"));
    assert.match(advice, /Once the electrolytes are corrected: Starting target 410 to 820/);
  });
  test("malnourished but no risk identified and labs missing: cannot_exclude, no starting-target block, but a warning and a check", () => {
    const req = parse({ patient: { sex: "female", age_years: 34, setting: "outpatient" }, anthropometry: { weight_kg: 44, height_cm: 160 } });
    const e = computeEnergyRequirements({ sex: "female", age_months: 34 * 12, weight_kg: 44, height_cm: 160, pal_category: "sedentary" }).data;
    const plan = buildCarePlan(req, { energy: e, errors: {} });
    const a = plan.adime.assessment;
    assert.equal(a.refeeding_risk, null);
    assert.equal(a.refeeding_screen.status, "cannot_exclude");
    assert.equal(plan.adime.intervention.prescription.refeeding, undefined);
    assert.equal(plan.adime.intervention.prescription.refeeding_check_before_feeding, true);
    assert.ok(plan.warnings.some((w) => /could not be excluded/.test(w)));
    assert.ok(plan.adime.monitoring_evaluation.indicators.some((m) => /Baseline obtained before feeding/.test(m.target)));
    assert.match(plan.note.text, /Refeeding risk not excluded/);
  });
  test("a well adult has no refeeding_screen and no refeeding noise", () => {
    const req = parse({ patient: { sex: "male", age_years: 30 }, anthropometry: { weight_kg: 70, height_cm: 175 }, clinical: { appetite: "good" } });
    const e = computeEnergyRequirements({ sex: "male", age_years: 30, weight_kg: 70, height_cm: 175, pal_category: "sedentary" }).data;
    const plan = buildCarePlan(req, { energy: e, errors: {} });
    assert.equal(plan.adime.assessment.refeeding_screen, null);
    assert.equal(plan.adime.assessment.refeeding_risk, null);
    assert.equal(plan.warnings.some((w) => /Refeeding/i.test(w)), false);
  });
  test("intake history raises the risk and is validated", () => {
    assert.match(parseCarePlanRequest({ patient, anthropometry, clinical: { intake: { days_negligible: -1 } } }).error, /days_negligible/);
    assert.match(parseCarePlanRequest({ patient, anthropometry, clinical: { intake: [] } }).error, /clinical\.intake/);
    const req = parse({ patient, anthropometry: { weight_kg: 50, height_cm: 160 }, clinical: { intake: { days_negligible: 8 } } });
    const e = computeEnergyRequirements({ sex: "female", age_months: 34 * 12, weight_kg: 50, height_cm: 160, pal_category: "sedentary" }).data;
    const plan = buildCarePlan(req, { energy: e, biochem: { summary: {}, results: allLytes() }, errors: {} });
    assert.equal(plan.adime.assessment.refeeding_risk.level, "significant");
  });
  test("paediatric patients keep the earlier rules and also list missing baseline electrolytes", () => {
    const req = parse({ patient: { sex: "male", age_years: 12, setting: "hospital" }, anthropometry: { weight_kg: 25, height_cm: 140 }, clinical: { prefeeding_electrolytes_severely_low: true } });
    const e = computeEnergyRequirements({ sex: "male", age_years: 12, weight_kg: 25, height_cm: 140, pal_category: "sedentary" }).data;
    const plan = buildCarePlan(req, { energy: e, biochem: { summary: {}, results: [lab("phosphate", "low", 0.4)] }, errors: {} });
    const rr = plan.adime.assessment.refeeding_risk;
    assert.equal(rr.possible, true);
    assert.equal(plan.adime.assessment.refeeding_screen, null);
    assert.deepEqual(rr.missing_information.map((m) => m.item), ["baseline_potassium", "baseline_magnesium"]);
  });
});
