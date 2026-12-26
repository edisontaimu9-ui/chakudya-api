// Default scheme: impow (Malawi IMPOW 2025, Tables 5, 6 and 8). See below.
// Fixed-cut-off MUAC classification (severe / moderate / normal), 6 months to adult.
// Reference: WHO, "Guideline for Integrated Approach to the National Care of HIV
// Infected Children (6 months - 14 years)", 2008, as reproduced in the FANTA
// Ethiopia MUAC classification chart. No database table: the cut-offs are fixed.
//
// Rule for every age group (cm): severe < low | moderate low..high (both ends
// inclusive) | normal > high. Age is in whole completed months.
//   6-11 months   : <11   | 11-12     | >12
//   12-59 months  : <11   | 11-13     | >13
//   5-9 years     : <13.5 | 13.5-14.5 | >14.5
//   10-14 years   : <16   | 16-18     | >18
//   adults (15 y+): <18   | 18-21     | >21
//
// NOTE: the 6-59 month rows here differ from the WHO/UNICEF community
// screening cut-offs (115 mm severe, 125 mm moderate) used by most CMAM
// programmes. Screening aid only, not a diagnosis. Not the z-score table
// (see muacForAge.js).

// Optional ?scheme=cmam (6-59 months only): the WHO/UNICEF community screening
// cut-offs used by CMAM programmes: <11.5 cm severe (SAM), 11.5 to <12.5 cm
// moderate (MAM), >=12.5 cm normal. Note the boundary: 12.5 is normal here.
export const MUAC_SCHEMES = ["impow", "who_hiv_2008", "cmam"];
export const MATERNAL_STATUSES = ["pregnant", "breastfeeding"];

// Malawi Ministry of Health, IMPOW guidelines, 3rd edition (January 2025).
// severe < severe | moderate severe to < normal | normal >= normal.
// Tables 5 and 6 cover 6 months to under 15 years. Table 6 is followed for 5-9
// years (the community screening section prints 13.0 cm instead of 13.5 cm).
// Non-pregnant people aged 15 and over are not covered by IMPOW: they use NCST (below).
const IMPOW_GROUPS = [
  { key: "6-59 months", from: 6,   to: 59,  severe: 11.5, normal: 12.5 },
  { key: "5-9 years",   from: 60,  to: 119, severe: 13.5, normal: 14.5 },
  { key: "10-14 years", from: 120, to: 179, severe: 16,   normal: 18.5 },
];
// Malawi NCST guidelines for adolescents and adults, 2nd edition (November 2017), pp. 10 and 14.
const NCST_GROUPS = [
  { key: "15-18 years", from: 180, to: 227, severe: 18.5, normal: 22 },
  { key: "adults", from: 228, to: Infinity, severe: 19, normal: 22 },
];
// Table 8: pregnant and breastfeeding women.
const IMPOW_MATERNAL = { key: "pregnant or breastfeeding", severe: 19, normal: 22 };
const MATERNAL_MIN_MONTHS = 120;
export const CMAM_MAX_MONTHS = 59;

export const MUAC_FIXED_MIN_MONTHS = 6;
export const MUAC_FIXED_MAX_MONTHS = 1200; // 100 years, sanity bound

const GROUPS = [
  { key: "6-11 months",  from: 6,   to: 11,   severe: 11,   moderate_max: 12 },
  { key: "12-59 months", from: 12,  to: 59,   severe: 11,   moderate_max: 13 },
  { key: "5-9 years",    from: 60,  to: 119,  severe: 13.5, moderate_max: 14.5 },
  { key: "10-14 years",  from: 120, to: 179,  severe: 16,   moderate_max: 18 },
  { key: "adults",       from: 180, to: Infinity, severe: 18, moderate_max: 21 },
];

/** Parse ?age_months=&(muac_cm | muac_mm)&scheme=. Returns { ageMonths, muacCm, scheme } or { error }. */
export function parseMuacFixedQuery(searchParams) {
  const ageRaw = searchParams.get("age_months");
  const ageMonths = Number(ageRaw);
  if (ageRaw === null || ageRaw === "" || !Number.isInteger(ageMonths)) {
    return { error: "'age_months' is required (whole completed months; adults: years x 12, e.g. 30 years = 360)" };
  }
  if (ageMonths < MUAC_FIXED_MIN_MONTHS || ageMonths > MUAC_FIXED_MAX_MONTHS) {
    return { error: `'age_months' must be ${MUAC_FIXED_MIN_MONTHS} or more (these cut-offs start at 6 months)` };
  }
  let muacCm;
  const cmRaw = searchParams.get("muac_cm");
  const mmRaw = searchParams.get("muac_mm");
  if (cmRaw !== null && cmRaw !== "") muacCm = Number(cmRaw);
  else if (mmRaw !== null && mmRaw !== "") muacCm = Number(mmRaw) / 10;
  else return { error: "Provide 'muac_cm' (centimetres) or 'muac_mm' (millimetres)" };
  if (!Number.isFinite(muacCm) || muacCm < 5 || muacCm > 60) {
    return { error: "MUAC is not plausible (check you did not pass millimetres as muac_cm)" };
  }
  const schemeRaw = (searchParams.get("scheme") || "impow").trim().toLowerCase();
  if (!MUAC_SCHEMES.includes(schemeRaw)) {
    return { error: `'scheme' must be one of: ${MUAC_SCHEMES.join(", ")}` };
  }
  if (schemeRaw === "cmam" && ageMonths > CMAM_MAX_MONTHS) {
    return { error: `scheme=cmam only covers ${MUAC_FIXED_MIN_MONTHS} to ${CMAM_MAX_MONTHS} months; use the default scheme for older ages` };
  }
  const parsed = { ageMonths, muacCm: Math.round(muacCm * 1000) / 1000, scheme: schemeRaw };
  const maternal = (searchParams.get("maternal_status") || "").trim().toLowerCase();
  if (maternal) {
    if (!MATERNAL_STATUSES.includes(maternal)) return { error: `'maternal_status' must be one of: ${MATERNAL_STATUSES.join(", ")}` };
    if (schemeRaw !== "impow") return { error: "'maternal_status' works with scheme=impow only" };
    if (ageMonths < MATERNAL_MIN_MONTHS) return { error: "'maternal_status' needs age_months of 120 or more" };
    parsed.maternalStatus = maternal;
  }
  return parsed;
}

/** Returns { age_group, status, muac_cm, cutoffs_cm: { severe_below, normal_above } }. */
export function classifyMuacFixed(ageMonths, muacCm, scheme = "impow", maternalStatus) {
  if (scheme === "impow") {
    const inRange = (x) => ageMonths >= x.from && ageMonths <= x.to;
    const adult = !maternalStatus && ageMonths >= NCST_GROUPS[0].from;
    const g = maternalStatus ? IMPOW_MATERNAL : (adult ? NCST_GROUPS : IMPOW_GROUPS).find(inRange);
    if (g) {
      return {
        scheme: adult ? "ncst" : scheme,
        age_group: g.key,
        status: muacCm < g.severe ? "severe" : muacCm < g.normal ? "moderate" : "normal",
        muac_cm: muacCm,
        cutoffs_cm: { severe_below: g.severe, normal_at_or_above: g.normal },
      };
    }
    scheme = "who_hiv_2008";
  }
  if (scheme === "cmam") {
    let status;
    if (muacCm < 11.5) status = "severe";
    else if (muacCm < 12.5) status = "moderate";
    else status = "normal";
    return {
      scheme,
      age_group: "6-59 months",
      status,
      muac_cm: muacCm,
      cutoffs_cm: { severe_below: 11.5, normal_at_or_above: 12.5 },
    };
  }
  const g = GROUPS.find((x) => ageMonths >= x.from && ageMonths <= x.to);
  let status;
  if (muacCm < g.severe) status = "severe";
  else if (muacCm <= g.moderate_max) status = "moderate";
  else status = "normal";
  return {
    scheme,
    age_group: g.key,
    status,
    muac_cm: muacCm,
    cutoffs_cm: { severe_below: g.severe, normal_above: g.moderate_max },
  };
}
