// Unit tests for src/carePlan.js: validation, diagnosis rules, prescription, note. Engines are stubbed through `parts`.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { parseCarePlanRequest, buildCarePlan, carePlanReference } from "../src/carePlan.js";
import { computeEnergyRequirements } from "../src/energyEngine.js";
import { readFileSync } from "node:fs";
import { indexReference, computeRefeedingInitiation } from "../src/refeedingNutrition.js";

const refSeed = indexReference(JSON.parse(readFileSync(new URL("../scripts/refeeding_reference_seed.json", import.meta.url), "utf8")));
const initFor = (population, weight_kg) => computeRefeedingInitiation({ population, weight_kg, at_risk_for_rs: true }, refSeed).data;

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
    assert.match(plan.adime.diagnosis.statements[0].pes, /related to cause not stated \(to be confirmed by the dietitian\) as evidenced by 18% weight loss/);
    // the condition is context, never the cause: it may be named only in the note saying it was not used
    for (const d of plan.adime.diagnosis.statements) assert.doesNotMatch(`${d.etiology} ${d.pes}`, /HIV/);
    assert.deepEqual(plan.adime.diagnosis.context_conditions, ["advanced HIV"]);
    assert.equal(plan.adime.intervention.prescription.energy_kcal, null);
    assert.equal(plan.adime.intervention.prescription.energy_status, "by_ncst_ration");
    assert.equal(plan.adime.intervention.prescription.estimated_needs_kcal, 1230);
    assert.equal(plan.adime.assessment.anthropometric.ncst.classification, "severe_undernutrition");
    assert.match(plan.note.text, /3 RUTF sachets/);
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
  test("acute malnutrition: NI-5.2, no kcal figure, IMPOW pathway", () => {
    const req = parse({ patient: { sex: "female", age_months: 20, setting: "community" }, anthropometry: { weight_kg: 7.2, height_cm: 78, muac_mm: 110 } });
    const growth = { indicators: {}, not_assessed: [], attention: [{ indicator: "weight_for_length_height", status: "severe wasting", severity: "severe", z_score: -3.4 }], acute_malnutrition_signals: { level: "severe", reasons: ["weight-for-length/height z -3.4 (below -3)", "MUAC 11 cm (below 11.5 cm)"] } };
    const energy = computeEnergyRequirements({ sex: "female", age_months: 20, weight_kg: 7.2, height_cm: 78 }).data;
    const plan = buildCarePlan(req, { growth, energy, errors: {} });
    assert.equal(plan.adime.diagnosis.statements[0].code, "NI-5.2");
    assert.equal(plan.adime.diagnosis.statements[0].severity, "severe");
    assert.equal(plan.adime.intervention.prescription.energy_kcal, null);
    assert.match(JSON.stringify(plan.adime.intervention.strategies), /IMPOW/);
    assert.equal(plan.adime.intervention.prescription.protein_g, null);
    assert.doesNotMatch(JSON.stringify(plan), /CMAM|before nutrition starts \(ASPEN\)|could not be read here/);
    assert.equal(plan.adime.monitoring_evaluation.next_review, "weekly");
  });
  test("a growth lookup failure is reported, not fatal", () => {
    const req = parse({ patient: { sex: "male", age_years: 8 }, anthropometry: { weight_kg: 25, height_cm: 128 } });
    const plan = buildCarePlan(req, { energy: computeEnergyRequirements({ sex: "male", age_years: 8, weight_kg: 25, height_cm: 128, pal_category: "sedentary" }).data, errors: { growth: "WHO tables unreachable" } });
    assert.ok(plan.sections_unavailable.some((x) => x.section === "growth"));
    assert.ok(plan.adime.intervention.prescription.energy_kcal > 1000);
  });
});

describe("energy: REE, total estimate, provisional figures, refeeding", () => {
  const patient = { sex: "female", age_years: 34, setting: "hospital" };
  const a = { weight_kg: 41, height_cm: 160, usual_weight_kg: 50, weight_loss_days: 91 };
  test("REE and the total estimate are separate, and an equation-based total is not marked provisional", () => {
    const b = { weight_kg: 64, height_cm: 168 };
    const req = parse({ patient: { sex: "male", age_years: 30 }, anthropometry: b, activity: { pal_category: "active" } });
    const e = computeEnergyRequirements({ sex: "male", age_years: 30, weight_kg: 64, height_cm: 168, pal_category: "active" }).data;
    const en = buildCarePlan(req, { energy: e, errors: {} }).adime.assessment.requirements.energy;
    assert.equal(en.resting_energy_expenditure.kcal, Math.round(e.ree.kcal));
    assert.equal(en.total_energy_estimate.kcal, e.recommended.kcal);
    assert.equal(en.total_energy_estimate.provisional, false);
    assert.equal(en.total_energy_estimate.kind, "equation_based");
    assert.ok(en.total_energy_estimate.kcal > en.resting_energy_expenditure.kcal);
    assert.match(en.total_energy_estimate.includes, /not REE/);
    assert.deepEqual(en.recommended, e.recommended); // existing field unchanged
  });
  test("a weight-based figure is provisional, shows REE beside it, and gets no allowance stacked on it", () => {
    const req = parse({ patient: { sex: "female", age_years: 34, setting: "outpatient" }, anthropometry: { weight_kg: 44, height_cm: 160 }, clinical: { goal: "weight_gain" } });
    const plan = buildCarePlan(req, { energy: energyFor({ sex: "female", age_years: 34 }, { weight_kg: 44, height_cm: 160 }), errors: {} });
    const rx = plan.adime.intervention.prescription;
    const en = plan.adime.assessment.requirements.energy;
    assert.equal(en.total_energy_estimate.kind, "provisional_weight_based");
    assert.equal(en.total_energy_estimate.provisional, true);
    assert.equal(rx.energy_is_provisional, true);
    assert.equal(rx.energy_status, "provisional_weight_based_estimate");
    assert.equal(rx.energy_kcal, rx.estimated_needs_kcal); // no +500 on a guess
    assert.match(rx.energy_basis, /not a prescription|No weight-gain/i);
    assert.match(rx.energy_basis, /resting energy expenditure \(REE\) is \d+ kcal/);
    assert.match(plan.note.text, /PROVISIONAL weight-based figure/);
    assert.ok(plan.warnings.some((w) => /provisional weight-based estimate, not a prescription/.test(w)));
  });
  test("refeeding risk: a separate initial target (from the stored ASPEN reference) and an eventual goal", () => {
    const req = parse({ patient, anthropometry: a, clinical: { conditions: ["advanced HIV"] } });
    const plan = buildCarePlan(req, { energy: energyFor(patient, a), refeedingInit: initFor("adult", 41), errors: {} });
    const rx = plan.adime.intervention.prescription;
    assert.deepEqual(rx.refeeding.initial.energy_kcal_range, [410, 820]);
    assert.deepEqual(rx.initial_energy_kcal_range, [410, 820]);
    assert.deepEqual(rx.refeeding.initial.kcal_per_kg_range, [10, 20]);
    assert.equal(rx.refeeding.goal.energy_kcal, null);
    assert.match(rx.refeeding.goal.ration, /3 RUTF sachets/);
    assert.match(plan.adime.intervention.strategies.map((x) => x.text).join(" "), /start at the ASPEN starting target.*build up to the full NCST ration/);
    assert.match(rx.energy_basis, /builds up to the ration/);
    assert.match(rx.refeeding.advancement, /33% of goal every 1-2 days/);
    const goals = plan.adime.intervention.goals.map((g) => g.indicator);
    assert.ok(goals.includes("Initial energy (starting target)") && goals.includes("Full ration"));
    assert.doesNotMatch(JSON.stringify(plan), /4 to 7 days|at least 75%/);
    assert.match(plan.note.text, /Initial feeding target \(refeeding risk\):\*\* 410 to 820 kcal\/day/);
  });
  test("refeeding risk with the reference unavailable: no invented starting number, and it says so", () => {
    const req = parse({ patient, anthropometry: a });
    const plan = buildCarePlan(req, { energy: energyFor(patient, a), errors: { refeedingInit: "no refeeding rows" } });
    const rx = plan.adime.intervention.prescription;
    assert.equal(rx.refeeding.initial, null);
    assert.equal(rx.initial_energy_kcal_range, null);
    assert.match(rx.refeeding.unavailable_reason, /no refeeding rows/);
    assert.match(plan.adime.assessment.refeeding_risk.advice, /POST \/refeeding\/initiation/);
    assert.ok(plan.sections_unavailable.some((x) => x.section === "refeedingInit"));
  });
  test("no refeeding block when there is no refeeding risk", () => {
    const b = { weight_kg: 64, height_cm: 168 };
    const plan = buildCarePlan(parse({ patient: { sex: "male", age_years: 30 }, anthropometry: b, activity: { pal_category: "active" } }), { energy: energyFor({ sex: "male", age_years: 30 }, b, "active"), errors: {} });
    assert.equal(plan.adime.intervention.prescription.refeeding, undefined);
  });
  test("paediatric refeeding start is a share of the goal, from the reference", () => {
    const req = parse({ patient: { sex: "male", age_years: 12, setting: "hospital" }, anthropometry: { weight_kg: 25, height_cm: 140 }, clinical: { prefeeding_electrolytes_severely_low: true } });
    const labs = { summary: {}, results: [{ analyte: "phosphate", status: "low", value: 0.4, unit: "mmol/L" }] };
    const e = computeEnergyRequirements({ sex: "male", age_years: 12, weight_kg: 25, height_cm: 140, pal_category: "sedentary" }).data;
    const plan = buildCarePlan(req, { energy: e, biochem: labs, refeedingInit: initFor("pediatric", 25), errors: {} });
    const ini = plan.adime.intervention.prescription.refeeding.initial;
    assert.ok(ini.max_percent_of_goal && ini.energy_kcal_range[1] < plan.adime.intervention.prescription.energy_kcal);
  });
});

test("reference lists the sections", () => {
  assert.ok(carePlanReference().data.sections.anthropometry);
});

// ─── PES generation: etiology, evidence, terminology, duplicates ──────────

describe("PES: etiology is never the medical condition by default", () => {
  const patient = { sex: "female", age_years: 34, setting: "hospital" };
  const a = { weight_kg: 41, height_cm: 160, usual_weight_kg: 50, weight_loss_days: 91 };
  const build = (clinical, extra = {}) => buildCarePlan(parse({ patient, anthropometry: a, clinical, diet: { energy_kcal: 700, protein_g: 25 } }), { energy: energyFor(patient, a), errors: {}, ...extra });

  test("one condition is not stamped on every diagnosis as its cause", () => {
    const plan = build({ conditions: ["advanced HIV"] });
    const st = plan.adime.diagnosis.statements;
    assert.ok(st.length >= 3);
    for (const d of st) {
      assert.equal(d.etiology_detail.status, "not_established", d.code);
      assert.match(d.pes, /cause not stated/);
    }
    assert.match(plan.note.text, /Medical condition\(s\) supplied \(advanced HIV\) are context/);
  });
  test("the clinician can link a condition to one diagnosis, and only that one", () => {
    const plan = build({ conditions: ["advanced HIV"], etiologies: [{ diagnosis: "NC-3.2", text: "wasting with advanced HIV", status: "confirmed", condition: "advanced HIV", basis: "clinic review 12 Oct" }] });
    const wl = plan.adime.diagnosis.statements.find((d) => d.code === "NC-3.2");
    assert.match(wl.pes, /related to wasting with advanced HIV as evidenced by/);
    assert.equal(wl.etiology_detail.status, "confirmed");
    assert.deepEqual(wl.etiology_detail.linked_conditions, ["advanced HIV"]);
    const uw = plan.adime.diagnosis.statements.find((d) => d.code === "NC-3.1");
    assert.match(uw.pes, /cause not stated/);
  });
  test("a suspected etiology stays marked as suspected", () => {
    const plan = build({ etiologies: [{ diagnosis: "NC-3.1", text: "limited access to food" }] });
    const uw = plan.adime.diagnosis.statements.find((d) => d.code === "NC-3.1");
    assert.equal(uw.etiology_detail.status, "provisional");
    assert.match(uw.pes, /limited access to food \(suspected, to be confirmed\)/);
  });
  test("a reported symptom that limits intake is a provisional cause for the intake diagnoses only", () => {
    const plan = build({ symptoms: ["nausea"] });
    const byCode = Object.fromEntries(plan.adime.diagnosis.statements.map((d) => [d.code, d]));
    assert.equal(byCode["NI-1.4"].etiology_detail.status, "provisional");
    assert.match(byCode["NI-1.4"].pes, /related to nausea \(reported, to be confirmed\)/);
    assert.equal(byCode["NC-3.1"].etiology_detail.status, "not_established");
  });
  test("a link to a condition that was not supplied is a 400", () => {
    const r = parseCarePlanRequest({ patient, anthropometry: a, clinical: { conditions: ["TB"], etiologies: [{ diagnosis: "NC-3.2", text: "x", condition: "advanced HIV" }] } });
    assert.equal(r.ok, false);
    assert.match(r.error, /clinical\.conditions/);
  });
});

describe("PES: confirmed evidence is kept apart from provisional assumptions", () => {
  const patient = { sex: "female", age_years: 34, setting: "hospital" };
  const a = { weight_kg: 41, height_cm: 160, usual_weight_kg: 50, weight_loss_days: 91 };

  test("measured weight findings are confirmed; intake judged against a provisional estimate is not", () => {
    const req = parse({ patient, anthropometry: a, clinical: { appetite: "poor" }, diet: { energy_kcal: 700, protein_g: 25 } });
    const plan = buildCarePlan(req, { energy: energyFor(patient, a), errors: {} });
    const by = Object.fromEntries(plan.adime.diagnosis.statements.map((d) => [d.code, d]));
    assert.equal(by["NC-3.2"].evidence_status, "supported");
    assert.equal(by["NC-3.2"].evidence.provisional.length, 0);
    assert.equal(by["NC-3.1"].evidence.confirmed[0].basis, "calculated from the supplied weight and height");
    // energy: the need is a provisional weight-based figure, and the appetite is self-reported -> nothing confirmed
    assert.equal(by["NI-1.4"].evidence_status, "provisional_only");
    assert.equal(by["NI-1.4"].evidence.confirmed.length, 0);
    assert.match(by["NI-1.4"].evidence.provisional[0].assumption, /provisional weight-based energy estimate/);
    assert.match(by["NI-1.4"].pes, /as evidenced by \[provisional, to be confirmed: reported intake about \d+% of estimated energy needs; poor appetite\]/);
    // protein: a single reported value is limited, but the target is not an estimate of need
    assert.match(by["NI-52.1"].evidence.provisional[0].assumption, /single reported value/);
    assert.ok(plan.warnings.some((w) => /rest only on provisional findings/.test(w)));
  });
  test("a multi-day dietary assessment gives confirmed nutrient-gap findings; a short one does not", () => {
    const a2 = { weight_kg: 60, height_cm: 165 };
    const pat = { sex: "female", age_years: 28 };
    const gap = { nutrient: "iron", label: "Iron", gap_level: "likely_inadequate", confidence: "high", percent_of_target: 40 };
    const run = (days) => buildCarePlan(parse({ patient: pat, anthropometry: a2 }), { energy: energyFor(pat, a2), diet: { days_assessed: days, summary: { headline: "gaps", gap_counts: {}, priority_gaps: [gap] } }, errors: {} }).adime.diagnosis.statements.find((d) => d.code === "NI-55.1");
    assert.equal(run(3).evidence_status, "supported");
    const short = run(1);
    assert.equal(short.evidence_status, "provisional_only");
    assert.match(short.evidence.provisional[0].assumption, /only 1 day\(s\)/);
  });
  test("a lab flag with no value is not evidence; the same analyte twice counts once", () => {
    const a2 = { weight_kg: 60, height_cm: 165 };
    const pat = { sex: "female", age_years: 28 };
    const biochem = { summary: { headline: "x" }, results: [
      { analyte: "haemoglobin", status: "low", value: 8, unit: "g/dL" },
      { analyte: "Haemoglobin", status: "low", value: 8, unit: "g/dL" },
      { analyte: "ferritin", status: "low" },
    ] };
    const plan = buildCarePlan(parse({ patient: pat, anthropometry: a2, biochemistry: [{ analyte: "haemoglobin", value: 8, unit: "g/dL" }] }), { energy: energyFor(pat, a2), biochem, errors: {} });
    const d = plan.adime.diagnosis.statements.find((x) => x.code === "NC-2.2");
    assert.equal(d.signs.length, 1);
    assert.equal(d.specify, "haemoglobin");
    assert.ok(plan.adime.diagnosis.not_supported.some((x) => x.code === "NC-2.2" && /ferritin.*no value/.test(x.reason)));
  });
  test("labs flagged only without values give no NC-2.2 at all", () => {
    const a2 = { weight_kg: 60, height_cm: 165 };
    const pat = { sex: "female", age_years: 28 };
    const plan = buildCarePlan(parse({ patient: pat, anthropometry: a2, biochemistry: [{ analyte: "ferritin", value: 5, unit: "ug/L" }] }), { energy: energyFor(pat, a2), biochem: { results: [{ analyte: "ferritin", status: "low" }] }, errors: {} });
    assert.equal(plan.adime.diagnosis.statements.length, 0);
    assert.equal(plan.adime.diagnosis.none_identified, true);
  });
});

describe("PES: codes are validated against the configured terminology edition", () => {
  const patient = { sex: "female", age_years: 34, setting: "hospital" };
  const a = { weight_kg: 41, height_cm: 160, usual_weight_kg: 50, weight_loss_days: 91 };
  const row = (code, term, over = {}) => ({ code, term, domain: code.startsWith("NI") ? "intake" : "clinical", specify_required: false, use_with_caution: false, edition: "2006", ...over });
  const TERMS = { "NC-3.2": row("NC-3.2", "Involuntary weight loss"), "NC-3.1": row("NC-3.1", "Underweight") };
  const run = (terminology) => buildCarePlan(parse({ patient, anthropometry: a }), { energy: energyFor(patient, a), errors: {} }, { terminology });

  test("known codes in the configured edition validate, and the stored term text is used", () => {
    const plan = run({ edition: "2006", terms: { ...TERMS, "NC-3.1": row("NC-3.1", "Underweight (stored wording)") } });
    const st = plan.adime.diagnosis.statements;
    assert.deepEqual(st.map((d) => d.code), ["NC-3.2", "NC-3.1"]);
    assert.ok(st.every((d) => d.terminology.validated === true && d.terminology.edition === "2006"));
    assert.equal(st[1].term, "Underweight (stored wording)");
    assert.equal(plan.adime.diagnosis.terminology.validated, true);
    assert.equal(plan.adime.diagnosis.terminology.configured_edition, "2006");
  });
  test("a code missing from the terminology is not generated, and the plan says why", () => {
    const plan = run({ edition: "2006", terms: { "NC-3.2": TERMS["NC-3.2"] } });
    assert.deepEqual(plan.adime.diagnosis.statements.map((d) => d.code), ["NC-3.2"]);
    assert.equal(plan.adime.diagnosis.terminology.issues[0].kind, "unknown_code");
    assert.ok(plan.warnings.some((w) => /NC-3\.1 is not in the NCP diagnostic terminology/.test(w)));
  });
  test("a row from another edition than the configured one is refused", () => {
    const plan = run({ edition: "2006", terms: { "NC-3.2": TERMS["NC-3.2"], "NC-3.1": row("NC-3.1", "Underweight", { edition: "2020" }) } });
    assert.deepEqual(plan.adime.diagnosis.statements.map((d) => d.code), ["NC-3.2"]);
    assert.equal(plan.adime.diagnosis.terminology.issues[0].kind, "edition_mismatch");
  });
  test("when every candidate is refused the note does not claim there is no diagnosis", () => {
    const plan = run({ edition: "2020", terms: TERMS });
    assert.equal(plan.adime.diagnosis.statements.length, 0);
    assert.equal(plan.adime.diagnosis.none_identified, false);
    assert.match(plan.adime.diagnosis.note, /could not be coded/);
    assert.doesNotMatch(plan.note.text, /No nutrition diagnosis identified/);
  });
  test("a failed terminology read keeps the diagnoses and marks them not validated", () => {
    const plan = run({ edition: "2006", error: "ncp_diagnosis_terms returned no rows" });
    assert.deepEqual(plan.adime.diagnosis.statements.map((d) => d.code), ["NC-3.2", "NC-3.1"]);
    assert.ok(plan.adime.diagnosis.statements.every((d) => d.terminology.validated === false));
    assert.equal(plan.adime.diagnosis.terminology.validated, false);
    assert.ok(plan.warnings.some((w) => /could not be read.*not validated/.test(w)));
  });
  test("no terminology supplied at all is stated, not silently accepted", () => {
    const plan = run(undefined);
    assert.ok(plan.warnings.some((w) => /No NCP terminology was supplied/.test(w)));
  });
  test("a (specify) term without its specify text is refused", () => {
    const a2 = { weight_kg: 60, height_cm: 165 };
    const pat = { sex: "female", age_years: 28 };
    const parts = { energy: energyFor(pat, a2), diet: { days_assessed: 3, summary: { headline: "g", gap_counts: {}, priority_gaps: [{ nutrient: "iron", label: "Iron", gap_level: "likely_inadequate", confidence: "high", percent_of_target: 40 }] } }, errors: {} };
    const plan = buildCarePlan(parse({ patient: pat, anthropometry: a2 }), parts, { terminology: { edition: "2006", terms: { "NI-55.1": row("NI-55.1", "Inadequate mineral intake", { specify_required: true }) } } });
    assert.equal(plan.adime.diagnosis.statements[0].specify, "Iron");
    assert.equal(plan.adime.diagnosis.statements[0].problem, "Inadequate mineral intake (Iron)");
  });
});

describe("PES: duplicates and redundancy", () => {
  test("the output never carries the same code twice", () => {
    const patient = { sex: "female", age_years: 34, setting: "hospital" };
    const a = { weight_kg: 41, height_cm: 160, usual_weight_kg: 50, weight_loss_days: 91 };
    const plan = buildCarePlan(parse({ patient, anthropometry: a, diet: { energy_kcal: 700, protein_g: 25 } }), { energy: energyFor(patient, a), errors: {} });
    const codes = plan.adime.diagnosis.statements.map((d) => d.code);
    assert.equal(new Set(codes).size, codes.length);
    for (const d of plan.adime.diagnosis.statements) assert.equal(new Set(d.signs.map((s) => s.toLowerCase())).size, d.signs.length);
  });
  test("the diagnosis section reports what was merged, suppressed and unsupported (empty when nothing was)", () => {
    const patient = { sex: "male", age_years: 30 };
    const a = { weight_kg: 64, height_cm: 168 };
    const plan = buildCarePlan(parse({ patient, anthropometry: a, activity: { pal_category: "active" } }), { energy: energyFor(patient, a, "active"), errors: {} });
    assert.deepEqual(plan.adime.diagnosis.suppressed, []);
    assert.deepEqual(plan.adime.diagnosis.merged_codes, []);
    assert.deepEqual(plan.adime.diagnosis.not_supported, []);
  });
});
