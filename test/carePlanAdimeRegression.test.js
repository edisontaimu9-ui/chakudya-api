// Regression tests for POST /care-plan/adime, run end to end through the Worker entry point.
//
// Supabase is faked from the repo's own seed files (test/helpers/carePlanFixtures.js): the adult biochemistry reference, the ASPEN refeeding
// reference and the NCP diagnosis terminology (parsed from sql/017), so lab flags, refeeding figures and diagnosis codes are the real ones.
//
// Calculations are checked against independent arithmetic written in this file (BMI, IOM EER equations, weight-loss %, kcal/kg), not against
// the engine's own helpers. Tests marked `todo` document known gaps: they describe the behaviour a clinician would expect, fail today, and do
// not fail the run. Remove the `todo` when the engine is fixed.
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { clearBiochemistryReferenceCache } from "../src/biochemistryInterpret.js";
import { clearRefeedingReferenceCache } from "../src/refeedingNutrition.js";
import { makeFetch } from "./helpers/carePlanFixtures.js";

// ── harness ──────────────────────────────────────────────────────────────

const realFetch = globalThis.fetch;
globalThis.caches = { default: { match: async () => undefined, put: async () => {}, delete: async () => false } };
let fetchCalls = [];
const useSupabase = (opts) => {
  const inner = makeFetch(opts);
  globalThis.fetch = async (input, init) => { fetchCalls.push({ url: String(input), method: (init?.method ?? "GET").toUpperCase() }); return inner(input, init); };
};
before(() => useSupabase());
beforeEach(() => { clearBiochemistryReferenceCache(); clearRefeedingReferenceCache(); fetchCalls = []; useSupabase(); });
after(() => { globalThis.fetch = realFetch; });

const kv = new Map();
const env = { SUPABASE_URL: "https://x.supabase.co", SUPABASE_KEY: "svc", ADMIN_API_KEY: "root-secret", RATE_LIMIT_KV: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, v); } } };
const ctx = { waitUntil: () => {} };
let ip = 10;
const call = (method, path, body, token = "root-secret", raw) =>
  worker.fetch(new Request("https://api.test" + path, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json", "CF-Connecting-IP": `10.77.${Math.floor(ip / 250)}.${ip++ % 250}` },
    body: raw !== undefined ? raw : body === undefined || body === null ? undefined : JSON.stringify(body),
  }), env, ctx);
const post = async (body) => { const res = await call("POST", "/care-plan/adime", body); return { status: res.status, body: await res.json() }; };
const ok = async (body) => { const r = await post(body); assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 400)); return r.body.data; };

const codes = (d) => d.adime.diagnosis.statements.map((s) => s.code);
const dx = (d, code) => d.adime.diagnosis.statements.find((s) => s.code === code);
const cw = (d, id) => d.clinical_warnings.find((w) => w.id === id);
const missingIds = (d) => d.missing_information.map((m) => m.id);
const r1 = (x) => Math.round((x + Number.EPSILON) * 10) / 10;

// Independent arithmetic (IOM 2005 equations, Krause 16th ed. ch. 2).
const bmi = (kg, cm) => r1(kg / ((cm / 100) ** 2));
const lossPct = (usual, now) => r1(((usual - now) / usual) * 100);
const eerMen19 = (age, kg, cm, pa) => Math.round(662 - 9.53 * age + pa * (15.91 * kg + 539.6 * (cm / 100)));
const eerWomen19 = (age, kg, cm, pa) => Math.round(354 - 6.91 * age + pa * (9.36 * kg + 726 * (cm / 100)));
const teeWomenOverweight19 = (age, kg, cm, pa) => Math.round(448 - 7.95 * age + pa * (11.4 * kg + 619 * (cm / 100)));

// ── the seven clinical scenarios ─────────────────────────────────────────

const SEVERE = {
  patient: { name: "Severe Malnutrition", sex: "male", age_years: 38, setting: "hospital" },
  anthropometry: { weight_kg: 38, height_cm: 172, usual_weight_kg: 55, weight_loss_days: 91, weight_loss_intentional: false },
  clinical: { conditions: [], symptoms: ["poor appetite"], appetite: "poor", context: "chronic" },
  diet: { energy_kcal: 600, protein_g: 20 },
};
const HIV = {
  patient: { sex: "female", age_years: 34, setting: "hospital" },
  anthropometry: { weight_kg: 41, height_cm: 160, usual_weight_kg: 50, weight_loss_days: 91, weight_loss_intentional: false },
  clinical: { conditions: ["advanced HIV"], appetite: "poor", symptoms: ["chronic diarrhoea"], context: "chronic" },
  diet: { energy_kcal: 700, protein_g: 25 },
};
const CKD = {
  patient: { sex: "male", age_years: 58, setting: "outpatient" },
  anthropometry: { weight_kg: 70, height_cm: 170 },
  clinical: { conditions: ["CKD stage 4"], symptoms: [], appetite: "fair" },
  biochemistry: [{ analyte: "creatinine", value: 450, unit: "umol/L" }, { analyte: "potassium", value: 5.9, unit: "mmol/L" }, { analyte: "urea", value: 28, unit: "mmol/L" }],
};
const DIABETES = {
  patient: { sex: "female", age_years: 52, setting: "outpatient" },
  anthropometry: { weight_kg: 88, height_cm: 160, waist_cm: 104 },
  clinical: { conditions: ["type 2 diabetes"], symptoms: [], appetite: "good" },
  biochemistry: [{ analyte: "glucose", value: 16.5, unit: "mmol/L" }, { analyte: "HbA1c", value: 10.2, unit: "%" }],
};
const REFEEDING = {
  patient: { sex: "male", age_years: 45, setting: "hospital" },
  anthropometry: { weight_kg: 40, height_cm: 175, usual_weight_kg: 62, weight_loss_days: 91, weight_loss_intentional: false },
  clinical: { conditions: [], symptoms: [], appetite: "poor", intake: { days_negligible: 10 } },
  biochemistry: [{ analyte: "potassium", value: 2.9, unit: "mmol/L" }, { analyte: "phosphate", value: 0.5, unit: "mmol/L" }, { analyte: "magnesium", value: 0.5, unit: "mmol/L" }],
};
const INCOMPLETE = { patient: { sex: "female", age_years: 30 }, anthropometry: { weight_kg: 55 } };
const NORMAL = {
  patient: { sex: "female", age_years: 30, setting: "outpatient" },
  anthropometry: { weight_kg: 62, height_cm: 165 },
  clinical: { conditions: [], symptoms: [], appetite: "good" },
  activity: { pal_category: "low_active" },
  diet: { energy_kcal: 2100, protein_g: 60 },
};
const SCENARIOS = { SEVERE, HIV, CKD, DIABETES, REFEEDING, INCOMPLETE, NORMAL };

// ── 1. adult with severe malnutrition ────────────────────────────────────

describe("1. adult with severe malnutrition", () => {
  test("anthropometry and weight history match independent arithmetic", async () => {
    const d = await ok(SEVERE);
    const a = d.adime.assessment;
    assert.equal(a.anthropometric.bmi, bmi(38, 172));
    assert.equal(a.anthropometric.bmi, 12.8);
    assert.equal(a.anthropometric.bmi_class, "severe-thinness");
    assert.equal(a.weight_history.loss_percent, lossPct(55, 38));
    assert.equal(a.weight_history.loss_percent, 30.9);
    assert.equal(a.weight_history.significance, "severe");
    assert.equal(a.weight_history.interval, "3 months");
    assert.equal(a.weight_history.intentional, false);
  });

  test("energy is the labelled provisional 30 kcal/kg figure, protein is the illness range on actual weight", async () => {
    const rx = (await ok(SEVERE)).adime.intervention.prescription;
    assert.equal(rx.estimated_needs_kcal, 30 * 38);
    assert.equal(rx.energy_kcal, 1140);
    assert.equal(rx.energy_status, "provisional_weight_based_estimate");
    assert.equal(rx.energy_is_provisional, true);
    assert.equal(rx.protein_g_per_kg, 1.25);
    assert.equal(rx.protein_g, Math.round(1.25 * 38));
    assert.deepEqual(rx.protein_g_range, [Math.round(1.0 * 38), Math.round(1.5 * 38)]);
    assert.equal(rx.goal, "weight_gain");
  });

  test("PES statements: right codes, no malnutrition diagnosis without an exam, etiology never invented", async () => {
    const d = await ok(SEVERE);
    assert.deepEqual(codes(d), ["NC-3.2", "NC-3.1", "NI-1.4", "NI-52.1"].filter((c) => codes(d).includes(c)));
    assert.ok(codes(d).includes("NC-3.2") && codes(d).includes("NC-3.1"));
    assert.ok(!codes(d).includes("NI-5.2"), "NI-5.2 needs NFPE/ASPEN characteristics and none were supplied");
    assert.match(dx(d, "NC-3.2").pes, /^Involuntary weight loss related to cause not stated \(to be confirmed by the dietitian\) as evidenced by 30.9% weight loss over 3 months; usual 55 kg, now 38 kg\.$/);
    assert.match(dx(d, "NC-3.1").pes, /^Underweight related to cause not stated \(to be confirmed by the dietitian\) as evidenced by BMI 12\.8 kg\/m2 \(severe thinness\)\.$/);
    assert.equal(dx(d, "NC-3.1").severity, "severe");
    assert.equal(dx(d, "NC-3.2").severity, "severe");
    for (const s of d.adime.diagnosis.statements) assert.equal(s.terminology.validated, true);
  });

  test("intake diagnoses rest on provisional evidence and say so", async () => {
    const d = await ok(SEVERE);
    assert.equal(dx(d, "NI-1.4").evidence_status, "provisional_only");
    assert.match(dx(d, "NI-1.4").pes, /\[provisional, to be confirmed: reported intake about 53% of estimated energy needs; poor appetite\]/);
    assert.equal(Math.round((600 / 1140) * 100), 53);
    assert.match(dx(d, "NI-52.1").pes, /reported protein about 42% of target/);
    assert.equal(Math.round((20 / 48) * 100), 42);
    assert.ok(d.warnings.some((w) => /rest only on provisional findings/.test(w)));
  });

  test("safety: refeeding risk, severe thinness and the provisional energy figure are all warned about", async () => {
    const d = await ok(SEVERE);
    assert.equal(d.adime.assessment.refeeding_risk.possible, true);
    assert.equal(d.adime.assessment.refeeding_risk.level, "significant");
    assert.equal(cw(d, "refeeding_risk").severity, "high");
    assert.equal(cw(d, "bmi_severe_thinness").severity, "high");
    assert.equal(cw(d, "energy_provisional").severity, "info");
    assert.ok(d.warnings.some((w) => /provisional weight-based estimate, not a prescription/.test(w)));
    assert.ok(d.warnings.some((w) => /baseline potassium, phosphate, magnesium are missing.*not assumed normal/.test(w)));
  });

  test("refeeding start is a fraction of the goal, from the stored ASPEN reference (10 to 20 kcal/kg)", async () => {
    const rf = (await ok(SEVERE)).adime.intervention.prescription.refeeding;
    assert.deepEqual(rf.initial.kcal_per_kg_range, [10, 20]);
    assert.deepEqual(rf.initial.energy_kcal_range, [10 * 38, 20 * 38]);
    assert.equal(rf.goal.energy_kcal, 1140);
    assert.match(rf.advancement, /33% of goal every 1-2 days/);
    assert.ok(rf.thiamin.some((t) => /thiamin 100 mg before feeding/i.test(t)));
    assert.deepEqual(rf.missing_baseline_electrolytes, ["potassium", "phosphate", "magnesium"]);
  });
});

// ── 2. advanced HIV with significant weight loss ─────────────────────────

describe("2. advanced HIV with significant weight loss", () => {
  test("weight loss and BMI calculations", async () => {
    const d = await ok(HIV);
    assert.equal(d.adime.assessment.weight_history.loss_percent, lossPct(50, 41));
    assert.equal(d.adime.assessment.weight_history.loss_percent, 18);
    assert.equal(d.adime.assessment.weight_history.significance, "severe");
    assert.equal(d.adime.assessment.anthropometric.bmi, bmi(41, 160));
    assert.equal(d.adime.assessment.anthropometric.bmi_class, "moderate-thinness");
    const rx = d.adime.intervention.prescription;
    assert.equal(rx.energy_kcal, 30 * 41);
    assert.equal(rx.protein_g, Math.round(1.25 * 41));
    assert.equal(rx.initial_energy_kcal_range[0], 10 * 41);
    assert.equal(rx.initial_energy_kcal_range[1], 20 * 41);
  });

  test("PES: weight loss and underweight are confirmed, and the HIV diagnosis is never the etiology", async () => {
    const d = await ok(HIV);
    assert.deepEqual(codes(d), ["NC-3.2", "NC-3.1", "NI-1.4", "NI-52.1"]);
    assert.equal(dx(d, "NC-3.2").pes, "Involuntary weight loss related to cause not stated (to be confirmed by the dietitian) as evidenced by 18% weight loss over 3 months; usual 50 kg, now 41 kg.");
    assert.equal(dx(d, "NC-3.2").evidence_status, "supported");
    assert.equal(dx(d, "NC-3.1").evidence_status, "supported");
    for (const s of d.adime.diagnosis.statements) assert.doesNotMatch(`${s.etiology} ${s.pes}`, /HIV/i);
    assert.deepEqual(d.adime.diagnosis.context_conditions, ["advanced HIV"]);
    assert.deepEqual(d.adime.assessment.client_history.conditions, ["advanced HIV"]);
  });

  test("a reported symptom may be the etiology, but only as reported and to be confirmed", async () => {
    const d = await ok(HIV);
    assert.match(dx(d, "NI-1.4").pes, /related to chronic diarrhoea \(reported, to be confirmed\)/);
    assert.equal(dx(d, "NI-1.4").evidence_status, "provisional_only");
    assert.match(dx(d, "NI-1.4").pes, /about 57% of estimated energy needs/);
    assert.equal(Math.round((700 / 1230) * 100), 57);
  });

  test("safety: severe loss, refeeding and incomplete data are flagged, and nothing is assumed", async () => {
    const d = await ok(HIV);
    assert.equal(cw(d, "weight_loss_severe").severity, "high");
    assert.equal(cw(d, "refeeding_risk").severity, "high");
    assert.equal(cw(d, "bmi_underweight").severity, "moderate");
    assert.equal(cw(d, "essential_information_missing").severity, "moderate");
    for (const id of ["baseline_potassium", "baseline_phosphate", "baseline_magnesium", "intake_duration"]) {
      assert.equal(d.missing_information.find((m) => m.id === id)?.importance, "essential", id);
    }
    assert.equal(d.data_completeness.status, "essential_information_missing");
  });

  test("intentional weight loss does not produce an involuntary-weight-loss diagnosis", async () => {
    const d = await ok({ ...HIV, anthropometry: { ...HIV.anthropometry, weight_loss_intentional: true } });
    assert.ok(!codes(d).includes("NC-3.2"));
  });
});

// ── 3. CKD with impaired renal function ──────────────────────────────────

describe("3. CKD with impaired renal function", () => {
  test("energy matches the IOM EER equation for a 58-year-old man, sedentary", async () => {
    const d = await ok(CKD);
    const expected = eerMen19(58, 70, 170, 1.0);
    assert.equal(expected, 2140);
    assert.equal(d.adime.intervention.prescription.estimated_needs_kcal, expected);
    assert.equal(d.adime.intervention.prescription.energy_status, "equation_based_estimate");
    assert.equal(d.adime.assessment.requirements.energy.total_energy_estimate.provisional, false);
    assert.equal(d.adime.assessment.anthropometric.bmi, bmi(70, 170));
    assert.ok(d.assumptions.some((x) => /sedentary PAL was assumed/.test(x)));
  });

  test("renal labs are read against the reference and flagged high with their values and units", async () => {
    const d = await ok(CKD);
    const out = d.adime.assessment.biochemical.outside_range;
    assert.deepEqual(out.map((x) => [x.analyte, x.status, x.value]), [["creatinine", "high", 450], ["potassium", "high", 5.9], ["urea", "high", 28]]);
    assert.ok(out.every((x) => x.unit));
  });

  test("PES: NC-2.2 names the analytes and quotes the measured values", async () => {
    const d = await ok(CKD);
    assert.deepEqual(codes(d), ["NC-2.2"]);
    const s = dx(d, "NC-2.2");
    assert.equal(s.specify, "creatinine, potassium, urea");
    assert.equal(s.evidence_status, "supported");
    assert.match(s.pes, /^Altered nutrition-related laboratory values \(creatinine, potassium, urea\) related to cause not stated \(to be confirmed by the dietitian\) as evidenced by creatinine high \(450 .+\); potassium high \(5\.9 .+\); urea high \(28 .+\)\.$/);
    assert.doesNotMatch(s.pes, /CKD|kidney|renal/i, "the condition is context, never the etiology");
  });

  test("safety: the response sends the clinician to the renal module and says the figures are general", async () => {
    const d = await ok(CKD);
    assert.deepEqual(d.adime.intervention.specialist_modules.map((m) => m.use), ["POST /renal-nutrition/plan"]);
    assert.ok(d.warnings.some((w) => /figures are general.*condition-specific module/.test(w)));
    const w = cw(d, "condition_specific_targets");
    assert.equal(w.severity, "moderate");
    assert.deepEqual(w.basis, ["kidney disease: POST /renal-nutrition/plan"]);
    assert.match(d.note.text, /The figures are general\. A condition-specific module should set the final targets/);
    assert.equal(cw(d, "results_outside_range").domain, "biochemical");
  });

  test("kidney labs are listed as missing when potassium or creatinine/eGFR is not supplied", async () => {
    const noK = await ok({ ...CKD, biochemistry: [{ analyte: "creatinine", value: 450, unit: "umol/L" }] });
    assert.ok(missingIds(noK).includes("lab_kidney"));
    assert.equal(noK.missing_information.find((m) => m.id === "lab_kidney").importance, "important");
    assert.ok(!missingIds(await ok(CKD)).includes("lab_kidney"));
  });

  test("an unreadable biochemistry reference degrades to sections_unavailable, not a 500", async () => {
    useSupabase({ biochem: false });
    const d = await ok(CKD);
    assert.ok(d.sections_unavailable.some((x) => x.section === "biochem"));
    assert.equal(d.adime.assessment.biochemical, null);
    assert.ok(!codes(d).includes("NC-2.2"), "no lab diagnosis from labs that could not be interpreted");
  });

  // Known gaps (see the summary that came with this file). Each describes what a clinician would expect.
  test("hyperkalaemia (K 5.9) is raised above 'info' severity", { todo: "results_outside_range is info; only LOW electrolytes escalate to high" }, async () => {
    const d = await ok(CKD);
    const hit = d.clinical_warnings.find((w) => ["high", "critical"].includes(w.severity) && /potassium/i.test(`${w.message} ${w.basis.join(" ")}`));
    assert.ok(hit, "expected a high-severity warning that names potassium");
  });
});

// ── 4. diabetes with hyperglycaemia ──────────────────────────────────────

describe("4. diabetes with hyperglycaemia", () => {
  test("energy matches the IOM weight-maintenance equation (BMI 25 or over), BMI and waist are used", async () => {
    const d = await ok(DIABETES);
    const expected = teeWomenOverweight19(52, 88, 160, 1.0);
    assert.equal(expected, 2028);
    assert.equal(d.adime.intervention.prescription.estimated_needs_kcal, expected);
    assert.equal(d.adime.assessment.anthropometric.bmi, bmi(88, 160));
    assert.equal(d.adime.assessment.anthropometric.bmi_class, "obesity-class-1");
    assert.equal(d.adime.assessment.anthropometric.waist_cm, 104);
  });

  test("protein is set on actual weight and the engine says so (BMI 30 or over)", async () => {
    const d = await ok(DIABETES);
    assert.equal(d.adime.intervention.prescription.protein_g, Math.round(1.25 * 88));
    assert.ok(d.warnings.some((w) => /BMI is 30 or above: protein was set on actual weight/.test(w)));
  });

  test("glucose and HbA1c are flagged high and become an NC-2.2 diagnosis with the measured values", async () => {
    const d = await ok(DIABETES);
    assert.deepEqual(d.adime.assessment.biochemical.outside_range.map((x) => [x.analyte, x.status, x.value]), [["glucose", "high", 16.5], ["hba1c", "high", 10.2]]);
    assert.deepEqual(codes(d), ["NC-3.3", "NC-2.2"]);
    assert.match(dx(d, "NC-2.2").pes, /as evidenced by glucose high \(16\.5 mmol\/l\); hba1c high \(10\.2 %\)\.$/);
    assert.match(dx(d, "NC-3.3").pes, /BMI 34\.4 kg\/m2 \(obesity class 1\); waist 104 cm above the 88 cm cut-off\.$/);
    assert.equal(dx(d, "NC-3.3").severity, "moderate");
  });

  test("safety: the diabetes module is named and the general figures are not presented as final", async () => {
    const d = await ok(DIABETES);
    assert.deepEqual(d.adime.intervention.specialist_modules.map((m) => m.use), ["POST /diabetes/plan"]);
    assert.ok(d.warnings.some((w) => /figures are general/.test(w)));
    assert.equal(cw(d, "condition_specific_targets").severity, "moderate");
  });

  test("diabetes without a glucose or HbA1c result is reported as a gap, not read as controlled", async () => {
    const d = await ok({ ...DIABETES, biochemistry: [{ analyte: "creatinine", value: 70, unit: "umol/L" }] });
    const g = d.missing_information.find((m) => m.id === "lab_glucose_control");
    assert.equal(g?.importance, "important");
    assert.match(g.why, /glycaemic control is unknown/);
  });

  test("hyperglycaemia (glucose 16.5, HbA1c 10.2) is raised above 'info' severity", { todo: "results_outside_range is info; no dedicated hyperglycaemia warning" }, async () => {
    const d = await ok(DIABETES);
    const hit = d.clinical_warnings.find((w) => ["moderate", "high", "critical"].includes(w.severity) && /glucose|hba1c/i.test(`${w.message} ${w.basis.join(" ")}`) && w.id !== "condition_specific_targets");
    assert.ok(hit, "expected a warning of at least moderate severity naming glucose or HbA1c");
  });
});

// ── 5. patient at high refeeding risk ────────────────────────────────────

describe("5. patient at high refeeding risk", () => {
  test("screen result and the low baseline electrolytes agree", async () => {
    const d = await ok(REFEEDING);
    const a = d.adime.assessment;
    assert.equal(a.anthropometric.bmi, bmi(40, 175));
    assert.equal(a.weight_history.loss_percent, lossPct(62, 40));
    assert.equal(a.refeeding_risk.possible, true);
    assert.equal(a.refeeding_risk.level, "significant");
    assert.equal(a.refeeding_screen.status, "at_risk");
    assert.deepEqual(a.refeeding_screen.missing_information.filter((m) => m.item.startsWith("baseline_")), [], "labs were supplied");
    assert.deepEqual(a.biochemical.outside_range.map((x) => [x.analyte, x.status]), [["potassium", "low"], ["phosphate", "low"], ["magnesium", "low"]]);
  });

  test("the first-24h target is 10 to 20 kcal/kg, not the goal, and advancement is stepwise", async () => {
    const rx = (await ok(REFEEDING)).adime.intervention.prescription;
    assert.deepEqual(rx.initial_energy_kcal_range, [400, 800]);
    assert.deepEqual(rx.initial_energy_kcal_range, [10 * 40, 20 * 40]);
    assert.equal(rx.refeeding.goal.energy_kcal, 30 * 40);
    assert.ok(rx.initial_energy_kcal_range[1] < rx.refeeding.goal.energy_kcal);
    assert.match(rx.refeeding.advancement, /33% of goal every 1-2 days/);
    assert.match(rx.energy_basis, /where feeding is advanced to, not where it starts/);
    assert.deepEqual(rx.refeeding.missing_baseline_electrolytes, []);
  });

  test("safety content from the ASPEN reference: thiamin, electrolyte checks and monitoring", async () => {
    const rf = (await ok(REFEEDING)).adime.intervention.prescription.refeeding;
    assert.ok(rf.thiamin.some((t) => /100 mg before feeding/.test(t)));
    assert.ok(rf.electrolytes.some((t) => /potassium, magnesium, and phosphorus before initiation/i.test(t)));
    assert.ok(rf.monitoring.some((t) => /Vital signs every 4 hours/.test(t)));
    assert.match(rf.reference, /ASPEN Consensus Recommendations for Refeeding Syndrome/);
  });

  test("clinical warnings: refeeding and low electrolytes are high severity", async () => {
    const d = await ok(REFEEDING);
    assert.equal(cw(d, "refeeding_risk").severity, "high");
    assert.equal(cw(d, "low_electrolytes").severity, "high");
    assert.match(cw(d, "low_electrolytes").message, /potassium, phosphate, magnesium/);
    assert.equal(cw(d, "bmi_severe_thinness").severity, "high");
    assert.deepEqual(d.clinical_warnings.map((w) => w.severity), [...d.clinical_warnings.map((w) => w.severity)].sort((a, b) => ["critical", "high", "moderate", "info"].indexOf(a) - ["critical", "high", "moderate", "info"].indexOf(b)), "warnings stay sorted by severity");
  });

  test("a meal plan is refused with the reason while refeeding risk is present", async () => {
    const d = await ok({ ...REFEEDING, meal_plan: true });
    assert.equal(d.adime.intervention.meal_plan, undefined);
    assert.ok(d.sections_unavailable.some((x) => x.section === "meal_plan" && /refeeding risk/.test(x.reason)));
  });

  test("when the refeeding reference cannot be read the note still returns, the starting target is null and the reason is given", async () => {
    useSupabase({ refeeding: false });
    const d = await ok(REFEEDING);
    const rx = d.adime.intervention.prescription;
    assert.equal(d.adime.assessment.refeeding_risk.possible, true);
    assert.equal(rx.refeeding.initial, null);
    assert.equal(rx.initial_energy_kcal_range, null);
    assert.ok(d.sections_unavailable.some((x) => x.section === "refeedingInit"));
    assert.equal(cw(d, "refeeding_risk").severity, "high");
  });

  test("the caller's 'electrolytes severely low' flag is accepted", async () => {
    const d = await ok({ ...REFEEDING, clinical: { ...REFEEDING.clinical, prefeeding_electrolytes_severely_low: true } });
    assert.equal(d.adime.assessment.refeeding_risk.possible, true);
    assert.ok(!d.clinical_warnings.some((w) => w.id === "not_boolean:clinical.prefeeding_electrolytes_severely_low"));
  });

  test("a large loss over a non-standard period (60 or 120 days) is still graded and diagnosed", { todo: "weightLossSignificance only grades 7/30/91/182 days (with tolerances); 35.5% over 60 days returns 'no-standard-threshold': no NC-3.2, no weight-loss warning" }, async () => {
    for (const days of [60, 120]) {
      const d = await ok({ ...REFEEDING, anthropometry: { ...REFEEDING.anthropometry, weight_loss_days: days } });
      assert.ok(codes(d).includes("NC-3.2"), `NC-3.2 at ${days} days`);
      assert.ok(d.clinical_warnings.some((w) => /^weight_loss_/.test(w.id) && w.id !== "weight_loss_ungraded"), `weight-loss warning at ${days} days`);
    }
  });
});

// ── 6. patient with incomplete clinical data ─────────────────────────────

describe("6. patient with incomplete clinical data", () => {
  test("no height: no BMI is invented, energy is the provisional fallback, and the gaps are reported", async () => {
    const d = await ok(INCOMPLETE);
    assert.equal(d.adime.assessment.anthropometric.bmi, null);
    assert.equal(d.adime.assessment.anthropometric.bmi_class, undefined);
    assert.equal(d.adime.intervention.prescription.energy_kcal, 30 * 55);
    assert.equal(d.adime.intervention.prescription.energy_is_provisional, true);
    assert.equal(d.adime.assessment.requirements.energy.resting_energy_expenditure.kcal, null);
    assert.ok(d.sections_unavailable.some((x) => x.section === "anthropometric.bmi" && /height_cm/.test(x.reason)));
    assert.ok(d.sections_unavailable.some((x) => x.section === "energy"));
  });

  test("no diagnosis is made from nothing, and the note says why", async () => {
    const d = await ok(INCOMPLETE);
    assert.deepEqual(d.adime.diagnosis.statements, []);
    assert.equal(d.adime.diagnosis.none_identified, true);
    assert.match(d.adime.diagnosis.note, /do not support a nutrition diagnosis/);
    assert.equal(d.adime.assessment.refeeding_risk, null);
  });

  test("missing information is ranked, names the request field that would supply it, and is never read as normal", async () => {
    const d = await ok(INCOMPLETE);
    assert.equal(d.missing_information[0].id, "height");
    assert.equal(d.missing_information[0].importance, "essential");
    assert.equal(d.missing_information[0].supply_as, "anthropometry.height_cm");
    for (const id of ["conditions", "symptoms", "appetite", "biochemistry", "dietary_intake", "weight_history", "nfpe", "pregnancy_status"]) assert.ok(missingIds(d).includes(id), id);
    assert.ok(d.missing_information.every((m) => m.status === "not_provided"));
    const order = ["essential", "important", "useful"];
    assert.deepEqual(d.missing_information.map((m) => order.indexOf(m.importance)), d.missing_information.map((m) => order.indexOf(m.importance)).sort((a, b) => a - b));
    assert.equal(d.data_completeness.status, "essential_information_missing");
    assert.equal(d.data_completeness.essential_missing, 1);
    assert.equal(cw(d, "essential_information_missing").severity, "moderate");
    assert.match(d.note.text, /Missing information \(not assumed\)/);
  });

  test("an empty list is 'none reported', an absent field is 'not provided'", async () => {
    const absent = await ok(INCOMPLETE);
    const empty = await ok({ ...INCOMPLETE, clinical: { symptoms: [], conditions: [] } });
    assert.ok(missingIds(absent).includes("symptoms") && missingIds(absent).includes("conditions"));
    assert.ok(!missingIds(empty).includes("symptoms") && !missingIds(empty).includes("conditions"));
  });

  test("invalid or unusable input is a 400 with a reason, never a 500 or a guess", async () => {
    const bad = [
      [{}, /anthropometry/],
      [{ patient: { age_years: 30 }, anthropometry: { weight_kg: 60 } }, /sex/],
      [{ patient: { sex: "male" }, anthropometry: { weight_kg: 60 } }, /age/],
      [{ patient: { sex: "male", age_years: 30 }, anthropometry: {} }, /weight_kg/],
      [{ patient: { sex: "male", age_years: 30 }, anthropometry: { weight_kg: 600 } }, /weight_kg/],
      [{ patient: { sex: "male", age_years: 30 }, anthropometry: { weight_kg: 60, height_cm: 10 } }, /height_cm/],
      [{ patient: { sex: "male", age_years: 30, setting: "ward" }, anthropometry: { weight_kg: 60 } }, /setting/],
      [{ patient: { sex: "male", age_years: 30 }, anthropometry: { weight_kg: 60 }, clinical: { appetite: "huge" } }, /appetite/],
      [{ patient: { sex: "male", age_years: 30 }, anthropometry: { weight_kg: 60 }, clinical: { conditions: "HIV" } }, /conditions/],
      [{ patient: { sex: "male", age_years: 30 }, anthropometry: { weight_kg: 60 }, biochemistry: [] }, /biochemistry/],
      [{ patient: { sex: "male", age_years: 30, pregnancy: { trimester: 1 } }, anthropometry: { weight_kg: 60 } }, /female/],
    ];
    for (const [body, re] of bad) {
      const r = await post(body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.match(r.body.message ?? r.body.error ?? "", re, JSON.stringify(body));
    }
    const res = await call("POST", "/care-plan/adime", undefined, "root-secret", "{not json");
    assert.equal(res.status, 400);
  });
});

// ── 7. normal nutritional status ─────────────────────────────────────────

describe("7. normal nutritional status", () => {
  test("energy matches the IOM EER equation for a 30-year-old woman, low active (PA 1.12)", async () => {
    const d = await ok(NORMAL);
    const expected = eerWomen19(30, 62, 165, 1.12);
    assert.equal(expected, 2138);
    assert.equal(d.adime.intervention.prescription.energy_kcal, expected);
    assert.equal(d.adime.intervention.prescription.energy_status, "equation_based_estimate");
    assert.equal(d.adime.intervention.prescription.energy_is_provisional, false);
    assert.equal(d.adime.intervention.prescription.protein_g_per_kg, 0.8);
    assert.equal(d.adime.intervention.prescription.protein_g, Math.round(0.8 * 62));
    assert.equal(d.adime.assessment.anthropometric.bmi, bmi(62, 165));
    assert.equal(d.adime.assessment.anthropometric.bmi_class, "normal");
    assert.equal(d.adime.assessment.requirements.prescription_goal, "maintenance");
    assert.deepEqual(d.assumptions, []);
  });

  test("reported intake is compared with the target and found adequate", async () => {
    const d = await ok(NORMAL);
    assert.equal(d.adime.assessment.dietary.energy_percent_of_estimated_needs, Math.round((2100 / 2138) * 100));
    assert.equal(d.adime.assessment.dietary.protein_percent_of_target, Math.round((60 / 50) * 100));
  });

  test("no diagnosis, no refeeding risk, no warnings: nothing is raised that the data do not support", async () => {
    const d = await ok(NORMAL);
    assert.deepEqual(d.adime.diagnosis.statements, []);
    assert.equal(d.adime.diagnosis.none_identified, true);
    assert.equal(d.adime.assessment.refeeding_risk, null);
    assert.equal(d.adime.assessment.weight_history, null);
    assert.equal(d.adime.intervention.prescription.refeeding, undefined);
    assert.deepEqual(d.warnings, []);
    assert.deepEqual(d.clinical_warnings, []);
    assert.deepEqual(d.sections_unavailable, []);
    assert.equal(d.adime.intervention.specialist_modules, undefined);
  });

  test("only minor gaps are listed and completeness never claims the assessment is complete", async () => {
    const d = await ok(NORMAL);
    assert.deepEqual(d.missing_information.map((m) => m.importance), ["useful", "useful", "useful", "useful", "useful"]);
    assert.equal(d.data_completeness.status, "minor_gaps_only");
    assert.match(d.data_completeness.note, /not proof that the assessment is complete/);
  });
});

// ── response structure, all scenarios ────────────────────────────────────

describe("response structure", () => {
  const TOP = ["adime", "assumptions", "clinical_warnings", "data_completeness", "disclaimer", "generated_at", "missing_information", "note", "sections_unavailable", "sources", "status", "subject", "warnings"];
  const LEGACY_DX = ["code", "term", "problem", "domain", "status", "evidence_status", "signs", "evidence", "etiology", "etiology_detail", "terminology", "pes"];

  for (const [name, body] of Object.entries(SCENARIOS)) {
    test(`${name}: envelope, sections and field shapes`, async () => {
      const r = await post(body);
      assert.equal(r.status, 200);
      assert.equal(r.body.message, "Care plan (ADIME)");
      const d = r.body.data;
      assert.deepEqual(Object.keys(d).sort(), TOP);
      assert.equal(d.status, "draft_for_clinician_review");
      assert.deepEqual(Object.keys(d.adime), ["assessment", "diagnosis", "intervention", "monitoring_evaluation"]);
      assert.deepEqual(Object.keys(d.adime.assessment), ["anthropometric", "weight_history", "biochemical", "clinical", "client_history", "dietary", "requirements", "refeeding_risk", "refeeding_screen"]);
      assert.deepEqual(Object.keys(d.adime.diagnosis), ["statements", "none_identified", "context_conditions", "terminology", "suppressed", "merged_codes", "not_supported", "note"]);
      assert.deepEqual(Object.keys(d.adime.intervention).slice(0, 5), ["prescription", "goals", "strategies", "education", "coordination"]);
      assert.deepEqual(Object.keys(d.adime.monitoring_evaluation), ["next_review", "risk", "indicators", "targets_to_set", "note"]);
      const me = d.adime.monitoring_evaluation;
      assert.ok(["refeeding_high", "refeeding_moderate", "refeeding_unresolved", "high", "routine"].includes(me.risk.tier));
      assert.ok(me.indicators.length > 0);
      for (const m of me.indicators) {
        for (const k of ["indicator", "target", "frequency", "review_timeframe"]) assert.ok(typeof m[k] === "string" && m[k].trim() !== "", `${m.indicator}: ${k}`);
        assert.ok(["patient_specific", "provisional_estimate", "protocol", "reference_range", "clinician_to_set"].includes(m.target_status), `${m.indicator}: target_status`);
        assert.equal(m.risk_tier, me.risk.tier);
        if (m.target_status === "clinician_to_set") assert.ok(Array.isArray(m.needs) && m.needs.length > 0, `${m.indicator}: says what is needed`);
      }
      assert.deepEqual(me.targets_to_set.map((t) => t.indicator), me.indicators.filter((m) => m.target_status === "clinician_to_set").map((m) => m.indicator));
      assert.deepEqual(Object.keys(d.subject), ["name", "id", "sex", "age_years", "age_months", "setting", "group"]);
      assert.equal(d.subject.group, "adult");
      assert.ok(!Number.isNaN(Date.parse(d.generated_at)));
      assert.ok(Array.isArray(d.warnings) && d.warnings.every((w) => typeof w === "string"));
      assert.ok(Array.isArray(d.sources) && d.sources.length >= 1);
      assert.match(d.disclaimer, /does not replace a dietitian's or clinician's assessment/);
      assert.deepEqual(Object.keys(d.data_completeness), ["essential_missing", "important_missing", "useful_missing", "status", "note"]);
      assert.equal(d.data_completeness.essential_missing + d.data_completeness.important_missing + d.data_completeness.useful_missing, d.missing_information.length);
      for (const m of d.missing_information) assert.deepEqual(Object.keys(m).slice(0, 7), ["id", "domain", "importance", "item", "why", "supply_as", "status"]);
      for (const w of d.clinical_warnings) {
        assert.deepEqual(Object.keys(w), ["id", "domain", "severity", "message", "basis", "action"].sort((a, b) => Object.keys(w).indexOf(a) - Object.keys(w).indexOf(b)));
        assert.ok(["critical", "high", "moderate", "info"].includes(w.severity));
        assert.ok(Array.isArray(w.basis) && typeof w.action === "string" && w.action.length > 0);
      }
    });

    test(`${name}: every diagnosis keeps the legacy fields and a well-formed PES sentence`, async () => {
      const d = await ok(body);
      for (const s of d.adime.diagnosis.statements) {
        for (const k of LEGACY_DX) assert.ok(k in s, `${s.code} lacks ${k}`);
        assert.equal(s.status, "provisional");
        assert.match(s.code, /^N[ICB]-\d+\.\d+$/);
        assert.match(s.pes, /^.+ related to .+ as evidenced by .+\.$/);
        assert.ok(s.signs.length >= 1);
        assert.ok(["supported", "provisional_only"].includes(s.evidence_status));
        assert.equal(s.terminology.edition, "2006");
        assert.equal(s.terminology.validated, true);
        assert.doesNotMatch(s.etiology, /advanced HIV|CKD|diabetes/i);
      }
    });

    test(`${name}: the Markdown note has the four ADIME sections and no unresolved placeholders`, async () => {
      const d = await ok(body);
      assert.equal(d.note.format, "markdown");
      for (const h of ["# Nutrition care note (ADIME)", "## A. Assessment", "## D. Nutrition diagnosis", "## I. Intervention", "## M&E. Monitoring and evaluation"]) assert.ok(d.note.text.includes(h), h);
      assert.doesNotMatch(d.note.text, /undefined|\[object Object\]|NaN/);
    });
  }

  test("a scenario with plans attached to it: sections are consistent with the prescription", async () => {
    const d = await ok(NORMAL);
    assert.equal(d.adime.assessment.requirements.energy.recommended.kcal, d.adime.intervention.prescription.estimated_needs_kcal);
    assert.equal(d.adime.assessment.requirements.energy.total_energy_estimate.kcal, d.adime.intervention.prescription.energy_kcal);
    assert.equal(d.adime.assessment.requirements.protein.g_per_kg, d.adime.intervention.prescription.protein_g_per_kg);
  });
});

// ── backward compatibility ───────────────────────────────────────────────

describe("backward compatibility", () => {
  test("the original minimal request (patient, anthropometry) still works", async () => {
    const d = await ok({ patient: { sex: "female", age_years: 34 }, anthropometry: { weight_kg: 60, height_cm: 160 } });
    assert.equal(d.subject.setting, "outpatient", "setting still defaults to outpatient");
    assert.equal(d.adime.assessment.anthropometric.bmi, bmi(60, 160));
  });

  test("the original plain-text warnings list is still present and is a superset of the structured findings' core messages", async () => {
    const d = await ok(HIV);
    assert.ok(Array.isArray(d.warnings) && d.warnings.length >= 3);
    assert.ok(d.warnings.some((w) => /weight-based estimate/.test(w)));
    assert.ok(d.warnings.some((w) => /Refeeding risk is flagged/.test(w)));
  });

  test("age can be sent in years or months, weights as numbers or numeric strings, labs as a list or {results}", async () => {
    const base = await ok(CKD);
    const months = await ok({ ...CKD, patient: { ...CKD.patient, age_years: undefined, age_months: 58 * 12 } });
    const strings = await ok({ ...CKD, anthropometry: { weight_kg: "70", height_cm: "170" } });
    const wrapped = await ok({ ...CKD, biochemistry: { results: CKD.biochemistry } });
    for (const d of [months, strings, wrapped]) {
      assert.equal(d.adime.intervention.prescription.energy_kcal, base.adime.intervention.prescription.energy_kcal);
      assert.deepEqual(d.adime.assessment.biochemical.outside_range, base.adime.assessment.biochemical.outside_range);
      assert.deepEqual(codes(d), codes(base));
    }
  });

  test("misspelt or unknown fields do not reject the request; they are reported as data-quality warnings", async () => {
    const d = await ok({ ...HIV, clinical: { ...HIV.clinical, symptom: ["nausea"] }, anthropometry: { ...HIV.anthropometry, weigth: 1 } });
    assert.equal(cw(d, "unrecognised_field:clinical.symptom").domain, "data_quality");
    assert.ok(cw(d, "unrecognised_field:anthropometry.weigth"));
    assert.deepEqual(codes(d), codes(await ok(HIV)), "the ignored fields changed nothing");
  });

  test("a yes/no field sent as text is warned about at high severity instead of being silently read as false", async () => {
    const d = await ok({ ...HIV, anthropometry: { ...HIV.anthropometry, oedema: "yes" } });
    const w = cw(d, "not_boolean:anthropometry.oedema");
    assert.equal(w.severity, "high");
    assert.equal(w.domain, "data_quality");
    assert.equal(d.adime.assessment.anthropometric.bilateral_pitting_oedema, undefined);
  });

  test("a lab with no unit and contradictory weights are warned about, not rejected", async () => {
    const d = await ok({ ...CKD, biochemistry: [{ analyte: "creatinine", value: 450, unit: "umol/L" }, { analyte: "potassium", value: 5.9 }] });
    assert.ok(d.clinical_warnings.some((w) => w.id.startsWith("lab_unit_missing")));
    const d2 = await ok({ ...HIV, anthropometry: { ...HIV.anthropometry, weight_loss_pct: 5 } });
    assert.ok(cw(d2, "weight_loss_inconsistent"));
  });

  test("output is deterministic apart from generated_at", async () => {
    const strip = (d) => { const { generated_at, ...rest } = d; return rest; };
    for (const body of [SEVERE, CKD, NORMAL]) assert.deepEqual(strip(await ok(body)), strip(await ok(body)));
  });

  test("the endpoint only reads: no write ever reaches Supabase", async () => {
    for (const body of Object.values(SCENARIOS)) await post(body);
    assert.ok(fetchCalls.length > 0);
    assert.deepEqual([...new Set(fetchCalls.map((c) => c.method))], ["GET"]);
  });

  test("auth, method and the sibling reference route are unchanged", async () => {
    assert.equal((await call("POST", "/care-plan/adime", {}, null)).status, 401);
    assert.equal((await call("GET", "/care-plan/adime")).status, 405);
    const ref = await call("GET", "/care-plan/reference");
    assert.equal(ref.status, 200);
    assert.equal((await ref.json()).data.endpoint, "POST /care-plan/adime");
  });
});
