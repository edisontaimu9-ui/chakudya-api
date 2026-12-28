// Optional NFPE interpretation for POST /fhir/Bundle/$nutrition-assessment (parameter interpretNfpe = true).
//
// Chakudya still records exactly what the examiner entered and never grades a finding. This step only reads the grades and signs the examiner
// entered in the NFPE Observations of the same request, matches them to the printed descriptors, possible etiologies and Academy/ASPEN criteria in
// src/nfpe.js (Krause Appendix 11), and returns ONE extra Observation derived from them. Nothing else in the Bundle changes.
//
// Parameters (all optional except interpretNfpe):
//   interpretNfpe (boolean)    turn the step on
//   nfpeContext (code)         acute | chronic | social. Needed for the ASPEN part
//   energyIntakePercent, energyIntakeDays, weightLossPercent, weightLossDays (numbers), gripStrengthReduced (boolean): the other ASPEN characteristics.
//     Body fat, muscle mass and fluid come from the NFPE Observations (worst site per domain).
import { nfpeInterpret } from "./nfpe.js";

/** FHIR NFPE item -> site key in the NFPE reference. */
export const SITE_FOR_ITEM = {
  "temple-muscle": "temporalis_muscle", "clavicle-muscle": "clavicle_bone", "shoulder-muscle": "clavicle_acromion", "scapula-muscle": "scapular_bone",
  "interosseous-muscle": "interosseous_muscle", "thigh-muscle": "anterior_thigh_muscle", "calf-muscle": "posterior_calf_muscle",
  "orbital-fat": "orbital_fat", "triceps-fat": "upper_arm_fat", "rib-fat": "thoracic_lumbar_fat",
};
/** FHIR sign item -> finding key. Present (true) signs only. hair-changes and skin-changes are too general to map to one printed finding. */
export const FINDING_FOR_ITEM = {
  ascites: "abdomen.protruding_everted_umbilicus_tight_glistening_ap",
  pallor: "skin.pallor",
  "angular-stomatitis": "lips_mouth.angular_stomatitis",
  glossitis: "tongue.magenta_inflammation_of_the_tongue",
  "bitot-spots": "eyes.dry_grayish_yellow_or_white_foamy_spots_on_white",
  goitre: "neck.enlarged_thyroid",
};
const OEDEMA_GRADE = ["none", "mild", "moderate", "severe"]; // pitting grade 0-3
const RANK = { none: 0, normal: 0, mild: 1, moderate: 2, severe: 3 };
const FAT = new Set(["orbital-fat", "triceps-fat", "rib-fat"]);

const valueOf = (m) => {
  const r = m.resource ?? {};
  if (r.valueCodeableConcept) return r.valueCodeableConcept.coding?.[0]?.code;
  if (r.valueBoolean !== undefined) return r.valueBoolean;
  if (r.valueInteger !== undefined) return r.valueInteger;
  return undefined;
};
const worst = (a, b) => (RANK[b] > RANK[a ?? "none"] ? b : a ?? b);
const num = (x) => (typeof x === "number" && Number.isFinite(x) ? x : undefined);

/**
 * measures: the Observations built in this request. Returns { entry } or { skipped: reason }.
 * `p` is the Parameters reader, env the operation environment (base, ctx, issues, refs).
 */
export function nfpeInterpretationEntry(env, measures, p, helpers) {
  const I = env.issues;
  const ref = env.ctx.nfpeRef;
  if (!ref) { I.warn("business-rule", `NFPE interpretation not produced: ${env.ctx.nfpeError ?? "the NFPE reference rows are not loaded (run sql/048 in Supabase)"}.`, "Parameters.parameter[interpretNfpe]"); return { skipped: true }; }

  const nfpe = measures.filter((m) => m.key && (SITE_FOR_ITEM[m.key] || FINDING_FOR_ITEM[m.key] || m.key === "oedema"));
  if (!nfpe.length) { I.warn("incomplete", "NFPE interpretation not produced: no NFPE site or sign Observation was supplied in this request.", "Parameters.parameter[interpretNfpe]"); return { skipped: true }; }

  const sites = [], findings = [], used = [];
  let fat, muscle, fluid;
  for (const m of nfpe) {
    const v = valueOf(m);
    if (v === undefined) continue; // dataAbsentReason
    used.push(m);
    if (SITE_FOR_ITEM[m.key]) {
      sites.push({ site: SITE_FOR_ITEM[m.key], grade: v });
      if (FAT.has(m.key)) fat = worst(fat, v); else muscle = worst(muscle, v);
    } else if (m.key === "oedema") {
      const g = OEDEMA_GRADE[v];
      if (g) { sites.push({ site: "edema", grade: g }); fluid = worst(fluid, g); }
    } else if (v === true) findings.push({ key: FINDING_FOR_ITEM[m.key] });
  }

  const ctxCode = typeof p.get("nfpeContext") === "string" ? p.get("nfpeContext").trim().toLowerCase() : undefined;
  const aspen = {};
  if (fat) aspen.body_fat = fat;
  if (muscle) aspen.muscle_mass = muscle;
  if (fluid) aspen.fluid_accumulation = fluid;
  const f = { energy_intake_pct: num(p.get("energyIntakePercent")), energy_intake_days: num(p.get("energyIntakeDays")), weight_loss_pct: num(p.get("weightLossPercent")), weight_loss_days: num(p.get("weightLossDays")) };
  for (const [k, v] of Object.entries(f)) if (v !== undefined) aspen[k] = v;
  if (typeof p.get("gripStrengthReduced") === "boolean") aspen.grip_strength_reduced = p.get("gripStrengthReduced");
  if (!ctxCode) I.info("nfpeContext (acute, chronic or social) was not given, so the Academy/ASPEN criteria were not applied.", "Parameters.parameter[nfpeContext]");

  const body = { ...(sites.length ? { sites } : {}), ...(findings.length ? { findings } : {}), ...(ctxCode ? { context: ctxCode, aspen } : {}) };
  if (!Object.keys(body).length) { I.warn("incomplete", "NFPE interpretation not produced: every NFPE Observation lacked a value.", "Parameters.parameter[interpretNfpe]"); return { skipped: true }; }
  const r = nfpeInterpret(body, ref);
  if (!r.ok) { I.warn("business-rule", `NFPE interpretation not produced: ${r.error}.`, "Parameters.parameter[interpretNfpe]"); return { skipped: true }; }
  const d = r.data;

  const comp = (text, value) => ({ code: { text }, ...value });
  const component = [];
  const parts = [];
  if (d.sites) {
    const flagged = d.sites.results.filter((x) => x.malnutrition_indicator);
    component.push(comp("NFPE sites graded", { valueInteger: d.sites.assessed }));
    component.push(comp("NFPE sites flagged (mild-moderate or severe)", { valueInteger: flagged.length }));
    if (flagged.length) component.push(comp("Flagged sites", { valueString: flagged.map((x) => `${x.label}: ${x.grade.replace("_", "-")}`).join("; ") }));
    parts.push(`${flagged.length} of ${d.sites.assessed} graded NFPE sites flagged`);
  }
  if (d.aspen) {
    component.push(comp("Academy/ASPEN context", { valueString: d.aspen.context }));
    component.push(comp("Academy/ASPEN status", { valueString: d.aspen.status }));
    component.push(comp("Academy/ASPEN characteristics positive (minimum 2)", { valueInteger: d.aspen.characteristics_positive }));
    parts.push(d.aspen.summary);
  }
  if (d.findings?.matched) {
    const top = d.findings.possible_nutrition_etiologies;
    component.push(comp("Possible nutrition etiologies", { valueString: top.map((e) => `${e.etiology} (${e.supporting_findings})`).join("; ") }));
    if (d.findings.nonnutritional_causes_to_exclude.length) component.push(comp("Nonnutritional causes to exclude", { valueString: d.findings.nonnutritional_causes_to_exclude.join("; ") }));
    parts.push(`possible etiologies: ${top.slice(0, 3).map((e) => e.etiology).join(", ")}`);
  }

  const latest = used.map((m) => m.effective).filter(Boolean).sort().pop() ?? env.defaultEffective.str;
  const resource = {
    resourceType: "Observation",
    status: "preliminary",
    category: [
      { coding: [{ system: helpers.OBS_CATEGORY, code: "exam" }] },
      ...helpers.stepCategory(env.base, "assessment", [{ system: helpers.cs(env.base, "ncp-assessment-domain"), code: "PD", display: helpers.ASSESSMENT_DOMAINS.PD }]),
    ],
    code: { text: "NFPE interpretation (Krause Appendix 11 / Academy-ASPEN)" },
    subject: { reference: env.patientRef },
    encounter: { reference: env.encounterRef },
    effectiveDateTime: latest,
    ...(env.performer ? { performer: [env.performer] } : {}),
    valueString: parts.join(". ").slice(0, 1000),
    component,
    derivedFrom: used.map((m) => ({ reference: m.fullUrl })),
    note: [{ text: `${d.disclaimer} Derived only from the grades and signs entered in this request; Chakudya does not grade findings. ${d.next_step}` }],
  };
  return { entry: { fullUrl: helpers.newUuid(env.ctx), resource } };
}
