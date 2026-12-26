// Malawi IMPOW 2025 outpatient care for severe acute malnutrition, ages 6 months to under 15 years. Pure: no I/O.

// Table 21 (pp.76-77): [from kg, RUTF sachets a day, a week].
const RUTF_TABLE = [[14, 5, 35], [13, 4.5, 32], [11, 4, 28], [10, 3.5, 25], [8, 3, 21], [7, 2.5, 18], [5, 2, 14], [4, 1.5, 11], [3, 1, 7]];

export function rutfRation(weightKg) {
  const row = RUTF_TABLE.find(([from]) => weightKg >= from);
  return row ? { per_day: row[1], per_week: row[2] } : null;
}

export const IMPOW_EXIT = "Exit when WHZ/WLZ is -2 or above on two visits, or MUAC is 12.5 cm or more (6-59 months), or BMI-for-age is above -2 (5-15 years); and no oedema for 14 days, and clinically well (IMPOW p.86)";

export const IMPOW_NON_RESPONSE = "Failure to respond (IMPOW p.82): no weight gain at 21 days, weight loss at 14 days, oedema not starting to go by 14 days or still present at 21, failed appetite test, 5% weight loss, or weight loss on two visits";

/** Routine outpatient medicines, pp.79-80. */
export function impowMedicines(ageMonths, weightKg) {
  const amox = weightKg < 5 ? 125 : weightKg < 10 ? 250 : weightKg < 20 ? 500 : weightKg <= 35 ? 750 : 1000;
  const parts = [`amoxicillin ${amox} mg twice daily for 7 days (new enrolments)`];
  if (ageMonths >= 12) parts.push(`albendazole ${ageMonths < 24 ? "half a 400 mg tablet" : "one 400 mg tablet"} once (the guideline gives both the second visit and enrolment: confirm the timing)`);
  parts.push(`vitamin A ${ageMonths < 12 ? "100,000" : "200,000"} IU at the 4th visit`);
  parts.push("measles-rubella vaccine at the 4th visit if there is no record of it");
  return `Routine outpatient medicines (IMPOW pp.79-80): ${parts.join("; ")}.`;
}
