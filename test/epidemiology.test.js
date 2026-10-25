import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { normQuantile, normCdf, chi2Sf, wilson, clopperPearson, poissonExact, fisherExact, gammaP, gammaQ } from "../src/epidemiologyStats.js";
import { analyseRequest, countsRequest, epidemiologyReference, REFERENCE_SECTION_IDS, EPI_LIMITS } from "../src/epidemiology.js";

const near = (a, b, tol = 1e-3) => assert.ok(Math.abs(a - b) <= tol, `${a} is not within ${tol} of ${b}`);

describe("statistics against published reference values", () => {
  test("normal quantile and cdf", () => {
    near(normQuantile(0.975), 1.959964, 1e-5);
    near(normQuantile(0.95), 1.644854, 1e-5);
    near(normCdf(1.96), 0.97500, 1e-4);
    assert.ok(Number.isNaN(normQuantile(0)));
  });
  test("incomplete gamma complements", () => {
    near(gammaP(2.5, 1.7) + gammaQ(2.5, 1.7), 1, 1e-12);
    near(gammaP(1, 1), 1 - Math.exp(-1), 1e-12);
  });
  test("chi-square upper tail", () => {
    near(chi2Sf(3.841459, 1), 0.05, 1e-5);
    near(chi2Sf(5.991465, 2), 0.05, 1e-5);
    assert.equal(chi2Sf(0, 1), 1);
  });
  test("Wilson and Clopper-Pearson for 10 of 50", () => {
    const w = wilson(10, 50, normQuantile(0.975));
    near(w[0], 0.1124, 1e-4); near(w[1], 0.3304, 1e-4);
    const c = clopperPearson(10, 50, 0.05);
    near(c[0], 0.1003, 1e-4); near(c[1], 0.3372, 1e-4);
  });
  test("Clopper-Pearson edges: 0 and all events", () => {
    const z = clopperPearson(0, 20, 0.05);
    assert.equal(z[0], 0); near(z[1], 0.1684, 1e-4);
    const all = clopperPearson(20, 20, 0.05);
    assert.equal(all[1], 1); near(all[0], 0.8316, 1e-4);
  });
  test("exact Poisson interval (Garwood)", () => {
    const p = poissonExact(10, 0.05);
    near(p[0], 4.795, 1e-3); near(p[1], 18.390, 1e-3);
    const one = poissonExact(1, 0.05);
    near(one[0], 0.0253, 1e-4); near(one[1], 5.5716, 1e-4);
    const zero = poissonExact(0, 0.05);
    assert.equal(zero[0], 0); near(zero[1], 3.6889, 1e-4);
  });
  test("Fisher exact: the tea-tasting table", () => {
    near(fisherExact(3, 1, 1, 3), 0.4857, 1e-4);
    assert.equal(fisherExact(0, 0, 5, 5), 1);
  });
});

describe("counts: single table", () => {
  const t = (design, table, extra = {}) => countsRequest({ design, table, ...extra });
  test("cohort 20/80 vs 10/90", () => {
    const m = t("cohort", { a: 20, b: 80, c: 10, d: 90 }).data.table;
    assert.equal(m.measures.risk_ratio.estimate, 2);
    near(m.measures.risk_ratio.ci[0], 0.9866, 1e-3); near(m.measures.risk_ratio.ci[1], 4.0545, 1e-3);
    assert.equal(m.measures.odds_ratio.estimate, 2.25);
    near(m.measures.odds_ratio.ci[0], 0.9943, 1e-3); near(m.measures.odds_ratio.ci[1], 5.0915, 1e-3);
    assert.equal(m.measures.risk_difference.estimate, 10);
    near(m.measures.risk_difference.ci[0], 0.2, 0.01);
    assert.equal(m.measures.attributable_fraction_exposed.estimate, 50);
    assert.equal(m.exposed.percent, 20);
    near(m.tests.fisher_exact_p, 0.0734, 1e-3);
  });
  test("names follow the design", () => {
    const x = t("cross_sectional", { a: 20, b: 80, c: 10, d: 90 }).data.table.measures;
    assert.ok(x.prevalence_ratio && x.prevalence_difference && x.prevalence_odds_ratio);
    assert.ok(x.population_attributable_fraction.estimate > 0);
    assert.equal(x.risk_ratio, undefined);
  });
  test("case_control gives the odds ratio only", () => {
    const m = t("case_control", { a: 20, b: 80, c: 10, d: 90 }).data.table;
    assert.deepEqual(Object.keys(m.measures), ["odds_ratio"]);
    assert.equal(m.exposed.percent, undefined);
  });
  test("a zero cell adds 0.5 to the ratios and says so; the difference is not corrected", () => {
    const m = t("cohort", { a: 0, b: 50, c: 5, d: 45 }).data.table;
    assert.ok(m.flags.some((f) => /continuity_correction/.test(f)));
    near(m.measures.risk_ratio.estimate, 0.1 * 0 + (0.5 / 50.5) / (5.5 / 51), 1e-3);
    assert.equal(m.measures.risk_difference.estimate, -10);
  });
  test("an empty group or no events is not estimable, with the reason", () => {
    assert.match(t("cohort", { a: 0, b: 0, c: 5, d: 45 }).data.table.not_estimable, /exposure group has no records/);
    assert.match(t("cohort", { a: 0, b: 10, c: 0, d: 45 }).data.table.not_estimable, /no outcome events/);
    assert.match(t("cohort", { a: 10, b: 0, c: 5, d: 0 }).data.table.not_estimable, /every record has the outcome/);
  });
  test("design effect widens intervals and drops Fisher", () => {
    const base = t("cohort", { a: 20, b: 80, c: 10, d: 90 }).data.table;
    const adj = t("cohort", { a: 20, b: 80, c: 10, d: 90 }, { design_effect: 2 }).data.table;
    assert.ok(adj.measures.odds_ratio.ci[1] - adj.measures.odds_ratio.ci[0] > base.measures.odds_ratio.ci[1] - base.measures.odds_ratio.ci[0]);
    assert.equal(adj.tests.fisher_exact_p, null);
    assert.ok(adj.tests.chi_square_p > base.tests.chi_square_p);
  });
  test("the confidence level changes the interval", () => {
    const a = t("cohort", { a: 20, b: 80, c: 10, d: 90 }, { confidence_level: 0.99 }).data.table.measures.odds_ratio.ci;
    assert.ok(a[0] < 0.9943 && a[1] > 5.0915);
  });
});

describe("counts: proportions, rates, strata", () => {
  test("proportions with Wilson and exact intervals", () => {
    const w = countsRequest({ design: "cross_sectional", proportions: [{ label: "stunting", events: 10, n: 50 }] }).data.proportions[0];
    assert.equal(w.percent, 20); assert.deepEqual(w.ci_percent, [11.24, 33.04]);
    const e = countsRequest({ design: "cross_sectional", ci_method: "exact", proportions: [{ events: 10, n: 50 }] }).data.proportions[0];
    assert.deepEqual(e.ci_percent, [10.03, 33.72]);
    const z = countsRequest({ design: "cross_sectional", proportions: [{ events: 0, n: 20 }] }).data.proportions[0];
    assert.equal(z.ci_percent[0], 0); assert.match(z.note, /fewer than 5/);
  });
  test("proportions are refused in a case_control design", () => {
    assert.match(countsRequest({ design: "case_control", proportions: [{ events: 1, n: 2 }] }).error, /not estimable in a case_control/);
  });
  test("incidence rates and the rate ratio", () => {
    const r = countsRequest({ design: "cohort", rates: { events_exposed: 30, person_time_exposed: 1000, events_unexposed: 10, person_time_unexposed: 1200 } }).data.rates;
    assert.equal(r.exposed.rate, 30); near(r.exposed.ci[0], 20.24, 0.01); near(r.exposed.ci[1], 42.83, 0.01);
    assert.equal(r.measures.rate_ratio.estimate, 3.6);
    near(r.measures.rate_ratio.ci[0], 1.76, 0.01); near(r.measures.rate_ratio.ci[1], 7.364, 0.01);
    assert.ok(countsRequest({ design: "cross_sectional", rates: { events_exposed: 1, person_time_exposed: 1, events_unexposed: 1, person_time_unexposed: 1 } }).error);
  });
  test("Mantel-Haenszel reproduces R's mantelhaen.test on the Berkeley admissions data", () => {
    const D = [[512, 313, 89, 19], [353, 207, 17, 8], [120, 205, 202, 391], [138, 279, 131, 244], [53, 138, 94, 299], [22, 351, 24, 317]];
    const r = countsRequest({ design: "case_control", strata: D.map(([a, b, c, d], i) => ({ label: `dept ${i}`, a, b, c, d })) }).data.stratified;
    const or = r.mantel_haenszel.measures.odds_ratio;
    near(or.estimate, 0.9047, 1e-4); near(or.ci[0], 0.7719, 1e-4); near(or.ci[1], 1.0603, 1e-4);
    near(r.mantel_haenszel.cochran_mantel_haenszel.chi_square, 1.525, 1e-3);
    near(r.crude_vs_adjusted.crude, 1.8411, 1e-3);
    assert.equal(r.crude_vs_adjusted.possible_confounding, true);
    assert.ok(r.heterogeneity.p < 0.01);
  });
  test("duplicating a stratum leaves the estimate and narrows the log interval by the square root of 2", () => {
    const one = { a: 20, b: 80, c: 10, d: 90 };
    const r = countsRequest({ design: "cohort", strata: [one, one] }).data.stratified;
    const crude = countsRequest({ design: "cohort", table: one }).data.table.measures.odds_ratio.ci;
    const mh = r.mantel_haenszel.measures.odds_ratio;
    assert.equal(mh.estimate, 2.25);
    near(Math.log(crude[1] / crude[0]) / Math.log(mh.ci[1] / mh.ci[0]), Math.SQRT2, 5e-3);
    assert.equal(r.crude_vs_adjusted.possible_confounding, false);
    assert.equal(r.heterogeneity.chi_square, 0);
  });
  test("a stratified request needs 2 or more strata, and whole-number counts", () => {
    assert.match(countsRequest({ design: "cohort", strata: [{ a: 1, b: 1, c: 1, d: 1 }] }).error, /2 to/);
    assert.match(countsRequest({ design: "cohort", table: { a: 1.5, b: 1, c: 1, d: 1 } }).error, /whole numbers/);
    assert.match(countsRequest({ design: "cohort" }).error, /at least one of/);
    assert.match(countsRequest({ design: "nope", table: {} }).error, /design/);
  });
});

// A cohort of 400 children: 200 food insecure (80 stunted), 200 food secure (40 stunted). Sex splits each group in half.
const child = (i, fi, stunted, sex, age) => ({ id: i, food_insecure: fi ? "yes" : "no", haz: stunted ? -2.5 : -0.5, sex, age_months: age, weight_kg: 8 + (i % 5) });
function dataset() {
  const rows = [];
  let id = 0;
  const add = (fi, sex, nStunted, n, age) => { for (let i = 0; i < n; i++) rows.push(child(id++, fi, i < nStunted, sex, (i % 2 ? age : 30 - age + 6) + (i % 12))); };
  add(true, "F", 40, 100, 6); add(true, "M", 40, 100, 30);
  add(false, "F", 20, 100, 6); add(false, "M", 20, 100, 30);
  return rows;
}
const base = (extra = {}) => ({ design: "cross_sectional", records: dataset(), outcome: { variable: "haz", below: -2 }, exposure: { variable: "food_insecure", positive: "yes" }, ...extra });

describe("analyse: record-level data", () => {
  test("prevalence, ratio and counts agree with the same table sent as counts", () => {
    const r = analyseRequest(base()).data;
    assert.equal(r.overall.n, 400); assert.equal(r.overall.events, 120); assert.equal(r.overall.percent, 30);
    const c = r.comparisons[0];
    assert.deepEqual(c.table, { a: 80, b: 120, c: 40, d: 160 });
    const k = countsRequest({ design: "cross_sectional", table: { a: 80, b: 120, c: 40, d: 160 } }).data.table;
    assert.deepEqual(c.measures, k.measures);
    assert.equal(c.measures.prevalence_ratio.estimate, 2);
    assert.equal(c.exposed.percent, 40); assert.equal(c.unexposed.percent, 20);
    assert.match(r.definitions.outcome, /haz < -2/);
  });
  test("strata: stratum prevalence, per-stratum ratios and a Mantel-Haenszel estimate", () => {
    const r = analyseRequest(base({ strata: ["sex", { variable: "age_months", name: "age", cutpoints: [24] }] })).data;
    assert.deepEqual(r.by_stratum.sex.levels.map((l) => [l.level, l.n, l.percent]), [["F", 200, 30], ["M", 200, 30]]);
    assert.deepEqual(r.by_stratum.age.levels.map((l) => l.level), ["<24", "24+"]);
    const s = r.comparisons[0].stratified.sex;
    assert.equal(s.levels.length, 2);
    assert.equal(s.mantel_haenszel.measures.prevalence_ratio.estimate, 2);
    assert.equal(s.crude_vs_adjusted.possible_confounding, false);
    assert.ok(s.mantel_haenszel.cochran_mantel_haenszel.p < 0.001);
  });
  test("adjust_for crosses the named strata", () => {
    const r = analyseRequest(base({ strata: ["sex", { variable: "age_months", name: "age", cutpoints: [24] }], adjust_for: ["sex", "age"] })).data;
    assert.equal(r.comparisons[0].adjusted.cells, 4);
    assert.equal(r.comparisons[0].adjusted.mantel_haenszel.measures.prevalence_ratio.estimate, 2);
    assert.match(analyseRequest(base({ adjust_for: ["sex"] })).error, /not one of the strata/);
  });
  test("extra indicators and means by stratum", () => {
    const r = analyseRequest(base({ strata: ["sex"], indicators: [{ name: "severe stunting", variable: "haz", below: -3 }, { name: "underweight", variable: "weight_kg", below: 9 }], means: ["haz"] })).data;
    assert.equal(r.indicators[0].overall.events, 0);
    assert.equal(r.indicators[1].name, "underweight");
    assert.equal(r.indicators[1].by_stratum.sex.length, 2);
    assert.equal(r.means[0].overall.n, 400); assert.equal(r.means[0].overall.mean, -1.1);
    assert.equal(r.means[0].by_stratum.sex[0].level, "F");
    assert.ok(r.means[0].overall.ci[0] < -1.1 && r.means[0].overall.ci[1] > -1.1);
  });
  test("an exposure with levels is compared with its reference level", () => {
    const recs = [];
    for (const [lvl, n, k] of [["Q1", 100, 50], ["Q2", 100, 30], ["Q3", 100, 20]]) for (let i = 0; i < n; i++) recs.push({ q: lvl, st: i < k ? "yes" : "no" });
    const r = analyseRequest({ design: "cross_sectional", records: recs, outcome: { variable: "st" }, exposure: { variable: "q", reference: "Q3" } }).data;
    assert.deepEqual(r.comparisons.map((c) => c.level), ["Q1", "Q2"]);
    assert.equal(r.comparisons[0].measures.prevalence_ratio.estimate, 2.5);
    assert.equal(r.comparisons[1].measures.prevalence_ratio.estimate, 1.5);
    assert.match(analyseRequest({ design: "cross_sectional", records: recs, outcome: { variable: "st" }, exposure: { variable: "q", reference: "Q9" } }).error, /does not occur in the data/);
  });
  test("exact intervals and a design effect change the prevalence interval", () => {
    const w = analyseRequest(base()).data.overall;
    const e = analyseRequest(base({ ci_method: "exact" })).data.overall;
    const d = analyseRequest(base({ design_effect: 2.5 })).data.overall;
    assert.equal(w.ci_method, "wilson"); assert.equal(e.ci_method, "exact");
    assert.notDeepEqual(w.ci_percent, e.ci_percent);
    assert.ok(d.ci_percent[1] - d.ci_percent[0] > w.ci_percent[1] - w.ci_percent[0]);
    assert.equal(d.percent, w.percent);
  });
  test("a cross-sectional request warns about clustering and temporality", () => {
    const w = analyseRequest(base()).data.warnings.join(" ");
    assert.match(w, /simple random sampling/); assert.match(w, /cannot show that the exposure came before/);
  });
});

describe("analyse: data handling is explicit", () => {
  test("unrecognised and missing values are excluded, counted and shown, never guessed", () => {
    const recs = [{ s: "yes" }, { s: "no" }, { s: "maybe" }, { s: "" }, { s: "NA" }, { s: -99 }, { s: "1" }, null, 5];
    const r = analyseRequest({ design: "cross_sectional", records: recs, outcome: { variable: "s" }, missing_codes: [-99] }).data;
    assert.equal(r.overall.n, 3); assert.equal(r.overall.events, 2);
    assert.equal(r.records.excluded_reasons.outcome_unrecognised, 1);
    assert.equal(r.records.excluded_reasons.outcome_missing, 3);
    assert.equal(r.records.excluded_reasons.record_not_an_object, 2);
    assert.equal(r.records.example_unrecognised_values.outcome_unrecognised, "maybe");
  });
  test("with positive and no negative, the values coded negative are listed", () => {
    const recs = [{ g: "SAM" }, { g: "mam" }, { g: "normal" }, { g: "normal" }, { g: "overwt" }];
    const r = analyseRequest({ design: "cross_sectional", records: recs, outcome: { variable: "g", positive: ["sam", "MAM"] } }).data;
    assert.equal(r.overall.events, 2);
    assert.deepEqual(r.definitions.outcome_negative_values_seen, { normal: 2, overwt: 1 });
    const strict = analyseRequest({ design: "cross_sectional", records: recs, outcome: { variable: "g", positive: ["sam", "mam"], negative: ["normal"] } }).data;
    assert.equal(strict.records.excluded_reasons.outcome_unrecognised, 1);
  });
  test("numeric rules: below, between, and non-numeric text is flagged", () => {
    const recs = [{ x: 10.9 }, { x: "11" }, { x: 12 }, { x: "abc" }];
    const lt = analyseRequest({ design: "cross_sectional", records: recs, outcome: { variable: "x", below: 11 } }).data;
    assert.equal(lt.overall.events, 1); assert.equal(lt.records.excluded_reasons.outcome_unrecognised, 1);
    const b = analyseRequest({ design: "cross_sectional", records: recs, outcome: { variable: "x", between: [11, 12] } }).data;
    assert.equal(b.overall.events, 1);
  });
  test("strata bands, missing stratum values and the level limit", () => {
    const recs = [{ o: 1, a: 3 }, { o: 0, a: 10 }, { o: 1, a: 30 }, { o: 0 }, { o: 0, a: "x" }];
    const r = analyseRequest({ design: "cross_sectional", records: recs, outcome: { variable: "o" }, strata: [{ variable: "a", cutpoints: [6, 24] }] }).data;
    assert.deepEqual(r.by_stratum.a.levels.map((l) => l.level), ["<6", "6 to <24", "24+"]);
    assert.equal(r.by_stratum.a.records_without_a_value, 2);
    const many = Array.from({ length: 25 }, (_, i) => ({ o: i % 2, g: `g${i}` }));
    assert.match(analyseRequest({ design: "cross_sectional", records: many, outcome: { variable: "o" }, strata: ["g"] }).error, /has 25 levels/);
  });
});

describe("analyse: what each design may report", () => {
  const cc = () => {
    const recs = [];
    for (let i = 0; i < 100; i++) recs.push({ case: "case", ex: i < 40 ? "yes" : "no", sex: i % 2 ? "F" : "M" });
    for (let i = 0; i < 100; i++) recs.push({ case: "control", ex: i < 20 ? "yes" : "no", sex: i % 2 ? "F" : "M" });
    return recs;
  };
  test("case_control: the odds ratio only; no prevalence or risk anywhere", () => {
    const r = analyseRequest({ design: "case_control", records: cc(), outcome: { variable: "case", positive: "case" }, exposure: { variable: "ex", positive: "yes" }, strata: ["sex"] }).data;
    assert.deepEqual(Object.keys(r.comparisons[0].measures), ["odds_ratio"]);
    near(r.comparisons[0].measures.odds_ratio.estimate, (40 / 60) / (20 / 80), 1e-3);
    assert.equal(r.overall.percent, undefined); assert.match(r.overall.note, /no prevalence or risk/);
    assert.equal(r.comparisons[0].exposure_prevalence.cases.percent, 40);
    assert.deepEqual(r.by_stratum.sex.levels[0], { level: "F", cases: 50, controls: 50 });
    assert.deepEqual(Object.keys(r.comparisons[0].stratified.sex.mantel_haenszel.measures), ["odds_ratio"]);
  });
  test("case_control needs an exposure and refuses indicators and person-time", () => {
    assert.match(analyseRequest({ design: "case_control", records: cc(), outcome: { variable: "case", positive: "case" } }).error, /needs an 'exposure'/);
    assert.match(analyseRequest({ design: "case_control", records: cc(), outcome: { variable: "case", positive: "case" }, exposure: { variable: "ex" }, indicators: [{ variable: "ex" }] }).error, /not estimable in a case_control/);
    assert.match(analyseRequest({ design: "case_control", records: cc(), outcome: { variable: "case", positive: "case" }, exposure: { variable: "ex" }, person_time: "t" }).error, /only used in a cohort/);
  });
  test("cross_sectional refuses incidence inputs", () => {
    assert.match(analyseRequest(base({ person_time: "t" })).error, /only used in a cohort/);
    assert.match(analyseRequest(base({ baseline_outcome: "b" })).error, /only used in a cohort/);
  });
  test("cohort: risk, baseline-prevalent cases are removed, and person-time gives rates", () => {
    const recs = [];
    for (let i = 0; i < 100; i++) recs.push({ ex: 1, ev: i < 30 ? 1 : 0, base: i >= 95 ? 1 : 0, py: 2 });
    for (let i = 0; i < 100; i++) recs.push({ ex: 0, ev: i < 10 ? 1 : 0, base: 0, py: 3 });
    const r = analyseRequest({ design: "cohort", records: recs, outcome: { variable: "ev" }, exposure: { variable: "ex" }, baseline_outcome: "base", person_time: "py" }).data;
    assert.equal(r.records.excluded_reasons.outcome_present_at_baseline, 5);
    assert.equal(r.records.usable, 195);
    assert.match(r.overall.measure, /cumulative incidence/);
    const c = r.comparisons[0];
    assert.deepEqual(c.table, { a: 30, b: 65, c: 10, d: 90 }); near(c.measures.risk_ratio.estimate, (30 / 95) / 0.1, 1e-3);
    assert.equal(c.rates.exposed.person_time, 190); assert.equal(c.rates.unexposed.person_time, 300);
    near(c.rates.measures.rate_ratio.estimate, (30 / 190) / (10 / 300), 1e-2);
    assert.equal(c.rates.exposed.per, 1000);
    assert.ok(r.overall.incidence_rate.ci[0] < r.overall.incidence_rate.rate);
  });
  test("cohort: stratified rate ratios pool by Mantel-Haenszel", () => {
    const recs = [];
    for (const sex of ["F", "M"]) { for (let i = 0; i < 100; i++) recs.push({ ex: 1, sex, ev: i < 20 ? 1 : 0, py: 1 }); for (let i = 0; i < 100; i++) recs.push({ ex: 0, sex, ev: i < 10 ? 1 : 0, py: 1 }); }
    const r = analyseRequest({ design: "cohort", records: recs, outcome: { variable: "ev" }, exposure: { variable: "ex" }, strata: ["sex"], person_time: "py" }).data;
    const s = r.comparisons[0].stratified.sex;
    assert.equal(s.mantel_haenszel.rate_ratio.rate_ratio.estimate, 2);
    assert.equal(s.levels[0].rates.measures.rate_ratio.estimate, 2);
  });
});

describe("analyse: validation", () => {
  const ok = { design: "cross_sectional", records: [{ o: 1 }, { o: 0 }], outcome: { variable: "o" } };
  test("rejects bad requests with a specific message", () => {
    assert.match(analyseRequest(null).error, /JSON object/);
    assert.match(analyseRequest({ ...ok, design: "ecological" }).error, /'design' must be one of/);
    assert.match(analyseRequest({ ...ok, records: [] }).error, /non-empty array/);
    assert.match(analyseRequest({ ...ok, outcome: undefined }).error, /'outcome' is required/);
    assert.match(analyseRequest({ ...ok, outcome: { variable: "o", below: 1, above: 0 } }).error, /only one of/);
    assert.match(analyseRequest({ ...ok, outcome: { variable: "o", between: [5, 1] } }).error, /between/);
    assert.match(analyseRequest({ ...ok, confidence_level: 2 }).error, /confidence_level/);
    assert.match(analyseRequest({ ...ok, ci_method: "bayes" }).error, /ci_method/);
    assert.match(analyseRequest({ ...ok, design_effect: 0.5 }).error, /design_effect/);
    assert.match(analyseRequest({ ...ok, strata: ["a", "b", "c", "d"] }).error, /1 to 3/);
    assert.match(analyseRequest({ ...ok, strata: [{ variable: "a", cutpoints: [5, 3] }] }).error, /increasing/);
    assert.match(analyseRequest({ ...ok, outcome: { variable: "o", positive: "x", negative: "x" } }).error, /both positive and negative/);
    assert.match(analyseRequest({ ...ok, records: Array.from({ length: EPI_LIMITS.max_records + 1 }, () => ({})) }).error, /at most 5000/);
    assert.match(analyseRequest({ ...ok, records: [{ o: "zzz" }] }).error, /no record has a usable outcome.*"zzz" was not recognised/);
    assert.match(analyseRequest({ ...ok, records: [null] }).error, /no usable records/);
  });
});

describe("reference", () => {
  test("lists every section and rejects an unknown one", () => {
    const all = epidemiologyReference().data;
    assert.deepEqual(all.sections, REFERENCE_SECTION_IDS);
    assert.deepEqual(REFERENCE_SECTION_IDS, ["designs", "measures", "methods", "input", "limits"]);
    assert.ok(all.designs.case_control);
    assert.equal(epidemiologyReference("limits").data.limits.max_records, 5000);
    assert.match(epidemiologyReference("x").error, /'section' must be one of/);
  });
});
