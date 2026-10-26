import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { analyseRequest, malnutritionReference, REFERENCE_SECTION_IDS, MAL_LIMITS, JME_THRESHOLDS, INDICATORS } from "../src/malnutrition.js";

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

// ─── Children built from target z-scores ────────────────────────────────────
// Height comes from the target HAZ, weight from the target WHZ at that height, so each child's classification is known in advance. Targets sit
// at least 0.5 z from every cut-off, which keeps the one-decimal rounding of the measurements from moving anyone across a line.

const r1 = (x) => Math.round(x * 10) / 10;
const COLUMNS = { sex: { variable: "sex" }, age_months: { variable: "age-years", unit: "mo" }, weight_kg: { variable: "weight", unit: "kg" }, length_cm: { variable: "length", unit: "cm" }, height_cm: { variable: "height", unit: "cm" }, muac_mm: { variable: "muac", unit: "mm" } };
function child(i, { age, haz = 0, whz = 0, muac, oedema, sex, district }) {
  const len = r1(M.lhfa(age) * (1 + 0.04 * haz));
  const w = Math.round(M.wflh(len) * (1 + 0.08 * whz) * 100) / 100;
  const rec = { id: `K${i}`, sex: sex ?? (i % 2 ? "F" : "M"), age_months: age, weight_kg: w, muac_mm: muac ?? 140 };
  if (age < 24) rec.length_cm = len; else rec.height_cm = len;
  if (oedema !== undefined) rec.oedema = oedema;
  if (district) rec.district = district;
  return rec;
}
const run = async (records, extra = {}, fx = makeFetch()) => {
  const r = await analyseRequest({ records, columns: COLUMNS, ...extra }, fx.fetchRows, { today: "2026-10-25" });
  assert.equal(r.ok, true, r.error);
  return r.data;
};
// 100 children aged 6 to 59 months: stunted 30 (10 severe), wasted 10 (4 severe), overweight 5
function population() {
  const kids = [];
  for (let i = 0; i < 100; i++) {
    const age = 7 + ((i * 11) % 34); // the synthetic table grows 1.6 cm a month: keep heights inside the WHO weight-for-height range
    const haz = i < 10 ? -3.6 : i < 30 ? -2.6 : -0.6;
    const whz = i >= 90 && i < 94 ? -3.6 : i >= 94 && i < 100 ? -2.6 : i >= 20 && i < 25 ? 2.6 : -0.4;
    kids.push({ age, haz, whz });
  }
  return kids;
}
const pop = (extra = {}) => population().map((c, i) => child(i, { ...c, ...extra }));

describe("population-level prevalence", () => {
  test("stunting, wasting, underweight and overweight with moderate and severe parts", async () => {
    const d = await run(pop());
    assert.equal(d.sample.children_analysed, 100);
    const st = d.indicators.stunting;
    assert.equal(st.n, 100); assert.equal(st.cases, 30); assert.equal(st.percent, 30);
    assert.equal(st.parts["severe (z < -3)"].cases, 10); assert.equal(st.parts["moderate (-3 <= z < -2)"].cases, 20);
    const w = d.indicators.wasting;
    assert.equal(w.cases, 10); assert.equal(w.parts["severe (z < -3)"].cases, 4);
    const ow = d.indicators.overweight_whz;
    assert.equal(ow.cases, 5); assert.equal(ow.parts["above +3"].cases, 0);
    assert.ok(d.indicators.underweight.n === 100);
    assert.equal(d.indicators.thinness, undefined); assert.equal(d.indicators.overweight_baz, undefined);
  });
  test("intervals are Wilson by default: 30 of 100 is 21.89 to 39.58", async () => {
    const st = (await run(pop())).indicators.stunting;
    assert.deepEqual(st.ci_percent, [21.89, 39.58]);
    const ex = (await run(pop(), { ci_method: "exact" })).indicators.stunting;
    assert.deepEqual(ex.ci_percent, [21.24, 39.98]);
  });
  test("a design effect widens the interval and a lower confidence level narrows it", async () => {
    const w = (await run(pop())).indicators.stunting.ci_percent;
    const d = (await run(pop(), { design_effect: 2 })).indicators.stunting.ci_percent;
    const c = (await run(pop(), { confidence_level: 0.9 })).indicators.stunting.ci_percent;
    assert.ok(d[1] - d[0] > w[1] - w[0]); assert.ok(c[1] - c[0] < w[1] - w[0]);
  });
  test("public health significance follows the UNICEF/WHO/World Bank thresholds", async () => {
    const d = await run(pop());
    assert.equal(d.indicators.stunting.public_health_significance.level, "very high"); // 30%
    assert.equal(d.indicators.wasting.public_health_significance.level, "high"); // 10%
    assert.equal(d.indicators.overweight_whz.public_health_significance.level, "medium"); // 5%
    assert.equal(d.indicators.underweight.public_health_significance, undefined);
    assert.deepEqual(JME_THRESHOLDS.stunting, [2.5, 10, 20, 30]); assert.deepEqual(JME_THRESHOLDS.wasting, [2.5, 5, 10, 15]);
  });
  test("a z-score exactly at the cut-off is not a case", async () => {
    const supplied = Array.from({ length: 10 }, (_, i) => ({ age_months: 20 + i, sex: i % 2 ? "F" : "M", haz: i < 3 ? -2 : -2.01 }));
    const d = await run(supplied, { columns: { sex: { variable: "sex" }, age_months: { variable: "age-years", unit: "mo" } }, z_columns: { haz: "haz" } });
    assert.equal(d.indicators.stunting.cases, 7);
  });
  test("mean z-scores with an interval", async () => {
    const d = await run(pop());
    assert.equal(d.z_scores.haz.n, 100);
    assert.ok(d.z_scores.haz.mean < 0 && d.z_scores.haz.ci[0] < d.z_scores.haz.mean && d.z_scores.haz.ci[1] > d.z_scores.haz.mean);
    assert.match(d.z_scores.haz.note, /SD of 1/);
  });
});

describe("acute malnutrition, MUAC and oedema", () => {
  const kids = () => {
    const ks = [];
    // 40 children: 4 wasted by WHZ only, 3 low MUAC only, 2 both, 1 severe by MUAC only, 30 neither
    for (let i = 0; i < 40; i++) {
      let whz = -0.4, muac = 140;
      if (i < 4) whz = -2.6;
      else if (i < 7) muac = 120;
      else if (i < 9) { whz = -2.6; muac = 120; }
      else if (i === 9) muac = 110;
      ks.push(child(i, { age: 12 + (i % 28), whz, muac }));
    }
    return ks;
  };
  test("GAM and SAM by WHZ, by MUAC and combined, and the overlap table", async () => {
    const a = (await run(kids())).acute_malnutrition;
    assert.equal(a.gam_whz.cases, 6); assert.equal(a.gam_whz.n, 40);
    assert.equal(a.gam_muac.cases, 6); // 3 + 2 + 1
    assert.equal(a.sam_muac.cases, 1);
    assert.equal(a.gam_combined.cases, 10); // 4 + 3 + 2 + 1
    assert.equal(a.sam_combined.cases, 1);
    assert.deepEqual([a.overlap.global.whz_only.n, a.overlap.global.muac_only.n, a.overlap.global.both.n, a.overlap.global.neither.n], [4, 4, 2, 30]);
    assert.equal(a.overlap.global.children_with_both_measures, 40);
  });
  test("oedema makes a child a case, even with no usable weight", async () => {
    const ks = kids().map((r) => ({ ...r, oedema: "no" }));
    ks[20] = { ...ks[20], oedema: "yes" };
    ks.push({ id: "kwash", sex: "F", age_months: 30, height_cm: 85, oedema: true });
    const d = await run(ks, { oedema: "oedema" });
    const a = d.acute_malnutrition;
    assert.equal(a.sam_whz.cases, 2); assert.equal(a.sam_whz.n, 41);
    assert.equal(a.gam_whz.cases, 8);
    assert.ok(!d.warnings.some((w) => /No oedema column/.test(w)));
  });
  test("without an oedema column the response warns that acute malnutrition may be under-estimated", async () => {
    assert.ok((await run(kids())).warnings.some((w) => /No oedema column/.test(w)));
  });
  test("an unrecognised oedema value is treated as missing and reported", async () => {
    const ks = kids().map((r, i) => ({ ...r, oedema: i === 0 ? "maybe" : "no" }));
    assert.ok((await run(ks, { oedema: "oedema" })).warnings.some((w) => /1 oedema value/.test(w)));
  });
  test("MUAC is only used from 6 months", async () => {
    const ks = [child(0, { age: 4, whz: -0.4, muac: 100 }), ...kids()];
    const a = (await run(ks, {})).acute_malnutrition;
    assert.equal(a.gam_muac.n, 40); assert.equal(a.gam_whz.n, 41);
  });
});

describe("concurrent failures and CIAF", () => {
  test("every child falls in one of the seven groups, and the counts match the construction", async () => {
    const ks = [];
    const spec = [[-0.5, -0.5, 7, "A"], [-0.5, -2.6, 3, "B"], [-2.6, -2.6, 2, "D"], [-2.6, -0.5, 4, "F"]]; // [haz, whz, count]
    let i = 0;
    for (const [haz, whz, n] of spec) for (let j = 0; j < n; j++) ks.push(child(i++, { age: 14 + i, haz, whz }));
    const d = await run(ks);
    const f = d.anthropometric_failure;
    assert.equal(f.children_with_all_three_z_scores, 16);
    const sum = Object.values(f.groups).reduce((a, g) => a + g.cases, 0);
    assert.equal(sum, 16);
    assert.equal(f.concurrent_wasting_and_stunting.cases, f.groups.D.cases);
    assert.equal(f.ciaf.cases, 16 - f.groups.A.cases);
    assert.equal(f.among_wasted_children_also_stunted.n, f.groups.B.cases + f.groups.C.cases + f.groups.D.cases);
    assert.equal(f.groups.A.cases + f.groups.Y.cases >= 7, true);
  });
});

describe("strata and group differences", () => {
  test("age groups, sex and a named column, with a test for difference", async () => {
    const ks = [];
    for (let i = 0; i < 120; i++) {
      const district = i % 2 ? "Zomba" : "Machinga";
      const stunted = district === "Zomba" ? i % 6 !== 5 : i % 6 === 0; // Zomba 40 of 60, Machinga 20 of 60
      ks.push(child(i, { age: 7 + ((i * 11) % 34), haz: stunted ? -2.6 : -0.6, whz: -0.4, district }));
    }
    const d = await run(ks, { strata: ["district"] });
    const names = d.by_stratum.map((s) => s.name);
    assert.deepEqual(names, ["age group", "sex", "district"]);
    const dist = d.by_stratum.find((s) => s.name === "district");
    const z = dist.levels.find((l) => l.level === "Zomba").indicators.stunting;
    const m = dist.levels.find((l) => l.level === "Machinga").indicators.stunting;
    assert.equal(z.cases, 40); assert.equal(m.cases, 20);
    assert.ok(dist.difference_between_groups.stunting.p < 0.001);
    const sex = d.by_stratum.find((s) => s.name === "sex");
    assert.equal(sex.levels.reduce((a, l) => a + l.n, 0), 120);
    const age = d.by_stratum.find((s) => s.name === "age group");
    assert.equal(age.levels.reduce((a, l) => a + l.n, 0), 120);
    assert.ok(age.levels.every((l) => /months/.test(l.level)));
  });
  test("a stratum with too many levels is refused", async () => {
    const ks = Array.from({ length: 30 }, (_, i) => child(i, { age: 20, district: `d${i}` }));
    const r = await analyseRequest({ records: ks, columns: COLUMNS, strata: ["district"] }, makeFetch().fetchRows);
    assert.equal(r.ok, false); assert.match(r.error, /30 levels/);
  });
});

describe("supplied z-scores (secondary analysis of survey files)", () => {
  const dhs = (n = 60) => Array.from({ length: n }, (_, i) => ({ b4: i % 2 ? 2 : 1, hw1: 6 + (i % 50), hc70: i < 20 ? -250 : i < 25 ? 9998 : i < 27 ? -650 : -50 }));
  const cols = { b4: { variable: "sex", value_map: { 1: "male", 2: "female" } }, hw1: { variable: "age-years", unit: "mo" } };
  test("scale, missing codes and the WHO limits are applied before classification", async () => {
    const d = await run(dhs(), { columns: cols, z_columns: { haz: "hc70" }, z_scale: 100, missing_codes: [9996, 9997, 9998, 9999] });
    assert.equal(d.sample.z_source, "auto"); assert.equal(d.sample.z_scale, 100);
    assert.equal(d.indicators.stunting.n, 53); // 60 - 5 missing - 2 implausible (-6.5)
    assert.equal(d.indicators.stunting.cases, 20);
    assert.equal(d.sample.excluded.implausible_z_scores_removed.haz, 2);
  });
  test("with measurements too, supplied and recomputed z-scores are compared", async () => {
    const recs = pop().map((r, i) => ({ ...r, hz: Math.round(population()[i].haz * 100) })); // hundredths, as in survey files
    const d = await run(recs, { z_columns: { haz: "hz" }, z_scale: 100, options: { z_source: "supplied" } });
    assert.ok(d.sample.supplied_vs_recomputed.compared > 90);
    assert.ok(d.sample.supplied_vs_recomputed.percent_mismatching < 20);
    const bad = await run(recs, { z_columns: { haz: "hz" }, z_scale: 1000 }); // the wrong scale: every value ten times too small
    assert.ok(bad.sample.supplied_vs_recomputed.percent_mismatching > 50);
    assert.match(bad.sample.supplied_vs_recomputed.note, /z_scale/);
  });
  test("z_source supplied needs z_columns", async () => {
    const r = await analyseRequest({ records: pop(), columns: COLUMNS, options: { z_source: "supplied" } }, makeFetch().fetchRows);
    assert.equal(r.ok, false); assert.match(r.error, /needs z_columns/);
  });
});

describe("scope, caseload, table and data quality", () => {
  test("children outside the age range and without age are counted, not analysed", async () => {
    const ks = [...pop(), child(200, { age: 3 }), { sex: "M", weight_kg: 10 }];
    ks.push(child(201, { age: 100 }));
    const d = await run(ks, { options: { age_range: [6, 59] } });
    assert.equal(d.sample.excluded.outside_age_range, 2); assert.equal(d.sample.excluded.no_age, 1);
    assert.equal(d.sample.children_analysed, 100);
  });
  test("a wider age range adds the 5 to 19 year indicators and stops the under-5 labels", async () => {
    const ks = [...pop(), ...Array.from({ length: 20 }, (_, i) => child(300 + i, { age: 72 + i * 6, haz: -0.5, whz: 0 }))];
    const d = await run(ks, { options: { age_range: [0, 120] } });
    assert.deepEqual([d.indicators.thinness.n, d.indicators.thinness.cases, d.indicators.thinness.ages_months], [9, 0, [60, 120]]);
    assert.equal(d.indicators.overweight_baz.n, 9);
    assert.equal(d.indicators.stunting.n, 109); assert.equal(d.indicators.underweight.n, 109);
    assert.equal(d.indicators.stunting.public_health_significance, undefined);
    assert.equal(d.indicators.wasting.n, 100); // wasting stops at 59 months
  });
  test("expected cases in a population", async () => {
    const d = await run(pop(), { population: { children: 10000 } });
    const s = d.expected_cases.indicators.find((x) => x.id === "stunting");
    assert.equal(s.expected, 3000); assert.ok(s.ci[0] < 3000 && s.ci[1] > 3000);
    assert.match(d.expected_cases.note, /not new cases/);
  });
  test("a flat table of classified children on request", async () => {
    const d = await run(pop(), { options: { include_table: true } });
    assert.equal(d.table.rows.length, 100);
    const ix = Object.fromEntries(d.table.columns.map((c, i) => [c, i]));
    assert.equal(d.table.rows[0][ix.stunting], 2); assert.equal(d.table.rows[15][ix.stunting], 1); assert.equal(d.table.rows[50][ix.stunting], 0);
    assert.equal(d.table.rows[91][ix.wasting], 2);
    assert.equal(d.table.rows.filter((r) => r[ix.ciaf_group] === null).length, 0);
    assert.equal((await run(pop())).table, undefined);
  });
  test("implausible values are removed and counted, and the data quality block says what was found", async () => {
    const ks = pop();
    ks[0] = { ...ks[0], length_cm: 110, height_cm: undefined };
    ks.push({ id: "grams", sex: "M", age_months: 20, length_cm: 80, weight_kg: 11000, muac_mm: 140 });
    const d = await run(ks);
    assert.ok(d.sample.excluded.implausible_z_scores_removed.haz >= 1);
    assert.equal(d.data_quality.suspected_unit_errors[0].would_be_plausible_in[0], "g");
    assert.match(d.data_quality.note, /data-quality\/audit/);
  });
  test("a failing reference read does not fail the request when z-scores are supplied", async () => {
    const recs = Array.from({ length: 12 }, (_, i) => ({ sex: "M", age_months: 20 + i, haz: i < 3 ? -2.5 : -0.5 }));
    const d = await run(recs, { columns: { sex: { variable: "sex" }, age_months: { variable: "age-years", unit: "mo" } }, z_columns: { haz: "haz" } }, makeFetch({ fail: true }));
    assert.equal(d.indicators.stunting.cases, 3);
  });
});

describe("validation and reference", () => {
  const bad = async (body) => { const r = await analyseRequest(body, makeFetch().fetchRows); assert.equal(r.ok, false); return r.error; };
  test("rejects bad requests with a specific message", async () => {
    assert.match(await bad(null), /JSON object/);
    assert.match(await bad({ records: [] }), /non-empty array/);
    assert.match(await bad({ records: Array.from({ length: MAL_LIMITS.max_records + 1 }, () => ({})) }), /at most 2000/);
    assert.match(await bad({ records: [{}], z_columns: { xyz: "a" } }), /z_columns.xyz/);
    assert.match(await bad({ records: [{}], z_columns: { haz: "" } }), /must be a column name/);
    assert.match(await bad({ records: [{}], z_scale: 0 }), /z_scale/);
    assert.match(await bad({ records: [{}], oedema: 3 }), /oedema must be/);
    assert.match(await bad({ records: [{}], strata: [] }), /1 to 3/);
    assert.match(await bad({ records: [{}], population: { children: -5 } }), /population/);
    assert.match(await bad({ records: [{}], options: { age_range: [10, 5] } }), /age_range/);
    assert.match(await bad({ records: [{}], options: { flag_rule: "x" } }), /flag_rule/);
    assert.match(await bad({ records: [{}], confidence_level: 3 }), /confidence_level/);
    assert.match(await bad({ records: [{ a: 1 }] }), /no child could be analysed/);
  });
  test("reference lists its sections and the definitions", () => {
    const all = malnutritionReference().data;
    assert.deepEqual(all.sections, REFERENCE_SECTION_IDS);
    assert.deepEqual(REFERENCE_SECTION_IDS, ["indicators", "acute_malnutrition", "thresholds", "anthropometric_failure", "input", "limits"]);
    assert.equal(Object.keys(all.indicators.indicators).length, INDICATORS.length);
    assert.deepEqual(malnutritionReference("thresholds").data.thresholds.muac_cm, { severe_below: 11.5, moderate_below: 12.5, ages_months: [6, 59] });
    assert.match(malnutritionReference("x").error, /'section' must be one of/);
  });
});
