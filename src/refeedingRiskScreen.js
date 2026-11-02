// Adult refeeding-risk screen for POST /care-plan/adime (pure: no I/O).
//
// Follows ASPEN Consensus Recommendations for Refeeding Syndrome, adult Table 3 (da Silva JSV, Seres DS, Sabino K, et al.
// Nutr Clin Pract 2020;35(2):178-195. doi:10.1002/ncp.10474): significant risk needs 1 criterion at "significant";
// moderate risk needs 2 criteria at "moderate" or higher.
//
// Scored here: BMI, percentage weight loss over its timeframe, duration of inadequate intake, and pre-feeding potassium,
// phosphate and magnesium. Not scored here (they need a clinician's judgement): muscle loss, subcutaneous fat loss and
// comorbidity severity. They are listed under not_scored_here so a result is never read as "all ASPEN criteria checked".
//
// The BMI and weight-loss ladders are the same as the stored reference rows (sql/040, 'adult_bmi' and 'adult_weight_loss'),
// and test/refeedingRiskScreen.test.js checks them against that seed so the two cannot drift apart.
//
// Nothing here assumes a value. A missing potassium, phosphate or magnesium result is reported as missing, never as normal;
// a criterion that cannot be graded is listed with the reason.

const round = (x, d = 0) => { const f = 10 ** d; return Math.round((x + Number.EPSILON) * f) / f; };
const RANK = { none: 0, moderate: 1, significant: 2 };
const worst = (a, b) => (RANK[b] > RANK[a] ? b : a);

export const SCREEN_METHOD = "ASPEN 2020 consensus, adult Table 3 (da Silva et al., Nutr Clin Pract 2020;35(2):178-195)";
export const SCREEN_RULE = "Significant risk: at least 1 criterion at 'significant'. Moderate risk: at least 2 criteria at 'moderate' or higher. ASPEN has no 'mild' category for adults.";
export const NOT_SCORED_HERE = ["subcutaneous fat loss", "muscle mass loss", "comorbidity severity"];

export const ELECTROLYTES = [
  { id: "potassium", label: "potassium", re: /^potassium$/i },
  { id: "phosphate", label: "phosphate (phosphorus)", re: /^(phosphate|phosphorus)$/i },
  { id: "magnesium", label: "magnesium", re: /^magnesium$/i },
];

// Edge values take the worse level, as in the stored reference (bands are ordered worst first).
export function bmiLevel(bmi) {
  if (bmi <= 16) return "significant";
  if (bmi <= 18.5) return "moderate";
  return "none";
}

// ASPEN timeframes. A loss over a shorter interval also counts toward the longer windows, so every window that contains the interval is checked.
const LOSS_WINDOWS = [
  { key: "1_month", label: "1 month", maxDays: 31, level: "moderate", hit: (p) => p >= 5, rule: "5% in 1 month = moderate" },
  { key: "3_months", label: "3 months", maxDays: 92, level: "significant", hit: (p) => p >= 7.5, rule: "7.5% in 3 months = significant" },
  { key: "6_months", label: "6 months", maxDays: 183, level: "significant", hit: (p) => p > 10, rule: "more than 10% in 6 months = significant" },
];
export const LOSS_MAX_DAYS = 183;

export function weightLossLevel(lossPct, days) {
  let level = "none";
  const windows = [];
  for (const w of LOSS_WINDOWS) {
    if (days > w.maxDays) continue;
    windows.push(w.label);
    if (w.hit(lossPct)) level = worst(level, w.level);
  }
  return { level, windows };
}

/**
 * Intake pattern (ASPEN Table 3, caloric intake).
 *   no or negligible intake: 5 to 6 days = moderate, more than 7 days = significant (day 7 itself takes the worse level)
 *   below 75% of requirement: more than 7 days (acute illness or injury) or more than 1 month (chronic) = moderate
 *   below 50% of requirement: more than 5 days (acute illness or injury) or more than 1 month (chronic) = significant
 * The percentage rows depend on whether the illness is acute or chronic, so they are graded only when context says which.
 */
export function intakeLevel(intake, context) {
  const out = { level: "none", basis: [], notGraded: [] };
  if (!intake) return out;
  const { days_negligible: neg, days_below_75pct: b75, days_below_50pct: b50 } = intake;
  const acute = context === "acute";
  const chronic = context === "chronic";
  const bump = (level, text) => { out.level = worst(out.level, level); out.basis.push(text); };
  if (neg !== null && neg !== undefined) {
    if (neg >= 7) bump("significant", `little or no intake for ${neg} days (7 or more days = significant)`);
    else if (neg >= 5) bump("moderate", `little or no intake for ${neg} days (5 to 6 days = moderate)`);
    else out.basis.push(`little or no intake for ${neg} days (under 5 days: below the ASPEN threshold)`);
  }
  for (const [days, pct, modDays, sigDays] of [[b75, 75, acute ? 7 : 30, null], [b50, 50, null, acute ? 5 : 30]]) {
    if (days === null || days === undefined) continue;
    if (!acute && !chronic) { out.notGraded.push(`${days} days below ${pct}% of requirement could not be graded: ASPEN uses different durations for acute illness or injury and for chronic circumstances, and clinical.context was not acute or chronic`); continue; }
    const span = acute ? "acute illness or injury" : "chronic circumstances";
    if (sigDays !== null) { if (days > sigDays) bump("significant", `${days} days below ${pct}% of requirement in ${span} (more than ${sigDays} days = significant)`); else out.basis.push(`${days} days below ${pct}% of requirement in ${span} (not more than ${sigDays} days)`); }
    else if (days > modDays) bump("moderate", `${days} days below ${pct}% of requirement in ${span} (more than ${modDays} days = moderate)`);
    else out.basis.push(`${days} days below ${pct}% of requirement in ${span} (not more than ${modDays} days)`);
  }
  return out;
}

/**
 * Reads potassium, phosphate and magnesium out of the interpreted biochemistry (parts.biochem.results).
 * A value counts as available only when the biochemistry engine gave it a normal, low or high status.
 * Anything else (not sent, no reference, error, indeterminate, or the engine failing) is reported as unavailable.
 */
export function electrolyteStatus(results, labsError = null) {
  const list = Array.isArray(results) ? results : [];
  return ELECTROLYTES.map((e) => {
    const hit = list.find((r) => typeof r?.analyte === "string" && e.re.test(r.analyte));
    if (!hit) return { id: e.id, label: e.label, state: "not_supplied", reason: labsError ? `biochemistry could not be interpreted (${labsError})` : "no result was sent" };
    if (["low", "normal", "high"].includes(hit.status)) return { id: e.id, label: e.label, state: hit.status, value: hit.value ?? hit.input?.value ?? null, unit: hit.unit ?? hit.input?.unit ?? null };
    return { id: e.id, label: e.label, state: "not_usable", reason: `the result could not be classified (status: ${hit.status ?? "unknown"})` };
  });
}

const missingElectrolyte = (e) => ({
  item: `baseline_${e.id}`,
  message: `Baseline ${e.label} is not available (${e.reason}). It is not assumed to be normal.`,
  action: "Obtain it before nutrition starts. ASPEN advises checking potassium, magnesium and phosphorus first, and delaying the start or any increase in calories while any is severely low.",
});

/**
 * req fields used: ageYears, context, appetite, intake, electrolytesSeverelyLow (all from parseCarePlanRequest).
 * input: { bmi, lossPct, lossDays, usualWeightGiven, energyPct, malnourished, results, labsError }
 * Returns null when the screen is not relevant (a well adult with nothing pointing to under-nutrition), else the screen object.
 */
export function screenAdultRefeedingRisk({ ageYears, context = null, appetite = null, intake = null, severelyLow = false }, { bmi = null, lossPct = null, lossDays = null, energyPct = null, malnourished = false, results = null, labsError = null } = {}) {
  const criteria = [];
  const notGraded = [];
  const missing = [];

  // BMI
  if (bmi === null) missing.push({ item: "bmi", message: "BMI could not be calculated (height_cm was not supplied), so the BMI criterion was not graded.", action: "Add anthropometry.height_cm." });
  else criteria.push({ criterion: "bmi", level: bmiLevel(bmi), value: round(bmi, 1), basis: `BMI ${round(bmi, 1)}: moderate 16 to 18.5, significant 16 or below` });

  // Weight loss
  if (lossPct === null || lossPct <= 0) {
    missing.push({ item: "weight_history", message: "No weight loss was recorded (no usual weight or weight_loss_pct), so the weight-loss criterion was not graded. It is not assumed that there was no loss.", action: "Add anthropometry.usual_weight_kg (or weight_loss_pct) with weight_loss_days." });
  } else if (lossDays === null) {
    missing.push({ item: "weight_loss_timeframe", message: `Weight loss of ${lossPct}% was recorded without the time it took, so it could not be graded: ASPEN grades loss by timeframe (5% in 1 month, 7.5% in 3 months, more than 10% in 6 months).`, action: "Add anthropometry.weight_loss_days." });
  } else if (lossDays > LOSS_MAX_DAYS) {
    notGraded.push({ criterion: "weight_loss", reason: `${lossPct}% over ${lossDays} days is longer than the 6-month window ASPEN grades, so it was not scored. Check for loss within the last 6 months.` });
  } else {
    const { level, windows } = weightLossLevel(lossPct, lossDays);
    criteria.push({ criterion: "weight_loss", level, value: lossPct, basis: `${lossPct}% over ${lossDays} days (checked against ${windows.join(", ")}): moderate = 5% in 1 month, significant = 7.5% in 3 months or more than 10% in 6 months` });
  }

  // Intake duration
  const hasIntake = intake && (intake.days_negligible !== null || intake.days_below_75pct !== null || intake.days_below_50pct !== null);
  if (!hasIntake) {
    missing.push({ item: "intake_duration", message: "How long intake has been little or none (or below 75% or 50% of requirement) was not supplied, so the intake criterion was not graded. Adequate intake is not assumed.", action: "Add clinical.intake: {days_negligible?, days_below_75pct?, days_below_50pct?}." });
    if (energyPct !== null && energyPct < 50) notGraded.push({ criterion: "caloric_intake", reason: `Reported intake is about ${energyPct}% of the energy target, but ASPEN needs the duration to grade it, so it was not scored.` });
  } else {
    const i = intakeLevel(intake, context);
    criteria.push({ criterion: "caloric_intake", level: i.level, basis: i.basis.join("; ") || "no intake duration over the ASPEN thresholds" });
    for (const reason of i.notGraded) notGraded.push({ criterion: "caloric_intake", reason });
  }

  // Pre-feeding electrolytes
  const lytes = electrolyteStatus(results, labsError);
  const lowOnes = lytes.filter((e) => e.state === "low");
  const unavailable = lytes.filter((e) => e.state === "not_supplied" || e.state === "not_usable");
  for (const e of unavailable) missing.push(missingElectrolyte(e));
  let lyteLevel = "none";
  let lyteBasis;
  if (severelyLow) { lyteLevel = "significant"; lyteBasis = "pre-feeding potassium, phosphate or magnesium reported as severely low (clinical.prefeeding_electrolytes_severely_low)"; }
  else if (lowOnes.length) { lyteLevel = "moderate"; lyteBasis = `low ${lowOnes.map((e) => e.label).join(", ")}. The size of the deficit is not graded here: a clinician should mark it severely low (clinical.prefeeding_electrolytes_severely_low) if it is.`; }
  else if (!unavailable.length) lyteBasis = "potassium, phosphate and magnesium were all supplied and none was low";
  else lyteBasis = `no low result among those supplied; ${unavailable.map((e) => e.label).join(", ")} not available, so this is not a normal result`;
  criteria.push({ criterion: "prefeeding_electrolytes", level: lyteLevel, basis: lyteBasis, results: lytes.map((e) => ({ analyte: e.id, state: e.state, ...(e.value !== undefined ? { value: e.value, unit: e.unit } : {}) })) });

  const sig = criteria.filter((c) => c.level === "significant").length;
  const modUp = criteria.filter((c) => RANK[c.level] >= RANK.moderate).length;
  const level = sig >= 1 ? "significant" : modUp >= 2 ? "moderate" : "none";

  // Relevance: say nothing about refeeding for a well adult with no sign of under-nutrition.
  const intakeSignal = hasIntake && [intake.days_negligible, intake.days_below_75pct, intake.days_below_50pct].some((d) => d !== null && d >= 1);
  const signal = level !== "none" || malnourished || (bmi !== null && bmi < 18.5) || (lossPct !== null && lossPct >= 5) || appetite === "poor" || (energyPct !== null && energyPct < 75) || intakeSignal;
  if (!signal) return null;

  const status = level !== "none" ? "at_risk" : (missing.length || notGraded.length) ? "cannot_exclude" : "not_identified";
  const reasons = criteria.filter((c) => c.level !== "none").map((c) => `${c.criterion.replace(/_/g, " ")}: ${c.basis} (${c.level})`);
  const electrolytesDelay = severelyLow;
  return {
    method: SCREEN_METHOD,
    rule: SCREEN_RULE,
    status,
    level,
    criteria,
    reasons,
    not_graded: notGraded,
    missing_information: missing,
    not_scored_here: NOT_SCORED_HERE,
    electrolytes_severely_low_reported: electrolytesDelay,
    note: status === "at_risk"
      ? `Refeeding risk: ${level}. ${missing.length ? "Some information is missing (see missing_information), so the risk may be higher than shown." : ""}`.trim()
      : status === "cannot_exclude"
        ? "Refeeding risk was not identified from what was supplied, but it cannot be excluded: some criteria could not be graded (see missing_information and not_graded). Do not read this as low risk."
        : `No refeeding risk identified by the criteria scored here. ${NOT_SCORED_HERE.join(", ")} are not scored: a clinician should consider them.`,
  };
}
