// One-call care plan (v1.82.0): POST /care-plan/adime takes the patient's data and returns a finished ADIME note.
//
// This file is pure: no I/O. The route in index.js runs the existing engines (WHO growth, energy, biochemistry, NFPE,
// dietary assessment, meal plan) and passes their results in as `parts`. buildCarePlan() then
//   1. assembles the Assessment from those results,
//   2. proposes provisional nutrition diagnoses (PES statements, NCP terms from sql/017, rules in src/pesRules.js) from the supplied findings,
//   3. sets energy and protein prescriptions and the Intervention (goals, strategies, education, coordination),
//   4. lists Monitoring and Evaluation, and
//   5. renders the whole thing as a Markdown note.
//
// Nothing here is a clinical decision. Every diagnosis is "provisional". The etiology is never taken from the medical condition: it is what
// the clinician supplied (clinical.etiologies), a reported symptom that limits intake (marked provisional) or "not stated". Each sign is marked
// confirmed or provisional, codes are checked against the configured NCP terminology edition, duplicates are merged or suppressed, every
// assumption is listed, and the note says it needs a clinician's review.

import { whoAdultBmiClass, weightLossSignificanceBracketed as weightLossSignificance } from "./fhirNcp.js";
import { screenAdultRefeedingRisk, electrolyteStatus } from "./refeedingRiskScreen.js";
import { normalizeSexMF } from "./energyEngine.js";
import { findMissingInformation, buildClinicalWarnings, dataCompleteness, inputQualityWarnings } from "./carePlanGaps.js";
import { buildMonitoring } from "./carePlanMonitoring.js";
import { ncstAssessment, onRutfRation, addNcstIntervention, NCST_RATION } from "./ncstCarePlan.js";
import { rutfRation, impowMedicines, IMPOW_EXIT } from "./impowCarePlan.js";
import { NCP_DEFAULT_EDITION, parseEtiologies, resolveEtiology, sign, checkTerm, consolidate, pesText, domainOfCode } from "./pesRules.js";

/** Priority order of the diagnoses this module can propose, which is also the list of NCP codes the route loads from ncp_diagnosis_terms. */
export const CARE_PLAN_DX_ORDER = ["NI-5.2", "NC-3.2", "NC-3.1", "NC-3.3", "NI-1.4", "NI-52.1", "NC-2.2", "NI-55.1", "NI-54.1", "NI-53.5"];

export const CARE_PLAN_SOURCE = "Composed from the API's own engines: WHO growth references, IOM/Mifflin-St Jeor energy (Krause 16th ed. ch. 2), biochemistry and NFPE references (clinical_reference_values), DRI dietary assessment, Academy/ASPEN malnutrition characteristics, NCP terminology (2006 edition)";
const DISCLAIMER = "A draft generated from the data supplied. It does not replace a dietitian's or clinician's assessment. Check every figure, diagnosis and plan against the patient and local protocols before it goes in the record.";

const round = (x, d = 0) => { const f = 10 ** d; return Math.round((x + Number.EPSILON) * f) / f; };
const isObj = (x) => x && typeof x === "object" && !Array.isArray(x);
const num = (v) => { if (typeof v === "number") return Number.isFinite(v) ? v : null; if (typeof v === "string" && v.trim() !== "") { const n = Number(v); return Number.isFinite(n) ? n : null; } return null; };
const present = (v) => v !== undefined && v !== null && v !== "";
const bad = (error) => ({ ok: false, error });
const firstSentence = (t) => (typeof t === "string" ? t.split(/(?<=\.)\s/)[0] : null);
const str = (v, max = 120) => (typeof v === "string" ? v.trim().slice(0, max) : "");

export const SETTINGS = ["hospital", "outpatient", "community"];
const APPETITE = ["good", "fair", "poor"];
const CONTEXTS = ["acute", "chronic", "social"];
const GOALS = ["maintenance", "weight_loss", "weight_gain"];

/** Validates the body and returns a normalised request. */
export function parseCarePlanRequest(body) {
  if (!isObj(body)) return bad("body must be a JSON object");
  const p = isObj(body.patient) ? body.patient : {};
  const a = isObj(body.anthropometry) ? body.anthropometry : null;
  if (!a) return bad("'anthropometry' is required: {weight_kg, height_cm, ...}");

  const sex = normalizeSexMF(p.sex);
  if (!sex) return bad("'patient.sex' is required: male or female");
  let ageMonths;
  if (present(p.age_months)) ageMonths = num(p.age_months);
  else if (present(p.age_years)) { const y = num(p.age_years); ageMonths = y === null ? null : Math.round(y * 12); }
  else return bad("'patient.age_years' (or 'age_months') is required");
  if (ageMonths === null || ageMonths < 0 || ageMonths > 1440) return bad("patient age must be between 0 and 120 years");

  const weightKg = num(a.weight_kg);
  if (weightKg === null || weightKg < 0.5 || weightKg > 500) return bad("'anthropometry.weight_kg' is required, 0.5 to 500");
  let heightCm = null;
  if (present(a.height_cm)) { heightCm = num(a.height_cm); if (heightCm === null || heightCm < 30 || heightCm > 260) return bad("'anthropometry.height_cm' must be 30 to 260"); }
  let usualKg = null;
  if (present(a.usual_weight_kg)) { usualKg = num(a.usual_weight_kg); if (usualKg === null || usualKg < 0.5 || usualKg > 500) return bad("'anthropometry.usual_weight_kg' must be 0.5 to 500"); }
  let lossPct = null;
  if (present(a.weight_loss_pct)) { lossPct = num(a.weight_loss_pct); if (lossPct === null || lossPct < 0 || lossPct > 80) return bad("'anthropometry.weight_loss_pct' must be 0 to 80"); }
  let lossDays = null;
  if (present(a.weight_loss_days)) { lossDays = num(a.weight_loss_days); if (lossDays === null || lossDays < 1 || lossDays > 3650) return bad("'anthropometry.weight_loss_days' must be 1 to 3650"); }
  let muacMm = null;
  if (present(a.muac_mm)) { muacMm = num(a.muac_mm); if (muacMm === null || muacMm < 50 || muacMm > 500) return bad("'anthropometry.muac_mm' must be in millimetres, 50 to 500"); }
  let waistCm = null;
  if (present(a.waist_cm)) { waistCm = num(a.waist_cm); if (waistCm === null || waistCm < 30 || waistCm > 250) return bad("'anthropometry.waist_cm' must be 30 to 250"); }

  const c = isObj(body.clinical) ? body.clinical : {};
  const list = (v, name) => {
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.length > 20 || v.some((x) => typeof x !== "string" || !x.trim())) return null;
    return v.map((x) => x.trim().slice(0, 80));
  };
  const conditions = list(c.conditions, "conditions");
  if (conditions === null) return bad("'clinical.conditions' must be a list of up to 20 short strings");
  const symptoms = list(c.symptoms, "symptoms");
  if (symptoms === null) return bad("'clinical.symptoms' must be a list of up to 20 short strings");
  const appetite = present(c.appetite) ? String(c.appetite).toLowerCase() : null;
  if (appetite && !APPETITE.includes(appetite)) return bad(`'clinical.appetite' must be one of: ${APPETITE.join(", ")}`);
  const context = present(c.context) ? String(c.context).toLowerCase() : null;
  if (context && !CONTEXTS.includes(context)) return bad(`'clinical.context' must be one of: ${CONTEXTS.join(", ")}`);
  const goal = present(c.goal) ? String(c.goal).toLowerCase() : null;
  if (goal && !GOALS.includes(goal)) return bad(`'clinical.goal' must be one of: ${GOALS.join(", ")}`);
  let intakeHistory = null;
  if (c.intake !== undefined) {
    if (!isObj(c.intake)) return bad("'clinical.intake' must be an object: {days_negligible?, days_below_75pct?, days_below_50pct?}");
    intakeHistory = { days_negligible: null, days_below_75pct: null, days_below_50pct: null };
    for (const k of Object.keys(intakeHistory)) {
      if (!present(c.intake[k])) continue;
      const d = num(c.intake[k]);
      if (d === null || d < 0 || d > 365) return bad(`'clinical.intake.${k}' must be a number of days, 0 to 365`);
      intakeHistory[k] = d;
    }
  }
  if (c.stress !== undefined && (!Array.isArray(c.stress) || c.stress.length > 10)) return bad("'clinical.stress' must be a list of up to 10 {id, ...} stress factors (see GET /energy/factors)");
  const etio = parseEtiologies(c.etiologies, conditions);
  if (!etio.ok) return bad(etio.error);

  const setting = present(p.setting) ? String(p.setting).toLowerCase() : "outpatient";
  if (!SETTINGS.includes(setting)) return bad(`'patient.setting' must be one of: ${SETTINGS.join(", ")}`);
  if ((isObj(p.pregnancy) || isObj(p.lactation)) && sex !== "female") return bad("pregnancy and lactation apply to female patients only");

  const act = isObj(body.activity) ? body.activity : {};
  let biochem = null;
  if (body.biochemistry !== undefined) {
    const results = Array.isArray(body.biochemistry) ? body.biochemistry : isObj(body.biochemistry) ? body.biochemistry.results : null;
    if (!Array.isArray(results) || !results.length || results.length > 40) return bad("'biochemistry' must be a list of 1 to 40 {analyte, value, unit} (or {results: [...]})");
    biochem = results;
  }
  if (body.nfpe !== undefined && !isObj(body.nfpe)) return bad("'nfpe' must be an object (see POST /nfpe/interpret)");
  if (body.diet !== undefined && !isObj(body.diet)) return bad("'diet' must be an object: {days: [...]} or {energy_kcal, protein_g}");
  let intake = null;
  if (isObj(body.diet) && !Array.isArray(body.diet.days) && (present(body.diet.energy_kcal) || present(body.diet.protein_g))) {
    intake = { energy_kcal: present(body.diet.energy_kcal) ? num(body.diet.energy_kcal) : null, protein_g: present(body.diet.protein_g) ? num(body.diet.protein_g) : null };
    if ((present(body.diet.energy_kcal) && (intake.energy_kcal === null || intake.energy_kcal < 0 || intake.energy_kcal > 10000)) || (present(body.diet.protein_g) && (intake.protein_g === null || intake.protein_g < 0 || intake.protein_g > 500))) return bad("'diet.energy_kcal' must be 0 to 10000 and 'diet.protein_g' 0 to 500");
  }
  let mealPlan = null;
  if (body.meal_plan !== undefined && body.meal_plan !== false) {
    if (body.meal_plan === true) mealPlan = {};
    else if (isObj(body.meal_plan)) mealPlan = body.meal_plan;
    else return bad("'meal_plan' must be true or an object of /meal-plan/generate options (days, meals_per_day, diet, avoid, month, ...)");
  }

  const data = {
      patient: { name: str(p.name, 80) || null, id: str(p.id, 60) || null, sex, ageMonths, ageYears: ageMonths / 12, child: ageMonths <= 228, setting, pregnancy: isObj(p.pregnancy) ? p.pregnancy : null, lactation: isObj(p.lactation) ? p.lactation : null },
      anthro: { weightKg, heightCm, usualKg, lossPct, lossDays, muacMm, waistCm, oedema: a.oedema === true, intentional: a.weight_loss_intentional === true },
      clinical: { conditions, symptoms, appetite, context, goal, stress: c.stress ?? [], etiologies: etio.data, author: str(c.author, 80) || null, intake: intakeHistory, electrolytesSeverelyLow: c.prefeeding_electrolytes_severely_low === true },
      activity: { pal_category: act.pal_category, pal: act.pal, activity_factor: act.activity_factor, activity_position: act.activity_position, activities: act.activities },
      biochem, nfpe: body.nfpe ?? null, diet: isObj(body.diet) ? body.diet : null, intake, mealPlan,
      // What the caller actually sent, so "not provided" can be told apart from "provided and empty" (symptoms: [] means none reported).
      provided: {
        oedema: present(a.oedema), intentional: present(a.weight_loss_intentional), usual: present(a.usual_weight_kg), lossPct: present(a.weight_loss_pct),
        symptoms: c.symptoms !== undefined, conditions: c.conditions !== undefined, appetite: present(c.appetite), context: present(c.context),
        intakeHistory: c.intake !== undefined, diet: body.diet !== undefined, nfpe: body.nfpe !== undefined, biochem: body.biochemistry !== undefined,
        pregnancyField: p.pregnancy !== undefined || p.lactation !== undefined,
      },
  };
  data.inputWarnings = inputQualityWarnings(body, data);
  return { ok: true, data };
}

// ── helpers ──────────────────────────────────────────────────────────────

const has = (list, re) => list.some((x) => re.test(x));
const MINERAL_RE = /iron|zinc|calcium|magnes|potass|phosph|selen|copper|mangan|iodin|sodium|fluor|chrom|molyb/i;

function riskNotes(conditions) {
  const out = [];
  if (has(conditions, /ckd|renal|kidney|dialys/i)) out.push({ condition: "kidney disease", use: "POST /renal-nutrition/plan", why: "protein, potassium, phosphorus and fluid targets differ from the general figures here" });
  if (has(conditions, /diabet|gdm/i)) out.push({ condition: "diabetes", use: "POST /diabetes/plan", why: "carbohydrate distribution and glucose targets" });
  if (has(conditions, /critical|icu|ventilat|sepsis/i)) out.push({ condition: "critical illness", use: "POST /critical-care/protein-by-stress", why: "protein and energy are set by metabolic stress, and a measured REE is preferred" });
  if (has(conditions, /burn/i)) out.push({ condition: "burns", use: "POST /burn-nutrition/*", why: "burn-specific energy and protein" });
  return out;
}

/** Protein reference (g/kg/day): DRI RDA by age, with an illness range for adults. */
function proteinTarget(req, illness, malnourished) {
  const { ageYears, child, pregnancy, lactation } = req.patient;
  if (child) {
    if (ageYears < 1) return { perKg: null, basis: "Infants: breast milk or formula meets protein needs (DRI AI 1.52 g/kg to 6 months, RDA 1.2 g/kg 7 to 12 months). No separate protein target set." };
    const g = ageYears < 4 ? 1.05 : ageYears < 14 ? 0.95 : 0.85;
    return { perKg: g, basis: `DRI RDA ${g} g/kg/day for this age${malnourished ? ". Catch-up growth needs more: follow the IMPOW/inpatient protocol" : ""}` };
  }
  if (pregnancy) return { perKg: 1.1, basis: "DRI RDA 1.1 g/kg/day (pregnancy, second and third trimester)" };
  if (lactation) return { perKg: 1.3, basis: "DRI RDA 1.3 g/kg/day (lactation)" };
  if (illness || malnourished) return { perKg: 1.25, range: [1.0, 1.5], basis: "Illness or malnutrition: usual clinical range 1.0 to 1.5 g/kg/day, midpoint used. Adjust to the condition and to renal and hepatic function" };
  if (ageYears >= 65) return { perKg: 1.0, range: [1.0, 1.2], basis: "Older adult: 1.0 to 1.2 g/kg/day is commonly advised; 1.0 used (DRI RDA for adults is 0.8)" };
  return { perKg: 0.8, basis: "DRI RDA 0.8 g/kg/day for healthy adults" };
}

function labFlags(biochem) {
  if (!biochem?.results) return [];
  return biochem.results
    .map((r) => ({ analyte: r.analyte ?? r.input?.analyte ?? "result", status: r.status, value: r.value ?? r.input?.value ?? null, unit: r.unit ?? r.input?.unit ?? null, range: r.range?.display ?? null }))
    .filter((r) => r.status === "low" || r.status === "high");
}

// ── main assembly ────────────────────────────────────────────────────────

/**
 * req: parseCarePlanRequest().data
 * parts: { growth, energy, biochem, nfpe, diet, mealPlan, errors } — each the `data` of the matching engine, or undefined.
 *   errors: { [part]: "reason" } for engines that were asked for and failed.
 */
export function buildCarePlan(req, parts = {}, opts = {}) {
  const { patient, anthro, clinical } = req;
  const warnings = [];
  const assumptions = [];
  const unavailable = [];
  for (const [section, reason] of Object.entries(parts.errors || {})) unavailable.push({ section, reason });

  // — Anthropometry —
  const heightM = anthro.heightCm ? anthro.heightCm / 100 : null;
  const bmi = heightM ? anthro.weightKg / (heightM * heightM) : null;
  const anthropometric = { weight_kg: anthro.weightKg, height_cm: anthro.heightCm, bmi: bmi === null ? null : round(bmi, 1) };
  let bmiClass = null;
  if (!patient.child && bmi !== null) {
    bmiClass = whoAdultBmiClass(bmi);
    anthropometric.bmi_class = bmiClass.code;
    if (anthro.waistCm) anthropometric.waist_cm = anthro.waistCm;
  }
  if (!patient.child && bmi === null) unavailable.push({ section: "anthropometric.bmi", reason: "height_cm was not supplied" });
  if (anthro.muacMm) anthropometric.muac_mm = anthro.muacMm;
  if (anthro.oedema) anthropometric.bilateral_pitting_oedema = true;
  if (patient.child) {
    if (parts.growth) anthropometric.growth = { attention: parts.growth.attention, acute_malnutrition_signals: parts.growth.acute_malnutrition_signals, indicators: parts.growth.indicators, not_assessed: parts.growth.not_assessed };
    else if (!parts.errors?.growth) unavailable.push({ section: "anthropometric.growth", reason: "WHO growth indicators were not available" });
  }

  // — Weight history —
  let lossPct = anthro.lossPct;
  if (lossPct === null && anthro.usualKg && anthro.usualKg > anthro.weightKg) lossPct = round(((anthro.usualKg - anthro.weightKg) / anthro.usualKg) * 100, 1);
  let weightHistory = null;
  if (lossPct !== null && lossPct > 0) {
    const sig = anthro.lossDays ? weightLossSignificance(lossPct, anthro.lossDays) : null;
    weightHistory = { usual_weight_kg: anthro.usualKg, loss_percent: lossPct, period_days: anthro.lossDays, significance: sig?.level ?? "period_not_given", interval: sig?.interval ?? null, intentional: anthro.intentional };
    if (!anthro.lossDays) warnings.push("Weight loss was given without weight_loss_days, so its clinical significance could not be graded.");
  }

  // — Biochemistry —
  const flags = labFlags(parts.biochem);
  const biochemical = parts.biochem ? { headline: parts.biochem.summary?.headline, outside_range: flags } : null;

  // — NFPE / clinical —
  const aspen = parts.nfpe?.aspen ?? null;
  const clinicalAssessment = parts.nfpe ? {
    aspen: aspen ? { context: aspen.context, status: aspen.status, summary: aspen.summary } : null,
    sites_flagged: parts.nfpe.sites?.flagged ?? null,
    possible_nutrition_etiologies: (parts.nfpe.findings?.possible_nutrition_etiologies ?? []).slice(0, 3),
    nonnutritional_causes_to_exclude: parts.nfpe.findings?.nonnutritional_causes_to_exclude ?? [],
  } : null;

  // — Energy and protein —
  const eng = parts.energy;
  let rec = eng?.recommended ?? null;
  // Total energy requirement (TEE) is kept apart from resting energy expenditure (REE): REE is only the resting part.
  let energyKind = rec ? "equation_based" : null;
  if (!rec && !patient.child && patient.ageYears >= 18) {
    // The IOM equations do not cover BMI under 18.5, and the REE route needs an activity factor: fall back to the existing weight-based estimate,
    // labelled provisional so it is never read as a prescription.
    rec = { id: "weight_based_30_kcal_per_kg", kcal: round(30 * anthro.weightKg), reason: "Provisional weight-based estimate of 30 kcal/kg/day (the usual clinical range is 25 to 35), used because no equation-based total energy estimate applied" };
    energyKind = "provisional_weight_based";
    warnings.push("The total energy figure is a provisional weight-based estimate, not a prescription: no IOM or REE-based total applied to this patient. Confirm it with a measured REE or an equation chosen by the clinician.");
  }
  const reeKcal = eng?.ree?.kcal ?? null;
  const energyIncludes = !rec ? null : energyKind === "provisional_weight_based" ? "A whole-day estimate from body weight. It is not built from REE, so it carries no activity or stress factor." : /^ree_/.test(rec.id) ? "Resting energy expenditure multiplied by the stress and activity factors supplied." : "An IOM equation for total energy: it already includes physical activity at the PAL used (and any pregnancy or lactation add-on). It is not REE.";
  if (!rec) unavailable.push({ section: "requirements.energy", reason: parts.errors?.energy || "energy could not be calculated (adults need height_cm; children need height_cm and activity)" });
  if (eng?.activity && !req.activity.pal_category && !req.activity.pal && !req.activity.activities && !req.activity.activity_factor && patient.ageMonths >= 36) assumptions.push("No activity level supplied, so a sedentary PAL was assumed for the energy estimate.");
  for (const w of eng?.warnings ?? []) if (!warnings.includes(w)) warnings.push(w);

  const acute = parts.growth?.acute_malnutrition_signals ?? null;
  const childAcute = patient.child && ((acute && acute.level && acute.level !== "none") || anthro.oedema);
  req = { ...req, severeAcute: acute?.level === "severe" || Boolean(anthro.oedema) };
  const aspenMal = aspen && /criteria_met/.test(aspen.status) && aspen.status !== "criteria_not_met";
  const underweightAdult = bmi !== null && !patient.child && bmi < 18.5;
  const sigLoss = weightHistory && ["significant", "severe"].includes(weightHistory.significance);
  const malnourished = Boolean(childAcute || aspenMal || underweightAdult || sigLoss);
  const illness = clinical.conditions.length > 0 || (clinical.stress?.length ?? 0) > 0;

  const energyPct = parts.diet?.energy?.percent_of_target ?? (req.intake?.energy_kcal != null && rec ? round((req.intake.energy_kcal / rec.kcal) * 100, 0) : null);
  // — Refeeding risk —
  // Adults (18 and over) are screened against ASPEN 2020 Table 3 (src/refeedingRiskScreen.js): BMI, weight loss over its timeframe, how long intake has
  // been inadequate, and pre-feeding potassium, phosphate and magnesium. Missing information is listed, never assumed normal. Under 18 keeps the
  // earlier paediatric rules. The starting target and advancement come from the stored ASPEN reference (parts.refeedingInit).
  const labsError = parts.errors?.biochem ?? null;
  const screen = patient.ageYears >= 18
    ? screenAdultRefeedingRisk(
      { ageYears: patient.ageYears, context: clinical.context, appetite: clinical.appetite, intake: clinical.intake, severelyLow: clinical.electrolytesSeverelyLow },
      { bmi, lossPct, lossDays: anthro.lossDays, energyPct, malnourished, results: parts.biochem?.results ?? null, labsError })
    : null;
  const childReasons = patient.ageYears < 18 ? refeedingScreen({ req, bmi, lossPct, flags, parts, energyPct }) : null;
  const refeeding = screen ? (screen.status === "at_risk" ? screen.reasons : null) : childReasons;
  const init = parts.refeedingInit ?? null;
  const missingLytes = screen
    ? screen.missing_information.filter((m) => m.item.startsWith("baseline_"))
    : childReasons ? electrolyteStatus(parts.biochem?.results, labsError).filter((e) => e.state === "not_supplied" || e.state === "not_usable").map((e) => ({ item: `baseline_${e.id}`, message: `Baseline ${e.label} is not available (${e.reason}). It is not assumed to be normal.`, action: "Obtain it before nutrition starts (ASPEN)." })) : [];
  const severelyLow = clinical.electrolytesSeverelyLow;
  if (childAcute) for (const m of missingLytes) m.action = "IMPOW lists urea and electrolytes for acutely unwell children and those referred for inpatient care.";
  const refeedingRisk = refeeding ? {
    possible: true,
    ...(screen ? { level: screen.level, method: screen.method } : {}),
    reasons: refeeding,
    missing_information: screen ? screen.missing_information : missingLytes,
    advice: childAcute ? CHILD_ACUTE_FEEDING_ADVICE : refeedingAdvice({ init, missingLytes, severelyLow }),
  } : null;
  const refeedingScreenOut = screen ? { ...screen } : null;
  if (screen && screen.status === "cannot_exclude") {
    warnings.push(`Refeeding risk could not be excluded: ${[...screen.missing_information.map((m) => m.item.replace(/^baseline_/, "baseline ").replace(/_/g, " ")), ...screen.not_graded.map((n) => n.criterion.replace(/_/g, " "))].join(", ")} not available or not gradable. Check potassium, phosphate and magnesium and the intake history before feeding starts.`);
  } else if (refeedingRisk && missingLytes.length && !childAcute) {
    warnings.push(`Refeeding risk is flagged and baseline ${missingLytes.map((m) => m.item.replace("baseline_", "")).join(", ")} ${missingLytes.length > 1 ? "are" : "is"} missing. Obtain ${missingLytes.length > 1 ? "them" : "it"} before nutrition starts; not assumed normal.`);
  }

  const ncst = ncstAssessment(req, { bmi, lossPct });
  if (ncst) anthropometric.ncst = ncst;
  // goal: explicit, else derived
  let goal = clinical.goal;
  if (!goal) goal = malnourished ? "weight_gain" : !patient.child && bmi !== null && bmi >= 30 && !illness ? "weight_loss" : "maintenance";
  const prescription = { energy_kcal: null, energy_basis: null, protein_g: null, protein_g_per_kg: null, protein_basis: null };
  if (rec) {
    const provisional = energyKind === "provisional_weight_based";
    let kcal = rec.kcal;
    let basis = `Estimated total energy needs ${rec.kcal} kcal/day (${rec.id}). ${rec.reason}.${reeKcal ? ` For comparison, resting energy expenditure (REE) is ${round(reeKcal)} kcal/day; REE is not the total requirement.` : ""}`;
    let status = provisional ? "provisional_weight_based_estimate" : "equation_based_estimate";
    if (patient.child) {
      if (childAcute) { kcal = null; status = "by_protocol"; basis = `Estimated maintenance ${rec.kcal} kcal/day is not the target: acute malnutrition is treated by protocol (RUTF/F-75/F-100 under the Malawi IMPOW guidelines and WHO), not by an adult-style kcal figure.`; }
      else if (goal === "weight_gain") basis += " Weight gain wanted: add a catch-up allowance set by the clinician.";
    } else if (patient.pregnancy || patient.lactation) {
      basis += " Pregnancy/lactation add-ons are included.";
    } else if (refeedingRisk) {
      kcal = rec.kcal; basis = `Eventual goal: ${rec.kcal} kcal/day, the estimated total energy need (${rec.id}). This is where feeding is advanced to, not where it starts: see refeeding for the starting target.${provisional ? " The goal itself is provisional (weight-based)." : ""}${reeKcal ? ` Resting energy expenditure (REE) is ${round(reeKcal)} kcal/day, shown for comparison.` : ""} No repletion allowance is added here: the clinician sets that after the starting phase.`;
    } else if (provisional) {
      basis += " No weight-gain or weight-loss allowance was added to a provisional figure.";
    } else if (goal === "weight_gain") { kcal = rec.kcal + 500; basis += ` Plus 500 kcal/day for weight gain (starting allowance, about 0.45 kg a week).`; }
    else if (goal === "weight_loss") { kcal = rec.kcal - 500; basis += ` Minus 500 kcal/day for weight loss (starting deficit, about 0.45 kg a week).`; if (kcal < (patient.sex === "male" ? 1500 : 1200)) warnings.push(`The weight-loss energy target (${kcal} kcal) is below the usual floor of ${patient.sex === "male" ? 1500 : 1200} kcal for unsupervised plans.`); }
    prescription.energy_kcal = kcal; prescription.energy_basis = basis;
    prescription.estimated_needs_kcal = rec.kcal;
    prescription.energy_status = status;
    if (screen?.status === "cannot_exclude" && !patient.child) {
      prescription.refeeding_check_before_feeding = true;
      prescription.energy_basis += " Refeeding risk could not be excluded (see assessment.refeeding_screen): confirm potassium, phosphate and magnesium and the intake history before feeding at this figure.";
    }
    prescription.energy_is_provisional = provisional;
    if (refeedingRisk && !childAcute) {
      const ini = init?.initialCalories ? { energy_kcal_range: init.initialCalories.rangeTotalKcalFirst24h, kcal_per_kg_range: init.initialCalories.rangeKcalPerKgPerDay, window: "first 24 hours", alternative_dextrose_g_first_24h: init.initialCalories.alternativeAbsoluteDextroseGramsFirst24h, note: init.initialCalories.note }
        : init?.initialNutrition ? { energy_kcal_range: kcal ? [round(kcal * init.initialNutrition.maxPercentOfGoal[0] / 100), round(kcal * init.initialNutrition.maxPercentOfGoal[1] / 100)] : null, max_percent_of_goal: init.initialNutrition.maxPercentOfGoal, window: "at the start of feeding", glucose_infusion_rate_mg_kg_min: init.initialNutrition.glucoseInfusionRateMgKgMin, note: init.initialNutrition.note } : null;
      prescription.refeeding = {
        initial: ini,
        goal: { energy_kcal: kcal, provisional },
        advancement: init?.advancement ?? null,
        thiamin: init?.thiamin ?? null,
        electrolytes: init?.electrolytes ?? null,
        monitoring: init?.monitoring ?? null,
        fluid_sodium_protein_restriction: init?.fluidSodiumProteinRestriction ?? null,
        missing_baseline_electrolytes: missingLytes.map((m) => m.item.replace("baseline_", "")),
        delay_initiation_note: init?.delayInitiationNote ?? null,
        reference: init?.citation ?? null,
        ...(ini ? {} : { unavailable_reason: parts.errors?.refeedingInit || "the refeeding reference could not be read; use POST /refeeding/initiation" }),
      };
      prescription.initial_energy_kcal_range = ini?.energy_kcal_range ?? null;
    }
  }
  if (onRutfRation(ncst)) {
    const hiv = clinical.conditions.some((c) => /hiv|aids/i.test(c));
    prescription.energy_kcal = null;
    prescription.energy_status = "by_ncst_ration";
    prescription.energy_is_provisional = false;
    prescription.ration = NCST_RATION;
    prescription.energy_basis = `Severe undernutrition: the goal is the NCST ration (${NCST_RATION}), not a calculated figure.${refeedingRisk ? " Feeding starts at the ASPEN refeeding target and builds up to the ration." : ""}${hiv ? " For symptomatic HIV, NCST p.59 gives 20% above 2000 to 2580 kcal (about 2400 to 3100 kcal)." : ""}`;
    if (prescription.refeeding) prescription.refeeding.goal = { energy_kcal: null, ration: NCST_RATION, provisional: false };
  }
  const pt = childAcute
    ? { perKg: null, basis: "Acute malnutrition: protein comes from the feed given under the Malawi IMPOW guidelines (therapeutic or supplementary). No separate protein target is set." }
    : proteinTarget(req, illness, malnourished);
  if (pt.perKg !== null) {
    prescription.protein_g_per_kg = pt.perKg; prescription.protein_g = round(pt.perKg * anthro.weightKg);
    if (pt.range) prescription.protein_g_range = [round(pt.range[0] * anthro.weightKg), round(pt.range[1] * anthro.weightKg)];
    if (bmi !== null && bmi >= 30 && !patient.child) warnings.push("BMI is 30 or above: protein was set on actual weight. Many dietitians use an adjusted body weight here.");
  }
  prescription.protein_basis = pt.basis;
  const specialist = riskNotes(clinical.conditions);
  if (specialist.length) warnings.push("The figures are general. A condition-specific module should set the final targets (see specialist_modules).");

  // — Diet —
  let dietary = null;
  const diet = parts.diet;
  if (diet) {
    dietary = { days_assessed: diet.days_assessed, energy: diet.energy ?? null, gap_counts: diet.summary?.gap_counts ?? null, priority_gaps: (diet.summary?.priority_gaps ?? []).slice(0, 5), misreporting: diet.misreporting?.status ?? null, headline: diet.summary?.headline };
  } else if (req.intake) {
    dietary = { reported_intake: req.intake };
    if (prescription.energy_kcal || rec) {
      const target = rec?.kcal ?? prescription.energy_kcal;
      if (req.intake.energy_kcal !== null && target) dietary.energy_percent_of_estimated_needs = round((req.intake.energy_kcal / target) * 100, 0);
      if (req.intake.protein_g !== null && prescription.protein_g) dietary.protein_percent_of_target = round((req.intake.protein_g / prescription.protein_g) * 100, 0);
    }
  }
  const proteinPct = dietary?.protein_percent_of_target ?? null;

  // — Diagnoses (provisional PES) —
  // Rules in src/pesRules.js. Each sign carries its source and basis and is confirmed (measured, or computed from measured data) or
  // provisional (it leans on an estimate or a single self-reported value). The "related to" part is never the medical condition by default.
  const termCtx = { terms: opts.terminology?.terms, termsError: opts.terminology?.error, edition: opts.terminology?.edition ?? NCP_DEFAULT_EDITION };
  const dietDays = parts.diet?.days_assessed ?? 0;
  const intakeLimited = dietDays >= 3 ? null : dietDays > 0 ? `only ${dietDays} day(s) of intake were assessed` : "intake is a single reported value, not a multi-day dietary assessment";
  const energyEstimated = energyKind === "provisional_weight_based" ? "intake is compared with a provisional weight-based energy estimate, not an equation-based need" : null;
  const cands = [];
  const notSupported = [];
  const mk = (code, term, signs, extra = {}) => cands.push({ code, term, signs: signs.filter(Boolean), ...extra });
  const bmiText = bmi !== null && bmiClass ? `BMI ${round(bmi, 1)} kg/m2 (${bmiClass.code.replace(/-/g, " ")})` : null;
  const bmiSign = bmiText ? sign(bmiText, "bmi", "anthropometry", "calculated from the supplied weight and height") : null;

  if (childAcute) {
    const signs = [...(acute?.reasons ?? []).map((r) => sign(r, `growth:${r}`, "WHO growth indicators", "measured")), anthro.oedema ? sign("bilateral pitting oedema", "oedema", "anthropometry", "observed") : null];
    mk("NI-5.2", "Evident protein-energy malnutrition", signs, { severity: anthro.oedema || acute?.level === "severe" ? "severe" : "moderate" });
  } else if (aspenMal) {
    mk("NI-5.2", "Evident protein-energy malnutrition", [
      sign(aspen.summary, "nfpe:aspen", "nutrition-focused physical exam", "classified from the supplied findings"),
      clinicalAssessment?.sites_flagged ? sign(`${clinicalAssessment.sites_flagged} NFPE site(s) with fat or muscle loss`, "nfpe:sites", "nutrition-focused physical exam", "observed") : null,
    ], { severity: aspen.status === "severe_malnutrition_criteria_met" ? "severe" : "moderate" });
  }
  if (patient.child && !childAcute) {
    const under = (parts.growth?.attention ?? []).filter((x) => /weight_for_age|weight_for_length|bmi_for_age|muac/.test(x.indicator) && /under|thin|wast|low/i.test(x.status));
    if (under.length) mk("NC-3.1", "Underweight", under.map((x) => sign(`${x.indicator.replace(/_/g, " ")}: ${x.status}${x.z_score !== undefined ? ` (z ${x.z_score})` : ""}`, `growth:${x.indicator}`, "WHO growth indicators", "measured")), { severity: under.some((x) => x.severity === "severe") ? "severe" : "moderate" });
  }
  if (underweightAdult) mk("NC-3.1", "Underweight", [bmiSign], { severity: bmi < 16 ? "severe" : bmi < 17 ? "moderate" : "mild" });
  if (sigLoss && !anthro.intentional) mk("NC-3.2", "Involuntary weight loss", [
    sign(`${weightHistory.loss_percent}% weight loss over ${weightHistory.interval}`, "weight-loss", "weight history", "calculated from the supplied weights and period"),
    anthro.usualKg ? sign(`usual ${anthro.usualKg} kg, now ${anthro.weightKg} kg`, "weight-loss", "weight history", "supplied weights") : null,
  ], { severity: weightHistory.significance === "severe" ? "severe" : "moderate" });
  if (!patient.child && bmi !== null && bmi >= 25) {
    const waistCut = patient.sex === "male" ? 102 : 88;
    mk("NC-3.3", "Overweight/obesity", [bmiSign, anthro.waistCm && anthro.waistCm > waistCut ? sign(`waist ${anthro.waistCm} cm above the ${waistCut} cm cut-off`, "waist", "anthropometry", "measured") : null], { severity: bmi >= 35 ? "severe" : bmi >= 30 ? "moderate" : "mild" });
  }
  if (energyPct !== null && energyPct < 75) mk("NI-1.4", "Inadequate energy intake", [
    sign(`reported intake about ${energyPct}% of estimated energy needs`, "intake-energy", "dietary intake", "reported intake against an estimated need", energyEstimated ?? intakeLimited),
    clinical.appetite === "poor" ? sign("poor appetite", "appetite", "clinical history", "reported, not measured", "appetite is the patient's or carer's report, not a measurement") : null,
  ], { severity: energyPct < 50 ? "severe" : "moderate" });
  if (proteinPct !== null && proteinPct < 75) mk("NI-52.1", "Inadequate protein intake", [
    sign(`reported protein about ${proteinPct}% of target`, "intake-protein", "dietary intake", "reported intake against a reference target", intakeLimited),
  ], { severity: proteinPct < 50 ? "severe" : "moderate" });
  if (flags.length) {
    // A flag with no value behind it is not evidence; the same analyte twice is one finding.
    const seen = new Set();
    const usable = flags.filter((f) => {
      if (f.value === null || f.value === undefined) { notSupported.push({ code: "NC-2.2", reason: `${f.analyte} is flagged ${f.status} but no value was supplied` }); return false; }
      const k = String(f.analyte).toLowerCase();
      if (seen.has(k)) return false;
      seen.add(k); return true;
    });
    if (usable.length) mk("NC-2.2", "Altered nutrition-related laboratory values", usable.map((f) => sign(`${f.analyte} ${f.status} (${f.value}${f.unit ? " " + f.unit : ""})`, `lab:${String(f.analyte).toLowerCase()}`, "biochemistry", "measured result")), { specify: usable.map((f) => f.analyte).join(", ") });
  }
  const gaps = (diet?.summary?.priority_gaps ?? []).filter((g) => g.gap_level === "likely_inadequate" && g.confidence !== "low" && !/^(energy|protein|fat|carb)/i.test(g.nutrient));
  const fibre = gaps.filter((g) => /fib/i.test(g.nutrient));
  const minerals = gaps.filter((g) => !/fib/i.test(g.nutrient) && MINERAL_RE.test(g.nutrient));
  const vitamins = gaps.filter((g) => !/fib/i.test(g.nutrient) && !MINERAL_RE.test(g.nutrient));
  const gapSigns = (list) => list.map((g) => sign(`${g.label ?? g.nutrient} ${g.percent_of_target ?? "?"}% of target`, `diet:${g.nutrient}`, "dietary assessment", "assessed intake against the DRI", dietDays < 3 ? `only ${dietDays} day(s) of intake were assessed` : null));
  const gapNames = (list) => list.map((g) => g.label ?? g.nutrient).join(", ");
  if (minerals.length) mk("NI-55.1", "Inadequate mineral intake", gapSigns(minerals), { specify: gapNames(minerals), severity: "mild" });
  if (vitamins.length) mk("NI-54.1", "Inadequate vitamin intake", gapSigns(vitamins), { specify: gapNames(vitamins), severity: "mild" });
  if (fibre.length) mk("NI-53.5", "Inadequate fiber intake", gapSigns(fibre), { severity: "mild" });

  // Merge repeats, drop what adds nothing, then validate each survivor against the configured terminology edition.
  const cons = consolidate(cands, CARE_PLAN_DX_ORDER);
  const termIssues = [];
  const coded = [];
  for (const c of cons.kept) {
    const chk = checkTerm(c.code, c.specify, termCtx);
    if (!chk.ok) { termIssues.push(chk.issue); continue; }
    coded.push({ c, chk });
  }
  const pub = (s) => ({ finding: s.text, source: s.source, basis: s.basis, ...(s.provisional_reason ? { assumption: s.provisional_reason } : {}) });
  const built = coded.map(({ c, chk }) => {
    const term = chk.row?.term ?? c.term;
    const problem = c.specify ? `${term} (${c.specify})` : term;
    const eti = resolveEtiology(c.code, { etiologies: clinical.etiologies, symptoms: clinical.symptoms, conditions: clinical.conditions });
    const confirmed = c.signs.filter((s) => s.confirmed);
    const provisional = c.signs.filter((s) => !s.confirmed);
    const { text: etiologyText, ...etiologyDetail } = eti;
    return {
      code: c.code, term, problem, domain: chk.row?.domain ?? domainOfCode(c.code), status: "provisional",
      ...(c.severity ? { severity: c.severity } : {}), ...(c.specify ? { specify: c.specify } : {}),
      evidence_status: confirmed.length ? "supported" : "provisional_only",
      signs: c.signs.map((s) => s.text),
      evidence: { confirmed: confirmed.map(pub), provisional: provisional.map(pub) },
      etiology: etiologyText, etiology_detail: etiologyDetail,
      terminology: { edition: termCtx.edition, validated: chk.validated, ...(chk.row?.use_with_caution ? { use_with_caution: true } : {}) },
      pes: pesText(problem, etiologyText, c.signs),
    };
  });
  const diagnoses = built.slice(0, 6);
  if (built.length > 6) warnings.push(`${built.length - 6} lower-priority diagnoses were left out (top 6 kept).`);
  for (const i of termIssues) warnings.push(i.message);
  if (termCtx.termsError && diagnoses.length) warnings.push(`The NCP terminology could not be read (${termCtx.termsError}), so the diagnosis codes and term names were not validated against edition ${termCtx.edition}.`);
  else if (!termCtx.terms && diagnoses.length) warnings.push(`No NCP terminology was supplied, so the diagnosis codes were not validated against edition ${termCtx.edition}.`);
  if (diagnoses.some((d) => d.evidence_status === "provisional_only")) warnings.push("Some diagnoses rest only on provisional findings (an estimated need, a single reported intake or a self-reported symptom). Confirm the evidence before they go in the record.");
  const noDx = diagnoses.length === 0;
  const dxTerminology = { configured_edition: termCtx.edition, validated: Boolean(termCtx.terms) && !termCtx.termsError, ...(termCtx.termsError ? { error: termCtx.termsError } : {}), issues: termIssues };
  const dxNote = noDx
    ? (termIssues.length ? "Candidate diagnoses were found but could not be coded against the configured NCP terminology (see terminology.issues)." : "The data supplied do not support a nutrition diagnosis. Reassess if the picture changes.")
    : "Provisional, from rules over the supplied findings. Each sign is marked confirmed or provisional (evidence). The 'related to' part is never taken from the medical condition: it is what the clinician supplied under clinical.etiologies, a reported symptom that limits intake (provisional), or 'not stated'.";

  if (parts.mealPlan && energyKind === "provisional_weight_based") warnings.push("The meal plan is sized to a provisional energy estimate. Resize it once total energy needs are confirmed.");

  // — Intervention —
  const intervention = buildIntervention({ req, diagnoses, prescription, goal, refeedingRisk, childAcute, malnourished, mealPlan: parts.mealPlan, gaps: [...minerals, ...vitamins], bmi, lossPct, screen, ncst });
  if (specialist.length) intervention.specialist_modules = specialist;

  // — Monitoring and evaluation —
  const { warnings: monitoringWarnings, ...monitoring } = buildMonitoring({ req, diagnoses, prescription, childAcute, refeedingRisk, flags, screen, init, malnourished, goal, weightHistory, clinicalAssessment, dietary, parts, ncst });
  for (const w of monitoringWarnings) if (!warnings.includes(w)) warnings.push(w);

  // — Missing information and structured clinical warnings (additive; the plain-text `warnings` above are unchanged) —
  const gapCtx = {
    bmi, lossPct, weightHistory, malnourished, childAcute, acute, screen, refeedingRisk, flags, specialist, energyKind, energyPct, proteinPct, diagnoses,
    parts, dietDays, hasDietDays: dietDays > 0, hasLabs: Boolean(parts.biochem?.results?.length),
    mealPlanRequested: Boolean(req.mealPlan), mealPlanAvoid: Boolean(Array.isArray(req.mealPlan?.avoid) ? req.mealPlan.avoid.length : req.mealPlan?.avoid),
    termValidated: Boolean(termCtx.terms) && !termCtx.termsError,
  };
  const missingInformation = findMissingInformation(req, gapCtx);
  const clinicalWarnings = buildClinicalWarnings(req, { ...gapCtx, missing: missingInformation, inputWarnings: req.inputWarnings ?? [] });

  const plan = {
    subject: { name: patient.name, id: patient.id, sex: patient.sex, age_years: round(patient.ageYears, 2), age_months: patient.ageMonths, setting: patient.setting, group: patient.child ? "child_or_adolescent" : "adult" },
    generated_at: opts.now ?? new Date().toISOString(),
    status: "draft_for_clinician_review",
    adime: {
      assessment: {
        anthropometric, weight_history: weightHistory, biochemical, clinical: clinicalAssessment,
        client_history: { conditions: clinical.conditions, symptoms: clinical.symptoms, appetite: clinical.appetite },
        dietary,
        requirements: { energy: rec ? {
          recommended: rec, ree: eng?.ree ?? null, estimates: eng?.estimates ?? [], stress: eng?.stress ?? null,
          resting_energy_expenditure: { kcal: reeKcal === null ? null : round(reeKcal), method: eng?.ree?.method ?? null, note: reeKcal === null ? "REE could not be calculated (needs height for an adult, or a measured value)." : "Energy at rest only. It is not the total energy requirement." },
          total_energy_estimate: { kcal: rec.kcal, kind: energyKind, provisional: energyKind === "provisional_weight_based", basis: rec.id, includes: energyIncludes, ratio_to_ree: reeKcal ? round(rec.kcal / reeKcal, 2) : null },
        } : null, protein: { g_per_kg: pt.perKg, range_g_per_kg: pt.range ?? null, basis: pt.basis }, prescription_goal: goal },
        refeeding_risk: refeedingRisk,
        refeeding_screen: refeedingScreenOut,
      },
      diagnosis: {
        statements: diagnoses,
        none_identified: noDx && termIssues.length === 0,
        context_conditions: clinical.conditions,
        terminology: dxTerminology,
        suppressed: cons.suppressed,
        merged_codes: cons.merged,
        not_supported: [...cons.unsupported, ...notSupported],
        note: dxNote,
      },
      intervention,
      monitoring_evaluation: monitoring,
    },
    assumptions, warnings, sections_unavailable: unavailable,
    missing_information: missingInformation, clinical_warnings: clinicalWarnings, data_completeness: dataCompleteness(missingInformation),
    sources: [CARE_PLAN_SOURCE], disclaimer: DISCLAIMER,
  };
  plan.note = { format: "markdown", text: renderNote(plan, req) };
  return plan;
}

const CHILD_ACUTE_FEEDING_ADVICE = "No calculated starting target is set: the Malawi IMPOW protocol for the child's classification sets the feed. IMPOW lists urea and electrolytes for acutely unwell children and those referred for inpatient care.";

/** The starting-nutrition advice. Every figure and sentence about the start and advancement comes from the stored ASPEN reference (parts.refeedingInit). */
function refeedingAdvice({ init, missingLytes, severelyLow }) {
  const lead = [];
  if (missingLytes.length) lead.push(`Baseline ${missingLytes.map((m) => m.item.replace("baseline_", "")).join(", ")} ${missingLytes.length > 1 ? "are" : "is"} missing: check potassium, magnesium and phosphorus before nutrition starts (ASPEN). They are not assumed normal.`);
  if (severelyLow) lead.push(init?.delayInitiationNote ?? "Pre-feeding phosphorus, potassium or magnesium is severely low: delay starting or increasing calories until corrected (ASPEN).");
  if (!init) return [...lead, "Do not start at the goal. The refeeding reference could not be read here, so the starting target and advancement are not set: use POST /refeeding/initiation before feeding."].join(" ");
  const start = init.initialCalories
    ? `Starting target ${init.initialCalories.rangeTotalKcalFirst24h[0]} to ${init.initialCalories.rangeTotalKcalFirst24h[1]} kcal/day for the first 24 hours (${init.initialCalories.rangeKcalPerKgPerDay[0]} to ${init.initialCalories.rangeKcalPerKgPerDay[1]} kcal/kg). ${firstSentence(init.advancement) ?? ""}`
    : `Starting nutrition is limited to ${init.initialNutrition.maxPercentOfGoal[0]} to ${init.initialNutrition.maxPercentOfGoal[1]}% of the goal at first.`;
  return [...lead, `Do not start at the goal. ${severelyLow ? "Once the electrolytes are corrected: " : ""}${start} (ASPEN 2020 consensus, from the stored refeeding reference.)`].join(" ").replace(/\s+/g, " ").trim();
}

function refeedingScreen({ req, bmi, lossPct, flags, parts, energyPct }) {
  // Under 18 only: adults are screened by screenAdultRefeedingRisk() (src/refeedingRiskScreen.js).
  const r = [];
  if (lossPct !== null && lossPct >= 15) r.push(`weight loss ${lossPct}%`);
  if (energyPct !== null && energyPct !== undefined && energyPct < 50) r.push("very little recent intake");
  for (const f of flags) if (f.status === "low" && /potass|phosph|magnes/i.test(f.analyte)) r.push(`low ${f.analyte}`);
  const acute = parts.growth?.acute_malnutrition_signals;
  if (req.patient.child && (acute?.level === "severe" || req.anthro.oedema)) r.push("severe acute malnutrition");
  return r.length ? r : null;
}

const FOOD_FIRST = {
  iron: "amaranth leaves (bonongwe), cassava leaves, beans, small dried fish, with vitamin C foods at the same meal",
  zinc: "meat, small fish, beans, groundnuts",
  calcium: "small dried fish eaten whole (usipa), okra and pumpkin leaves, milk",
  vita: "pumpkin leaves (nkhwani), orange-fleshed sweet potato, ripe mango, eggs",
  vitc: "oranges, ripe mango, guava, tomatoes, leafy vegetables not overcooked",
  folate: "beans, cowpeas, leafy greens",
  vitb12: "fish, eggs, meat, milk (animal foods only)",
  fib: "whole-maize nsima (mgaiwa), beans, vegetables, fruit with skin",
};

function foodFirstFor(gaps) {
  const out = [];
  for (const g of gaps) {
    const n = String(g.nutrient).toLowerCase();
    const key = Object.keys(FOOD_FIRST).find((k) => n.includes(k) || (k === "vita" && /vit.?a|retinol/.test(n)) || (k === "vitb12" && /b12|cobalamin/.test(n)));
    if (key) out.push(`${g.label ?? g.nutrient}: ${FOOD_FIRST[key]}`);
  }
  return out;
}

function buildIntervention({ req, diagnoses, prescription, goal, refeedingRisk, childAcute, malnourished, mealPlan, gaps, bmi, lossPct, screen, ncst }) {
  const { patient } = req;
  const codes = new Set(diagnoses.map((d) => d.code));
  const goals = [];
  const strategies = [];
  const education = [];
  const coordination = [];
  const add = (arr, domain, text) => { if (!arr.some((x) => x.text === text)) arr.push({ domain, text }); };

  if (childAcute) {
    const severeAcute = req.severeAcute;
    add(strategies, "Food and/or nutrient delivery", severeAcute
      ? "Manage severe wasting or nutritional oedema by the Malawi IMPOW guidelines: check for medical complications and do an appetite test. Outpatient care with RUTF if there are no complications and the test is passed; otherwise inpatient care, starting on F-75."
      : "Manage moderate wasting by the Malawi IMPOW guidelines: supplementary food (RUSF or fortified blended food) with nutrition counselling.");
    add(strategies, "Food and/or nutrient delivery", "Continue breastfeeding for infants and young children, with extra energy- and protein-dense foods once recovering.");
    add(coordination, "Coordination of nutrition care", "Refer to the nearest IMPOW site or the paediatric ward, and screen for HIV, TB and other illness per protocol.");
    if (severeAcute && patient.ageMonths >= 6 && patient.ageMonths < 180) {
      goals.push({ indicator: "Exit from outpatient care", target: IMPOW_EXIT, timeframe: "reviewed weekly" });
      if (patient.setting !== "hospital") {
        const r = rutfRation(req.anthro.weightKg);
        if (r) add(strategies, "Food and/or nutrient delivery", `RUTF if outpatient care applies: ${r.per_day} sachets a day, ${r.per_week} a week, for ${req.anthro.weightKg} kg (IMPOW Table 21).`);
        add(coordination, "Coordination of nutrition care", impowMedicines(patient.ageMonths, req.anthro.weightKg));
      }
    } else goals.push({ indicator: "Weight gain", target: "Steady gain to the IMPOW exit criteria, with no oedema", timeframe: "per protocol" });
    add(education, "Nutrition education", severeAcute
      ? "Teach the caregiver how to give RUTF (sip water, not shared, hygiene) and complementary feeding with local foods."
      : "Teach the caregiver how to use the supplementary food (not shared, hygiene) and complementary feeding with local foods.");
  }
  if (codes.has("NC-3.1") || codes.has("NC-3.2") || codes.has("NI-1.4") || codes.has("NI-52.1") || (malnourished && !childAcute)) {
    add(strategies, "Food and/or nutrient delivery", "Energy- and protein-dense meals and snacks, small and frequent (about 6 eating times a day).");
    add(strategies, "Food and/or nutrient delivery", "Fortify nsima porridge, phala and relishes with groundnut flour, soya flour, milk and cooking oil.");
    if (!ncst) add(strategies, "Food and/or nutrient delivery", "Add oral nutritional supplements or a locally available fortified blended food when food alone does not meet the target.");
    if (onRutfRation(ncst)) {
      const ini = prescription.refeeding?.initial;
      if (ini?.energy_kcal_range) goals.push({ indicator: "Initial energy (starting target)", target: `${ini.energy_kcal_range[0]} to ${ini.energy_kcal_range[1]} kcal/day`, timeframe: ini.window });
      goals.push({ indicator: "Full ration", target: NCST_RATION, timeframe: prescription.refeeding ? "built up stepwise while stable" : "from the start of outpatient care" });
    } else if (prescription.energy_kcal && prescription.refeeding) {
      const ini = prescription.refeeding.initial;
      goals.push({ indicator: "Initial energy (starting target)", target: ini?.energy_kcal_range ? `${ini.energy_kcal_range[0]} to ${ini.energy_kcal_range[1]} kcal/day` : "not set here: use POST /refeeding/initiation", timeframe: ini?.window ?? "before feeding starts" });
      goals.push({ indicator: "Eventual energy goal", target: `${prescription.energy_kcal} kcal/day${prescription.energy_is_provisional ? " (provisional estimate)" : ""}`, timeframe: firstSentence(prescription.refeeding.advancement) ?? "reached stepwise, as the clinician directs" });
    } else if (prescription.energy_kcal) goals.push({ indicator: "Energy intake", target: `${prescription.energy_kcal} kcal/day${prescription.energy_is_provisional ? " (provisional estimate, confirm before relying on it)" : ""}`, timeframe: "within 1 week" });
    if (prescription.protein_g) goals.push({ indicator: "Protein intake", target: `${prescription.protein_g} g/day`, timeframe: prescription.refeeding ? "reached as energy is advanced, not started in full" : "within 1 week" });
    if (!patient.child) goals.push({ indicator: "Weight", target: "Stop the loss, then gain about 0.25 to 0.5 kg a week", timeframe: "4 to 8 weeks" });
    add(education, "Nutrition education", "Explain why small frequent meals and fortified foods matter, and how to fortify home meals.");
    add(coordination, "Coordination of nutrition care", "Look for and treat the cause with the clinical team (infection, HIV/TB, GI symptoms, depression, food access).");
  }
  if (ncst) addNcstIntervention({ req, ncst, refeeding: Boolean(refeedingRisk), goals, strategies, coordination, add });
  if (codes.has("NC-3.3")) {
    add(strategies, "Food and/or nutrient delivery", "Energy-reduced healthful diet: smaller nsima portions, more vegetables and legumes, less fried food, sugary drinks and sweet snacks.");
    goals.push({ indicator: "Weight", target: "About 5 to 10% loss from baseline, 0.25 to 0.5 kg a week", timeframe: "6 months" });
    if (prescription.energy_kcal) goals.push({ indicator: "Energy intake", target: `about ${prescription.energy_kcal} kcal/day`, timeframe: "ongoing" });
    add(education, "Nutrition counseling", "Set one or two behaviour goals at a time (portion size, drinks, activity) and self-monitor with a food or weight diary.");
    add(strategies, "Physical activity", "Build up to 150 minutes a week of moderate activity as the patient can manage.");
  }
  if (codes.has("NC-2.2")) {
    add(strategies, "Food and/or nutrient delivery", "Correct the abnormal laboratory values through diet and, where indicated, supplements prescribed by the clinician.");
    goals.push({ indicator: "Laboratory values", target: "Back inside the reference range for the abnormal analytes", timeframe: "repeat in 4 to 12 weeks, by analyte" });
  }
  const food = foodFirstFor(gaps);
  if (gaps.length) {
    add(strategies, "Food and/or nutrient delivery", `Food-first for the intake gaps. ${food.length ? food.join(". ") + "." : ""} Examples from the Malawi food table; check season, price and availability.`);
    goals.push({ indicator: "Micronutrient intake", target: `at or above the EAR for ${gaps.map((g) => g.label ?? g.nutrient).join(", ")}`, timeframe: "4 weeks, recheck with a repeat dietary assessment" });
  }
  if (refeedingRisk) {
    add(strategies, "Food and/or nutrient delivery", `Refeeding precautions. ${refeedingRisk.advice}`);
    add(coordination, "Coordination of nutrition care", "Tell the medical team about the refeeding risk before feeding starts.");
    const th = prescription.refeeding?.thiamin;
    if (Array.isArray(th) && th[0]) add(strategies, "Food and/or nutrient delivery", `Thiamin (ASPEN): ${th[0]}`);
    for (const m of refeedingRisk.missing_information.filter((x) => !childAcute && x.item.startsWith("baseline_"))) add(coordination, "Coordination of nutrition care", `Request ${m.item.replace("baseline_", "baseline ")} before nutrition starts. ${m.action}`);
  } else if (screen?.status === "cannot_exclude") {
    add(coordination, "Coordination of nutrition care", `Refeeding risk could not be excluded. ${[...screen.missing_information.map((m) => m.action)].filter(Boolean).join(" ")}`.trim());
  }
  if (!diagnoses.length) add(strategies, "Food and/or nutrient delivery", "No nutrition problem found. Give healthy-eating advice for age and life stage, and rescreen if the situation changes.");
  if (patient.pregnancy || patient.lactation) add(coordination, "Coordination of nutrition care", "For pregnancy and lactation targets and weight-gain advice use POST /pregnancy/plan.");

  const out = {
    prescription: { ...prescription, goal },
    goals, strategies, education, coordination,
  };
  if (mealPlan) out.meal_plan = mealPlan;
  return out;
}

// ── note ─────────────────────────────────────────────────────────────────

function renderNote(plan, req) {
  const L = [];
  const s = plan.subject;
  const a = plan.adime.assessment;
  const who = [s.name, s.id ? `ID ${s.id}` : null].filter(Boolean).join(", ") || "Patient";
  L.push("# Nutrition care note (ADIME)");
  L.push(`**${who}** | ${s.sex}, ${s.age_years < 2 ? `${s.age_months} months` : `${s.age_years} years`} | ${s.setting}`);
  L.push(`Date: ${plan.generated_at.slice(0, 10)} | Status: DRAFT for clinician review`);
  L.push("");
  L.push("## A. Assessment");
  const an = a.anthropometric;
  L.push(`- **Anthropometry:** ${an.weight_kg} kg${an.height_cm ? `, ${an.height_cm} cm` : ""}${an.bmi !== null ? `, BMI ${an.bmi}${an.bmi_class ? ` (${an.bmi_class.replace(/-/g, " ")})` : ""}` : ""}${an.muac_mm ? `, MUAC ${an.muac_mm} mm` : ""}${an.bilateral_pitting_oedema ? ", bilateral pitting oedema" : ""}.`);
  if (an.growth?.attention?.length) L.push(`- **Growth (WHO):** ${an.growth.attention.map((x) => `${x.indicator.replace(/_/g, " ")} ${x.status}${x.z_score !== undefined ? ` (z ${x.z_score})` : ""}`).join("; ")}.`);
  if (a.weight_history) L.push(`- **Weight history:** ${a.weight_history.loss_percent}% loss${a.weight_history.interval ? ` over ${a.weight_history.interval}` : ""} (${a.weight_history.significance.replace(/-/g, " ")}).`);
  if (a.biochemical) L.push(`- **Biochemistry:** ${a.biochemical.outside_range.length ? a.biochemical.outside_range.map((f) => `${f.analyte} ${f.status}`).join(", ") : "no results outside range"}.`);
  if (a.clinical?.aspen) L.push(`- **NFPE / malnutrition criteria:** ${a.clinical.aspen.summary}`);
  const ch = a.client_history;
  if (ch.conditions.length || ch.symptoms.length || ch.appetite) L.push(`- **Clinical:** ${[ch.conditions.length ? ch.conditions.join(", ") : null, ch.symptoms.length ? `symptoms: ${ch.symptoms.join(", ")}` : null, ch.appetite ? `appetite ${ch.appetite}` : null].filter(Boolean).join("; ")}.`);
  if (a.dietary) {
    const d = a.dietary;
    const bits = [d.headline, d.energy?.average_intake_kcal ? `Energy ${d.energy.average_intake_kcal} kcal${d.energy.percent_of_target ? ` (${d.energy.percent_of_target}% of target)` : ""}.` : null, d.reported_intake ? `Reported ${d.reported_intake.energy_kcal ?? "?"} kcal, ${d.reported_intake.protein_g ?? "?"} g protein${d.energy_percent_of_estimated_needs ? ` (energy ${d.energy_percent_of_estimated_needs}% of estimated needs)` : ""}.` : null].filter(Boolean);
    L.push(`- **Diet:** ${bits.join(" ")}`);
  }
  const p = plan.adime.intervention.prescription;
  const en = a.requirements.energy;
  if (en?.resting_energy_expenditure?.kcal) L.push(`- **Resting energy (REE):** ${en.resting_energy_expenditure.kcal} kcal/day (${(en.resting_energy_expenditure.method ?? "").replace(/_/g, " ")}). Resting only, not the total requirement.`);
  if (a.anthropometric.ncst) L.push(`- **NCST classification:** ${a.anthropometric.ncst.classification.replace(/_/g, " ")} (${a.anthropometric.ncst.reasons.join("; ")}).`);
  if (p.energy_status === "by_ncst_ration") L.push(`- **Energy:** ${p.energy_basis}`);
  else if (en) L.push(`- **Total energy requirement (estimate):** ${en.total_energy_estimate.kcal} kcal/day${en.total_energy_estimate.provisional ? ", PROVISIONAL weight-based figure: confirm with a measured REE or the clinician's equation before using it as a prescription" : ", equation-based"}.`);
  else if (p.energy_status === "by_protocol") L.push("- **Energy:** set by the malnutrition treatment protocol, not by a kcal figure.");
  if (p.refeeding) {
    const ini = p.refeeding.initial;
    L.push(`- **Initial feeding target (refeeding risk):** ${ini?.energy_kcal_range ? `${ini.energy_kcal_range[0]} to ${ini.energy_kcal_range[1]} kcal/day, ${ini.window}` : "not set here, use POST /refeeding/initiation"}.`);
    if (p.energy_status !== "by_ncst_ration") L.push(`- **Eventual goal:** ${p.energy_kcal} kcal/day${p.energy_is_provisional ? " (provisional)" : ""}, reached stepwise${p.refeeding.advancement ? `. ${firstSentence(p.refeeding.advancement)}` : ""}`);
  } else if (p.energy_kcal && p.energy_kcal !== en?.total_energy_estimate.kcal) L.push(`- **Energy prescription:** ${p.energy_kcal} kcal/day (total estimate adjusted for the goal).`);
  else if (p.energy_kcal && en?.total_energy_estimate.provisional) L.push(`- **Energy prescription:** none set yet: the total above is provisional.`);
  if (p.protein_g) L.push(`- **Protein:** ${p.protein_g} g/day (${p.protein_g_per_kg} g/kg).`);
  if (a.refeeding_risk) L.push(`- **Refeeding risk${a.refeeding_risk.level ? ` (${a.refeeding_risk.level})` : " possible"}:** ${a.refeeding_risk.reasons.join("; ")}.`);
  else if (a.refeeding_screen?.status === "cannot_exclude") L.push("- **Refeeding risk not excluded:** " + a.refeeding_screen.note);
  for (const m of a.refeeding_screen?.missing_information ?? []) L.push(`- **Missing for the refeeding screen:** ${m.message}`);
  L.push("");
  L.push("## D. Nutrition diagnosis");
  const dx = plan.adime.diagnosis;
  if (dx.none_identified) L.push("No nutrition diagnosis identified from the data supplied.");
  else if (!dx.statements.length) L.push("No diagnosis could be generated: " + dx.note);
  dx.statements.forEach((d, i) => L.push(`${i + 1}. **${d.code}** ${d.pes}${d.severity ? ` (${d.severity})` : ""}`));
  if (dx.statements.length && dx.context_conditions.length) L.push(`_Medical condition(s) supplied (${dx.context_conditions.join("; ")}) are context. They are not used as the cause unless the clinician links one._`);
  L.push("");
  L.push("## I. Intervention");
  const iv = plan.adime.intervention;
  for (const g of iv.goals) L.push(`- **Goal, ${g.indicator}:** ${g.target} (${g.timeframe}).`);
  for (const x of iv.strategies) L.push(`- ${x.text}`);
  for (const x of [...iv.education, ...iv.coordination]) L.push(`- ${x.text}`);
  if (iv.meal_plan?.plan?.length) L.push(`- A ${iv.meal_plan.plan.length}-day Malawian meal plan is attached in the response (adime.intervention.meal_plan).`);
  L.push("");
  L.push("## M&E. Monitoring and evaluation");
  const me = plan.adime.monitoring_evaluation;
  L.push(`Risk tier: ${me.risk.label}. Next review: ${me.next_review}.`);
  for (const m of me.indicators) {
    L.push(`- **${m.indicator}**${m.baseline ? ` (baseline ${m.baseline})` : ""}: target ${m.target}${m.target_status === "clinician_to_set" ? ` [clinician to set: needs ${(m.needs ?? []).join(", ") || "a target"}]` : ""}. Measure ${m.frequency}. Review ${m.review_timeframe}.${m.escalate_if ? ` If: ${m.escalate_if}` : ""}`);
  }
  const urgent = (plan.clinical_warnings ?? []).filter((x) => x.severity === "critical" || x.severity === "high");
  if (urgent.length) {
    L.push("");
    L.push("## Clinical warnings");
    for (const x of urgent) L.push(`- **${x.severity.toUpperCase()}:** ${x.message} ${x.action}`);
  }
  const gaps = (plan.missing_information ?? []).filter((x) => x.importance !== "useful");
  if (gaps.length) {
    L.push("");
    L.push("## Missing information (not assumed)");
    for (const x of gaps) L.push(`- **${x.importance}:** ${x.item}${x.supply_as ? ` (send as ${x.supply_as})` : ""}`);
  }
  if (plan.assumptions.length || plan.warnings.length) {
    L.push("");
    L.push("## Notes for the reviewer");
    for (const x of [...plan.assumptions, ...plan.warnings]) L.push(`- ${x}`);
  }
  L.push("");
  L.push(`_${plan.disclaimer}_`);
  return L.join("\n");
}

export function carePlanReference() {
  return {
    ok: true,
    data: {
      endpoint: "POST /care-plan/adime",
      required: ["patient.sex", "patient.age_years or age_months", "anthropometry.weight_kg"],
      sections: {
        patient: "{name?, id?, sex, age_years|age_months, setting?: hospital|outpatient|community, pregnancy?: {trimester}, lactation?: {months_postpartum}}",
        anthropometry: "{weight_kg, height_cm?, usual_weight_kg?, weight_loss_pct?, weight_loss_days?, weight_loss_intentional?, muac_mm?, waist_cm?, oedema?}",
        clinical: "{conditions?: [text], symptoms?: [text], appetite?: good|fair|poor, context?: acute|chronic|social (for the malnutrition criteria), goal?: maintenance|weight_loss|weight_gain, stress?: [{id}], etiologies?: [{diagnosis: 'NC-3.2' or a list of codes, text, status?: confirmed|suspected (default suspected), basis?, condition?: one of conditions}] (the clinician's 'related to' for a diagnosis; the only way a medical condition becomes a cause), intake?: {days_negligible?, days_below_75pct?, days_below_50pct?} (days of inadequate intake, for the ASPEN refeeding screen; the 75% and 50% rows also need context acute|chronic), prefeeding_electrolytes_severely_low?: boolean (delays refeeding per ASPEN), author?}",
        activity: "{pal_category?: sedentary|low_active|active|very_active, pal?, activity_factor?, activities?}",
        biochemistry: "[{analyte, value, unit}] (up to 40), as for POST /biochemistry/interpret",
        nfpe: "{sites?, findings?, aspen?} as for POST /nfpe/interpret",
        diet: "{days: [...]} as for POST /dietary-assessment, or {energy_kcal, protein_g} as a reported intake",
        meal_plan: "true, or {days?, meals_per_day?, diet?, avoid?, month?, ...} as for POST /meal-plan/generate (ages 2 and over)",
      },
      returns: "adime {assessment, diagnosis, intervention, monitoring_evaluation}, note {format: markdown, text}, assumptions, warnings, sections_unavailable, missing_information, clinical_warnings, data_completeness",
      limits: [
        "missing_information lists clinically important items the request did not contain, by domain (dietary_intake, symptoms, biochemical, medical_history, nfpe, anthropometric), ranked essential, important or useful, each with why it matters and the request field that would supply it (supply_as). Nothing missing is ever filled in or assumed normal. A field sent as an empty list (symptoms: []) counts as provided: none reported. clinical_warnings are structured findings {id, severity: critical|high|moderate|info, domain, message, basis, action}, each tied to the supplied facts it rests on; input problems (a misspelt field, a yes/no field sent as text, a lab row without a unit, figures that contradict each other) appear there with domain data_quality and never cause an error. data_completeness counts the gaps by rank. The plain-text warnings list is unchanged.",
        "Diagnoses are provisional and rule-based. The 'related to' part is never taken from clinical.conditions: a medical condition is context (adime.diagnosis.context_conditions) and becomes a cause only when the clinician links it under clinical.etiologies. Otherwise the cause is a reported symptom that limits intake (marked provisional) or 'cause not stated'.",
        "Each diagnosis separates evidence.confirmed (measured, or computed from measured data) from evidence.provisional (leans on an estimated need, a single reported intake, or a self-reported symptom, with the assumption stated). evidence_status is 'provisional_only' when nothing is confirmed. A finding with no value behind it is not used and is listed under not_supported.",
        "Codes and term names are checked against the NCP terminology edition the Worker is configured for (NCP_TERMINOLOGY_VERSION, default 2006) from the ncp_diagnosis_terms table. A code that is unknown, from another edition, or a '(specify)' term without its nutrient or analyte is not generated and is reported under diagnosis.terminology.issues. If the table cannot be read, diagnoses are kept but marked not validated.",
        "Duplicates: the same code is merged, repeated findings are counted once, and a diagnosis whose every finding already supports a higher-priority one is suppressed (adime.diagnosis.suppressed, with the reason).",
        "Condition-specific targets (kidney, diabetes, critical care, burns, pregnancy) come from their own endpoints; this note points to them.",
        "Energy: resting energy expenditure (REE) and the total energy requirement are reported separately (requirements.energy.resting_energy_expenditure, total_energy_estimate). When no equation-based total applies, the weight-based estimate is marked provisional (energy_is_provisional) and no weight-gain or weight-loss allowance is added to it.",
        "Refeeding risk, adults (18 and over): screened against ASPEN 2020 Table 3 (assessment.refeeding_screen): BMI, weight loss over its timeframe (needs weight_loss_days), duration of inadequate intake (clinical.intake) and pre-feeding potassium, phosphate and magnesium (biochemistry). Anything not supplied is listed under missing_information and never assumed normal; status 'cannot_exclude' means risk was not found but could not be ruled out. Muscle loss, fat loss and comorbidity severity are not scored. Electrolyte monitoring and thiamin text come from the stored ASPEN reference.",
        "Refeeding risk: prescription.refeeding gives the starting target (initial) and the eventual goal separately. The starting target comes from the stored ASPEN refeeding reference (the same calculator as POST /refeeding/initiation); if that reference cannot be read, no starting number is invented.",
        "Monitoring and evaluation: every indicator in adime.monitoring_evaluation.indicators has indicator, target, frequency and review_timeframe, plus baseline, target_status (patient_specific, provisional_estimate, protocol, reference_range or clinician_to_set) and risk_tier. Targets are worked out from the patient's own weight, prescription, baseline results and growth z-scores. When one cannot be, it is marked clinician_to_set with what is needed (targets_to_set) and is never guessed.",
        "Monitoring frequency follows clinical risk (monitoring_evaluation.risk): refeeding risk high, moderate or not excluded, high nutrition risk, or routine, crossed with the setting. Refeeding schedules (electrolytes, vital signs, daily weights, intake and output, goal review) are read from the stored ASPEN reference; if it cannot be read, a conservative interim is used and a warning says so. Other frequencies are suggestions to set to local protocol.",
        "Children up to 19 years use the WHO growth references. Acute malnutrition is managed by protocol, with no kcal figure set.",
      ],
      source: CARE_PLAN_SOURCE,
    },
  };
}
