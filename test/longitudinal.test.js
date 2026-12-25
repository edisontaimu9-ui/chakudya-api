import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { analyseParticipantRequest, analyseCohortRequest, longitudinalReference, LONGITUDINAL_LIMITS, CONDITIONS, REFERENCE_SECTION_IDS } from "../src/longitudinal.js";

// ─── A synthetic WHO table ──────────────────────────────────────────────────
// L = 1 everywhere, so z = (x / M - 1) / S and every expectation below can be worked by hand. The real tables are exercised by the
// single-indicator endpoints' own tests; these tests are about what the engine does with the numbers.
const row = (M, S, extra = {}) => ({ lms_l: 1, lms_m: M, lms_s: S, median: M, sd_neg3: M * (1 - 3 * S), sd_neg2: M * (1 - 2 * S), sd_neg1: M * (1 - S), sd_pos1: M * (1 + S), sd_pos2: M * (1 + 2 * S), sd_pos3: M * (1 + 3 * S), ...extra });
const list = (s) => String(s).replace(/^in\.\(/, "").replace(/\)$/, "").split(",");
const M = {
  wfa: (a) => 3.3 + 0.45 * a, // S 0.12
  lhfa: (a) => 50 + 1.6 * a, // S 0.04; month 24 has a lying row and a standing row 0.7 lower
  wflh: (cm) => 15.5 * (cm / 100) ** 2, // S 0.08
  bmi5: () => 16, // S 0.08
  hc: (a) => 34 + 0.5 * a, // S 0.035
  muac: (a) => 13 + 0.03 * a, // S 0.07
};
const wazOf = (kg, a) => (kg / M.wfa(a) - 1) / 0.12;

function makeFetch({ fail = false, empty = false } = {}) {
  const calls = [];
  const fetchRows = async (table, f, limit) => {
    calls.push({ table, filters: f, limit });
    if (fail) throw new Error("db down");
    if (empty) return [];
    const sex = f.sex.replace("eq.", "");
    const measured = f.measured ? f.measured.replace("eq.", "") : null;
    const out = [];
    if (table === "who_weight_for_age") for (const a of list(f.age_months).map(Number)) out.push(row(M.wfa(a), 0.12, { age_months: a, sex }));
    else if (table === "who_length_height_for_age") for (const a of list(f.age_months).map(Number)) {
      if (a === 24) { out.push(row(M.lhfa(a), 0.04, { age_months: a, measured: "lying" })); out.push(row(M.lhfa(a) - 0.7, 0.04, { age_months: a, measured: "standing" })); }
      else out.push(row(M.lhfa(a), 0.04, { age_months: a, measured: a < 24 ? "lying" : "standing" }));
    } else if (table === "who_weight_for_length_height") for (const c of list(f.length_height_cm)) out.push(row(M.wflh(Number(c)), 0.08, { length_height_cm: c, measured }));
    else if (table === "who_bmi_for_age_under_5") for (const a of list(f.age_months).map(Number)) out.push(row(M.bmi5(a), 0.08, { age_months: a, measured }));
    else if (table === "bmi_for_age") for (const a of list(f.age_months).map(Number)) out.push(row(15.5 + 0.03 * (a - 61), 0.1, { age_months: a }));
    else if (table === "who_hc_for_age") for (const a of list(f.age_months).map(Number)) out.push(row(M.hc(a), 0.035, { age_months: a }));
    else if (table === "who_muac_for_age") for (const a of list(f.age_months).map(Number)) out.push(row(M.muac(a), 0.07, { age_months: a }));
    return out;
  };
  return { fetchRows, calls };
}

const near = (a, b, tol = 0.011) => assert.ok(Math.abs(a - b) <= tol, `${a} is not within ${tol} of ${b}`);
const day = (i, start = "2025-01-01") => new Date(Date.parse(start + "T00:00:00Z") + i * 86400000).toISOString().slice(0, 10);

async function one(body, fx = makeFetch()) {
  const r = await analyseParticipantRequest(body, fx.fetchRows);
  assert.equal(r.ok, true, r.error);
  return { p: r.data.participant, warnings: r.data.warnings, data: r.data, calls: fx.calls };
}
const bad = async (body) => { const r = await analyseParticipantRequest(body, makeFetch().fetchRows); assert.equal(r.ok, false); return r.error; };

// Visits that differ only in MUAC (cmam: < 11.5 severe, < 12.5 moderate), one every 30 days from 12 months of age.
const muacChild = (id, values, extra = {}) => ({ id, sex: "boys", ...extra, visits: values.map((m, i) => ({ date: day(i * 30), age_months: 12 + i, muac_cm: m })) });
const lowMuac = async (values, options) => (await one({ ...muacChild("x", values), ...(options ? { options } : {}) })).p.conditions.low_muac;

// ─── Age ────────────────────────────────────────────────────────────────────

describe("age at each visit", () => {
  const ages = async (birth, dates) => (await one({ sex: "girls", birth_date: birth, visits: dates.map((d) => ({ date: d })) })).p.visits.map((v) => v.age_months);
  test("whole completed calendar months from birth_date", async () => {
    assert.deepEqual(await ages("2024-01-15", ["2024-07-14", "2024-07-15", "2025-01-15"]), [5, 6, 12]);
  });
  test("a birth on the 31st completes the month on the last day of a shorter month", async () => {
    assert.deepEqual(await ages("2024-01-31", ["2024-02-28", "2024-02-29", "2024-03-30", "2024-03-31"]), [0, 1, 1, 2]);
    assert.deepEqual(await ages("2023-08-31", ["2023-09-29", "2023-09-30"]), [0, 1]);
  });
  test("age_months on the visit is used without a birth_date; baseline_age_months moves forward and is flagged", async () => {
    const a = (await one({ visits: [{ date: "2025-01-01", age_months: 10 }, { date: "2025-03-05", age_months: 12 }] })).p.visits;
    assert.deepEqual(a.map((v) => [v.age_months, v.age_source]), [[10, "visit"], [12, "visit"]]);
    const b = (await one({ baseline_age_months: 10, visits: [{ date: "2025-01-01" }, { date: "2025-04-05" }] })).p;
    assert.deepEqual(b.visits.map((v) => v.age_months), [10, 13]);
    assert.ok(b.flags.some((f) => f.code === "age_estimated"));
  });
  test("birth_date wins over a disagreeing age_months and flags it", async () => {
    const p = (await one({ birth_date: "2024-01-15", visits: [{ date: "2025-01-15", age_months: 20 }] })).p;
    assert.equal(p.visits[0].age_months, 12);
    assert.ok(p.visits[0].flags.some((f) => f.code === "age_mismatch"));
  });
});

// ─── Indicators and change ──────────────────────────────────────────────────

describe("WHO indicators at each visit", () => {
  const child = {
    id: "C1", sex: "boys", birth_date: "2024-01-15",
    visits: [
      { date: "2024-07-15", weight_kg: 7.2, length_cm: 65, muac_cm: 14, hc_cm: 43.5, intake: { energy_kcal: 600 } },
      { date: "2024-10-15", weight_kg: 7.6, length_cm: 67, muac_cm: 13.5, intake: { energy_kcal: 700 } },
      { date: "2025-01-15", weight_kg: 7.9, length_cm: 69, muac_cm: 12.2, hc_cm: 45, intake: { energy_kcal: 750 }, measures: { hb: 9.1 } },
      { date: "2025-07-15", weight_kg: 9.4, length_cm: 74, muac_cm: 13.6, hc_cm: 45.8, intake: { energy_kcal: 950 }, measures: { hb: 10.4 } },
    ],
  };
  test("z-scores are the LMS z of the reference row for the whole month of age", async () => {
    const { p } = await one(child);
    const v = p.visits[2]; // 12 months
    assert.equal(v.age_months, 12);
    near(v.indicators.waz.z, wazOf(7.9, 12));
    near(v.indicators.haz.z, (69 / M.lhfa(12) - 1) / 0.04);
    near(v.indicators.hcz.z, (45 / M.hc(12) - 1) / 0.035);
    near(v.indicators.muacz.z, (12.2 / M.muac(12) - 1) / 0.07);
    assert.equal(v.indicators.waz.status, "normal");
    assert.equal(v.indicators.muac_class.status, "moderate"); // 12.2 cm at 12 months, CMAM 115/125 mm
    assert.equal(v.indicators.muac_class.scheme, "impow");
    assert.equal(v.measurements.bmi, 16.59);
  });
  test("change since the previous visit and since baseline; a value missing at a visit is compared with the last one that has it", async () => {
    const { p } = await one(child);
    const v = p.visits[2];
    assert.deepEqual(v.since_previous.weight_kg, { from_date: "2024-10-15", days: 92, change: 0.3, percent_change: 3.95, per_30d: 0.09925 });
    assert.equal(v.since_baseline.weight_kg.change, 0.7);
    assert.equal(v.since_baseline.weight_kg.percent_change, 9.72);
    assert.equal(v.since_previous.hc_cm.from_date, "2024-07-15"); // no head circumference on 2024-10-15
    assert.equal(v.since_previous.hc_cm.days, 184);
    assert.equal(p.visits[0].since_previous, undefined);
    assert.equal(v.since_previous["intake.energy_kcal"].change, 50);
  });
  test("a variable's first value has no change against itself (the series skips visits without it)", async () => {
    const { p } = await one(child);
    assert.equal(p.visits[2].since_previous["measures.hb"], undefined); // first hb is on this visit
    assert.equal(p.visits[3].since_previous["measures.hb"].change, 1.3);
  });
  test("trajectory: first, last, change, least-squares slope with a 95% interval from three points", async () => {
    const { p } = await one(child);
    const t = p.trajectory.weight_kg;
    assert.equal(t.n, 4);
    assert.equal(t.first.value, 7.2);
    assert.equal(t.last.value, 9.4);
    assert.equal(t.change, 2.2);
    assert.equal(t.span_days, 365);
    assert.ok(t.slope_per_30d > 0);
    assert.equal(t.slope_ci95_per_30d.length, 2);
    assert.ok(t.slope_ci95_per_30d[0] < t.slope_per_30d && t.slope_per_30d < t.slope_ci95_per_30d[1]);
    const two = (await one({ ...child, visits: child.visits.slice(0, 2) })).p.trajectory.weight_kg;
    assert.ok(two.slope_per_30d > 0);
    assert.equal(two.slope_ci95_per_30d, undefined); // two points: exact slope, no interval
  });
  test("direction of a z-score trend follows z_change_threshold; crossing the median is named", async () => {
    const visits = (w2) => [{ date: "2025-01-01", age_months: 12, weight_kg: 7.9 }, { date: "2025-02-01", age_months: 13, weight_kg: w2 }];
    const body = (w2, options) => ({ sex: "boys", visits: visits(w2), ...(options ? { options } : {}) });
    const rising = (await one(body(8.96))).p.trajectory.waz; // z -0.77 -> -0.17
    near(rising.change, 0.6);
    assert.equal(rising.direction, "rising");
    assert.equal(rising.moving, "toward_median");
    assert.equal((await one(body(8.96, { z_change_threshold: 1 }))).p.trajectory.waz.direction, "stable");
    const crossed = (await one(body(9.81))).p.trajectory.waz; // -0.77 -> +0.6
    assert.equal(crossed.moving, "crossed_median");
    const falling = (await one({ sex: "boys", visits: [{ date: "2025-01-01", age_months: 12, weight_kg: 9.2 }, { date: "2025-02-01", age_months: 13, weight_kg: 8.2 }] })).p.trajectory.waz;
    assert.equal(falling.direction, "falling");
  });
  test("measured lying or standing adjusts by 0.7 cm and says so", async () => {
    const a = (await one({ sex: "girls", visits: [{ date: "2025-01-01", age_months: 30, height_cm: 90, measured: "lying" }] })).p.visits[0].indicators.haz;
    assert.equal(a.position_adjusted, true);
    near(a.z, ((90 - 0.7) / M.lhfa(30) - 1) / 0.04);
    const b = (await one({ sex: "girls", visits: [{ date: "2025-01-01", age_months: 30, height_cm: 90 }] })).p.visits[0].indicators.haz;
    assert.equal(b.position_adjusted, undefined);
  });
  test("a numeric string is read as a number; _g and _mm spellings are converted", async () => {
    const m = (await one({ sex: "boys", visits: [{ date: "2025-01-01", age_months: 12, weight_g: "7900", height_mm: 690 }] })).p.visits[0].measurements;
    assert.equal(m.weight_kg, 7.9);
    assert.equal(m.height_cm, 69);
  });
  test("WHO tables are read in a few batched queries, one per table and sex", async () => {
    const { calls } = await one(child);
    assert.ok(calls.length <= 7, `${calls.length} queries`);
    const wfa = calls.find((c) => c.table === "who_weight_for_age");
    assert.equal(wfa.filters.age_months, "in.(6,9,12,18)");
    assert.equal(wfa.filters.sex, "eq.boys");
    assert.equal(calls.filter((c) => c.table === "who_weight_for_age").length, 1);
  });
  test("a child older than the WHO limits gets only the indicators that exist for the age", async () => {
    const v = (await one({ sex: "girls", visits: [{ date: "2025-01-01", age_months: 130, weight_kg: 30, height_cm: 135, hc_cm: 52, muac_cm: 18 }] })).p.visits[0];
    assert.ok(v.indicators.haz && v.indicators.baz);
    assert.equal(v.indicators.waz, undefined);
    assert.ok(v.not_assessed.some((x) => x.indicator === "waz" && /120 months/.test(x.reason)));
    assert.ok(v.not_assessed.some((x) => x.indicator === "hcz"));
    assert.ok(v.not_assessed.some((x) => x.indicator === "muacz"));
    assert.equal(v.indicators.baz.z_method.startsWith("interpolated"), true);
    assert.equal(v.indicators.muac_class.age_group, "10-14 years");
  });
});

// ─── Status changes over time ───────────────────────────────────────────────

describe("conditions over time", () => {
  test("recovered, and sustained only when the last N visits are all clear", async () => {
    const c = await lowMuac([11.0, 12.0, 12.6, 12.7]);
    assert.equal(c.pattern, "recovered");
    assert.equal(c.baseline, "severe");
    assert.equal(c.last, "none");
    assert.equal(c.worst, "severe");
    assert.equal(c.first_recovery_date, day(60));
    assert.equal(c.days_to_first_recovery, 60);
    assert.equal(c.sustained_recovery, true);
    assert.equal((await lowMuac([11.0, 12.0, 12.6, 12.7], { recovery_consecutive_visits: 3 })).sustained_recovery, false);
    assert.equal((await lowMuac([11.0, 12.0, 12.6])).sustained_recovery, false);
  });
  test("relapsed, persistent, incident (resolved or not), never, single assessment", async () => {
    assert.equal((await lowMuac([11.0, 12.6, 11.9])).pattern, "relapsed");
    assert.equal((await lowMuac([11.0, 11.2, 12.0])).pattern, "persistent");
    const inc = await lowMuac([13, 13, 12.0]);
    assert.equal(inc.pattern, "incident");
    assert.equal(inc.first_onset_date, day(60));
    assert.equal(inc.days_to_onset, 60);
    assert.equal(inc.resolved, false);
    const res = await lowMuac([13, 12, 13]);
    assert.equal(res.pattern, "incident");
    assert.equal(res.resolved, true);
    assert.equal(res.days_to_onset, 30);
    assert.equal((await lowMuac([13, 13.1])).pattern, "never");
    assert.equal((await lowMuac([11])).pattern, "single_assessment");
  });
  test("cut-off boundaries: 11.5 is moderate, 12.5 is normal (CMAM)", async () => {
    const p = (await one(muacChild("b", [11.49, 11.5, 12.49, 12.5]))).p;
    assert.deepEqual(p.visits.map((v) => v.conditions.low_muac), ["severe", "moderate", "moderate", "none"]);
  });
  test("stunting, wasting and underweight come from the z-scores (< -2 moderate, < -3 severe)", async () => {
    // 12 months, boys: height M 69.2, S 0.04 -> -2 SD at 63.66, -3 SD at 60.90
    const heights = [70, 63, 60];
    const p = (await one({ sex: "boys", visits: heights.map((h, i) => ({ date: day(i * 30), age_months: 12, height_cm: h })).map((v, i) => ({ ...v, date: day(i * 30) })) })).p;
    assert.deepEqual(p.visits.map((v) => v.conditions.stunting), ["none", "moderate", "severe"]);
    assert.equal(p.conditions.stunting.pattern, "incident");
    assert.equal(p.conditions.stunting.worst, "severe");
  });
  test("oedema is its own condition and takes the weight-based values out of the trends", async () => {
    const p = (await one({ sex: "girls", baseline_age_months: 20, visits: [
      { date: "2026-01-01", weight_kg: 8.0, height_cm: 78, oedema: true, muac_cm: 11.0 },
      { date: "2026-02-01", weight_kg: 7.0, height_cm: 78.5, oedema: false, muac_cm: 11.8 },
    ] })).p;
    const [v1, v2] = p.visits;
    assert.equal(v1.indicators.waz.excluded, "oedema");
    assert.equal(v1.indicators.whz.excluded, "oedema");
    assert.equal(v1.conditions.underweight, undefined);
    assert.equal(v1.conditions.wasting, undefined);
    assert.equal(v1.conditions.stunting, "none"); // height is not affected
    assert.equal(v1.conditions.nutritional_oedema, "present");
    assert.equal(v2.conditions.nutritional_oedema, "none");
    assert.equal(p.conditions.nutritional_oedema.pattern, "recovered");
    assert.equal(p.trajectory.weight_kg.n, 1);
    assert.equal(p.trajectory.waz.n, 1);
    assert.equal(p.summary.excluded_values.oedema_weight, 1);
    assert.ok(v1.flags.some((f) => f.code === "oedema_weight_unreliable"));
  });
});

// ─── Adults ─────────────────────────────────────────────────────────────────

describe("adults", () => {
  const adult = (visits, extra = {}) => ({ id: "A", sex: "female", birth_date: "1990-03-10", visits, ...extra });
  test("BMI class and MUAC class; BMI conditions come from the class, not the rounded BMI", async () => {
    // 53.35 kg at 170 cm: BMI 18.4602 shows as 18.5 but is below 18.5
    const v = (await one(adult([{ date: "2026-01-01", weight_kg: 53.35, height_cm: 170, muac_cm: 24 }]))).p.visits[0];
    assert.equal(v.indicators.bmi_class.bmi, 18.5);
    assert.equal(v.indicators.bmi_class.status, "mild-thinness");
    assert.equal(v.conditions.adult_undernutrition, "thinness");
    assert.equal(v.indicators.muac_class.age_group, "adults");
    const bmis = (await one(adult([{ date: "2026-01-01", weight_kg: 40, height_cm: 170 }, { date: "2026-02-01", weight_kg: 70, height_cm: 170 }, { date: "2026-03-01", weight_kg: 90, height_cm: 170 }]))).p.visits;
    assert.deepEqual(bmis.map((x) => x.conditions.adult_undernutrition), ["severe thinness", "none", "none"]);
    assert.deepEqual(bmis.map((x) => x.conditions.adult_overweight_obesity), ["none", "none", "obesity"]);
  });
  test("no adult BMI class in pregnancy", async () => {
    const v = (await one(adult([{ date: "2026-01-01", weight_kg: 70, height_cm: 160, pregnant: true }]))).p.visits[0];
    assert.equal(v.indicators?.bmi_class, undefined);
    assert.ok(v.not_assessed.some((x) => x.indicator === "bmi_class" && /pregnancy/.test(x.reason)));
    assert.equal(v.conditions?.adult_undernutrition, undefined);
    assert.equal(v.pregnant, true);
  });
  test("weight-loss significance only where the gap matches a standard interval, and not twice for the same pair", async () => {
    const p = (await one(adult([
      { date: "2026-01-01", weight_kg: 60, height_cm: 160 },
      { date: "2026-01-31", weight_kg: 56, height_cm: 160 },
      { date: "2026-04-01", weight_kg: 49, height_cm: 160 },
    ]))).p;
    const v2 = p.visits[1];
    assert.equal(v2.since_previous.weight_loss_significance.interval, "1 month");
    assert.equal(v2.since_previous.weight_loss_significance.level, "severe");
    assert.equal(v2.since_previous.weight_loss_significance.loss_percent, 6.67);
    assert.equal(v2.since_baseline.weight_loss_significance, undefined);
    const v3 = p.visits[2];
    assert.equal(v3.since_previous.weight_loss_significance, undefined); // 60 days is not a standard interval
    assert.equal(v3.since_baseline.weight_loss_significance.interval, "3 months");
    assert.equal(v3.since_baseline.weight_loss_significance.loss_percent, 18.33);
    const small = (await one(adult([{ date: "2026-01-01", weight_kg: 60 }, { date: "2026-01-31", weight_kg: 58.2 }]))).p.visits[1];
    assert.equal(small.since_previous.weight_loss_significance.level, "not-significant");
  });
  test("a child is not given the adult weight-loss rule", async () => {
    const v = (await one({ sex: "boys", birth_date: "2020-01-01", visits: [{ date: "2026-01-01", weight_kg: 20 }, { date: "2026-01-31", weight_kg: 18 }] })).p.visits[1];
    assert.equal(v.since_previous.weight_loss_significance, undefined);
  });
  test("options.population adult gives adult classes when no age is known", async () => {
    const v = (await one({ visits: [{ date: "2026-01-01", weight_kg: 70, height_cm: 175, muac_cm: 20 }], options: { population: "adult" } })).p.visits[0];
    assert.equal(v.indicators.bmi_class.status, "normal");
    assert.equal(v.indicators.muac_class.age_group, "adults");
  });
});

// ─── Data quality ───────────────────────────────────────────────────────────

describe("implausible and out-of-range values", () => {
  const heights = (opts) => ({ sex: "boys", ...(opts ? { options: opts } : {}), visits: [{ date: "2025-01-01", age_months: 24, height_cm: 30 }, { date: "2025-02-01", age_months: 25, height_cm: 88 }] });
  test("a WHO-implausible z-score is flagged and left out of trends and conditions by default", async () => {
    const { p } = await one(heights());
    assert.equal(p.visits[0].indicators.haz.implausible, true);
    assert.equal(p.visits[0].indicators.haz.excluded, "implausible");
    assert.ok(p.visits[0].flags.some((f) => f.code === "biologically_implausible" && f.variable === "haz"));
    assert.equal(p.trajectory.haz.n, 1);
    assert.equal(p.conditions.stunting.assessed_visits, 1);
    assert.equal(p.summary.excluded_values.implausible, 1);
  });
  test("options.implausible = keep includes it; the flag stays", async () => {
    const { p } = await one(heights({ implausible: "keep" }));
    assert.equal(p.trajectory.haz.n, 2);
    assert.equal(p.visits[0].indicators.haz.excluded, undefined);
    assert.ok(p.visits[0].flags.some((f) => f.code === "biologically_implausible"));
    assert.equal(p.summary.excluded_values.implausible, 0);
  });
  test("a value outside the plausible input range (grams typed as kilograms) is flagged, not corrected, and never fails the request", async () => {
    const { p } = await one({ sex: "boys", visits: [{ date: "2025-01-01", age_months: 12, weight_kg: 7.9 }, { date: "2025-02-01", age_months: 13, weight_kg: 8000 }] });
    const v = p.visits[1];
    assert.equal(v.measurements.weight_kg, undefined);
    assert.ok(v.flags.some((f) => f.code === "out_of_range" && f.variable === "weight_kg"));
    assert.equal(p.trajectory.weight_kg.n, 1);
    assert.equal(p.summary.excluded_values.out_of_range, 1);
  });
});

describe("flags", () => {
  const codes = (p) => p.flags.map((f) => f.code);
  test("height that falls: more than 1 cm in a child, more than 2 cm in an adult", async () => {
    const child = (await one({ sex: "boys", visits: [{ date: "2025-01-01", age_months: 24, height_cm: 87 }, { date: "2025-04-01", age_months: 27, height_cm: 85.5 }] })).p;
    assert.ok(codes(child).includes("height_decreased"));
    const adult = (await one({ sex: "male", birth_date: "1980-01-01", visits: [{ date: "2025-01-01", height_cm: 175 }, { date: "2025-04-01", height_cm: 173.5 }, { date: "2025-07-01", height_cm: 170 }] })).p;
    assert.equal(adult.flags.filter((f) => f.code === "height_decreased").length, 1);
    assert.equal(adult.flags.find((f) => f.code === "height_decreased").visit, 3);
  });
  test("a z-score that moves 3 or more between visits", async () => {
    const p = (await one({ sex: "boys", visits: [{ date: "2025-01-01", age_months: 12, weight_kg: 7.9 }, { date: "2025-02-01", age_months: 13, weight_kg: 12.5 }] })).p;
    assert.ok(p.flags.some((f) => f.code === "large_z_change" && f.variable === "waz" && f.visit === 2));
  });
  test("an adult's weight changing by more than 20% within 30 days", async () => {
    const p = (await one({ sex: "male", birth_date: "1980-01-01", visits: [{ date: "2025-01-01", weight_kg: 60 }, { date: "2025-01-21", weight_kg: 76 }] })).p;
    assert.ok(codes(p).includes("weight_change_large"));
  });
  test("irregular spacing, a single visit and a visit with nothing on it", async () => {
    const gaps = (await one({ visits: [0, 30, 60, 90, 400].map((d) => ({ date: day(d), weight_kg: 10 + d / 100 })) })).p;
    assert.ok(codes(gaps).includes("irregular_spacing"));
    assert.equal(gaps.summary.max_gap_days, 310);
    assert.equal(gaps.summary.median_interval_days, 30);
    const single = (await one({ visits: [{ date: "2025-01-01", weight_kg: 10 }] })).p;
    assert.ok(codes(single).includes("single_visit"));
    assert.equal(single.trajectory.weight_kg.change, undefined);
    const empty = (await one({ visits: [{ date: "2025-01-01", weight_kg: 10 }, { date: "2025-02-01" }] })).p;
    assert.ok(empty.visits[1].flags.some((f) => f.code === "no_measurements"));
  });
});

describe("what happens without an age, a sex or the WHO tables", () => {
  test("no age: no z-scores, one warning, changes and trends still work", async () => {
    const { p, warnings } = await one({ visits: [{ date: "2026-01-01", weight_kg: 10 }, { date: "2026-03-01", weight_kg: 10.6 }] });
    assert.equal(p.visits[0].indicators, undefined);
    assert.ok(warnings.some((w) => /No age/.test(w)));
    assert.equal(p.trajectory.weight_kg.change, 0.6);
    assert.equal(p.trajectory.weight_kg.percent_change, 6);
  });
  test("a child with no sex gets no z-scores and a reason", async () => {
    const v = (await one({ visits: [{ date: "2025-01-01", age_months: 12, weight_kg: 7.9 }] })).p.visits[0];
    assert.equal(v.indicators, undefined);
    assert.ok(v.not_assessed.some((x) => /sex/.test(x.reason)));
  });
  test("a failed reference query leaves the indicator out with a reason and does not fail the request", async () => {
    const fx = makeFetch({ fail: true });
    const { p, data } = await one({ sex: "boys", birth_date: "2025-01-01", visits: [{ date: "2025-07-01", weight_kg: 7, length_cm: 66, muac_cm: 13 }] }, fx);
    const v = p.visits[0];
    assert.deepEqual(v.not_assessed.map((x) => [x.indicator, x.reason]).filter(([i]) => ["waz", "haz", "whz", "baz"].includes(i)).map(([, r]) => r), Array(4).fill("reference lookup failed"));
    assert.equal(v.indicators.muac_class.status, "normal"); // needs no table
    assert.ok(data.warnings.some((w) => /lookup/.test(w)));
  });
  test("a missing reference row says so", async () => {
    const v = (await one({ sex: "boys", visits: [{ date: "2025-01-01", age_months: 12, weight_kg: 7.9 }] }, makeFetch({ empty: true }))).p.visits[0];
    assert.equal(v.not_assessed[0].reason, "reference row not found (is the table seeded?)");
  });
  test("length outside the weight-for-length table is named", async () => {
    const v = (await one({ sex: "boys", visits: [{ date: "2025-01-01", age_months: 12, weight_kg: 3, length_cm: 150 }] })).p.visits[0];
    assert.ok(v.not_assessed.some((x) => x.indicator === "whz" && /outside the WHO table/.test(x.reason)));
  });
});

// ─── Tracking any numeric outcome ───────────────────────────────────────────

describe("intake and other measures", () => {
  test("tracked like any series; percent change is left out when the starting value is 0", async () => {
    const p = (await one({ visits: [
      { date: "2025-01-01", intake: { energy_kcal: 800, Protein_g: 20 }, measures: { dds: 0 } },
      { date: "2025-03-01", intake: { energy_kcal: 1000, protein_g: 26 }, measures: { dds: 2 } },
    ] })).p;
    assert.equal(p.trajectory["intake.energy_kcal"].percent_change, 25);
    assert.equal(p.trajectory["intake.protein_g"].change, 6); // names are lower-cased
    assert.equal(p.trajectory["measures.dds"].change, 2);
    assert.equal(p.trajectory["measures.dds"].percent_change, undefined);
    assert.equal(p.visits[1].since_previous["measures.dds"].percent_change, undefined);
    assert.ok(p.visits[1].since_previous["measures.dds"].per_30d > 0);
  });
  test("bad names, non-numeric values and too many variables are refused", async () => {
    assert.match(await bad({ visits: [{ date: "2025-01-01", intake: { "energy kcal": 5 } }] }), /intake\.energy kcal/);
    assert.match(await bad({ visits: [{ date: "2025-01-01", measures: { hb: "high" } }] }), /measures\.hb must be a number/);
    const many = Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`m${i}`, i]));
    assert.match(await bad({ visits: [{ date: "2025-01-01", measures: many }] }), /at most 30/);
  });
});

// ─── Validation ─────────────────────────────────────────────────────────────

describe("request validation", () => {
  test("the single-participant messages carry no participant prefix", async () => {
    assert.equal(await bad({ visits: [{ date: "2026-01-01" }, { date: "2026-01-01" }] }), "two visits share the date 2026-01-01. Send one per date (average repeat measurements first).");
    assert.equal(await bad({ visits: [{ date: "2026-13-01" }] }), "visits[0].date must be a real date written YYYY-MM-DD");
    assert.equal(await bad({ visits: [] }), "'visits' must be an array with at least one visit");
    assert.match(await bad({ sex: "x", visits: [{ date: "2026-01-01" }] }), /'sex' must be girls\/boys/);
    assert.match(await bad({ birth_date: "2026-02-01", visits: [{ date: "2026-01-01" }] }), /before birth_date/);
    assert.match(await bad({ birth_date: "2026-02-30", visits: [{ date: "2026-03-01" }] }), /birth_date/);
    assert.match(await bad({ visits: [{ date: "2026-01-01", weight_kg: 5, weight_g: 5000 }] }), /send only one of weight_kg, weight_g/);
    assert.match(await bad({ visits: [{ date: "2026-01-01", weight_kg: -3 }] }), /weight_kg must be a positive number/);
    assert.match(await bad({ visits: [{ date: "2026-01-01", oedema: "yes" }] }), /oedema must be true or false/);
    assert.match(await bad({ visits: [{ date: "2026-01-01", age_months: 12.5 }] }), /age_months must be a whole number/);
    assert.match(await bad({ visits: [{ date: "2026-01-01", measured: "sitting" }] }), /measured must be lying or standing/);
    assert.match(await bad({ visits: [{ date: "1960-01-01" }, { date: "2026-01-01" }] }), /longer than 40 years/);
    assert.equal(await bad([]), "body must be a JSON object");
    const sixtyOne = Array.from({ length: 61 }, (_, i) => ({ date: day(i) }));
    assert.match(await bad({ visits: sixtyOne }), /at most 60 visits/);
  });
  test("options are checked", async () => {
    const o = (options) => bad({ visits: [{ date: "2026-01-01" }], options });
    assert.match(await o({ z_change_threshold: 5 }), /z_change_threshold/);
    assert.match(await o({ recovery_consecutive_visits: 0 }), /recovery_consecutive_visits/);
    assert.match(await o({ implausible: "drop" }), /implausible must be exclude or keep/);
    assert.match(await o({ muac_scheme: "x" }), /muac_scheme/);
    assert.match(await o({ population: "elder" }), /population/);
    assert.match(await o({ schedule_days: [1, "a"] }), /schedule_days/);
    assert.match(await o({ schedule_tolerance_days: 400 }), /schedule_tolerance_days/);
    assert.match(await o({ include_table: "yes" }), /include_table/);
    assert.match(await o("x"), /'options' must be an object/);
  });
});

// ─── Cohort ─────────────────────────────────────────────────────────────────

describe("cohort", () => {
  const cohort = async (participants, options, fx = makeFetch()) => {
    const r = await analyseCohortRequest({ participants, ...(options ? { options } : {}) }, fx.fetchRows);
    assert.equal(r.ok, true, r.error);
    return { ...r.data, calls: fx.calls };
  };
  const score = (id, group, from, to) => ({ id, group, visits: [{ date: "2025-01-01", measures: { score: from } }, { date: "2025-04-01", measures: { score: to } }] });

  test("paired change with a t interval", async () => {
    const d = await cohort([score("a", "A", 10, 11), score("b", "A", 10, 12), score("c", "A", 10, 13)]);
    const o = d.cohort.outcomes["measures.score"];
    assert.equal(o.participants_with_change, 3);
    assert.equal(o.baseline.mean, 10);
    assert.equal(o.last.mean, 12);
    assert.equal(o.change.mean, 2);
    assert.equal(o.change.sd, 1);
    near(o.change.ci95[0], 2 - 4.3027 * (1 / Math.sqrt(3)), 0.002);
    near(o.change.ci95[1], 2 + 4.3027 * (1 / Math.sqrt(3)), 0.002);
    assert.equal(o.change_median, 2);
    assert.equal(d.cohort.comparison, undefined); // one group
  });
  test("two groups: by-group results and a Welch difference in mean change", async () => {
    const d = await cohort([score("a", "A", 10, 11), score("b", "A", 10, 12), score("c", "A", 10, 13), score("d", "B", 10, 13), score("e", "B", 10, 14), score("f", "B", 10, 15)]);
    assert.deepEqual(d.cohort.groups.map((g) => [g.group, g.n, g.outcomes["measures.score"].change.mean]), [["A", 3, 2], ["B", 3, 4]]);
    const c = d.cohort.comparison;
    assert.deepEqual(c.groups, ["A", "B"]);
    const s = c.outcomes["measures.score"];
    assert.deepEqual(s.n, [3, 3]);
    assert.equal(s.difference, -2);
    near(s.ci95[0], -2 - 2.7764 * Math.sqrt(2 / 3), 0.002);
    near(s.ci95[1], -2 + 2.7764 * Math.sqrt(2 / 3), 0.002);
    assert.equal(s.df, 4);
    assert.match(c.note, /Unadjusted/);
  });
  test("three groups are described but not compared; people without a group are said to be left out of by-group results", async () => {
    const d = await cohort([score("a", "A", 1, 2), score("b", "B", 1, 2), score("c", "C", 1, 2), score("d", undefined, 1, 2)]);
    assert.equal(d.cohort.groups.length, 3);
    assert.equal(d.cohort.comparison, undefined);
    assert.ok(d.warnings.some((w) => /no group/.test(w)));
  });

  test("incidence, recovery and the transition table for a status", async () => {
    const ps = [
      muacChild("P1", [11.0, 12.0, 12.6, 12.7]), // recovered, sustained
      muacChild("P2", [11.0, 11.2, 12.0]), // persistent (severe -> moderate)
      muacChild("P3", [13, 13, 12.0]), // incident, not resolved
      muacChild("P4", [13, 13.1]), // never
      muacChild("P5", [12.0, 12.6, 11.9]), // relapsed
      muacChild("P6", [13]), // single visit
    ];
    const c = (await cohort(ps)).cohort.conditions.low_muac;
    assert.equal(c.assessed_participants, 6);
    assert.equal(c.followed_participants, 5);
    assert.deepEqual(c.baseline_prevalence, { n: 3, percent: 50 });
    assert.deepEqual(c.last_prevalence, { n: 3, percent: 50 });
    assert.deepEqual({ ...c.incidence, median_days_to_onset: c.incidence.median_days_to_onset }, { at_risk: 2, new_cases: 1, percent: 50, resolved_by_last_visit: 0, median_days_to_onset: 60 });
    assert.deepEqual(c.recovery, { affected_at_baseline: 3, recovered: 1, percent: 33.3, sustained: 1, relapsed: 1, persistent: 1, median_days_to_first_recovery: 60 });
    assert.deepEqual(c.transitions.labels, ["none", "moderate", "severe"]);
    assert.deepEqual(c.transitions.baseline_by_last, [[1, 1, 0], [0, 1, 0], [1, 1, 0]]);
  });
  test("z-score outcomes count how many are rising, stable and falling", async () => {
    const mk = (id, w2) => ({ id, sex: "boys", visits: [{ date: "2025-01-01", age_months: 12, weight_kg: 7.9 }, { date: "2025-02-01", age_months: 13, weight_kg: w2 }] });
    const d = await cohort([mk("a", 8.96), mk("b", 9.0), mk("c", 8.0), mk("d", 7.0)]);
    const dir = d.cohort.outcomes.waz.direction;
    assert.deepEqual(dir, { rising: 2, stable: 1, falling: 1 });
  });

  test("people who cannot be analysed are listed with the reason; duplicates and an all-bad request are handled", async () => {
    const d = await cohort([muacChild("ok", [12, 13]), { id: "bad", visits: [] }, muacChild("ok", [12, 13])]);
    assert.equal(d.cohort.participants.analysed, 1);
    assert.deepEqual(d.excluded.map((x) => x.id), ["bad", "ok"]);
    assert.match(d.excluded[0].reason, /^participant bad: 'visits' must be an array/);
    assert.match(d.excluded[1].reason, /duplicate participant id/);
    assert.ok(d.warnings.some((w) => /left out/.test(w)));
    const r = await analyseCohortRequest({ participants: [{ visits: [] }] }, makeFetch().fetchRows);
    assert.equal(r.ok, false);
    assert.match(r.error, /no participant could be analysed. First problem: participant P001: 'visits'/);
  });
  test("a missing id becomes P001, P002 ...", async () => {
    const d = await cohort([{ visits: [{ date: "2025-01-01" }] }, { visits: [{ date: "2025-01-01" }] }]);
    assert.deepEqual(d.participants.map((p) => p.id), ["P001", "P002"]);
    assert.ok(d.warnings.some((w) => /one visit only/.test(w)));
  });
  test("retention against a visit schedule, within a tolerance", async () => {
    const visits = (days) => days.map((d) => ({ date: day(d), weight_kg: 10 }));
    const d = await cohort([{ id: "a", visits: visits([0, 28, 91, 190]) }, { id: "b", visits: visits([0, 28]) }], { schedule_days: [0, 90, 180], schedule_tolerance_days: 14 });
    const pts = d.cohort.follow_up.retention.points;
    assert.deepEqual(pts.map((p) => [p.day, p.percent_seen, p.percent_still_in_follow_up]), [[0, 100, 100], [90, 50, 50], [180, 50, 50]]);
    assert.equal(d.cohort.follow_up.days.median, 109); // median of 190 and 28
    assert.equal(d.cohort.visits.total, 6);
  });
  test("default participant lines are brief; include_visits gives the full detail", async () => {
    const ps = [muacChild("a", [11, 12.6, 12.7])];
    const brief = (await cohort(ps)).participants[0];
    assert.equal(brief.visits, 3);
    assert.equal(brief.conditions.low_muac, "recovered");
    assert.ok(brief.z_scores.muacz);
    const full = (await cohort(ps, { include_visits: true })).participants[0];
    assert.equal(full.visits.length, 3);
    assert.ok(full.trajectory.muac_cm);
  });
  test("include_table: one row per visit, null where a value was left out, empty columns dropped", async () => {
    const ps = [
      { id: "a", group: "A", sex: "boys", visits: [{ date: "2025-01-01", age_months: 12, weight_kg: 7.9, measures: { x: 1 } }, { date: "2025-02-01", age_months: 13, weight_kg: 4000 }] },
      muacChild("b", [12]),
    ];
    const t = (await cohort(ps, { include_table: true })).table;
    assert.equal(t.rows.length, 3);
    assert.deepEqual(t.columns.slice(0, 7), ["participant_id", "group", "sex", "visit", "date", "days_since_baseline", "age_months"]);
    assert.ok(!t.columns.includes("hc_cm"));
    assert.ok(t.columns.includes("measures.x"));
    assert.ok(t.columns.includes("cond_low_muac"));
    const col = (n) => t.columns.indexOf(n);
    assert.equal(t.rows[1][col("weight_kg")], null); // out of range
    assert.equal(t.rows[0][col("weight_kg")], 7.9);
    assert.equal(t.rows.every((r) => r.length === t.columns.length), true);
    assert.equal((await cohort(ps)).table, undefined);
  });
  test("reference rows are read once per table and sex for the whole cohort", async () => {
    const ps = Array.from({ length: 120 }, (_, i) => ({ id: `c${i}`, sex: i % 2 ? "girls" : "boys", visits: [0, 1, 2, 3].map((k) => ({ date: day(k * 90), age_months: 6 + k * 3 + (i % 5), weight_kg: 7 + k * 0.5, length_cm: 65 + k * 2 })) }));
    const { calls } = await cohort(ps);
    // wfa, lhfa, wflh (lying and standing), bmi5 (lying and standing) for two sexes at most
    assert.ok(calls.length <= 20, `${calls.length} queries for 480 visits`);
    for (const c of calls) assert.ok(list(c.filters.age_months ?? c.filters.length_height_cm).length <= 100);
  });
  test("limits", async () => {
    const tooMany = Array.from({ length: LONGITUDINAL_LIMITS.max_participants + 1 }, (_, i) => ({ id: `p${i}`, visits: [{ date: "2025-01-01" }] }));
    assert.match((await analyseCohortRequest({ participants: tooMany }, makeFetch().fetchRows)).error, /at most 300 participants/);
    const heavy = Array.from({ length: 60 }, (_, i) => ({ id: `p${i}`, visits: Array.from({ length: 60 }, (_, k) => ({ date: day(k) })) }));
    assert.match((await analyseCohortRequest({ participants: heavy }, makeFetch().fetchRows)).error, /at most 3000 visits/);
    assert.match((await analyseCohortRequest({ participants: [] }, makeFetch().fetchRows)).error, /at least one participant/);
    assert.match((await analyseCohortRequest({}, makeFetch().fetchRows)).error, /'participants' must be an array/);
    const groups = Array.from({ length: 11 }, (_, i) => ({ id: `g${i}`, group: `G${i}`, visits: [{ date: "2025-01-01" }] }));
    assert.match((await analyseCohortRequest({ participants: groups }, makeFetch().fetchRows)).error, /at most 10 groups/);
  });
  test("a full-size cohort (300 people, 10 visits each) is analysed in a few seconds", async () => {
    const ps = Array.from({ length: 300 }, (_, i) => ({ id: `c${i}`, group: i % 2 ? "A" : "B", sex: i % 2 ? "girls" : "boys", birth_date: "2024-01-15", visits: Array.from({ length: 10 }, (_, k) => ({ date: day(k * 30, "2025-01-01"), weight_kg: 8 + k * 0.2 + (i % 7) * 0.1, length_cm: 70 + k * 0.8, muac_cm: 13 + (i % 5) * 0.1, intake: { energy_kcal: 800 + k * 10 } })) }));
    const t0 = Date.now();
    const d = await cohort(ps, { include_table: true });
    assert.equal(d.table.rows.length, 3000);
    assert.ok(Date.now() - t0 < 8000, `${Date.now() - t0} ms`);
  });
});

describe("reference", () => {
  test("every section is available and unknown ones are refused", () => {
    const all = longitudinalReference();
    assert.equal(all.ok, true);
    assert.deepEqual(all.data.sections, REFERENCE_SECTION_IDS);
    for (const s of REFERENCE_SECTION_IDS) {
      const r = longitudinalReference(s);
      assert.equal(r.ok, true);
      assert.ok(r.data[s]);
    }
    assert.equal(longitudinalReference("nope").ok, false);
    assert.match(longitudinalReference("nope").error, /input, variables, conditions, patterns, thresholds, limits/);
  });
  test("conditions section lists every condition with its labels", () => {
    const c = longitudinalReference("conditions").data.conditions.conditions;
    assert.deepEqual(Object.keys(c), Object.keys(CONDITIONS));
    assert.deepEqual(c.stunting.labels, ["none", "moderate", "severe"]);
    assert.deepEqual(c.overweight_obesity.labels, ["none", "overweight", "obesity"]);
  });
  test("limits section matches the limits the engine enforces", () => {
    assert.deepEqual(longitudinalReference("limits").data.limits, LONGITUDINAL_LIMITS);
  });
});
