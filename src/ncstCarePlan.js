// Malawi NCST guidelines for adolescents and adults, 2nd edition (November 2017): classification and care
// plan wording for non-pregnant adults (19 and over) and for pregnant or breastfeeding women. Pure: no I/O.

export const NCST_SOURCE = "Malawi NCST guidelines for adolescents and adults, 2nd edition, November 2017";

const HIV_TB = /hiv|aids|\btb\b|tubercul/i;

/** NCST classification (p.14 and pp.24-29), or null when no undernutrition criterion is met. */
export function ncstAssessment({ patient, anthro, clinical }, { bmi, lossPct }) {
  // Applied to people with HIV or TB only; other adults keep the general plan until this is widened.
  if (patient.child || !clinical.conditions.some((c) => HIV_TB.test(c))) return null;
  const months = Number(patient.lactation?.months_postpartum);
  const maternal = Boolean(patient.pregnancy) || (Boolean(patient.lactation) && !(months > 6));
  const muac = anthro.muacMm;
  const severe = [];
  const moderate = [];
  if (anthro.oedema) severe.push("bilateral pitting oedema");
  if (muac && muac < 190) severe.push(`MUAC ${muac} mm (below 190 mm)`);
  else if (muac && muac < 220) moderate.push(`MUAC ${muac} mm (190 to 219 mm)`);
  if (maternal) {
    if (lossPct > 0) severe.push("weight loss in pregnancy or breastfeeding");
  } else {
    if (bmi !== null && bmi < 16) severe.push("BMI below 16.0");
    else if (bmi !== null && bmi < 18.5) moderate.push("BMI 16.0 to 18.4");
    if (lossPct !== null && !anthro.intentional) {
      if (lossPct > 10) severe.push(`weight loss ${lossPct}% (more than 10%)`);
      else if (lossPct >= 5) moderate.push(`weight loss ${lossPct}% (5 to 10%)`);
    }
  }
  if (!severe.length && !moderate.length) return null;
  return { classification: severe.length ? "severe_undernutrition" : "moderate_undernutrition", reasons: severe.length ? severe : moderate, maternal, source: NCST_SOURCE };
}

/** True when the energy goal is the NCST therapeutic ration instead of a kcal figure. */
export const onRutfRation = (ncst) => ncst?.classification === "severe_undernutrition" && !ncst.maternal;

export const NCST_RATION = "3 RUTF sachets plus 300 g likuni phala (CSB+) or Vitameal a day, with family meals";

export const ncstReview = (ncst) => (ncst.classification === "severe_undernutrition"
  ? "every 2 weeks in the first month, then monthly (NCST p.28)"
  : "after 1 month (NCST p.25)");

/** Adds the NCST strategies, goals and coordination to the intervention lists. */
export function addNcstIntervention({ req, ncst, refeeding, goals, strategies, coordination, add }) {
  const food = "Food and/or nutrient delivery";
  const care = "Coordination of nutrition care";
  const severe = ncst.classification === "severe_undernutrition";
  if (severe) {
    add(coordination, care, "Do an appetite test and check for complications (NCST pp.26-29). Failed test, oedema +++, infection needing IV antibiotics or admission, or no carer at home: treat as an inpatient.");
    if (ncst.maternal) {
      add(strategies, food, "Pregnant or breastfeeding: give likuni phala or another approved supplementary food. Do not give RUTF (NCST p.27).");
    } else {
      add(strategies, food, `Outpatient, if the appetite test is passed: ${NCST_RATION} (NCST p.27). No extra micronutrient supplement is needed with this ration.`);
      if (refeeding) add(strategies, food, "Refeeding risk: start at the ASPEN starting target, counting any RUTF and likuni phala inside it, and build up to the full NCST ration while the patient stays stable.");
    }
  } else {
    add(strategies, food, "Supplementary food: 300 g likuni phala (CSB+) with 33 ml oil, or 300 g Vitameal, a day as an extra snack, and about 20% more energy from local foods (NCST p.25).");
  }
  if (!ncst.maternal) {
    goals.push({ indicator: severe ? "Move to the moderate undernutrition plan" : "Move to the normal nutrition plan",
      target: severe
        ? "BMI 16.0 or more, or MUAC 190 mm or more, on two visits; if admitted for weight loss, also 10% weight gain"
        : "BMI 18.5 or more, or MUAC 225 mm or more, on two visits; if admitted for weight loss, also 10% weight gain",
      timeframe: severe ? "NCST p.28" : "NCST p.26" });
  }
  if (req.patient.sex === "female" && req.patient.ageYears < 50 && !req.patient.pregnancy && !req.patient.lactation) {
    add(coordination, care, "Confirm pregnancy and breastfeeding status before giving RUTF (NCST p.27).");
  }
  if (ncst.reasons.some((r) => r.startsWith("weight loss")) && !req.provided.intentional) add(coordination, care, "Confirm the weight loss was unintentional: the classification relies on it.");
  add(coordination, care, "HIV and TB: test or screen whichever is not known, start or confirm treatment, and check adherence. If on treatment and losing weight, assess further for the cause (NCST pp.24-29).");
}
