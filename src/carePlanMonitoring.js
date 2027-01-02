// ADIME Monitoring and Evaluation (M&E) for POST /care-plan/adime. Pure: no I/O.
//
// Every indicator row carries all four of:
//   indicator         what is measured (a number, a score or a charted observation, not a topic)
//   target            what counts as on track, worked out from THIS patient's own data where the data allow it
//   frequency         how often it is measured
//   review_timeframe  when the target is judged (different from how often the value is taken)
// plus baseline, target_status, risk_tier and, where it applies, escalate_if.
//
// target_status says where the target came from:
//   patient_specific    computed from the patient's weight, prescription, baseline result or growth z-score
//   provisional_estimate computed, but from a provisional figure (e.g. the weight-based energy estimate)
//   protocol            set by a named protocol (ASPEN refeeding reference, Malawi IMPOW): the protocol's wording is used, no number is invented
//   reference_range     the laboratory reference range stored for this patient's age and sex
//   clinician_to_set    cannot be computed from what was supplied. `needs` says what is missing. Nothing is guessed.
//
// Frequency and review follow clinical risk (see riskTier). Refeeding risk is the strongest driver: the schedule for electrolytes, vitals,
// weights and goal review is taken from the stored ASPEN reference (init = parts.refeedingInit), never set here. If that reference could not be
// read, the row says so and uses a conservative interim (at least daily) rather than a made-up schedule.

import { onRutfRation, ncstReview, NCST_RATION } from "./ncstCarePlan.js";
import { rutfRation, IMPOW_NON_RESPONSE } from "./impowCarePlan.js";

const round = (x, d = 0) => { const f = 10 ** d; return Math.round((x + Number.EPSILON) * f) / f; };
const present = (v) => typeof v === "string" ? v.trim() !== "" : v !== undefined && v !== null;
const kg = (x) => `${round(x, 1)} kg`;
const lineOf = (arr, re) => (Array.isArray(arr) ? arr.find((l) => typeof l === "string" && re.test(l)) : undefined);
const SETTINGS = ["hospital", "outpatient", "community"];

export const REQUIRED_ROW_FIELDS = ["indicator", "target", "frequency", "review_timeframe"];

export const TIER_LABELS = {
  refeeding_high: "Refeeding risk, high (ASPEN significant, or any child flagged at risk)",
  refeeding_moderate: "Refeeding risk, moderate (ASPEN)",
  refeeding_unresolved: "Refeeding risk not excluded",
  high: "High nutrition risk",
  routine: "Routine",
};

/** Clinical risk tier that drives every frequency and review window below. */
export function riskTier({ childAcute, refeedingRisk, screen, malnourished, diagnoses }) {
  const other = [];
  if (childAcute) other.push("acute malnutrition in a child");
  else if (malnourished) other.push("malnutrition criteria met or significant weight loss");
  if (diagnoses.some((d) => d.severity === "severe")) other.push("a severe nutrition diagnosis");
  if (childAcute) {
    // Acute malnutrition in a child is managed by the IMPOW protocol (F-75/F-100, RUTF), which has its own cautious-feeding schedule: not the adult-style ASPEN schedule.
    if (refeedingRisk) other.push("refeeding risk flagged: cautious feeding per the IMPOW protocol");
    return { tier: "high", label: TIER_LABELS.high, reasons: other };
  }
  if (refeedingRisk) {
    const high = !screen || screen.level === "significant";
    return {
      tier: high ? "refeeding_high" : "refeeding_moderate", label: TIER_LABELS[high ? "refeeding_high" : "refeeding_moderate"],
      reasons: [`refeeding risk${screen?.level ? ` (${screen.level})` : ""}: ${refeedingRisk.reasons.join("; ")}`, ...other],
    };
  }
  if (screen?.status === "cannot_exclude") return { tier: "refeeding_unresolved", label: TIER_LABELS.refeeding_unresolved, reasons: ["potassium, phosphate, magnesium or intake history missing, so refeeding risk cannot be ruled out", ...other] };
  if (other.length) return { tier: "high", label: TIER_LABELS.high, reasons: other };
  return { tier: "routine", label: TIER_LABELS.routine, reasons: ["no refeeding risk found and no high-risk nutrition finding"] };
}

const isRefeed = (t) => t === "refeeding_high" || t === "refeeding_moderate";

/** Pick by setting then risk: spec = { hospital: [high, routine], outpatient: [high, routine], community: [high, routine] }. */
const byRisk = (setting, tier, spec) => spec[setting][tier === "routine" ? 1 : 0];

const FAST_LAB = /sodium|potass|magnes|phosph|calcium|glucose|urea|\bbun\b|creatinine|bicarb|chlorid|lactate/i;
function labTiming(analyte, setting, hi) {
  if (FAST_LAB.test(analyte)) {
    if (setting === "hospital") return hi ? { frequency: "every 2 days", review: "1 week" } : { frequency: "weekly", review: "2 weeks" };
    return hi ? { frequency: "repeat within 1 to 2 weeks", review: "4 weeks" } : { frequency: "repeat within 4 weeks", review: "4 to 8 weeks" };
  }
  if (setting === "hospital") return hi ? { frequency: "every 2 weeks", review: "4 weeks" } : { frequency: "every 4 weeks", review: "4 weeks" };
  return hi ? { frequency: "every 4 weeks", review: "4 to 8 weeks" } : { frequency: "every 8 to 12 weeks", review: "8 to 12 weeks" };
}

function labBaseline(biochem, re) {
  const r = (biochem?.results ?? []).find((x) => re.test(`${x.analyte ?? ""} ${x.label ?? ""} ${x.input?.analyte ?? ""}`));
  if (!r) return null;
  const value = r.value ?? r.input?.value ?? null;
  if (value === null) return null;
  return { value, unit: r.unit ?? r.input?.unit ?? "", status: r.status ?? null, range: r.range?.display ?? null };
}

/** Last line of defence: no row leaves with a missing field. A missing target becomes an explicit clinician_to_set, never a blank or a guess. */
function completeRow(row, tier, issues) {
  const out = { baseline: null, target_status: "patient_specific", ...row, risk_tier: tier };
  if (!present(out.indicator)) { out.indicator = "Unnamed indicator"; issues.push("an indicator had no name"); }
  if (!present(out.target)) { out.target = "To be set by the clinician"; out.target_status = "clinician_to_set"; out.needs = [...(out.needs ?? []), "a measurable target"]; issues.push(`${out.indicator}: no target could be built`); }
  if (!present(out.frequency)) { out.frequency = "at each review"; issues.push(`${out.indicator}: no frequency could be built`); }
  if (!present(out.review_timeframe)) { out.review_timeframe = "at the next scheduled review"; issues.push(`${out.indicator}: no review timeframe could be built`); }
  return out;
}

/** True when every row has the four fields filled. Used by the tests and as a cheap guard. */
export const monitoringIsComplete = (rows) => rows.length > 0 && rows.every((r) => REQUIRED_ROW_FIELDS.every((k) => present(r[k])));

function nextReviewFor({ setting, tier }) {
  if (isRefeed(tier)) return setting === "hospital" ? "daily during the first several days until stabilised, then per institutional standards (ASPEN)" : "daily while the ASPEN refeeding schedule applies (this needs a supervised or inpatient setting)";
  if (tier === "refeeding_unresolved") return "before nutrition starts, as soon as baseline potassium, phosphate and magnesium are back";
  const high = tier === "high";
  if (setting === "hospital") return high ? "within 3 days, then at least weekly" : "within 7 days";
  if (setting === "community") return high ? "weekly" : "every 2 to 4 weeks";
  return high ? "within 1 to 2 weeks, then monthly" : "within 4 weeks";
}

function adultWeightPlan({ goal, W, usualKg }) {
  if (goal === "weight_gain") {
    return {
      target: `No loss below ${kg(W)}; then gain 0.25 to 0.5 kg a week: ${kg(W + 1)} to ${kg(W + 2)} by week 4, ${kg(W + 2)} to ${kg(W + 4)} by week 8${usualKg && usualKg > W ? `. Usual weight ${kg(usualKg)} is the long-term mark (${kg(usualKg - W)} to regain)` : ""}`,
      review: "week 4 (trend checked at week 2); final judgement at week 8",
    };
  }
  if (goal === "weight_loss") {
    return {
      target: `Lose 0.25 to 0.5 kg a week: ${kg(W - 1)} to ${kg(W - 2)} by week 4. Over 6 months, 5 to 10% of ${kg(W)} is ${kg(W * 0.05)} to ${kg(W * 0.1)} lost, a weight of ${kg(W * 0.9)} to ${kg(W * 0.95)}`,
      review: "monthly progress check; target judged at 6 months",
    };
  }
  return {
    target: `Stable at ${kg(W)}. A 5% loss in a month (below ${kg(W * 0.95)}) is the moderate-loss threshold this plan uses`,
    review: "at each scheduled review",
  };
}

const GROWTH_LABEL = (s) => String(s).replace(/_/g, " ");
function zTarget(a) {
  const z = a.z_score;
  const base = z !== undefined ? `baseline z ${z}` : "baseline z-score not given";
  if (/over|obes|high|tall/i.test(a.status ?? "")) return { baseline: `z ${z ?? "?"} (${a.status})`, target: `z at or below +2 (WHO), and no rise above ${base} at any visit` };
  if (/under|thin|wast|low|stunt/i.test(a.status ?? "")) return { baseline: `z ${z ?? "?"} (${a.status})`, target: `z at or above -2 (WHO), and no fall below ${base} at any visit` };
  return { baseline: `z ${z ?? "?"} (${a.status})`, target: `z within -2 to +2 (WHO), and no fall away from ${base}` };
}

/**
 * ctx: { req, diagnoses, prescription, childAcute, refeedingRisk, flags, screen, init, malnourished, goal, weightHistory,
 *        clinicalAssessment, dietary, parts }
 * Returns { next_review, risk, indicators, targets_to_set, warnings, note }.
 */
export function buildMonitoring(ctx) {
  const { req, diagnoses, prescription, childAcute, refeedingRisk, flags, screen, init, malnourished, goal, clinicalAssessment, dietary, parts, ncst } = ctx;
  const { patient, anthro, clinical } = req;
  const setting = SETTINGS.includes(patient.setting) ? patient.setting : "outpatient";
  const risk = riskTier({ childAcute, refeedingRisk, screen, malnourished, diagnoses });
  const tier = risk.tier;
  const hi = tier !== "routine";
  const refeed = isRefeed(tier);
  const unresolved = tier === "refeeding_unresolved";
  const W = anthro.weightKg;
  // IMPOW outpatient therapeutic care: severe acute malnutrition, 6 months to under 15 years.
  const ots = Boolean(childAcute) && Boolean(req.severeAcute) && patient.ageMonths >= 6 && patient.ageMonths < 180 && setting !== "hospital";
  const warnings = [];
  const issues = [];
  const rows = [];
  const add = (r) => rows.push(completeRow(r, tier, issues));

  const refLine = (arr, re) => lineOf(arr, re);
  const stabilise = refLine(init?.monitoring, /evaluate/i);
  const refeedReview = stabilise ?? "daily until stabilised (for example no electrolyte supplementation needed for 2 days), then per institutional standards (ASPEN)";
  const refReady = Boolean(init);
  if ((refeed) && !refReady) warnings.push("Refeeding risk is flagged but the ASPEN refeeding reference could not be read, so the electrolyte, vital-sign and weight schedules are a conservative interim (at least daily), not the ASPEN schedule. Use POST /refeeding/initiation and confirm them.");
  if (refeed && setting !== "hospital") warnings.push(`Refeeding risk with the setting given as ${setting}: the refeeding monitoring schedule (electrolytes, vital signs, daily weights, intake and output) cannot be met on routine ${setting} follow-up. Arrange a supervised or inpatient setting before feeding is increased.`);

  // ── Anthropometric ───────────────────────────────────────────────────────
  if (patient.child && childAcute) {
    add({
      domain: "Anthropometric", indicator: ots ? "Weight trend" : "Weight gain (g/kg/day)", baseline: kg(W),
      target: ots ? `Gaining from ${kg(W)}. ${IMPOW_NON_RESPONSE}` : "Steady weight gain once oedema has gone; non-response judged by the IMPOW criteria", target_status: "protocol",
      frequency: setting === "hospital" ? "daily weight" : "weekly, at each IMPOW visit",
      review_timeframe: "each weekly IMPOW review; non-response judged by the IMPOW criteria (confirm at the site)",
    });
    add(anthro.muacMm
      ? { domain: "Anthropometric", indicator: "MUAC (mm)", baseline: `${anthro.muacMm} mm`, target: ots && patient.ageMonths < 60 ? "Rising at each visit; exit at 125 mm or more (IMPOW p.86)" : `Above ${anthro.muacMm} mm and rising at each visit; exit by the IMPOW criteria`, target_status: "protocol", frequency: "weekly, at each IMPOW visit", review_timeframe: "each weekly IMPOW review" }
      : { domain: "Anthropometric", indicator: "MUAC (mm)", target: "Rising at each visit toward the IMPOW discharge threshold", target_status: "clinician_to_set", needs: ["baseline MUAC (anthropometry.muac_mm)"], frequency: "weekly, at each IMPOW visit", review_timeframe: "each weekly IMPOW review" });
    const wfh = (parts.growth?.attention ?? []).find((a) => /weight_for_length|weight_for_height/.test(a.indicator));
    if (wfh) add({ domain: "Anthropometric", indicator: "Weight-for-length/height z-score", baseline: `z ${wfh.z_score ?? "?"} (${wfh.status})`, target: `Rising from z ${wfh.z_score ?? "baseline"} at each visit; ${ots ? "exit at -2 or above on two visits" : "exit by the IMPOW criteria"}`, target_status: "protocol", frequency: "weekly, at each IMPOW visit", review_timeframe: "each weekly IMPOW review" });
    if (anthro.oedema) add({ domain: "Anthropometric", indicator: "Bilateral pitting oedema (grade)", baseline: "present at baseline", target: "Absent, with the grade falling at each visit", target_status: "protocol", frequency: setting === "hospital" ? "daily" : "weekly, at each IMPOW visit", review_timeframe: "each weekly IMPOW review" });
  } else if (patient.child) {
    const att = (parts.growth?.attention ?? []).slice(0, 3);
    const under2 = patient.ageMonths < 24;
    if (att.length) {
      for (const a of att) {
        const t = zTarget(a);
        add({ domain: "Anthropometric", indicator: `${GROWTH_LABEL(a.indicator)} (z-score)`, baseline: t.baseline, target: t.target, frequency: "monthly", review_timeframe: a.severity === "severe" ? "1 month" : "3 months" });
      }
    } else if (parts.growth) {
      add({ domain: "Anthropometric", indicator: "Weight-for-age, length/height-for-age, BMI-for-age (z-scores)", baseline: "no indicator flagged at baseline", target: "Every z-score stays within -2 to +2 (WHO) with no downward centile crossing", frequency: under2 ? "monthly" : "every 3 months", review_timeframe: under2 ? "3 months" : "6 months" });
    } else {
      add({ domain: "Anthropometric", indicator: "Weight-for-age, length/height-for-age, BMI-for-age (z-scores)", target: "Set against the child's own WHO z-scores once they are calculated", target_status: "clinician_to_set", needs: ["WHO growth indicators (not available in this response)"], frequency: under2 ? "monthly" : "every 3 months", review_timeframe: under2 ? "3 months" : "6 months" });
    }
    if (refeed || unresolved) add({ domain: "Anthropometric", indicator: "Weight (kg)", baseline: kg(W), target: refeed ? `Daily weight against ${kg(W)}, read with fluid balance` : `Baseline ${kg(W)} before feeding`, target_status: "clinician_to_set", needs: ["acceptable daily weight change for this child (fluid status)"], frequency: refeed ? (refLine(init?.monitoring, /weight/i) ?? "daily") : "baseline now, then daily from the first feed until the refeeding screen is completed", review_timeframe: refeed ? refeedReview : "when the baseline results return" });
  }

  if (!patient.child) {
    const wRefeedFreq = refLine(init?.monitoring, /weight/i) ?? "daily (same scale, same time of day)";
    if (refeed) {
      add({
        domain: "Anthropometric", indicator: "Daily weight (kg) read with fluid balance", baseline: kg(W),
        target: `Tracked daily against the starting weight of ${kg(W)}; early change is mainly fluid, not tissue`, target_status: "clinician_to_set",
        needs: ["acceptable daily weight change for this patient (fluid status)"], frequency: wRefeedFreq, review_timeframe: refeedReview,
      });
    }
    const plan = adultWeightPlan({ goal, W, usualKg: anthro.usualKg });
    add({
      domain: "Anthropometric", indicator: refeed ? "Weight (kg), tissue gain" : "Weight (kg)",
      baseline: `${kg(W)}${anthro.usualKg ? ` (usual ${kg(anthro.usualKg)})` : ""}`, target: plan.target,
      frequency: refeed ? "weekly, once the refeeding schedule ends (until then the daily weight above is read for fluid, not tissue)"
        : unresolved ? "baseline now, then daily from the first feed until the refeeding screen is completed"
          : byRisk(setting, tier, { hospital: ["3 times a week", "weekly"], outpatient: ["every visit (visits every 1 to 2 weeks)", "every visit"], community: ["weekly", "monthly"] }),
      review_timeframe: plan.review,
    });
  }

  // ── Food and nutrient intake ─────────────────────────────────────────────
  const intakeFreq = refeed ? (refLine(init?.monitoring, /intake and output/i) ?? "daily, every meal and feed charted")
    : unresolved ? "daily from the first feed until the refeeding screen is completed"
      : byRisk(setting, tier, { hospital: ["daily intake chart", "3-day intake record at baseline, then weekly"], outpatient: ["24-hour recall or 3-day record at every visit (visits every 1 to 2 weeks)", "24-hour recall or 3-day record at each review"], community: ["24-hour recall or 3-day record every week", "24-hour recall or 3-day record every 2 to 4 weeks"] });
  const intakeReview = refeed ? refeedReview : hi && setting === "hospital" ? "day 3 and day 7" : "1 week";
  const reportedKcal = dietary?.energy?.average_intake_kcal ?? dietary?.reported_intake?.energy_kcal ?? null;
  const reportedProt = dietary?.reported_intake?.protein_g ?? null;
  const kcal = prescription.energy_kcal;
  const prov = prescription.energy_is_provisional;
  const intakeBaseline = reportedKcal !== null ? `about ${round(reportedKcal)} kcal/day${dietary?.energy_percent_of_estimated_needs ? ` (${dietary.energy_percent_of_estimated_needs}% of estimated needs)` : ""}` : null;

  const ration = ots ? rutfRation(W) : null;
  if (onRutfRation(ncst)) {
    const ini = prescription.refeeding?.initial?.energy_kcal_range;
    add({ domain: "Food and nutrient intake", indicator: "Feed taken against the staged target", baseline: intakeBaseline,
      target: `${ini ? `${ini[0]} to ${ini[1]} kcal/day at first, then build up to: ` : ""}${NCST_RATION}`, target_status: "protocol", frequency: intakeFreq, review_timeframe: intakeReview });
    if (prescription.protein_g) add({ domain: "Food and nutrient intake", indicator: "Protein intake (g/day)", baseline: reportedProt !== null ? `about ${round(reportedProt)} g/day` : null, target: `At least ${prescription.protein_g} g/day, reached as feeding is advanced`, frequency: intakeFreq, review_timeframe: intakeReview });
  } else if (prescription.energy_status === "by_protocol") {
    add({ domain: "Food and nutrient intake", indicator: "Therapeutic feed taken (RUTF, F-75 or F-100) as a share of the ration", baseline: null, target: ration ? `${ration.per_day} RUTF sachets a day (${ration.per_week} a week) for ${kg(W)}; appetite test passed before outpatient care` : `The full IMPOW ration for ${kg(W)} taken each day (ration from the IMPOW chart); appetite test passed before outpatient care`, target_status: "protocol", frequency: setting === "hospital" ? "each feed charted" : "weekly, at each IMPOW visit (carer report and sachets returned)", review_timeframe: "each weekly IMPOW review" });
  } else if (refeed && prescription.refeeding) {
    const ini = prescription.refeeding.initial;
    if (ini?.energy_kcal_range) {
      add({
        domain: "Food and nutrient intake", indicator: "Energy intake (kcal/day) against the staged target", baseline: intakeBaseline,
        target: `${ini.energy_kcal_range[0]} to ${ini.energy_kcal_range[1]} kcal/day for the ${ini.window}; then advance stepwise toward ${kcal} kcal/day${prov ? " (provisional goal)" : ""} as the ASPEN advancement directs. Do not exceed the stage`,
        frequency: intakeFreq, review_timeframe: intakeReview,
        escalate_if: lineOf(init?.electrolytes, /decrease calories|difficult to correct/i) ?? init?.delayInitiationNote ?? null,
      });
    } else {
      add({ domain: "Food and nutrient intake", indicator: "Energy intake (kcal/day) against the staged target", baseline: intakeBaseline, target: `Eventual goal ${kcal} kcal/day${prov ? " (provisional)" : ""}; the starting target was not available here`, target_status: "clinician_to_set", needs: ["starting energy target (POST /refeeding/initiation)"], frequency: intakeFreq, review_timeframe: intakeReview });
    }
    if (prescription.protein_g) add({ domain: "Food and nutrient intake", indicator: "Protein intake (g/day)", baseline: reportedProt !== null ? `about ${round(reportedProt)} g/day` : null, target: `${prescription.protein_g} g/day, reached as energy is advanced, not started in full`, frequency: intakeFreq, review_timeframe: intakeReview });
  } else {
    if (kcal) {
      const floor = round(kcal * 0.75);
      add({
        domain: "Food and nutrient intake", indicator: "Energy intake (kcal/day)", baseline: intakeBaseline,
        target: `${kcal} kcal/day${prov ? " (provisional estimate: confirm before relying on it)" : ""}; at least ${floor} kcal/day (75%)`, target_status: prov ? "provisional_estimate" : "patient_specific",
        frequency: intakeFreq, review_timeframe: intakeReview,
        escalate_if: `Intake below ${floor} kcal/day (75% of the target, where this plan grades intake as inadequate): review the feeding strategy at that visit`,
      });
    } else {
      add({ domain: "Food and nutrient intake", indicator: "Energy intake (kcal/day)", baseline: intakeBaseline, target: "Meets the prescribed energy target once one is set", target_status: "clinician_to_set", needs: ["total energy requirement (height_cm for an adult, or a measured REE)"], frequency: intakeFreq, review_timeframe: intakeReview });
    }
    if (prescription.protein_g) {
      const pr = prescription.protein_g_range;
      add({ domain: "Food and nutrient intake", indicator: "Protein intake (g/day)", baseline: reportedProt !== null ? `about ${round(reportedProt)} g/day` : null, target: `${prescription.protein_g} g/day${pr ? ` (range ${pr[0]} to ${pr[1]} g/day)` : ""}; at least ${round(prescription.protein_g * 0.75)} g/day (75%)`, frequency: intakeFreq, review_timeframe: intakeReview });
    }
  }

  // ── Biochemical ──────────────────────────────────────────────────────────
  if (refeed || unresolved) {
    const lytes = [["Potassium", /potass/i], ["Phosphate", /phosph/i], ["Magnesium", /magnes/i]].map(([label, re]) => {
      const b = labBaseline(parts.biochem, re);
      const rng = b?.range ?? "within the reference range on the lab report";
      return b ? `${label} ${rng} (baseline ${b.value} ${b.unit}, ${b.status ?? "result"})` : `${label} ${rng} (baseline not available: obtain before feeding)`;
    });
    if (refeed) {
      const check = refLine(init?.electrolytes, /before initiation/i);
      const every = refLine(init?.electrolytes, /monitor/i);
      add({
        domain: "Biochemical", indicator: "Potassium, phosphate, magnesium", baseline: [["K", /potass/i], ["Phos", /phosph/i], ["Mg", /magnes/i]].map(([l, re]) => { const b = labBaseline(parts.biochem, re); return b ? `${l} ${b.value} ${b.unit}` : null; }).filter(Boolean).join(", ") || "not available: obtain before feeding",
        target: lytes.join("; ") + ". Low values are repleted per standard of care (ASPEN)", target_status: "reference_range",
        frequency: [check, every].filter(Boolean).join(" ") || "before feeding starts, then at least daily until the ASPEN schedule is confirmed (POST /refeeding/initiation could not be read here)",
        review_timeframe: refeedReview,
        escalate_if: [lineOf(init?.electrolytes, /decrease calories|difficult to correct/i), init?.delayInitiationNote].filter(Boolean).join(" ") || "Severely low or falling values: tell the medical team before feeding is advanced",
      });
    } else {
      add({
        domain: "Biochemical", indicator: "Potassium, phosphate, magnesium", baseline: "not yet measured", target: `Baseline obtained before feeding starts: ${lytes.join("; ")}`, target_status: "reference_range",
        frequency: "once now, before nutrition starts; if any is low or missing when feeding starts, follow the refeeding schedule (POST /refeeding/initiation)",
        review_timeframe: "when the results return, before the first feed: re-run the refeeding screen",
      });
    }
  }
  const seen = new Set();
  for (const f of flags) {
    if (f.value === null || f.value === undefined) continue;
    const key = String(f.analyte).toLowerCase();
    if (seen.has(key)) continue; seen.add(key);
    if ((refeed || unresolved) && /potass|phosph|magnes/i.test(f.analyte)) continue; // already covered by the refeeding row above
    const t = labTiming(f.analyte, setting, hi);
    add({
      domain: "Biochemical", indicator: `${f.analyte}${f.unit ? ` (${f.unit})` : ""}`, baseline: `${f.value}${f.unit ? ` ${f.unit}` : ""} (${f.status})`,
      target: `${f.status === "low" ? "Rise" : "Fall"} into ${f.range ?? "the reference range on this patient's lab report (age and sex specific)"}`, target_status: "reference_range",
      frequency: t.frequency, review_timeframe: t.review,
    });
  }

  // ── Nutrition-focused physical findings and symptoms ─────────────────────
  const sites = clinicalAssessment?.sites_flagged ?? null;
  add(sites !== null
    ? { domain: "Nutrition-focused physical findings", indicator: "NFPE sites with fat or muscle loss (count)", baseline: `${sites} flagged`, target: sites > 0 ? `No new site flagged; ${sites} flagged sites or fewer, with the grade at each flagged site not worse` : "No site flagged", frequency: byRisk(setting, tier, { hospital: ["weekly", "every 2 weeks"], outpatient: ["every visit", "every 4 weeks"], community: ["every visit (weekly)", "every 4 weeks"] }), review_timeframe: "4 weeks (muscle and fat change slowly)" }
    : { domain: "Nutrition-focused physical findings", indicator: "NFPE sites with fat or muscle loss (count)", target: "No new site flagged against the baseline exam", target_status: "clinician_to_set", needs: ["a baseline nutrition-focused physical exam (nfpe)"], frequency: byRisk(setting, tier, { hospital: ["weekly", "every 2 weeks"], outpatient: ["every visit", "every 4 weeks"], community: ["every visit (weekly)", "every 4 weeks"] }), review_timeframe: "4 weeks (muscle and fat change slowly)" });
  const apFreq = setting === "hospital" ? "daily (nursing chart)" : setting === "community" ? "at each contact" : "at each visit";
  const ap = clinical.appetite;
  add(ap === "poor" ? { domain: "Food and nutrient intake", indicator: "Appetite rating (good, fair, poor)", baseline: "poor", target: "Fair or better within 1 week, good within 4 weeks", frequency: apFreq, review_timeframe: "1 week, then 4 weeks" }
    : ap === "fair" ? { domain: "Food and nutrient intake", indicator: "Appetite rating (good, fair, poor)", baseline: "fair", target: "Good within 2 weeks; no fall to poor", frequency: apFreq, review_timeframe: "2 weeks" }
      : ap === "good" ? { domain: "Food and nutrient intake", indicator: "Appetite rating (good, fair, poor)", baseline: "good", target: "Stays good", frequency: apFreq, review_timeframe: "at each scheduled review" }
        : { domain: "Food and nutrient intake", indicator: "Appetite rating (good, fair, poor)", target: "Improves or stays good against the baseline rating", target_status: "clinician_to_set", needs: ["baseline appetite (clinical.appetite)"], frequency: apFreq, review_timeframe: "1 week" });
  if (clinical.symptoms.length) add({ domain: "Nutrition-focused physical findings", indicator: `Symptoms limiting intake: ${clinical.symptoms.join(", ")} (present or absent each day)`, baseline: "present at baseline", target: "Each symptom resolved, or no longer limiting a meal", frequency: apFreq, review_timeframe: "1 week" });

  // ── Refeeding-only clinical rows ─────────────────────────────────────────
  if (refeed) {
    const vit = [refLine(init?.monitoring, /vital signs/i), refLine(init?.monitoring, /cardiorespiratory/i)].filter(Boolean).join(" ");
    add({
      domain: "Clinical (refeeding safety)", indicator: "Vital signs: heart rate, blood pressure, respiratory rate, temperature", baseline: "record before feeding starts",
      target: "Stable against the pre-feeding baseline; new arrhythmia, hypotension, tachypnoea or oedema reported to the medical team", target_status: "clinician_to_set",
      needs: ["baseline vital signs and the limits the team accepts for this patient"],
      frequency: vit || "at every nursing observation round, at least every 4 hours in the first 24 hours (ASPEN reference could not be read here: confirm)", review_timeframe: refeedReview,
    });
    const fsp = prescription.refeeding?.fluid_sodium_protein_restriction;
    add({
      domain: "Clinical (refeeding safety)", indicator: "Fluid balance (intake minus output, mL/day) and oedema", baseline: "record before feeding starts",
      target: typeof fsp === "string" && fsp ? fsp : "Net balance within the limit the clinician sets", target_status: typeof fsp === "string" && fsp ? "protocol" : "clinician_to_set",
      ...(typeof fsp === "string" && fsp ? {} : { needs: ["fluid and sodium limits for this patient"] }),
      frequency: refLine(init?.monitoring, /intake and output/i) ?? "daily, with the daily weight", review_timeframe: refeedReview,
    });
    const th = Array.isArray(prescription.refeeding?.thiamin) ? prescription.refeeding.thiamin[0] : null;
    add({
      domain: "Clinical (refeeding safety)", indicator: "Thiamin given (dose charted: yes or no)", baseline: "not yet given",
      target: th ?? "Thiamin given before feeding starts, as the clinician or ASPEN directs", target_status: th ? "protocol" : "clinician_to_set", ...(th ? {} : { needs: ["thiamin dose and duration (POST /refeeding/initiation)"] }),
      frequency: "before the first feed, then each dose charted at the daily review", review_timeframe: refeedReview,
    });
  }

  if (issues.length) warnings.push(`Monitoring rows had gaps that were filled with an explicit 'clinician to set' or a default: ${issues.join("; ")}.`);
  const targets_to_set = rows.filter((r) => r.target_status === "clinician_to_set").map((r) => ({ indicator: r.indicator, needs: r.needs ?? [] }));
  return {
    next_review: ots && setting === "outpatient" ? "weekly at the outpatient therapeutic site; length and z-score monthly (IMPOW p.81)"
      : ncst ? (refeed ? `${nextReviewFor({ setting, tier })}; after that ${ncstReview(ncst)}` : ncstReview(ncst))
        : nextReviewFor({ setting, tier }),
    risk: { tier, label: risk.label, reasons: risk.reasons, drives: "frequency and review timeframe of every indicator below" },
    indicators: rows,
    targets_to_set,
    warnings,
    note: "Every indicator has a measurable target, a frequency and a review timeframe. Frequency and review follow the risk tier. Refeeding schedules come from the stored ASPEN reference; the other frequencies are suggestions: set them to local protocol. A target marked clinician_to_set could not be worked out from the data supplied (see needs): it is never guessed.",
  };
}
