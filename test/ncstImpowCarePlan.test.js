import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { ncstAssessment, onRutfRation } from "../src/ncstCarePlan.js";
import { rutfRation, impowMedicines } from "../src/impowCarePlan.js";

const req = (extra = {}, patient = {}) => ({ patient: { child: false, ...patient }, anthro: { ...extra }, clinical: { conditions: ["HIV"] } });

describe("NCST classification", () => {
  test("weight loss over 10% is severe even with a moderate BMI", () => {
    const r = ncstAssessment(req(), { bmi: 16.02, lossPct: 18 });
    assert.equal(r.classification, "severe_undernutrition");
    assert.equal(onRutfRation(r), true);
  });
  test("pregnant women never go on RUTF", () => {
    const r = ncstAssessment(req({ muacMm: 185 }, { pregnancy: { trimester: 2 } }), { bmi: null, lossPct: null });
    assert.equal(r.classification, "severe_undernutrition");
    assert.equal(onRutfRation(r), false);
  });
  test("moderate, and nothing without HIV or TB", () => {
    assert.equal(ncstAssessment(req(), { bmi: 17, lossPct: null }).classification, "moderate_undernutrition");
    assert.equal(ncstAssessment({ ...req(), clinical: { conditions: [] } }, { bmi: 15, lossPct: 20 }), null);
  });
});

describe("IMPOW outpatient figures", () => {
  test("RUTF Table 21", () => {
    assert.deepEqual(rutfRation(8), { per_day: 3, per_week: 21 });
    assert.equal(rutfRation(2.9), null);
  });
  test("medicines by weight and age", () => {
    assert.match(impowMedicines(18, 8), /amoxicillin 250 mg.*half a 400 mg.*200,000 IU/);
    assert.match(impowMedicines(8, 7), /100,000 IU/);
    assert.doesNotMatch(impowMedicines(8, 7), /albendazole/);
  });
});
