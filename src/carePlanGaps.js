// Missing-information and clinical-warning checks for POST /care-plan/adime (v1.86.0). Pure: no I/O.
//
// Three things come out of here, all additive (nothing existing in the response changes):
//   missing_information   clinically important information the request did not contain, by domain (dietary intake, symptoms,
//                         biochemical results, medical history, nutrition-focused physical findings, anthropometry), ranked
//                         essential / important / useful, each with why it matters and which request field would supply it.
//   clinical_warnings     structured findings that need a clinician's attention: severity, domain, message, the supplied facts it
//                         rests on (basis) and what to do. They restate and extend the plain-text `warnings` list, which is kept as it was.
//   data_completeness     counts of the gaps by rank, and a plain status.
//
// Rules this file keeps:
//   - Absent is not normal. Nothing here ever fills a gap with a typical value, and no sentence says "none", "normal" or "adequate" for
//     something that was not provided. A field the caller sent as an empty list (symptoms: []) IS provided, and counts as "none reported".
//   - Every warning names the supplied facts it rests on (basis). A warning that depends on an estimate says so.
//   - Input-quality problems (misspelt fields, values that contradict each other, odd units) become data_quality warnings, not errors,
//     so existing consumers keep working.

const RANK = { essential: 0, important: 1, useful: 2 };
const SEV = { critical: 0, high: 1, moderate: 2, info: 3 };

const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const present = (v) => v !== undefined && v !== null && v !== "";
const round = (x, d = 1) => { const f = 10 ** d; return Math.round((x + Number.EPSILON) * f) / f; };
const num = (v) => { if (typeof v === "number") return Number.isFinite(v) ? v : null; if (typeof v === "string" && v.trim() !== "") { const n = Number(v); return Number.isFinite(n) ? n : null; } return null; };

// ── Input checks ─────────────────────────────────────────────────────────

const KNOWN = {
  "": ["patient", "anthropometry", "clinical", "activity", "biochemistry", "nfpe", "diet", "meal_plan"],
  patient: ["name", "id", "sex", "age_years", "age_months", "setting", "pregnancy", "lactation"],
  anthropometry: ["weight_kg", "height_cm", "usual_weight_kg", "weight_loss_pct", "weight_loss_days", "weight_loss_intentional", "muac_mm", "waist_cm", "oedema"],
  clinical: ["conditions", "symptoms", "appetite", "context", "goal", "stress", "etiologies", "author", "intake", "prefeeding_electrolytes_severely_low"],
};
const BOOLEAN_FIELDS = [["anthropometry", "oedema"], ["anthropometry", "weight_loss_intentional"], ["clinical", "prefeeding_electrolytes_severely_low"]];
const LAB_DATE_KEYS = ["date", "collected", "collected_at", "sample_date", "taken_at"];

const w = (id, severity, domain, message, basis, action) => ({ id, severity, domain, message, basis, action });

/**
 * Problems in the request itself, found from the raw body and the normalised request. Never throws and never rejects the request.
 * Returns clinical_warnings entries with domain "data_quality".
 */
export function inputQualityWarnings(body, data) {
  const out = [];
  if (!isObj(body)) return out;
  // 1. Fields the API does not read. A misspelt field is silently ignored otherwise, and its data never reaches the plan.
  for (const [section, known] of Object.entries(KNOWN)) {
    const obj = section === "" ? body : body[section];
    if (!isObj(obj)) continue;
    for (const k of Object.keys(obj)) {
      if (known.includes(k)) continue;
      const path = section ? `${section}.${k}` : k;
      out.push(w(`unrecognised_field:${path}`, "moderate", "data_quality", `The field '${path}' is not used by this endpoint, so it was ignored and nothing in the plan reflects it.`, [`'${path}' was in the request`], "Check the spelling against GET /care-plan/reference and resend if it was meant to be used."));
    }
  }
  // 2. Yes/no fields that arrived as something other than a boolean. Only `true` counts, so "yes" or "true" as text would read as not reported.
  for (const [section, key] of BOOLEAN_FIELDS) {
    const v = body[section]?.[key];
    if (v !== undefined && typeof v !== "boolean") out.push(w(`not_boolean:${section}.${key}`, "high", "data_quality", `'${section}.${key}' must be true or false but was sent as ${JSON.stringify(v)}. It was read as not reported, which could hide a real finding.`, [`${section}.${key} = ${JSON.stringify(v)}`], "Resend it as a JSON boolean (true or false)."));
  }
  // 3. Laboratory rows without a unit, and repeated analytes.
  const labs = Array.isArray(body.biochemistry) ? body.biochemistry : isObj(body.biochemistry) && Array.isArray(body.biochemistry.results) ? body.biochemistry.results : [];
  const seen = new Map();
  labs.forEach((r, i) => {
    if (!isObj(r)) return;
    const name = String(r.analyte ?? "").trim().toLowerCase();
    if (!present(r.unit)) out.push(w(`lab_unit_missing:${name || i}`, "moderate", "data_quality", `The result for '${r.analyte ?? `row ${i + 1}`}' has no unit, so it may be read against the wrong reference range.`, [`biochemistry[${i}] has no unit`], "Send the unit printed on the laboratory report."));
    if (name) seen.set(name, (seen.get(name) ?? 0) + 1);
  });
  for (const [name, n] of seen) if (n > 1) out.push(w(`lab_duplicate:${name}`, "info", "data_quality", `'${name}' appears ${n} times in the biochemistry list. Only one result per analyte should be sent, or they should carry dates so the latest can be chosen.`, [`${n} rows for ${name}`], "Send the most recent result, or add the collection date to each."));
  // 4. Values that contradict each other.
  const a = isObj(body.anthropometry) ? body.anthropometry : {};
  const weight = num(a.weight_kg), usual = num(a.usual_weight_kg), stated = num(a.weight_loss_pct), height = num(a.height_cm);
  if (weight !== null && usual !== null && usual > 0 && stated !== null) {
    const computed = round(((usual - weight) / usual) * 100, 1);
    if (Math.abs(computed - stated) > 2) out.push(w("weight_loss_inconsistent", "moderate", "data_quality", `The stated weight loss (${stated}%) does not match usual and current weight (${computed}%). The stated figure was used.`, [`weight_loss_pct ${stated}`, `usual_weight_kg ${usual}`, `weight_kg ${weight}`], "Confirm the usual weight and the current weight (and whether either was self-reported)."));
  }
  if (weight !== null && usual !== null && stated !== null && stated > 0 && usual <= weight) out.push(w("weight_loss_but_usual_not_higher", "moderate", "data_quality", "Weight loss was given, but the usual weight is not higher than the current weight.", [`usual_weight_kg ${usual}`, `weight_kg ${weight}`, `weight_loss_pct ${stated}`], "Check the usual weight and the direction of change."));
  if (data && !data.patient.child && height !== null && height < 100) out.push(w("adult_height_low", "moderate", "data_quality", `An adult height of ${height} cm is unusual. It may be in the wrong unit or a child's measurement, and it drives BMI and the energy equations.`, [`height_cm ${height}`, `age ${round(data.patient.ageYears, 1)} years`], "Re-measure or confirm the height."));
  if (data && weight !== null && height !== null && height >= 30) {
    const bmi = weight / ((height / 100) ** 2);
    if (!data.patient.child && (bmi < 10 || bmi > 70)) out.push(w("bmi_implausible", "high", "data_quality", `BMI works out at ${round(bmi, 1)}, which is outside what is plausible for an adult. Weight or height is probably wrong.`, [`weight_kg ${weight}`, `height_cm ${height}`], "Re-check both measurements before relying on anything in this plan."));
  }
  if (data && (data.patient.pregnancy || data.patient.lactation) && (data.patient.ageYears < 10 || data.patient.ageYears > 55)) out.push(w("pregnancy_age_implausible", "moderate", "data_quality", `Pregnancy or lactation was given for a patient aged ${round(data.patient.ageYears, 1)} years. Please check the age.`, [`age ${round(data.patient.ageYears, 1)} years`], "Confirm the age and the pregnancy or lactation status."));
  return out;
}

// ── Missing information ──────────────────────────────────────────────────

const gap = (id, domain, importance, item, why, supply_as, extra = {}) => ({ id, domain, importance, item, why, supply_as, status: "not_provided", ...extra });
const RE = {
  neuro: /stroke|cva|parkinson|dementia|motor neuron|cerebral palsy|head and neck|oesophag|esophag|myasthenia/i,
  diabetes: /diabet|gdm/i,
  kidney: /ckd|renal|kidney|dialys/i,
  liver: /liver|cirrho|hepat/i,
  hiv: /hiv|aids|tuberc|\btb\b/i,
  glucoseLab: /glucose|hba1c|a1c|glycated/i,
  kidneyLab: /creatinine|egfr|urea|potassium/i,
  swallowSym: /swallow|dysphag|chok|aspirat/i,
};
const hasMatch = (list, re) => list.some((x) => re.test(x));

/**
 * ctx: { bmi, lossPct, weightHistory, malnourished, childAcute, screen, parts, energyKind, dietDays }
 * Returns an ordered list (essential first). The refeeding screen's own gaps are folded in once, not repeated.
 */
export function findMissingInformation(req, ctx = {}) {
  const { patient, anthro, clinical, provided: pv = {} } = req;
  const { bmi = null, lossPct = null, malnourished = false, childAcute = false, screen = null, parts = {}, dietDays = 0 } = ctx;
  const hospital = patient.setting === "hospital";
  const needsDepth = hospital || malnourished || childAcute || clinical.appetite === "poor" || (lossPct !== null && lossPct > 0);
  const rank = (essentialIf) => (essentialIf ? "essential" : needsDepth ? "important" : "useful");
  const out = [];
  const add = (g) => { if (!out.some((x) => x.id === g.id)) out.push(g); };

  // Anthropometry
  if (anthro.heightCm === null) add(gap("height", "anthropometric", "essential", "Height or length", patient.child ? "WHO growth indicators (length/height-for-age, weight-for-height) and BMI-for-age cannot be classified without it." : "BMI cannot be calculated and the energy equations cannot run without it.", "anthropometry.height_cm"));
  if (!patient.child && lossPct === null && !pv.usual && !pv.lossPct) add(gap("weight_history", "anthropometric", hospital ? "important" : "useful", "Weight history: usual weight and the period it changed over", "Weight loss is a malnutrition criterion and a refeeding-risk criterion. Without a usual weight, loss is neither shown nor ruled out.", "anthropometry.usual_weight_kg and anthropometry.weight_loss_days"));
  if (lossPct !== null && lossPct > 0 && !anthro.lossDays) add(gap("weight_loss_days", "anthropometric", "essential", "Time over which the weight was lost", "ASPEN and the Academy grade loss by timeframe (for example 5% in 1 month versus 5% in 6 months), so the loss cannot be graded without it.", "anthropometry.weight_loss_days"));
  if (lossPct !== null && lossPct > 0 && !pv.intentional) add(gap("weight_loss_intent", "anthropometric", "important", "Whether the weight loss was intentional", "Intentional loss is interpreted differently from unintentional loss, and unintentional loss drives the diagnosis.", "anthropometry.weight_loss_intentional"));
  if (patient.child && patient.ageMonths < 60 && !pv.oedema) add(gap("oedema_assessed", "nfpe", "important", "Whether bilateral pitting oedema was checked", "Oedema marks severe acute malnutrition in a child even when weight looks adequate. 'Not reported' is not the same as 'absent'.", "anthropometry.oedema (true or false)"));
  if (patient.child && patient.ageMonths >= 6 && patient.ageMonths < 60 && anthro.muacMm === null) add(gap("muac", "anthropometric", "important", "Mid-upper arm circumference (MUAC)", "MUAC is the community screening measure for acute malnutrition at 6 to 59 months (IMPOW cut-offs).", "anthropometry.muac_mm (millimetres)"));

  // Dietary intake
  const multiDay = dietDays >= 3;
  if (!pv.diet) add(gap("dietary_intake", "dietary_intake", rank(malnourished || childAcute || (lossPct ?? 0) > 0), "Usual dietary intake (24-hour recall or a food diary)", "Without intake, an inadequate-intake diagnosis cannot be made or ruled out, and energy and protein targets cannot be compared with what the person eats.", "diet (days of foods, or energy_kcal and protein_g)"));
  else if (!multiDay) add(gap("dietary_intake_days", "dietary_intake", "useful", "Intake over more than one day (three or more days, including a weekend day)", dietDays > 0 ? `Only ${dietDays} day(s) were assessed, so usual intake is uncertain.` : "Intake was given as a single reported value, so it is treated as provisional.", "diet.days"));
  if (!pv.intakeHistory && !screen?.missing_information?.some((m) => m.item === "intake_duration") && (clinical.appetite === "poor" || (lossPct ?? 0) > 0 || malnourished) && patient.ageYears >= 18) add(gap("intake_duration", "dietary_intake", "important", "How long intake has been poor", "Duration of reduced intake grades malnutrition and refeeding risk.", "clinical.intake {days_negligible, days_below_75pct, days_below_50pct}"));
  if (ctx.mealPlanRequested && !ctx.mealPlanAvoid) add(gap("food_allergy_restrictions", "dietary_intake", "important", "Food allergies, intolerances and religious or cultural restrictions", "A meal plan was requested. It is built without knowing what the person cannot eat, so it could include a food that is unsafe or unacceptable for them.", "meal_plan.avoid (and meal_plan.diet)"));

  // Symptoms
  if (!pv.symptoms) add(gap("symptoms", "symptoms", rank(false), "Symptoms that affect eating or absorption: nausea, vomiting, diarrhoea, constipation, difficulty chewing or swallowing, early fullness, pain on eating", "These explain a low intake and point to the 'related to' part of a diagnosis. Their absence from the request is not read as 'none'.", "clinical.symptoms (send an empty list if none are present, so it is recorded as none reported)"));
  if (!pv.appetite) add(gap("appetite", "symptoms", rank(false), "Appetite (good, fair or poor)", "Appetite is a sign for inadequate intake and feeds the refeeding screen.", "clinical.appetite"));
  if (!pv.symptoms && (patient.ageYears >= 65 || hasMatch(clinical.conditions, RE.neuro))) add(gap("swallowing", "symptoms", "important", "Chewing and swallowing ability", "Age 65 or over, or a neurological or head and neck condition, raises the chance of dysphagia, which changes which foods and textures are safe.", "clinical.symptoms"));

  // Biochemical results
  const labs = parts.biochem?.results ?? null;
  const labNames = (labs ?? []).map((r) => String(r.analyte ?? r.input?.analyte ?? "")).filter(Boolean);
  if (!pv.biochem) {
    const suggested = ["haemoglobin / full blood count", "sodium, potassium, urea and creatinine", "glucose"];
    if (hospital || malnourished) suggested.push("magnesium and phosphate");
    if (hasMatch(clinical.conditions, RE.diabetes)) suggested.push("HbA1c");
    add(gap("biochemistry", "biochemical", rank(false), "Recent biochemical results", "No laboratory data were supplied, so no biochemical sign can be used for diagnosis, and anaemia, electrolyte, renal and glucose problems cannot be seen. They are not assumed normal.", "biochemistry", { suggested_analytes: suggested }));
  } else if (labs) {
    if (hasMatch(clinical.conditions, RE.diabetes) && !labNames.some((n) => RE.glucoseLab.test(n))) add(gap("lab_glucose_control", "biochemical", "important", "Glucose or HbA1c", "Diabetes was listed, but no glucose or HbA1c result was supplied, so glycaemic control is unknown.", "biochemistry"));
    if (hasMatch(clinical.conditions, RE.kidney) && !(labNames.some((n) => /creatinine|egfr/i.test(n)) && labNames.some((n) => /potassium/i.test(n)))) add(gap("lab_kidney", "biochemical", "important", "Creatinine or eGFR, and potassium", "Kidney disease was listed, but renal function and potassium were not both supplied. Protein, potassium and phosphate targets depend on them.", "biochemistry"));
    if (!labs.some((r) => LAB_DATE_KEYS.some((k) => present(r[k] ?? r.input?.[k])))) add(gap("lab_dates", "biochemical", "useful", "When the results were collected", "Results have no collection date, so it is unknown how current they are.", "biochemistry[].date"));
  }
  for (const m of screen?.missing_information ?? []) {
    const lab = m.item.startsWith("baseline_");
    const mapped = { bmi: "height", weight_history: "weight_history", weight_loss_timeframe: "weight_loss_days" }[m.item];
    if (mapped) continue;
    add(gap(m.item, lab ? "biochemical" : "dietary_intake", "essential", lab ? `Baseline ${m.item.replace("baseline_", "")}` : "How long intake has been poor", m.message, lab ? "biochemistry" : "clinical.intake", { source: "refeeding_screen", action: m.action }));
  }

  // Medical history
  if (!pv.conditions) add(gap("conditions", "medical_history", hospital ? "essential" : "important", "Medical diagnoses and comorbidities (for example HIV or TB, diabetes, kidney, liver or gut disease, cancer, recent surgery)", "Conditions decide which condition-specific targets apply and what can cause a poor intake. No condition is assumed when none is supplied.", "clinical.conditions (send an empty list if none)"));
  if (hospital || clinical.conditions.length || patient.ageYears >= 65) add(gap("medications", "medical_history", "important", "Current medications and supplements", "Drugs change appetite, absorption and laboratory results, and some interact with nutrients. This endpoint has no field for them.", null, { note: "Record them in the clinical note. They are not read by this endpoint." }));
  if (!pv.context && (hospital || malnourished)) add(gap("illness_context", "medical_history", "important", "Illness context for the malnutrition criteria (acute illness or injury, chronic illness, or social/environmental)", "The Academy/ASPEN thresholds differ by context, so the criteria cannot be applied to the right column without it.", "clinical.context"));
  if (patient.sex === "female" && patient.ageYears >= 10 && patient.ageYears <= 49 && !pv.pregnancyField) add(gap("pregnancy_status", "medical_history", hospital ? "important" : "useful", "Pregnancy or lactation status", "Both change energy, protein and micronutrient needs. Not stated is not read as not pregnant.", "patient.pregnancy {trimester} or patient.lactation"));
  if (patient.pregnancy && !present(patient.pregnancy.trimester)) add(gap("trimester", "medical_history", "important", "Trimester of pregnancy", "Energy and protein add-ons differ by trimester.", "patient.pregnancy.trimester"));

  // Nutrition-focused physical findings
  const aspen = parts.nfpe?.aspen ?? null;
  if (!pv.nfpe) {
    add(gap("nfpe", "nfpe", rank(malnourished || childAcute), "Nutrition-focused physical examination: muscle wasting, subcutaneous fat loss, fluid accumulation and grip strength", "Malnutrition is diagnosed from at least two of six characteristics, and the physical ones (fat loss, muscle loss, fluid, grip strength) can only come from an examination. Without it malnutrition cannot be confirmed or excluded.", "nfpe"));
  } else if (aspen) {
    if (aspen.status === "insufficient_data") add(gap("nfpe_insufficient", "nfpe", "essential", "More Academy/ASPEN characteristics", `Only ${aspen.characteristics?.length ?? 0} of the 6 characteristics were supplied and at least 2 are needed to apply the criteria.`, "nfpe.aspen", { not_assessed: aspen.not_assessed ?? [] }));
    const physical = (aspen.not_assessed ?? []).filter((k) => ["body_fat", "muscle_mass", "fluid_accumulation", "grip_strength"].includes(k));
    if (physical.length && aspen.status !== "insufficient_data") add(gap("nfpe_not_assessed", "nfpe", "important", `Physical characteristics not assessed: ${physical.map((k) => k.replace(/_/g, " ")).join(", ")}`, "These were not part of the examination data, so they could neither support nor rule out malnutrition. They are not assumed normal.", "nfpe.aspen", { not_assessed: physical }));
  }
  return out.sort((a, b) => RANK_ORDER(a) - RANK_ORDER(b));
}
const RANK_ORDER = (g) => RANK[g.importance] ?? 3;

// ── Clinical warnings ────────────────────────────────────────────────────

/**
 * ctx: { bmi, lossPct, weightHistory, malnourished, childAcute, acute, screen, refeedingRisk, flags, specialist, energyKind, energyPct,
 *        proteinPct, diagnoses, missing, termValidated, hasDietDays }
 */
export function buildClinicalWarnings(req, ctx = {}) {
  const { patient, anthro, clinical } = req;
  const { bmi = null, weightHistory = null, childAcute = false, acute = null, screen = null, refeedingRisk = null, flags = [], specialist = [], energyKind = null, energyPct = null, proteinPct = null, diagnoses = [], missing = [] } = ctx;
  const out = [];

  if (childAcute) {
    const severe = anthro.oedema || acute?.level === "severe";
    out.push(w("child_acute_malnutrition", severe ? "critical" : "high", "anthropometric", `Signs of ${severe ? "severe " : ""}acute malnutrition in a child${anthro.oedema ? ", including bilateral pitting oedema" : ""}.`, [anthro.oedema ? "oedema reported" : null, acute?.level && acute.level !== "none" ? `WHO/MUAC acute signal: ${acute.level}` : null].filter(Boolean), "Assess and manage under the Malawi IMPOW or inpatient SAM protocol, and refer if there are danger signs or complications. No adult-style kcal target is set."));
  }
  if (screen?.status === "at_risk" || (!screen && refeedingRisk)) {
    out.push(w("refeeding_risk", "high", "biochemical", `Refeeding risk${screen?.level ? ` (${screen.level})` : " possible"}.`, (screen?.reasons ?? refeedingRisk?.reasons ?? []).slice(0, 6), childAcute ? "Feed by the Malawi IMPOW protocol for the child's classification and watch for refeeding problems. IMPOW lists urea and electrolytes for acutely unwell children and those referred for inpatient care." : "Check potassium, phosphate and magnesium before feeding, start at the initial target in the prescription and advance stepwise, with thiamine and electrolyte monitoring."));
  } else if (screen?.status === "cannot_exclude") {
    out.push(w("refeeding_not_excluded", "high", "biochemical", "Refeeding risk was not found but could not be excluded, because some criteria could not be graded.", (screen.missing_information ?? []).map((m) => m.message).slice(0, 5), "Obtain the missing items before nutrition support starts. Do not read this as low risk."));
  }
  if (weightHistory) {
    const lvl = weightHistory.significance;
    if (lvl === "severe") out.push(w("weight_loss_severe", "high", "anthropometric", `Severe weight loss: ${weightHistory.loss_percent}% over ${weightHistory.interval ?? "the stated period"}.`, [`loss ${weightHistory.loss_percent}%`, weightHistory.period_days ? `over ${weightHistory.period_days} days` : null, weightHistory.intentional ? "reported as intentional" : null].filter(Boolean), "Look for the cause, confirm intake and examine for muscle and fat loss."));
    else if (lvl === "significant") out.push(w("weight_loss_significant", "moderate", "anthropometric", `Significant weight loss: ${weightHistory.loss_percent}% over ${weightHistory.interval ?? "the stated period"}.`, [`loss ${weightHistory.loss_percent}%`, weightHistory.period_days ? `over ${weightHistory.period_days} days` : null].filter(Boolean), "Confirm intake and look for the cause."));
    else if (lvl === "period_not_given") out.push(w("weight_loss_ungraded", "moderate", "anthropometric", `Weight loss of ${weightHistory.loss_percent}% was recorded without a timeframe, so its significance is unknown. A large loss over a short time is serious.`, [`loss ${weightHistory.loss_percent}%`, "no weight_loss_days"], "Add anthropometry.weight_loss_days."));
  }
  if (!patient.child && bmi !== null) {
    if (bmi < 16) out.push(w("bmi_severe_thinness", "high", "anthropometric", `BMI ${round(bmi)} kg/m2 is in the severe thinness range.`, [`BMI ${round(bmi)}`], "Assess for malnutrition and refeeding risk, and consider medical review."));
    else if (bmi < 18.5) out.push(w("bmi_underweight", "moderate", "anthropometric", `BMI ${round(bmi)} kg/m2 is underweight.`, [`BMI ${round(bmi)}`], "Check intake and weight trend."));
    else if (bmi >= 40) out.push(w("bmi_class_3", "moderate", "anthropometric", `BMI ${round(bmi)} kg/m2 is in obesity class III.`, [`BMI ${round(bmi)}`], "Screen for weight-related conditions. Energy and protein were set on actual weight."));
  }
  if (energyPct !== null && energyPct < 75) {
    const est = energyKind === "provisional_weight_based" ? "an estimate that is itself provisional" : "an estimated need";
    out.push(w(energyPct < 50 ? "intake_very_low" : "intake_low", energyPct < 50 ? "high" : "moderate", "dietary_intake", `Reported energy intake is about ${energyPct}% of ${est}.`, [`intake ${energyPct}% of target`, ctx.hasDietDays ? null : "single reported value, not a multi-day assessment"].filter(Boolean), "Confirm the intake history and its duration, and review the cause."));
  }
  if (proteinPct !== null && proteinPct < 50) out.push(w("protein_intake_low", "moderate", "dietary_intake", `Reported protein intake is about ${proteinPct}% of the protein target.`, [`protein ${proteinPct}% of target`], "Confirm the intake history and consider protein-rich food or a supplement."));
  const sym = clinical.symptoms;
  const swallow = sym.filter((s) => RE.swallowSym.test(s));
  if (swallow.length) out.push(w("swallowing_difficulty", "high", "symptoms", "Difficulty swallowing was reported.", swallow, `Arrange a swallowing assessment before changing food texture or starting an oral plan.${ctx.mealPlanRequested ? " The attached meal plan is not texture-modified." : ""}`));
  const bleed = sym.filter((s) => /blood|melaena|melena|black stool|haematemesis|hematemesis/i.test(s));
  if (bleed.length) out.push(w("possible_gi_bleeding", "high", "symptoms", "A symptom that may mean gastrointestinal bleeding was reported.", bleed, "This needs medical review. It is outside what a nutrition plan can address."));
  const fluidLoss = sym.filter((s) => /(vomit|diarrh)/i.test(s) && /(persistent|ongoing|severe|uncontrolled|profuse|daily|for (days|weeks))/i.test(s));
  if (fluidLoss.length) out.push(w("fluid_electrolyte_loss", "moderate", "symptoms", "Ongoing vomiting or diarrhoea can cause dehydration and electrolyte loss.", fluidLoss, ctx.hasLabs ? "Review sodium, potassium and magnesium against the results supplied." : "Check hydration and electrolytes. No laboratory results were supplied."));
  const lowLytes = flags.filter((f) => f.status === "low" && /potass|phosph|magnes|sodium/i.test(f.analyte));
  if (lowLytes.length) out.push(w("low_electrolytes", "high", "biochemical", `Low ${lowLytes.map((f) => f.analyte).join(", ")}.`, lowLytes.map((f) => `${f.analyte} ${f.value ?? ""} ${f.unit ?? ""} (${f.status})`.replace(/\s+/g, " ").trim()), "Correct and monitor under medical direction, especially before and during the start of feeding."));
  const highK = flags.filter((f) => f.status === "high" && /potass/i.test(f.analyte));
  if (highK.length) out.push(w("hyperkalaemia", "high", "biochemical", `High potassium (hyperkalaemia): ${highK.map((f) => `${f.value ?? ""} ${f.unit ?? ""}`.trim()).join(", ")}.`, highK.map((f) => `${f.analyte} ${f.value ?? ""} ${f.unit ?? ""} (${f.status})`.replace(/\s+/g, " ").trim()), "Needs prompt medical review. Do not add potassium-rich foods or supplements, and check the diet and medicines for sources, until it is reviewed."));
  const highGlu = flags.filter((f) => f.status === "high" && /gluc|hba1c|a1c/i.test(f.analyte));
  if (highGlu.length) out.push(w("hyperglycaemia", "moderate", "biochemical", `Glucose control is outside the reference range: ${highGlu.map((f) => `${f.analyte} ${f.value ?? ""} ${f.unit ?? ""}`.replace(/\s+/g, " ").trim()).join("; ")}.`, highGlu.map((f) => `${f.analyte} ${f.value ?? ""} ${f.unit ?? ""} (${f.status})`.replace(/\s+/g, " ").trim()), "Review glycaemic management with the treating clinician and use the diabetes module for carbohydrate and energy targets."));
  const otherFlags = flags.filter((f) => !lowLytes.includes(f));
  if (otherFlags.length) out.push(w("results_outside_range", "info", "biochemical", `${otherFlags.length} result(s) outside the reference range: ${otherFlags.map((f) => `${f.analyte} ${f.status}`).join(", ")}.`, otherFlags.map((f) => `${f.analyte} ${f.status}`), "Interpret against the clinical picture and the laboratory's own range."));
  if ((patient.pregnancy || patient.lactation) && ((bmi !== null && bmi < 18.5) || ["significant", "severe"].includes(weightHistory?.significance))) out.push(w("pregnancy_low_weight", "high", "medical_history", `${patient.pregnancy ? "Pregnancy" : "Lactation"} with a low BMI or significant weight loss.`, [bmi !== null && bmi < 18.5 ? `BMI ${round(bmi)}` : null, weightHistory ? `weight loss ${weightHistory.loss_percent}%` : null].filter(Boolean), "Needs obstetric or clinical review alongside nutrition care."));
  if (specialist.length) out.push(w("condition_specific_targets", "moderate", "medical_history", "The energy and protein figures are general and do not replace condition-specific targets.", specialist.map((s) => `${s.condition}: ${s.use}`), "Use the named module to set final targets."));
  if (energyKind === "provisional_weight_based") out.push(w("energy_provisional", "info", "dietary_intake", "Total energy is a provisional weight-based estimate (30 kcal/kg/day), not a prescription.", ["no equation-based total applied"], "Confirm with a measured REE or an equation chosen by the clinician."));
  const provOnly = diagnoses.filter((d) => d.evidence_status === "provisional_only");
  if (provOnly.length) out.push(w("diagnosis_provisional_only", "moderate", "diagnosis", `${provOnly.length} diagnosis(es) rest only on provisional findings: ${provOnly.map((d) => d.code).join(", ")}.`, provOnly.map((d) => `${d.code}: ${d.evidence?.provisional?.[0]?.assumption ?? "provisional evidence"}`), "Confirm the evidence before it goes in the record."));
  if (ctx.termValidated === false && diagnoses.length) out.push(w("terminology_not_validated", "info", "diagnosis", "Diagnosis codes were not validated against the NCP terminology edition.", ["terminology unavailable for this request"], "Check each code and term name against the edition your service uses."));
  const essential = missing.filter((m) => m.importance === "essential");
  if (essential.length) out.push(w("essential_information_missing", "moderate", "completeness", `${essential.length} essential item(s) are missing, so the diagnoses and targets here are provisional.`, essential.map((m) => m.item), "Supply them and run the plan again. See missing_information."));
  if (ctx.inputWarnings?.length) out.push(...ctx.inputWarnings);

  const seen = new Set();
  return out.filter((x) => (seen.has(x.id) ? false : seen.add(x.id))).sort((a, b) => (SEV[a.severity] ?? 9) - (SEV[b.severity] ?? 9));
}

/** Counts of gaps by rank, with a plain status. It never says the data are complete. */
export function dataCompleteness(missing) {
  const c = { essential: 0, important: 0, useful: 0 };
  for (const m of missing) c[m.importance]++;
  return {
    essential_missing: c.essential, important_missing: c.important, useful_missing: c.useful,
    status: c.essential ? "essential_information_missing" : c.important ? "important_information_missing" : c.useful ? "minor_gaps_only" : "no_gaps_found_in_checked_areas",
    note: "Counts cover only the areas this endpoint checks. A clean result is not proof that the assessment is complete.",
  };
}
