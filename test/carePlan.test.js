// Unit tests for src/carePlan.js: validation, diagnosis rules, prescription, note. Engines are stubbed through `parts`.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { parseCarePlanRequest, buildCarePlan, carePlanReference } from "../src/carePlan.js";
import { computeEnergyRequirements } from "../src/energyEngine.js";

const parse = (b) => { const r = parseCarePlanRequest(b); assert.ok(r.ok, r.error); return r.data; };
const energyFor = (p, a, pal = "sedentary") => computeEnergyRequirements({ sex: p.sex, age_months: p.age_years * 12, weight_kg: a.weight_kg, height_cm: a.height_cm, pal_category: pal }).data;

describe("parseCarePlanRequest", () => {
  test("needs sex, age and weight", () => {
    assert.match(parseCarePlanRequest({}).error, /anthropometry/);
    assert.match(parseCarePlanRequest({ patient: { age_years: 30 }, anthropometry: { weight_kg: 60 } }).error, /sex/);
    assert.match(parseCarePlanRequest({ patient: { sex: "male" }, anthropometry: { weight_kg: 60 } }).error, /age/);
    assert.match(parseCarePlanRequest({ patient: { sex: "male", age_years: 30 }, anthropometry: {} }).error, /weight_kg/);
  });
  test("rejects bad values and pregnancy in males", () => {
    assert.match(parseCarePlanRequest({ patient: { sex: "male", age_years: 30 }, anthropometry: { weight_kg: 60, muac_mm: 12 } }).error, /millimetres/);
    assert.match(parseCarePlanRequest({ patient: { sex: "male", age_years: 30, pregnancy: { trimester: 1 } }, anthropometry: { weight_kg: 60 } }).error, /female/);
    assert.match(parseCarePlanRequest({ patient: { sex: "male", age_years: 30, setting: "ward" }, anthropometry: { weight_kg: 60 } }).error, /setting/);
    assert.match(parseCarePlanRequest({ patient: { sex: "male", age_years: 30 }, anthropometry: { weight_kg: 60 }, biochemistry: [] }).error, /biochemistry/);
  });
  test("flags children (under 19)", () => {
    assert.equal(parse({ patient: { sex: "girl", age_months: 30 }, anthropometry: { weight_kg: 9 } }).patient.child, true);
    assert.equal(parse({ patient: { sex: "male", age_years: 25 }, anthropometry: { weight_kg: 70 } }).patient.child, false);
  });
});

describe("buildCarePlan, adults", () => {
  const patient = { sex: "female", age_years: 34, setting: "hospital" };
  test("underweight with severe loss: NC-3.2 and NC-3.1, refeeding warning, energy fallback, nothing invented", () => {
    const anthropometry = { weight_kg: 41, height_cm: 160, usual_weight_kg: 50, weight_loss_days: 91 };
    const req = parse({ patient, anthropometry, clinical: { conditions: ["advanced HIV"] }, diet: { energy_kcal: 700, protein_g: 25 } });
    const plan = buildCarePlan(req, { energy: energyFor(patient, anthropometry), errors: {} });
    const codes = plan.adime.diagnosis.statements.map((d) => d.code);
    assert.deepEqual(codes, ["NC-3.2", "NC-3.1", "NI-1.4", "NI-52.1"]);
    assert.match(plan.adime.diagnosis.statements[0].pes, /related to advanced HIV as evidenced by 18% weight loss/);
    assert.equal(plan.adime.intervention.prescription.energy_kcal, 1230);
    assert.equal(plan.adime.assessment.refeeding_risk.possible, true);
    assert.ok(plan.warnings.some((w) => /weight-based estimate/.test(w)));
    assert.equal(plan.status, "draft_for_clinician_review");
    assert.match(plan.note.text, /## D\. Nutrition diagnosis/);
    assert.match(plan.note.text, /Refeeding/);
  });
  test("the etiology is never made up", () => {
    const req = parse({ patient, anthropometry: { weight_kg: 41, height_cm: 160 } });
    const plan = buildCarePlan(req, { energy: energyFor(patient, { weight_kg: 41, height_cm: 160 }), errors: {} });
    assert.match(plan.adime.diagnosis.statements[0].pes, /cause not stated \(to be confirmed by the dietitian\)/);
  });
  test("obesity: NC-3.3, deficit of 500 kcal, protein at RDA, no refeeding", () => {
    const a = { weight_kg: 98, height_cm: 165, waist_cm: 110 };
    const req = parse({ patient: { sex: "female", age_years: 40 }, anthropometry: a, activity: { pal_category: "low_active" } });
    const plan = buildCarePlan(req, { energy: energyFor({ sex: "female", age_years: 40 }, a, "low_active"), errors: {} });
    assert.deepEqual(plan.adime.diagnosis.statements.map((d) => d.code), ["NC-3.3"]);
    const rx = plan.adime.intervention.prescription;
    assert.equal(rx.energy_kcal, rx.estimated_needs_kcal - 500);
    assert.equal(rx.protein_g_per_kg, 0.8);
    assert.equal(plan.adime.assessment.refeeding_risk, null);
    assert.ok(plan.warnings.some((w) => /adjusted body weight/.test(w)));
  });
  test("a well-nourished adult gets no diagnosis and says so", () => {
    const a = { weight_kg: 64, height_cm: 168 };
    const req = parse({ patient: { sex: "male", age_years: 30 }, anthropometry: a, activity: { pal_category: "active" } });
    const plan = buildCarePlan(req, { energy: energyFor({ sex: "male", age_years: 30 }, a, "active"), errors: {} });
    assert.equal(plan.adime.diagnosis.none_identified, true);
    assert.match(plan.note.text, /No nutrition diagnosis identified/);
  });
  test("abnormal labs give NC-2.2 and micronutrient gaps give mineral and vitamin diagnoses", () => {
    const a = { weight_kg: 60, height_cm: 165 };
    const req = parse({ patient: { sex: "female", age_years: 28 }, anthropometry: a, biochemistry: [{ analyte: "haemoglobin", value: 8, unit: "g/dL" }] });
    const parts = {
      energy: energyFor({ sex: "female", age_years: 28 }, a),
      biochem: { summary: { headline: "1 result" }, results: [{ analyte: "haemoglobin", status: "low", value: 8, unit: "g/dL" }] },
      diet: { days_assessed: 3, summary: { headline: "gaps", gap_counts: {}, priority_gaps: [
        { nutrient: "iron", label: "Iron", gap_level: "likely_inadequate", confidence: "high", percent_of_target: 40 },
        { nutrient: "vita", label: "Vitamin A", gap_level: "likely_inadequate", confidence: "high", percent_of_target: 30 },
        { nutrient: "zinc", label: "Zinc", gap_level: "likely_inadequate", confidence: "low", percent_of_target: 20 } ] } },
      errors: {},
    };
    const plan = buildCarePlan(req, parts);
    const codes = plan.adime.diagnosis.statements.map((d) => d.code);
    assert.deepEqual(codes, ["NC-2.2", "NI-55.1", "NI-54.1"]);
    assert.doesNotMatch(JSON.stringify(plan.adime.diagnosis.statements), /Zinc/);
    assert.match(JSON.stringify(plan.adime.intervention.strategies), /bonongwe/);
  });
  test("NFPE criteria met give NI-5.2", () => {
    const a = { weight_kg: 52, height_cm: 170 };
    const req = parse({ patient: { sex: "male", age_years: 60 }, anthropometry: a });
    const plan = buildCarePlan(req, { energy: energyFor({ sex: "male", age_years: 60 }, a), nfpe: { aspen: { status: "severe_malnutrition_criteria_met", summary: "2 characteristics meet the severe criteria", context: "chronic illness" }, sites: { flagged: 2 } }, errors: {} });
    const d = plan.adime.diagnosis.statements.find((x) => x.code === "NI-5.2");
    assert.equal(d.severity, "severe");
  });
  test("kidney disease points to the renal module", () => {
    const a = { weight_kg: 60, height_cm: 165 };
    const req = parse({ patient: { sex: "male", age_years: 50 }, anthropometry: a, clinical: { conditions: ["CKD stage 4"] } });
    const plan = buildCarePlan(req, { energy: energyFor({ sex: "male", age_years: 50 }, a), errors: {} });
    assert.equal(plan.adime.intervention.specialist_modules[0].use, "POST /renal-nutrition/plan");
  });
});

describe("buildCarePlan, children", () => {
  test("acute malnutrition: NI-5.2, no kcal figure, CMAM pathway", () => {
    const req = parse({ patient: { sex: "female", age_months: 20, setting: "community" }, anthropometry: { weight_kg: 7.2, height_cm: 78, muac_mm: 110 } });
    const growth = { indicators: {}, not_assessed: [], attention: [{ indicator: "weight_for_length_height", status: "severe wasting", severity: "severe", z_score: -3.4 }], acute_malnutrition_signals: { level: "severe", reasons: ["weight-for-length/height z -3.4 (below -3)", "MUAC 11 cm (below 11.5 cm)"] } };
    const energy = computeEnergyRequirements({ sex: "female", age_months: 20, weight_kg: 7.2, height_cm: 78 }).data;
    const plan = buildCarePlan(req, { growth, energy, errors: {} });
    assert.equal(plan.adime.diagnosis.statements[0].code, "NI-5.2");
    assert.equal(plan.adime.diagnosis.statements[0].severity, "severe");
    assert.equal(plan.adime.intervention.prescription.energy_kcal, null);
    assert.match(JSON.stringify(plan.adime.intervention.strategies), /CMAM/);
    assert.equal(plan.adime.monitoring_evaluation.next_review, "weekly");
  });
  test("a growth lookup failure is reported, not fatal", () => {
    const req = parse({ patient: { sex: "male", age_years: 8 }, anthropometry: { weight_kg: 25, height_cm: 128 } });
    const plan = buildCarePlan(req, { energy: computeEnergyRequirements({ sex: "male", age_years: 8, weight_kg: 25, height_cm: 128, pal_category: "sedentary" }).data, errors: { growth: "WHO tables unreachable" } });
    assert.ok(plan.sections_unavailable.some((x) => x.section === "growth"));
    assert.ok(plan.adime.intervention.prescription.energy_kcal > 1000);
  });
});

test("reference lists the sections", () => {
  assert.ok(carePlanReference().data.sections.anthropometry);
});
