import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { auditRequest, dataQualityReference, REFERENCE_SECTION_IDS, DQ_LIMITS } from "../src/dataQuality.js";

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

// ─── A deterministic survey of 120 children aged 6 to 59 months ─────────────

const r1 = (x) => Math.round(x * 10) / 10;
const COLUMNS = {
  sex: { variable: "sex" },
  age_months: { variable: "age-years", unit: "mo" },
  weight_kg: { variable: "weight", unit: "kg" },
  length_cm: { variable: "length", unit: "cm" },
  height_cm: { variable: "height", unit: "cm" },
  muac_mm: { variable: "muac", unit: "mm" },
  dob: { variable: "date-of-birth" },
  visit_date: { variable: "assessment-date" },
};
function survey(n = 120) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const age = 6 + ((i * 7) % 54);
    const zW = (((i * 37) % 11) - 5) / 10;
    const team = ["T1", "T2", "T3"][i % 3];
    const weight = r1(M.wfa(age) * (1 + 0.12 * zW));
    const len = r1(M.lhfa(age) * (1 + 0.04 * zW));
    const muacCm = M.muac(age) * (1 + 0.07 * zW);
    const mm = team === "T3" ? Math.round((muacCm * 10) / 5) * 5 : Math.round(muacCm * 10) + ((i * 3) % 4) - 1;
    const rec = { id: `C${i}`, team, sex: i % 2 ? "F" : "M", age_months: age, weight_kg: weight, muac_mm: mm, waz_col: Math.round(wazOf(weight, age) * 1000) / 1000 };
    if (age < 24) rec.length_cm = len; else rec.height_cm = len;
    out.push(rec);
  }
  return out;
}
const audit = async (records, extra = {}, fx = makeFetch()) => {
  const r = await auditRequest({ records, columns: COLUMNS, date_format: "ymd", ...extra }, fx.fetchRows, { today: "2026-10-25" });
  assert.equal(r.ok, true, r.error);
  return r.data;
};
const codes = (d) => d.issues.map((i) => i.code);

describe("a clean survey", () => {
  test("has no errors or warnings, and every record gets z-scores", async () => {
    const d = await audit(survey());
    assert.equal(d.summary.records, 120);
    assert.equal(d.summary.records_ok, 120);
    assert.equal(d.summary.percent_ok, 100);
    assert.deepEqual(d.issues, []);
    assert.equal(d.summary.z_scores_computed_for, 120);
    assert.equal(d.survey_indicators.flagged.flagged, 0);
    assert.equal(d.completeness.weight.percent_present, 100);
    assert.equal(d.completeness.head_circumference.mapped, false);
    assert.equal(d.records.length, 0);
  });
  test("z-scores come from the same classifiers: SD of waz is what the synthetic table implies", async () => {
    const d = await audit(survey());
    const waz = d.survey_indicators.z_scores.waz;
    assert.equal(waz.n, 120);
    assert.ok(waz.sd > 0.2 && waz.sd < 0.6, `sd ${waz.sd}`);
    assert.ok(Math.abs(waz.mean) < 0.1);
  });
  test("sex ratio, age ratio and the read-out of the analysis scope", async () => {
    const d = await audit(survey());
    const s = d.survey_indicators;
    assert.equal(s.sex_ratio.boys, 60); assert.equal(s.sex_ratio.p, 1);
    assert.equal(s.age_ratio.expected_proportion, 0.667);
    assert.ok(s.age_ratio.p > 0.05);
    assert.deepEqual(d.summary.age_range_months, [6, 59]);
    assert.equal(d.summary.children_in_age_range, 120);
  });
});

describe("planted problems are found and named", () => {
  const planted = () => {
    const recs = survey();
    const add = (r) => recs.push({ team: "T1", sex: "M", ...r });
    add({ id: "grams", age_months: 12, length_cm: 70, weight_kg: 9100, muac_mm: 140 }); // 120
    add({ id: "swap", age_months: 20, length_cm: 65, weight_kg: 70, muac_mm: 140 }); // 121
    add({ id: "dobafter", age_months: 15, dob: "2025-06-01", visit_date: "2025-01-01", length_cm: 72, weight_kg: 9.5, muac_mm: 140 }); // 122
    add({ id: "tall", age_months: 12, length_cm: 120, weight_kg: 9.5, muac_mm: 140 }); // 123
    recs.push({ ...recs[0] }); // 124 duplicate of record 0
    add({ id: "future", age_months: 14, length_cm: 72, weight_kg: 9.5, muac_mm: 140, visit_date: "2027-01-01", dob: "2026-01-01" }); // 125
    add({ id: "ageclash", age_months: 40, dob: "2024-01-15", visit_date: "2025-01-15", length_cm: 75, weight_kg: 9.5, muac_mm: 150 }); // 126
    return recs;
  };
  test("a value ten times too large reads as a unit error and is left out", async () => {
    const d = await audit(planted());
    const e = d.issues.find((i) => i.code === "out_of_range" && i.variable === "weight");
    assert.equal(e.count, 1); assert.deepEqual(e.example_records, [120]); assert.equal(e.severity, "error");
    assert.deepEqual(d.suspected_unit_errors.map((x) => [x.variable, x.would_be_plausible_in, x.count]), [["weight", ["g"], 1]]);
    const rec = d.records.find((r) => r.index === 120);
    assert.equal(rec.status, "excluded_values");
    assert.ok(rec.issues[0].possible_units.includes("g"));
  });
  test("weight above height is flagged as swapped columns and both are dropped", async () => {
    const d = await audit(planted(), { options: { include_table: true } });
    const e = d.issues.find((i) => i.code === "weight_exceeds_height");
    assert.deepEqual(e.example_records, [121]);
    const row = d.table.rows[121];
    const ix = Object.fromEntries(d.table.columns.map((c, i) => [c, i]));
    assert.equal(row[ix.weight_kg], null); assert.equal(row[ix.height_cm], null);
    assert.equal(row[ix.qc_status], "excluded_values");
    assert.match(row[ix.qc_codes], /weight_exceeds_height/);
  });
  test("a visit before birth and a future date are errors; the dates beat the age column", async () => {
    const d = await audit(planted());
    assert.deepEqual(d.issues.find((i) => i.code === "visit_before_birth").example_records, [122]);
    assert.deepEqual(d.issues.find((i) => i.code === "future_date").example_records, [125]);
    const clash = d.records.find((r) => r.index === 126);
    assert.equal(clash.issues[0].code, "age_mismatch");
    assert.match(clash.issues[0].message, /40 months but the dates give 12/);
    assert.equal(clash.status, "warning");
  });
  test("an implausible z-score is flagged against the WHO limits and left out of the summaries", async () => {
    const d = await audit(planted());
    const e = d.issues.find((i) => i.code === "implausible_z" && i.variable === "haz");
    assert.deepEqual(e.example_records, [123]);
    assert.equal(d.records.find((r) => r.index === 123).issues[0].rule, "who");
    assert.equal(d.survey_indicators.flagged.by_indicator.haz, 1);
    assert.ok(d.survey_indicators.z_scores.haz.max === undefined);
    assert.ok(d.survey_indicators.z_scores.haz.sd < 1);
  });
  test("an exact duplicate is flagged against the first record", async () => {
    const d = await audit(planted());
    const e = d.issues.find((i) => i.code === "duplicate_record");
    assert.deepEqual(e.example_records, [124]);
    assert.equal(d.records.find((r) => r.index === 124).issues[0].duplicate_of, 0);
  });
  test("severity ordering: errors first, then warnings", async () => {
    const d = await audit(planted());
    const sev = d.issues.map((i) => i.severity);
    assert.deepEqual(sev, [...sev].sort((a, b) => ({ error: 3, warning: 2, info: 1 }[b] - { error: 3, warning: 2, info: 1 }[a])));
    assert.equal(d.summary.records_ok + d.summary.records_with_warnings + d.summary.records_with_excluded_values, d.summary.records);
  });
});

describe("analysis table", () => {
  test("is only returned on request, one row per record, with flagged values null", async () => {
    const recs = survey(30);
    recs.push({ id: "tall", team: "T1", sex: "M", age_months: 12, length_cm: 120, weight_kg: 9.5, muac_mm: 140 });
    assert.equal((await audit(recs)).table, undefined);
    const d = await audit(recs, { options: { include_table: true } });
    assert.equal(d.table.rows.length, 31);
    const ix = Object.fromEntries(d.table.columns.map((c, i) => [c, i]));
    const tall = d.table.rows[30];
    assert.equal(tall[ix.haz], null); assert.equal(tall[ix.qc_status], "excluded_values");
    assert.equal(tall[ix.height_cm], 120); // the value stays; only the z-score is withheld
    assert.equal(tall[ix.sex], "male");
    assert.ok(d.table.rows[0][ix.waz] !== null);
    assert.equal(d.table.rows[0][ix.qc_status], "ok");
  });
});

describe("supplied z-scores", () => {
  test("a supplied z-score that disagrees with the recomputed WHO value is flagged", async () => {
    const recs = survey(40);
    recs[5].waz_col += 0.5;
    const d = await audit(recs, { supplied_z: { waz: "waz_col" } });
    const e = d.issues.find((i) => i.code === "z_mismatch");
    assert.equal(e.count, 1); assert.deepEqual(e.example_records, [5]);
    assert.equal(d.records[0].issues[0].supplied - d.records[0].issues[0].recomputed, 0.5);
  });
  test("columns used for grouping and supplied z-scores are not reported as unrecognised", async () => {
    const d = await audit(survey(40), { supplied_z: { waz: "waz_col" }, group_by: "team" });
    assert.equal((d.warnings ?? []).filter((w) => /not recognised/.test(w)).length, 0);
    const e = await audit(survey(40));
    assert.ok(e.warnings.some((w) => /not recognised/.test(w) && /team/.test(w) && /waz_col/.test(w)));
  });
  test("a looser z_tolerance accepts it", async () => {
    const recs = survey(40);
    recs[5].waz_col += 0.5;
    const d = await audit(recs, { supplied_z: { waz: "waz_col" }, options: { z_tolerance: 0.6 } });
    assert.equal(d.issues.find((i) => i.code === "z_mismatch"), undefined);
  });
});

describe("digit preference and groups", () => {
  test("rounded MUAC in one team shows as heaping, and that team is listed for review", async () => {
    const d = await audit(survey(), { group_by: "team", options: { sd_range: [0.3, 2] } });
    const m = d.survey_indicators.digit_preference.muac;
    assert.equal(m.assessed, true); assert.equal(m.n, 120); assert.equal(m.resolution, "whole units");
    const t3 = d.by_group.find((g) => g.group === "T3");
    const t1 = d.by_group.find((g) => g.group === "T1");
    assert.ok(t3.heaping_index.muac > 40, `T3 ${t3.heaping_index.muac}`);
    assert.ok(t1.heaping_index.muac < t3.heaping_index.muac / 2, `T1 ${t1.heaping_index.muac}`);
    assert.ok(t3.review.some((x) => /muac digit heaping/.test(x)));
    assert.equal(t1.review, undefined);
    assert.deepEqual(d.by_group.map((g) => g.group), ["T1", "T2", "T3"]);
  });
  test("digit counting follows the resolution as written: one decimal means the tenths digit", async () => {
    const recs = Array.from({ length: 40 }, (_, i) => ({ sex: "M", age_months: 30, weight_kg: 10 + (i % 10) / 10, height_cm: 90 + (i % 10) / 10 }));
    const d = await audit(recs);
    const w = d.survey_indicators.digit_preference.weight;
    assert.equal(w.resolution, "0.1 units");
    assert.equal(w.heaping_index, 0); assert.equal(w.p, 1);
    const heaped = recs.map((r) => ({ ...r, weight_kg: 10.5 }));
    const h = (await audit(heaped)).survey_indicators.digit_preference.weight;
    assert.equal(h.top_digit, 5); assert.equal(h.top_digit_percent, 100); assert.match(h.reading, /marked/);
  });
  test("too few values: not assessed, with the reason", async () => {
    const d = await audit(survey(10));
    assert.equal(d.survey_indicators.digit_preference.muac.assessed, false);
    assert.match(d.survey_indicators.digit_preference.muac.reason, /at least 30/);
    assert.equal(d.survey_indicators.sex_ratio.assessed, false);
  });
  test("age heaping counts whole-year ages from a months column", async () => {
    const recs = Array.from({ length: 60 }, (_, i) => ({ sex: i % 2 ? "F" : "M", age_months: i < 30 ? 24 : 6 + ((i * 7) % 54), weight_kg: 10, height_cm: 85 }));
    const d = await audit(recs);
    assert.ok(d.survey_indicators.age_heaping.ratio >= 2);
    assert.equal(d.survey_indicators.age_heaping.flagged, true);
  });
  test("too many groups is refused", async () => {
    const recs = Array.from({ length: 60 }, (_, i) => ({ sex: "M", age_months: 30, weight_kg: 12, height_cm: 90, team: `t${i}` }));
    const r = await auditRequest({ records: recs, columns: COLUMNS, group_by: "team" }, makeFetch().fetchRows);
    assert.equal(r.ok, false); assert.match(r.error, /60 groups \(at most 50\)/);
  });
});

describe("flag rules and reference failures", () => {
  test("survey_mean flags values far from the survey's own mean even when inside the WHO limits", async () => {
    const recs = survey(60);
    recs.push({ id: "w", team: "T1", sex: "M", age_months: 30, height_cm: r1(M.lhfa(30) * (1 + 0.04 * 4.5)), weight_kg: r1(M.wfa(30)), muac_mm: 150 }); // haz +4.5: inside the WHO limit of +6
    const who = await audit(recs);
    assert.equal(who.survey_indicators.flagged.flagged, 0);
    const sm = await audit(recs, { options: { flag_rule: "survey_mean", flag_range: 3 } });
    assert.ok(sm.issues.find((i) => i.code === "implausible_z" && i.variable === "haz"));
    assert.equal(sm.records.find((r) => r.index === 60).issues[0].rule, "survey_mean");
  });
  test("a failing WHO read is reported, and the unit and range checks still run", async () => {
    const recs = survey(40);
    recs.push({ id: "g", sex: "M", age_months: 12, length_cm: 70, weight_kg: 9100 });
    const d = await audit(recs, {}, makeFetch({ fail: true }));
    assert.ok(d.warnings.some((w) => /lookup\(s\) failed|could not be read/.test(w)));
    assert.ok(d.issues.find((i) => i.code === "out_of_range"));
    assert.equal(d.survey_indicators.flagged.flagged, 0);
  });
  test("adults and records without sex or age get unit and range checks only", async () => {
    const recs = [{ sex: "F", age_months: 480, weight_kg: 60, height_cm: 160 }, { age_months: 20, weight_kg: 10, length_cm: 80 }];
    const d = await audit(recs);
    assert.equal(d.summary.z_scores_computed_for, 0);
    assert.ok(d.warnings.some((w) => /no usable sex/.test(w)));
  });
});

describe("validation and reference", () => {
  const bad = async (body) => { const r = await auditRequest(body, makeFetch().fetchRows); assert.equal(r.ok, false); return r.error; };
  test("rejects bad requests with a specific message", async () => {
    assert.match(await bad(null), /JSON object/);
    assert.match(await bad({ records: [] }), /non-empty array/);
    assert.match(await bad({ records: Array.from({ length: DQ_LIMITS.max_records + 1 }, () => ({})) }), /at most 2000/);
    assert.match(await bad({ records: [{}], group_by: 5 }), /group_by/);
    assert.match(await bad({ records: [{}], supplied_z: { xyz: "a" } }), /supplied_z.xyz/);
    assert.match(await bad({ records: [{}], supplied_z: { haz: "" } }), /must be a column name/);
    assert.match(await bad({ records: [{}], options: { flag_rule: "x" } }), /flag_rule/);
    assert.match(await bad({ records: [{}], options: { min_n: 3 } }), /min_n/);
    assert.match(await bad({ records: [{}], options: { age_range: [10, 5] } }), /age_range/);
    assert.match(await bad({ records: [{}], options: { sd_range: [1.2, 0.8] } }), /sd_range/);
    assert.match(await bad({ records: [{}], options: { include_table: "yes" } }), /include_table/);
    assert.match(await bad({ records: [{ a: 1 }], columns: { a: { variable: "no-such-variable" } } }), /./);
  });
  test("reference lists its sections and limits", () => {
    const all = dataQualityReference().data;
    assert.deepEqual(all.sections, REFERENCE_SECTION_IDS);
    assert.deepEqual(REFERENCE_SECTION_IDS, ["checks", "survey_indicators", "input", "limits"]);
    assert.equal(dataQualityReference("limits").data.limits.max_records, 2000);
    assert.match(dataQualityReference("x").error, /'section' must be one of/);
  });
});
