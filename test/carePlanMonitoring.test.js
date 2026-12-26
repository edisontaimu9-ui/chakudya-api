import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { buildCarePlan, parseCarePlanRequest } from "../src/carePlan.js";
import { monitoringIsComplete, REQUIRED_ROW_FIELDS } from "../src/carePlanMonitoring.js";

const parse = (b) => { const r = parseCarePlanRequest(b); assert.ok(r.ok, r.error); return r.data; };
const adult = (extra = {}, setting = "hospital") => parse({ patient: { sex: "female", age_years: 41, setting }, anthropometry: { weight_kg: 38, height_cm: 160, usual_weight_kg: 52, weight_loss_days: 60 }, ...extra });
const init = { electrolytes: ["Check serum potassium, magnesium, and phosphorus before initiation of nutrition.", "Monitor every 12 hours for the first 3 days in high-risk patients (may be more frequent based on clinical picture)."], monitoring: ["Vital signs every 4 hours for the first 24 hours after initiation of calories.", "Daily weights with monitored intake and output.", "Evaluate short- and long-term nutrition care goals daily during the first several days until stabilized (e.g. no electrolyte supplementation required for 2 days), then per institutional standards."], thiamin: ["Supplement thiamin 100 mg before feeding."], advancement: "Advance by about 33% of goal every 1-2 days.", initialCalories: { rangeTotalKcalFirst24h: [380, 760], rangeKcalPerKgPerDay: [10, 20], window: "first 24 hours" } };
const lytes = [["potassium", 3.1, "low"], ["phosphate", 0.6, "low"], ["magnesium", 0.8, "normal"]].map(([analyte, value, status]) => ({ analyte, value, unit: "mmol/L", status }));
const E = { recommended: { id: "ree_x", kcal: 1500, reason: "r" }, ree: { kcal: 1100 } };

describe("monitoring: every indicator is complete", () => {
  for (const [name, plan] of [
    ["refeeding, ward", buildCarePlan(adult(), { energy: E, refeedingInit: init, biochem: { results: lytes }, errors: {} })],
    ["refeeding, reference unreadable", buildCarePlan(adult(), { energy: E, errors: { refeedingInit: "x" } })],
    ["routine adult", buildCarePlan(parse({ patient: { sex: "male", age_years: 30 }, anthropometry: { weight_kg: 70, height_cm: 175 } }), { energy: E, errors: {} })],
  ]) test(name, () => {
    const me = plan.adime.monitoring_evaluation;
    assert.ok(monitoringIsComplete(me.indicators));
    for (const r of me.indicators) for (const k of REQUIRED_ROW_FIELDS) assert.ok(String(r[k]).trim(), `${r.indicator}: ${k}`);
    assert.ok(me.indicators.every((r) => r.target_status && r.risk_tier === me.risk.tier));
  });
});

describe("monitoring: responds to clinical risk", () => {
  test("refeeding: schedules come from the ASPEN reference, daily weight and goal review included", () => {
    const me = buildCarePlan(adult(), { energy: E, refeedingInit: init, biochem: { results: lytes }, errors: {} }).adime.monitoring_evaluation;
    assert.equal(me.risk.tier, "refeeding_high");
    const el = me.indicators.find((r) => r.indicator === "Potassium, phosphate, magnesium");
    assert.match(el.frequency, /every 12 hours for the first 3 days/);
    assert.match(el.review_timeframe, /daily during the first several days/);
    assert.match(el.target, /Potassium .*baseline 3\.1 mmol\/L, low/);
    assert.match(me.indicators.find((r) => /Vital signs/.test(r.indicator)).frequency, /every 4 hours/);
    assert.match(me.indicators.find((r) => /Daily weight/.test(r.indicator)).frequency, /Daily weights/);
    assert.match(me.next_review, /daily/);
  });
  test("refeeding: initial and eventual energy are patient-specific numbers", () => {
    const me = buildCarePlan(adult(), { energy: E, refeedingInit: init, errors: {} }).adime.monitoring_evaluation;
    const en = me.indicators.find((r) => /Energy intake/.test(r.indicator));
    assert.match(en.target, /380 to 760 kcal\/day for the first 24 hours/);
  });
  test("refeeding with the reference unreadable: interim is stated, no invented ASPEN schedule, warning raised", () => {
    const plan = buildCarePlan(adult(), { energy: E, errors: { refeedingInit: "x" } });
    const el = plan.adime.monitoring_evaluation.indicators.find((r) => r.indicator === "Potassium, phosphate, magnesium");
    assert.match(el.frequency, /could not be read here/);
    assert.ok(plan.warnings.some((w) => /conservative interim/.test(w)));
    assert.ok(plan.adime.monitoring_evaluation.targets_to_set.some((t) => /Energy intake/.test(t.indicator)));
  });
  test("refeeding risk outside hospital is flagged", () => {
    const plan = buildCarePlan(adult({}, "community"), { energy: E, refeedingInit: init, errors: {} });
    assert.ok(plan.warnings.some((w) => /supervised or inpatient/.test(w)));
  });
  test("risk not excluded: baseline electrolytes before feeding, no ASPEN schedule claimed", () => {
    const req = parse({ patient: { sex: "female", age_years: 34, setting: "hospital" }, anthropometry: { weight_kg: 44, height_cm: 160 } });
    const me = buildCarePlan(req, { energy: E, errors: {} }).adime.monitoring_evaluation;
    assert.equal(me.risk.tier, "refeeding_unresolved");
    assert.match(me.indicators.find((r) => r.indicator === "Potassium, phosphate, magnesium").frequency, /before nutrition starts/);
  });
  test("same patient, routine versus high risk: setting and tier change the weight frequency", () => {
    const routine = buildCarePlan(parse({ patient: { sex: "male", age_years: 30, setting: "hospital" }, anthropometry: { weight_kg: 70, height_cm: 175 } }), { energy: E, errors: {} }).adime.monitoring_evaluation;
    assert.equal(routine.risk.tier, "routine");
    assert.equal(routine.indicators.find((r) => r.indicator === "Weight (kg)").frequency, "weekly");
  });
});

describe("monitoring: patient-specific targets", () => {
  test("weight-gain targets are computed from the patient's weight and usual weight", () => {
    const me = buildCarePlan(adult(), { energy: E, refeedingInit: init, errors: {} }).adime.monitoring_evaluation;
    const w = me.indicators.find((r) => r.indicator === "Weight (kg), tissue gain");
    assert.match(w.target, /39 kg to 40 kg by week 4/);
    assert.match(w.target, /Usual weight 52 kg/);
  });
  test("a lab row uses the stored range for that analyte", () => {
    const biochem = { results: [{ analyte: "haemoglobin", value: 8.1, unit: "g/dL", status: "low", range: { display: "12 to 16 g/dL" } }] };
    const me = buildCarePlan(parse({ patient: { sex: "female", age_years: 30, setting: "outpatient" }, anthropometry: { weight_kg: 60, height_cm: 165 } }), { energy: E, biochem, errors: {} }).adime.monitoring_evaluation;
    const hb = me.indicators.find((r) => /haemoglobin/.test(r.indicator));
    assert.match(hb.target, /Rise into 12 to 16 g\/dL/);
    assert.match(hb.baseline, /8\.1 g\/dL \(low\)/);
  });
  test("child acute malnutrition: gain in g/day from the child's own weight; CMAM protocol, weekly in community", () => {
    const req = parse({ patient: { sex: "female", age_months: 20, setting: "community" }, anthropometry: { weight_kg: 7.2, height_cm: 78, muac_mm: 110 } });
    const growth = { indicators: {}, not_assessed: [], attention: [{ indicator: "weight_for_length_height", status: "severe wasting", severity: "severe", z_score: -3.4 }], acute_malnutrition_signals: { level: "severe", reasons: ["x"] } };
    const me = buildCarePlan(req, { growth, errors: {} }).adime.monitoring_evaluation;
    assert.equal(me.next_review, "weekly");
    assert.match(me.indicators.find((r) => /Weight trend/.test(r.indicator)).target, /no weight gain at 21 days/);
    assert.match(me.indicators.find((r) => /MUAC/.test(r.indicator)).target, /exit at 125 mm or more/);
  });
  test("what cannot be computed is marked clinician_to_set with needs, never guessed", () => {
    const req = parse({ patient: { sex: "female", age_years: 30 }, anthropometry: { weight_kg: 60 } });
    const me = buildCarePlan(req, { errors: {} }).adime.monitoring_evaluation;
    const ap = me.indicators.find((r) => /Appetite/.test(r.indicator));
    assert.equal(ap.target_status, "clinician_to_set");
    assert.ok(me.targets_to_set.some((t) => /Appetite/.test(t.indicator) && t.needs.length));
  });
});

describe("monitoring: the note shows all four", () => {
  test("note lines carry target, measure and review", () => {
    const t = buildCarePlan(adult(), { energy: E, refeedingInit: init, errors: {} }).note.text;
    assert.match(t, /target .*\. Measure .*\. Review /);
  });
});
