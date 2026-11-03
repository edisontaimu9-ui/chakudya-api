// Tests for src/carePlanGaps.js through POST /care-plan/adime's pure builders. Engines are stubbed through `parts`.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { parseCarePlanRequest, buildCarePlan } from "../src/carePlan.js";
import { inputQualityWarnings, dataCompleteness } from "../src/carePlanGaps.js";

const run = (body, parts = {}) => {
  const r = parseCarePlanRequest(body);
  assert.ok(r.ok, r.error);
  return buildCarePlan(r.data, { errors: {}, ...parts });
};
const ids = (list) => list.map((x) => x.id);
const adult = (extra = {}) => ({ patient: { sex: "female", age_years: 34, ...(extra.patient ?? {}) }, anthropometry: { weight_kg: 60, height_cm: 165, ...(extra.anthropometry ?? {}) }, ...Object.fromEntries(Object.entries(extra).filter(([k]) => !["patient", "anthropometry"].includes(k))) });

describe("response shape and compatibility", () => {
  test("new fields are added and the old ones are untouched", () => {
    const plan = run(adult());
    assert.ok(Array.isArray(plan.missing_information));
    assert.ok(Array.isArray(plan.clinical_warnings));
    assert.equal(typeof plan.data_completeness.essential_missing, "number");
    for (const k of ["adime", "note", "assumptions", "warnings", "sections_unavailable", "sources", "disclaimer", "status", "subject"]) assert.ok(k in plan, k);
    assert.ok(plan.warnings.every((w) => typeof w === "string"));
  });
  test("every gap and warning has the documented shape", () => {
    const plan = run(adult({ patient: { setting: "hospital" } }));
    for (const m of plan.missing_information) {
      assert.ok(["essential", "important", "useful"].includes(m.importance), m.id);
      assert.equal(m.status, "not_provided");
      assert.ok(m.item && m.why && "supply_as" in m && m.domain);
    }
    for (const x of plan.clinical_warnings) {
      assert.ok(["critical", "high", "moderate", "info"].includes(x.severity), x.id);
      assert.ok(x.id && x.message && Array.isArray(x.basis) && x.domain);
    }
  });
  test("warnings are ordered most severe first; gaps essential first", () => {
    const plan = run(adult({ patient: { setting: "hospital" }, anthropometry: { weight_kg: 38, height_cm: 160, usual_weight_kg: 50, weight_loss_days: 60 } }));
    const sev = { critical: 0, high: 1, moderate: 2, info: 3 };
    const s = plan.clinical_warnings.map((x) => sev[x.severity]);
    assert.deepEqual(s, [...s].sort((a, b) => a - b));
    const rk = { essential: 0, important: 1, useful: 2 };
    const r = plan.missing_information.map((x) => rk[x.importance]);
    assert.deepEqual(r, [...r].sort((a, b) => a - b));
  });
  test("the note lists urgent warnings and non-minor gaps", () => {
    const plan = run(adult({ patient: { setting: "hospital" }, anthropometry: { weight_kg: 38, height_cm: 160, usual_weight_kg: 50, weight_loss_days: 60 } }));
    assert.match(plan.note.text, /## Clinical warnings/);
    assert.match(plan.note.text, /## Missing information \(not assumed\)/);
  });
});

describe("nothing is fabricated", () => {
  test("a bare request reports gaps and never says none or normal", () => {
    const plan = run(adult());
    const text = JSON.stringify(plan.missing_information);
    assert.ok(ids(plan.missing_information).includes("symptoms"));
    assert.ok(ids(plan.missing_information).includes("biochemistry"));
    assert.ok(ids(plan.missing_information).includes("nfpe"));
    assert.ok(ids(plan.missing_information).includes("dietary_intake"));
    assert.ok(ids(plan.missing_information).includes("conditions"));
    assert.doesNotMatch(text, /\bno symptoms\b/i);
    assert.doesNotMatch(text.replace(/not assumed normal/gi, ""), /\bnormal\b/i);
    assert.equal(plan.adime.assessment.client_history.symptoms.length, 0);
    assert.equal(plan.adime.assessment.client_history.appetite, null);
  });
  test("an empty list counts as provided: none reported", () => {
    const plan = run(adult({ clinical: { symptoms: [], conditions: [] } }));
    assert.ok(!ids(plan.missing_information).includes("symptoms"));
    assert.ok(!ids(plan.missing_information).includes("conditions"));
  });
  test("a complete-ish request has fewer gaps than a bare one", () => {
    const bare = run(adult());
    const full = run(adult({ clinical: { symptoms: [], conditions: [], appetite: "good" }, diet: { days: [{}, {}, {}] } }));
    assert.ok(full.missing_information.length < bare.missing_information.length);
  });
  test("completeness never claims completeness", () => {
    assert.equal(dataCompleteness([]).status, "no_gaps_found_in_checked_areas");
    assert.match(dataCompleteness([]).note, /not proof/);
    assert.equal(dataCompleteness([{ importance: "essential" }]).status, "essential_information_missing");
  });
});

describe("missing information by domain", () => {
  const hosp = (extra = {}) => adult({ patient: { setting: "hospital" }, ...extra });
  test("dietary intake and refeeding gaps are essential in a hospital patient with weight loss", () => {
    const plan = run(hosp({ anthropometry: { weight_kg: 41, height_cm: 160, usual_weight_kg: 50, weight_loss_days: 91 }, diet: { energy_kcal: 700, protein_g: 25 } }));
    const g = Object.fromEntries(plan.missing_information.map((m) => [m.id, m]));
    assert.equal(g.intake_duration.importance, "essential");
    assert.equal(g.baseline_potassium.importance, "essential");
    assert.equal(g.baseline_potassium.domain, "biochemical");
    assert.equal(g.baseline_potassium.source, "refeeding_screen");
    assert.ok(g.dietary_intake_days);
  });
  test("weight loss without a timeframe is essential, and intent is asked", () => {
    const plan = run(adult({ anthropometry: { weight_kg: 50, usual_weight_kg: 60 } }));
    const g = ids(plan.missing_information);
    assert.ok(g.includes("weight_loss_days"));
    assert.ok(g.includes("weight_loss_intent"));
    assert.equal(plan.missing_information.find((m) => m.id === "weight_loss_days").importance, "essential");
  });
  test("missing height is essential and says what it blocks", () => {
    const plan = run({ patient: { sex: "male", age_years: 40 }, anthropometry: { weight_kg: 70 } });
    const h = plan.missing_information.find((m) => m.id === "height");
    assert.equal(h.importance, "essential");
    assert.match(h.why, /BMI/);
  });
  test("children: oedema not checked, MUAC missing, height missing", () => {
    const plan = run({ patient: { sex: "female", age_months: 30 }, anthropometry: { weight_kg: 9 } });
    const g = ids(plan.missing_information);
    for (const id of ["oedema_assessed", "muac", "height"]) assert.ok(g.includes(id), id);
    assert.ok(!ids(run({ patient: { sex: "female", age_months: 30 }, anthropometry: { weight_kg: 9, oedema: false, muac_mm: 140, height_cm: 90 } }).missing_information).includes("oedema_assessed"));
  });
  test("a meal plan with no avoid list asks about allergies", () => {
    assert.ok(ids(run(adult({ meal_plan: true })).missing_information).includes("food_allergy_restrictions"));
    assert.ok(!ids(run(adult({ meal_plan: { avoid: ["groundnuts"] } })).missing_information).includes("food_allergy_restrictions"));
  });
  test("swallowing is asked for older adults and neurological conditions when symptoms were not given", () => {
    assert.ok(ids(run({ patient: { sex: "male", age_years: 72 }, anthropometry: { weight_kg: 60, height_cm: 168 } }).missing_information).includes("swallowing"));
    assert.ok(ids(run(adult({ clinical: { conditions: ["stroke"] } })).missing_information).includes("swallowing"));
    assert.ok(!ids(run({ patient: { sex: "male", age_years: 72 }, anthropometry: { weight_kg: 60, height_cm: 168 }, clinical: { symptoms: [] } }).missing_information).includes("swallowing"));
  });
  test("condition-specific labs are asked for when the condition is listed", () => {
    const labs = { results: [{ analyte: "sodium", value: 140, unit: "mmol/l", status: "normal" }] };
    const plan = run(adult({ clinical: { conditions: ["type 2 diabetes", "CKD stage 4"] }, biochemistry: [{ analyte: "sodium", value: 140, unit: "mmol/l" }] }), { biochem: labs });
    const g = ids(plan.missing_information);
    assert.ok(g.includes("lab_glucose_control"));
    assert.ok(g.includes("lab_kidney"));
    assert.ok(g.includes("lab_dates"));
    assert.ok(!g.includes("biochemistry"));
  });
  test("medications are listed as a gap that this endpoint cannot take", () => {
    const m = run(adult({ patient: { setting: "hospital" } })).missing_information.find((x) => x.id === "medications");
    assert.equal(m.supply_as, null);
    assert.match(m.note, /not read/);
  });
  test("pregnancy status and trimester", () => {
    assert.ok(ids(run(adult()).missing_information).includes("pregnancy_status"));
    assert.ok(!ids(run(adult({ patient: { pregnancy: { trimester: 2 } } })).missing_information).includes("pregnancy_status"));
    assert.ok(ids(run(adult({ patient: { pregnancy: {} } })).missing_information).includes("trimester"));
    assert.ok(!ids(run({ patient: { sex: "male", age_years: 30 }, anthropometry: { weight_kg: 70, height_cm: 175 } }).missing_information).includes("pregnancy_status"));
  });
  test("NFPE: absent is a gap, insufficient data is essential, partial lists what was not assessed", () => {
    assert.ok(ids(run(adult()).missing_information).includes("nfpe"));
    const insuff = run(adult({ nfpe: { aspen: { context: "chronic" } } }), { nfpe: { aspen: { status: "insufficient_data", characteristics: [{}], not_assessed: ["body_fat", "muscle_mass"] } } });
    assert.equal(insuff.missing_information.find((m) => m.id === "nfpe_insufficient").importance, "essential");
    const partial = run(adult({ nfpe: { aspen: { context: "chronic" } } }), { nfpe: { aspen: { status: "criteria_not_met", characteristics: [{}, {}], not_assessed: ["muscle_mass", "grip_strength", "energy_intake"] } } });
    const g = partial.missing_information.find((m) => m.id === "nfpe_not_assessed");
    assert.deepEqual(g.not_assessed, ["muscle_mass", "grip_strength"]);
    assert.ok(!ids(partial.missing_information).includes("nfpe"));
  });
});

describe("clinical warnings", () => {
  test("severe weight loss, underweight, low intake, provisional energy, missing essentials", () => {
    const plan = run(adult({ patient: { setting: "hospital" }, anthropometry: { weight_kg: 41, height_cm: 160, usual_weight_kg: 50, weight_loss_days: 91 }, diet: { energy_kcal: 600, protein_g: 20 } }));
    const g = ids(plan.clinical_warnings);
    for (const id of ["weight_loss_severe", "bmi_underweight", "energy_provisional", "essential_information_missing", "refeeding_risk"]) assert.ok(g.includes(id), id);
    assert.ok(g.includes("intake_very_low") || g.includes("intake_low"));
    const w = plan.clinical_warnings.find((x) => x.id === "weight_loss_severe");
    assert.ok(w.basis.some((b) => /loss/.test(b)));
  });
  test("refeeding not excluded when criteria cannot be graded", () => {
    const plan = run(adult({ patient: { setting: "hospital" }, clinical: { appetite: "poor" } }));
    const x = plan.clinical_warnings.find((w) => w.id === "refeeding_not_excluded");
    assert.ok(x);
    assert.equal(x.severity, "high");
    assert.ok(x.basis.length > 0);
  });
  test("swallowing and bleeding symptoms are high severity and quote the symptom", () => {
    const plan = run(adult({ clinical: { symptoms: ["difficulty swallowing solids", "black stools"] }, meal_plan: true }));
    const sw = plan.clinical_warnings.find((x) => x.id === "swallowing_difficulty");
    assert.equal(sw.severity, "high");
    assert.deepEqual(sw.basis, ["difficulty swallowing solids"]);
    assert.match(sw.action, /not texture-modified/);
    assert.equal(plan.clinical_warnings.find((x) => x.id === "possible_gi_bleeding").severity, "high");
  });
  test("ongoing vomiting points at electrolytes and says when no labs were supplied", () => {
    const x = run(adult({ clinical: { symptoms: ["persistent vomiting"] } })).clinical_warnings.find((w) => w.id === "fluid_electrolyte_loss");
    assert.match(x.action, /No laboratory results/);
  });
  test("low electrolytes from the lab engine become a high warning", () => {
    const biochem = { results: [{ analyte: "potassium", value: 2.8, unit: "mmol/l", status: "low" }, { analyte: "haemoglobin", value: 9, unit: "g/dl", status: "low" }] };
    const plan = run(adult({ biochemistry: [{ analyte: "potassium", value: 2.8, unit: "mmol/l" }, { analyte: "haemoglobin", value: 9, unit: "g/dl" }] }), { biochem });
    assert.equal(plan.clinical_warnings.find((x) => x.id === "low_electrolytes").severity, "high");
    assert.equal(plan.clinical_warnings.find((x) => x.id === "results_outside_range").severity, "info");
  });
  test("child with oedema is critical", () => {
    const plan = run({ patient: { sex: "female", age_months: 30 }, anthropometry: { weight_kg: 9, height_cm: 85, oedema: true } });
    assert.equal(plan.clinical_warnings.find((x) => x.id === "child_acute_malnutrition").severity, "critical");
    assert.equal(plan.clinical_warnings[0].severity, "critical");
  });
  test("pregnancy with low BMI", () => {
    const plan = run(adult({ patient: { pregnancy: { trimester: 2 } }, anthropometry: { weight_kg: 45, height_cm: 165 } }));
    assert.ok(ids(plan.clinical_warnings).includes("pregnancy_low_weight"));
  });
  test("a healthy simple request raises no high or critical warning", () => {
    const plan = run(adult({ clinical: { symptoms: [], conditions: [], appetite: "good" } }));
    assert.ok(!plan.clinical_warnings.some((x) => x.severity === "high" || x.severity === "critical"));
  });
});

describe("input quality (never an error)", () => {
  const warn = (body) => { const r = parseCarePlanRequest(body); assert.ok(r.ok, r.error); return r.data.inputWarnings; };
  test("a misspelt field is reported, not silently dropped", () => {
    const w = warn(adult({ anthropometry: { weigth_loss_pct: 8 } }));
    assert.ok(ids(w).includes("unrecognised_field:anthropometry.weigth_loss_pct"));
    assert.ok(ids(warn(adult({ symptomz: [] }))).includes("unrecognised_field:symptomz"));
  });
  test("a yes/no field sent as text is flagged high and read as not reported", () => {
    const body = adult({ anthropometry: { oedema: "yes" } });
    assert.equal(warn(body).find((x) => x.id === "not_boolean:anthropometry.oedema").severity, "high");
    assert.equal(parseCarePlanRequest(body).data.anthro.oedema, false);
  });
  test("lab rows without a unit, and duplicate analytes", () => {
    const w = warn(adult({ biochemistry: [{ analyte: "sodium", value: 130 }, { analyte: "Sodium", value: 131, unit: "mmol/l" }] }));
    assert.ok(ids(w).includes("lab_unit_missing:sodium"));
    assert.ok(ids(w).includes("lab_duplicate:sodium"));
  });
  test("contradictory weight history", () => {
    assert.ok(ids(warn(adult({ anthropometry: { weight_kg: 54, usual_weight_kg: 60, weight_loss_pct: 20 } }))).includes("weight_loss_inconsistent"));
    assert.ok(ids(warn(adult({ anthropometry: { weight_kg: 60, usual_weight_kg: 55, weight_loss_pct: 8 } }))).includes("weight_loss_but_usual_not_higher"));
    assert.ok(!ids(warn(adult({ anthropometry: { weight_kg: 54, usual_weight_kg: 60, weight_loss_pct: 10 } }))).includes("weight_loss_inconsistent"));
  });
  test("implausible adult height or BMI", () => {
    assert.ok(ids(warn(adult({ anthropometry: { weight_kg: 60, height_cm: 65 } }))).includes("adult_height_low"));
    assert.ok(ids(warn(adult({ anthropometry: { weight_kg: 300, height_cm: 150 } }))).includes("bmi_implausible"));
  });
  test("input warnings reach clinical_warnings and no old validation changed", () => {
    const plan = run(adult({ anthropometry: { weigth_loss_pct: 8 } }));
    assert.ok(plan.clinical_warnings.some((x) => x.domain === "data_quality"));
    assert.match(parseCarePlanRequest({}).error, /anthropometry/);
    assert.match(parseCarePlanRequest({ patient: { sex: "male", age_years: 30 }, anthropometry: { weight_kg: 60 }, biochemistry: [] }).error, /biochemistry/);
  });
  test("inputQualityWarnings tolerates junk", () => {
    assert.deepEqual(inputQualityWarnings(null, null), []);
    assert.deepEqual(inputQualityWarnings("x", null), []);
    assert.doesNotThrow(() => inputQualityWarnings({ biochemistry: [null, 5, "x"], anthropometry: "bad" }, null));
  });
});
