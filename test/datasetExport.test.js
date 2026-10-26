import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { exportDataset, verifyExport, exportReference, snake, identifierReason, ageBand, canonicalJson, sha256Hex, DERIVED_META, AGE_BAND_LEVELS, EXPORT_LIMITS } from "../src/datasetExport.js";
import { toCsv, csvField, safeText, asciiText, labelWithUnit, labelName } from "../src/datasetExportScripts.js";
import { whoAdultBmiClass, weightLossSignificance } from "../src/fhirNcp.js";
import { classifyMuacFixed } from "../src/muacFixed.js";

const NOW = "2026-10-26T08:00:00.000Z";
const run = (body) => exportDataset(body, { now: NOW, apiVersion: "1.65.0" });
const ok = async (body) => { const r = await run(body); assert.equal(r.ok, true, r.error); return r.data; };
const file = (d, role) => d.files.find((f) => f.role === role);
const csvRows = (d) => file(d, "data").content.trim().split("\n").map((l) => l.split(","));
const col = (d, name) => { const rows = csvRows(d); const i = rows[0].indexOf(name); assert.ok(i >= 0, `column ${name} in ${rows[0]}`); return rows.slice(1).map((r) => r[i]); };
const dict = (d) => JSON.parse(file(d, "dictionary_json").content).columns;

const people = [
  { "Participant ID": "MW-0001", "Full Name": "Chikondi Banda", phone: "0888123456", sex: "F", dob: "2023-03-14", visit_date: "2024-06-20", "Weight (kg)": 9.4, muac_cm: 13.1, hb: "10.5 g/dL", district: "Zomba", notes: "mother says child is often sick" },
  { "Participant ID": "MW-0001", "Full Name": "Chikondi Banda", phone: "0888123456", sex: "F", dob: "2023-03-14", visit_date: "2024-09-20", "Weight (kg)": 10.2, muac_cm: 13.6, hb: "11.8 g/dL", district: "Zomba", notes: "better" },
  { "Participant ID": "MW-0002", "Full Name": "Yamikani Phiri", phone: "0999222111", sex: "M", dob: "2022-11-02", visit_date: "2024-06-21", "Weight (kg)": "22 lb", muac_cm: 11.2, hb: "<7 g/dL", district: "Zomba", notes: "x" },
];
const base = { records: people, population: "paediatric", dataset: { id: "Zomba Survey", title: "Zomba survey" }, include_columns: ["district"], deidentify: { salt: "a-long-secret-salt-value" } };

// 60 records over a sex x age x district grid of 12 cells with exactly 5 records in each (i % 6 fixes sex and age together, blocks of 6 alternate district).
const grid = Array.from({ length: 60 }, (_, i) => ({ id: `P${i}`, sex: i % 2 ? "female" : "male", age_months: [12, 24, 36][i % 3], weight_kg: 8 + (i % 7), district: Math.floor(i / 6) % 2 ? "Zomba" : "Mzimba" }));

describe("names", () => {
  test("snake and Stata limits", () => {
    assert.equal(snake("Weight (kg)"), "weight_kg");
    assert.equal(snake("2nd visit"), "x_2nd_visit");
    assert.equal(snake("Température"), "temperature");
  });
  test("every exported name is valid Stata: <=32 chars, [a-z_][a-z0-9_]*, unique, not reserved", async () => {
    const d = await ok({ records: [{ id: 1, intake_percent_of_requirement: "<50", "if": 3, "in": "a" }, { id: 2, intake_percent_of_requirement: 60, "if": 4, "in": "b" }], include_columns: ["if", "in"] });
    const names = dict(d).map((c) => c.name);
    assert.equal(new Set(names).size, names.length);
    for (const n of names) { assert.match(n, /^[a-z_][a-z0-9_]*$/); assert.ok(n.length <= 32, n); assert.ok(!["if", "in"].includes(n), n); }
    assert.ok(names.some((n) => n.startsWith("intake_percent_of_requ") && n.endsWith("_cens")), names.join());
  });
});

describe("standardisation and quality", () => {
  test("units converted, censored value keeps its limit and gets a companion column", async () => {
    const d = await ok(base);
    assert.deepEqual(col(d, "weight"), ["9.4", "10.2", "9.979"]);
    assert.deepEqual(col(d, "hemoglobin"), ["10.5", "11.8", "7"]);
    assert.deepEqual(col(d, "hemoglobin_cens"), ["", "", "<"]);
  });
  test("out-of-range values are kept and flagged by code only", async () => {
    const d = await ok({ records: [{ id: 1, weight_kg: 9 }, { id: 2, weight_kg: 900 }] });
    assert.deepEqual(col(d, "weight"), ["9", "900"]);
    const q = col(d, "qc_flags");
    assert.equal(q[0], ""); assert.equal(q[1], "weight:out_of_range");
  });
  test("implausible='null' blanks it", async () => {
    const d = await ok({ records: [{ id: 1, weight_kg: 900 }], implausible: "null" });
    assert.deepEqual(col(d, "weight"), [""]);
  });
  test("include_qc false drops the column", async () => {
    const d = await ok({ records: [{ id: 1, weight_kg: 900 }], include_qc: false });
    assert.ok(!csvRows(d)[0].includes("qc_flags"));
  });
});

describe("identifiers and leaks", () => {
  test("no raw name, phone, id or note appears in ANY file", async () => {
    const d = await ok({ ...base, include_columns: ["district", "notes", "Full Name", "phone"] });
    const all = d.files.map((f) => f.content).join("\n") + JSON.stringify({ ...d, files: undefined });
    for (const secret of ["Chikondi", "Banda", "Yamikani", "Phiri", "0888123456", "0999222111", "MW-0001", "MW-0002", "mother says", "2023-03-14", "2024-06-20", "a-long-secret-salt-value"]) assert.ok(!all.includes(secret), `leaked: ${secret}`);
    assert.deepEqual(d.columns_dropped.map((c) => c.column).sort(), ["Full Name", "notes", "phone"]);
  });
  test("pseudonyms: same salt same output; other salt differs; repeated visits share one; random salt not reproducible", async () => {
    const a = col(await ok(base), "participant_id");
    assert.equal(a[0], a[1]); assert.notEqual(a[0], a[2]);
    assert.match(a[0], /^P[0-9a-f]{16}$/);
    assert.deepEqual(col(await ok(base), "participant_id"), a);
    assert.notEqual(col(await ok({ ...base, deidentify: { salt: "another-long-secret-salt!" } }), "participant_id")[0], a[0]);
    const noSalt = { ...base, deidentify: {} };
    assert.notEqual(col(await ok(noSalt), "participant_id")[0], col(await ok(noSalt), "participant_id")[0]);
  });
  test("ids: 'drop' removes participant_id; no id column warns", async () => {
    assert.ok(!csvRows(await ok({ ...base, deidentify: { ids: "drop" } }))[0].includes("participant_id"));
    const d = await ok({ records: [{ sex: "male", weight_kg: 9 }] });
    assert.ok(d.warnings.some((w) => /No identifier column/.test(w)));
  });
  test("id_column names a custom identifier; it is never copied through", async () => {
    const d = await ok({ records: [{ MRN: "A1", weight_kg: 9 }, { MRN: "A1", weight_kg: 10 }, { MRN: "B2", weight_kg: 8 }], deidentify: { id_column: "MRN", salt: "a-long-secret-salt-value" }, include_columns: ["MRN"] });
    const p = col(d, "participant_id");
    assert.equal(p[0], p[1]); assert.notEqual(p[0], p[2]);
    assert.ok(!file(d, "data").content.includes("A1"));
    assert.equal((await run({ records: [{ weight_kg: 1 }], deidentify: { id_column: "nope" } })).ok, false);
  });
  test("pooled studies: the same id in two studies is two participants", async () => {
    const d = await ok({ studies: [{ study_id: "A", records: [{ id: "1", weight_kg: 9 }] }, { study_id: "B", records: [{ id: "1", weight_kg: 8 }] }], deidentify: { salt: "a-long-secret-salt-value" } });
    const p = col(d, "participant_id");
    assert.notEqual(p[0], p[1]);
    assert.deepEqual(col(d, "study_id"), ["A", "B"]);
  });
  test("pseudonymise_columns hashes a cluster id consistently and wins over include_columns", async () => {
    const d = await ok({ records: [{ id: 1, household_id: "HH-1", weight_kg: 9 }, { id: 2, household_id: "HH-1", weight_kg: 8 }, { id: 3, household_id: "HH-2", weight_kg: 7 }], deidentify: { pseudonymise_columns: ["household_id"], salt: "a-long-secret-salt-value" }, include_columns: ["household_id"] });
    const h = col(d, "household_id");
    assert.match(h[0], /^H[0-9a-f]{16}$/); assert.equal(h[0], h[1]); assert.notEqual(h[0], h[2]);
    assert.ok(!file(d, "data").content.includes("HH-1"));
    assert.ok(!d.columns_dropped.some((c) => c.column === "household_id"));
  });
});

describe("columns copied through", () => {
  test("name rules", () => {
    for (const n of ["patient_name", "Phone", "email", "GPS lat", "village", "national_id", "date of birth", "Mother Name"]) assert.equal(identifierReason(n), "direct_identifier", n);
    for (const n of ["household_id", "site_id"]) assert.equal(identifierReason(n), "looks_like_identifier", n);
    for (const n of ["notes", "Comments", "remarks"]) assert.equal(identifierReason(n), "free_text_column", n);
    for (const n of ["district", "site", "arm", "district_code"]) assert.equal(identifierReason(n), null, n);
  });
  test("value rules: free text, email, phone, dates, unique per record, long numbers, objects", async () => {
    const recs = Array.from({ length: 6 }, (_, i) => ({ id: i, weight_kg: 9, a: "this is far more than four words long", b: `x${i}@mail.com`, c: `0888${100000 + i}`, d: `2024-0${i + 1}-10`, e: `U${i}`, f: 1234567890 + i, g: { x: 1 }, ok: i % 2 ? "arm1" : "arm2" }));
    const d = await ok({ records: recs, include_columns: ["a", "b", "c", "d", "e", "f", "g", "ok"] });
    const why = Object.fromEntries(d.columns_dropped.map((c) => [c.column, c.reason]));
    assert.deepEqual(why, { a: "free_text", b: "contains_identifier_pattern", c: "contains_identifier_pattern", d: "contains_dates", e: "unique_per_record", f: "long_number_looks_like_identifier", g: "not_a_single_value" });
    assert.deepEqual(col(d, "ok"), ["arm2", "arm1", "arm2", "arm1", "arm2", "arm1"]);
  });
  test("a column that is already a standard variable is not duplicated", async () => {
    const d = await ok({ records: [{ id: 1, sex: "male", weight_kg: 9 }], include_columns: ["sex"] });
    assert.equal(csvRows(d)[0].filter((c) => c === "sex").length, 1);
    assert.equal(d.columns_dropped.find((c) => c.column === "sex").reason, "exported_as_variable");
  });
  test("spreadsheet formula guard", async () => {
    const recs = [{ id: 1, weight_kg: 9, arm: "=SUM(A1)" }, { id: 2, weight_kg: 9, arm: "arm1" }, { id: 3, weight_kg: 9, arm: "arm1" }];
    const d = await ok({ records: recs, include_columns: ["arm"] });
    assert.equal(col(d, "arm")[0], "'=SUM(A1)");
    assert.match(JSON.parse(file(d, "provenance").content).output.csv_formula_guard, /1 text value/);
  });
});

describe("dates and age", () => {
  test("relative dates: day 0 is the participant's earliest; DOB never exported", async () => {
    const d = await ok(base);
    assert.deepEqual(col(d, "assessment_day"), ["0", "92", "0"]);
    assert.ok(!csvRows(d)[0].some((c) => /birth|dob/.test(c)));
  });
  test("year and drop modes", async () => {
    assert.deepEqual(col(await ok({ ...base, deidentify: { ...base.deidentify, dates: "year" } }), "assessment_year"), ["2024", "2024", "2024"]);
    assert.ok(!csvRows(await ok({ ...base, deidentify: { ...base.deidentify, dates: "drop" } }))[0].some((c) => c.startsWith("assessment")));
  });
  test("age from DOB is completed months, not rounded", async () => {
    assert.deepEqual(col(await ok(base), "age_months"), ["15", "18", "19"]);
    // 2023-03-14 -> 2024-06-13 is 14 completed months (one day short of 15)
    const d = await ok({ records: [{ id: 1, dob: "2023-03-14", visit_date: "2024-06-13" }] });
    assert.deepEqual(col(d, "age_months"), ["14"]);
  });
  test("supplied age: months unit converts without losing a month (25 months stays 25)", async () => {
    const d = await ok({ records: [{ id: 1, age_months: 25 }, { id: 2, age_months: 59 }] });
    assert.deepEqual(col(d, "age_months"), ["25", "59"]);
  });
  test("modes: years, band, exact, drop; adult population defaults to years", async () => {
    const recs = [{ id: 1, age_years: 34.6 }, { id: 2, age_years: 0.4 }];
    assert.deepEqual(col(await ok({ records: recs, deidentify: { age: "years" } }), "age_years"), ["34", "0"]);
    assert.deepEqual(col(await ok({ records: recs, deidentify: { age: "band" } }), "age_band"), ["30-39y", "<6m"]);
    assert.deepEqual(col(await ok({ records: recs, deidentify: { age: "exact" } }), "age_years"), ["34.6", "0.4"]);
    assert.ok(!csvRows(await ok({ records: recs, deidentify: { age: "drop" } }))[0].some((c) => c.startsWith("age")));
    assert.ok(csvRows(await ok({ records: recs, population: "adult" }))[0].includes("age_years"));
  });
  test("90 and over is top-coded in every mode", async () => {
    const recs = [{ id: 1, age_years: 93.2 }, { id: 2, age_years: 40 }];
    assert.deepEqual(col(await ok({ records: recs }), "age_months"), ["1080", "480"]);
    assert.deepEqual(col(await ok({ records: recs, deidentify: { age: "years" } }), "age_years"), ["90", "40"]);
    assert.deepEqual(col(await ok({ records: recs, deidentify: { age: "exact" } }), "age_years"), ["90", "40"]);
    assert.deepEqual(col(await ok({ records: recs, deidentify: { age: "band" } }), "age_band"), ["90+y", "40-49y"]);
    const prov = JSON.parse(file(await ok({ records: recs }), "provenance").content);
    assert.equal(prov.transformations.find((t) => t.step === "age").top_coded_records, 1);
  });
  test("age bands cover every month with a listed level", () => {
    for (let m = 0; m <= 1200; m++) assert.ok(AGE_BAND_LEVELS.includes(ageBand(m)), `${m}`);
  });
  test("target_units cannot override age", async () => {
    assert.equal((await run({ records: [{ id: 1, age_years: 3 }], target_units: { age: "mo" } })).ok, false);
  });
});

describe("k-anonymity", () => {
  test("report mode changes nothing and warns", async () => {
    const dd = await ok({ records: grid.map((r, i) => ({ ...r, age_months: 12 + i })), include_columns: ["district"], deidentify: { quasi_identifiers: ["district"] } });
    assert.equal(dd.disclosure_risk.status, "below_k_reported");
    assert.ok(dd.warnings.some((w) => /smaller than k=5/.test(w)));
    assert.equal(col(dd, "age_months").filter((v) => v === "").length, 0);
  });
  test("a coarse grid already meets k", async () => {
    const d = await ok({ records: grid, include_columns: ["district"], deidentify: { age: "months", quasi_identifiers: ["district"], k: 5 } });
    assert.equal(d.disclosure_risk.status, "meets_k");
    assert.equal(d.disclosure_risk.before.min_class_size, 5);
    // ...and k=6 on the same data is not met
    assert.equal((await ok({ records: grid, include_columns: ["district"], deidentify: { quasi_identifiers: ["district"], k: 6 } })).disclosure_risk.status, "below_k_reported");
  });
  test("suppress mode leaves no group below k (except fully blank rows)", async () => {
    const recs = grid.map((r, i) => ({ ...r, age_months: 12 + i }));
    const d = await ok({ records: recs, include_columns: ["district"], deidentify: { quasi_identifiers: ["district"], on_violation: "suppress", k: 5 } });
    assert.equal(d.disclosure_risk.status, "suppressed_to_meet_k");
    assert.equal(d.disclosure_risk.after.records_below_k, 0);
    const rows = csvRows(d), h = rows[0];
    const idx = ["sex", "age_months", "district"].map((n) => h.indexOf(n));
    const sizes = new Map();
    const keys = rows.slice(1).map((r) => idx.map((i) => r[i]).join("|"));
    for (const k of keys) sizes.set(k, (sizes.get(k) ?? 0) + 1);
    for (const [k, s] of sizes) assert.ok(s >= 5 || k === "||", `${k} has ${s}`);
    assert.ok(Object.values(d.disclosure_risk.suppressed_values).reduce((a, b) => a + b, 0) > 0);
    // non-quasi-identifier data is untouched
    assert.equal(col(d, "weight").filter((v) => v !== "").length, 60);
  });
  test("unknown quasi-identifier is an error that lists the columns", async () => {
    const r = await run({ records: grid, deidentify: { quasi_identifiers: ["nope"] } });
    assert.equal(r.ok, false); assert.match(r.error, /Exported columns/);
  });
  test("a tiny dataset warns that it cannot reach k", async () => {
    assert.ok((await ok(base)).warnings.some((w) => /fewer than k=5/.test(w)));
  });
});

describe("dictionary, files, provenance", () => {
  test("dictionary describes every column in the data file, in order", async () => {
    const d = await ok(base);
    assert.deepEqual(dict(d).map((c) => c.name), csvRows(d)[0]);
    const sex = dict(d).find((c) => c.name === "sex");
    assert.equal(sex.type, "category"); assert.deepEqual(sex.levels.map((l) => l.code), ["male", "female", "other", "unknown"]);
    const w = dict(d).find((c) => c.name === "weight");
    assert.deepEqual([w.type, w.unit, w.loinc, w.n_valid, w.n_missing], ["number", "kg", "29463-7", 3, 0]);
    assert.deepEqual(w.plausible_range, { min: 0.2, max: 500 });
  });
  test("SI units: the plausible range is not mislabelled", async () => {
    const d = await ok({ records: [{ id: 1, hb: "10 g/dL" }], unit_system: "si" });
    const c = dict(d).find((x) => x.name === "hemoglobin");
    assert.equal(c.unit, "g/L"); assert.equal(c.plausible_range, undefined); assert.match(c.notes, /defined in g\/dL/);
  });
  test("dictionary CSV: level format is unambiguous", async () => {
    const d = await ok(base);
    assert.match(file(d, "dictionary").content, /\[<\] below the stated limit/);
  });
  test("include selects files; data is always present", async () => {
    const d = await ok({ ...base, include: ["r"] });
    assert.deepEqual(d.files.map((f) => f.role).sort(), ["data", "r"]);
    assert.equal((await run({ ...base, include: ["zip"] })).ok, false);
  });
  test("provenance lists a correct hash for every other file, and has no values or salt", async () => {
    const d = await ok(base);
    const prov = JSON.parse(file(d, "provenance").content);
    assert.equal(prov.export.generated_at, NOW); assert.equal(prov.export.api_version, "1.65.0");
    for (const e of prov.files) { const f = d.files.find((x) => x.name === e.name); assert.equal(await sha256Hex(f.content), e.sha256); assert.equal(Buffer.byteLength(f.content), e.bytes); }
    assert.equal(prov.files.length, d.files.length - 1);
    assert.equal(prov.input.sha256_canonical_json, await sha256Hex(canonicalJson(people)));
    assert.match(prov.transformations.find((t) => t.step === "identifier").salt, /supplied by the caller/);
    assert.ok(!JSON.stringify(prov).includes("a-long-secret-salt-value"));
  });
  test("dataset metadata is carried and unknown fields are refused", async () => {
    const d = await ok({ ...base, dataset: { id: "x", title: "T", licence: "CC-BY-4.0", creators: ["A", "B"], ethics_approval: "REC-123" } });
    const prov = JSON.parse(file(d, "provenance").content);
    assert.equal(prov.dataset.licence, "CC-BY-4.0"); assert.equal(prov.dataset.ethics_approval, "REC-123");
    assert.deepEqual(JSON.parse(file(d, "datapackage").content).licenses, [{ name: "CC-BY-4.0" }]);
    assert.equal((await run({ ...base, dataset: { colour: "red" } })).ok, false);
  });
  test("data package schema mirrors the dictionary and does not turn plausibility into constraints", async () => {
    const d = await ok(base);
    const pkg = JSON.parse(file(d, "datapackage").content);
    const f = pkg.resources[0].schema.fields;
    assert.deepEqual(f.map((x) => x.name), csvRows(d)[0]);
    assert.equal(pkg.resources[0].hash, `sha256:${file(d, "data").sha256}`);
    assert.deepEqual(pkg.resources[0].schema.missingValues, [""]);
    assert.equal(f.find((x) => x.name === "weight").constraints, undefined);
    assert.deepEqual(f.find((x) => x.name === "sex").constraints.enum, ["male", "female", "other", "unknown"]);
  });
  test("booleans are stored 0/1", async () => {
    const d = await ok({ records: [{ id: 1, pregnant: "yes", sex: "female" }, { id: 2, pregnant: false, sex: "female" }] });
    assert.deepEqual(col(d, "pregnant"), ["1", "0"]);
    assert.equal(dict(d).find((c) => c.name === "pregnant").type, "boolean");
  });
  test("derived variables (BMI class, GLIM, mortality) are documented as derived", async () => {
    const d = await ok({ records: [{ id: 1, age_years: 40, weight_kg: 50, height_cm: 170, admission_date: "2024-01-01", death_date: "2024-01-10" }], population: "adult" });
    const bmi = dict(d).find((c) => c.name === "bmi"), cat = dict(d).find((c) => c.name === "bmi_category"), m = dict(d).find((c) => c.name === "mortality_28d");
    assert.equal(bmi.derived, true); assert.equal(cat.type, "category"); assert.equal(m.type, "boolean");
    assert.deepEqual(col(d, "mortality_28d"), ["1"]);
    assert.deepEqual(col(d, "bmi_category"), ["mild-thinness"]);
  });
  test("diagnosis text is never exported, only concept names", async () => {
    const d = await ok({ records: [{ id: 1, diagnosis: "Patient Chikondi has severe acute malnutrition" }] });
    const text = file(d, "data").content;
    assert.ok(csvRows(d)[0].includes("diagnosis_concepts"));
    assert.ok(!/Chikondi|Patient|has severe/.test(JSON.stringify(d)), "free text leaked");
    assert.ok(text.split("\n")[1].split(",").some((c) => /malnutrition/.test(c)), text);
  });
});

describe("generated scripts", () => {
  test("a title with line breaks and code cannot start a new line of code", async () => {
    const d = await ok({ ...base, dataset: { id: "x", title: "T\nsystem('rm -rf ~')\r\n!rm -rf ~\n`whoami` $HOME \"q\"" } });
    for (const role of ["r", "python", "stata"]) {
      const lines = file(d, role).content.split("\n");
      const hit = lines.filter((l) => /rm -rf|whoami|HOME/.test(l));
      assert.equal(hit.length, 1, role);
      assert.match(hit[0], role === "stata" ? /^\* / : /^# /);
      assert.ok(!/[`$"]/.test(hit[0].replace(/^(# |\* )/, "")), hit[0]);
    }
  });
  test("labels with quotes, backticks and dollars are neutralised", () => {
    assert.equal(safeText('a "b" `c` $d \\e\nf'), "a 'b' 'c' 'd 'e f");
    assert.equal(asciiText("Hb 10 µmol/L ≥ 5 °C"), "Hb 10 umol/L >= 5 deg C");
    assert.equal(safeText("x */ y /* z // w"), "x / y / z / w");
  });
  test("Stata: variable labels <= 80 chars with the unit kept; value-label names <= 32 and unique", async () => {
    const d = await ok({ records: [{ id: 1, intake_percent_of_requirement: "<50", visit_date: "2024-01-01", weight_kg: 9 }] });
    const stata = file(d, "stata").content;
    for (const m of stata.matchAll(/^label variable (\S+) "(.*)"$/gm)) { assert.ok(m[1].length <= 32); assert.ok(m[2].length <= 80, m[2]); assert.ok(/^[\x20-\x7e]*$/.test(m[2])); }
    assert.match(stata, /label variable assessment_day ".*\[days from baseline\]"/);
    assert.equal(labelWithUnit({ label: "x".repeat(200), unit: "kg" }).length, 80);
    assert.match(labelWithUnit({ label: "x".repeat(200), unit: "kg" }), /\[kg\]$/);
    const used = new Set();
    const a = labelName("a".repeat(32), used), b = labelName("a".repeat(32), used);
    assert.ok(a.length <= 32 && b.length <= 32 && a !== b);
  });
  test("Stata: stringcols/numericcols positions point at the right columns", async () => {
    const d = await ok(base);
    const header = csvRows(d)[0], dic = dict(d);
    const m = file(d, "stata").content.match(/stringcols\(([\d ]+)\) numericcols\(([\d ]+)\)/);
    const strPos = m[1].split(" ").map(Number), numPos = m[2].split(" ").map(Number);
    for (const p of strPos) assert.ok(["string", "category"].includes(dic.find((c) => c.name === header[p - 1]).type));
    for (const p of numPos) assert.ok(["number", "integer", "boolean"].includes(dic.find((c) => c.name === header[p - 1]).type));
    assert.equal(strPos.length + numPos.length, header.length);
  });
  test("every loader names the data file and every column", async () => {
    const d = await ok(base);
    for (const role of ["r", "python", "stata"]) { const t = file(d, role).content; assert.ok(t.includes("zomba_survey_data.csv")); for (const c of csvRows(d)[0]) assert.ok(t.includes(c), `${role} ${c}`); assert.ok(t.includes(file(d, "data").sha256)); }
  });
});

describe("verify", () => {
  const pack = async () => { const d = await ok(base); return d.files.map((f) => ({ name: f.name, content: f.content })); };
  test("untouched files verify", async () => {
    const r = await verifyExport({ files: await pack() });
    assert.equal(r.ok, true); assert.equal(r.data.verified, true); assert.equal(r.data.mismatched, 0);
  });
  test("one changed byte is caught; a missing file is reported; provenance can be passed separately", async () => {
    const files = await pack();
    files.find((f) => /_data\.csv$/.test(f.name)).content += " ";
    const r = (await verifyExport({ files })).data;
    assert.equal(r.verified, false); assert.equal(r.results.find((x) => /_data\.csv$/.test(x.name)).status, "mismatch");
    const prov = files.find((f) => /_provenance/.test(f.name)).content;
    const only = (await verifyExport({ provenance: prov, files: [files.find((f) => /_load\.py$/.test(f.name))] })).data;
    assert.equal(only.verified, false); assert.ok(only.missing > 0); assert.equal(only.matched, 1);
  });
  test("a CRLF rewrite counts as a change", async () => {
    const files = await pack();
    const f = files.find((x) => /_data\.csv$/.test(x.name)); f.content = f.content.replace(/\n/g, "\r\n");
    assert.equal((await verifyExport({ files })).data.verified, false);
  });
  test("bad input", async () => {
    assert.equal((await verifyExport({})).ok, false);
    assert.equal((await verifyExport({ files: [{ name: "a", content: "x" }] })).ok, false);
    assert.equal((await verifyExport({ files: [{ name: "a", content: "x" }], provenance: "{nope" })).ok, false);
    assert.equal((await verifyExport({ files: [{ name: "a", content: "x" }], provenance: { schema: "other" } })).ok, false);
  });
});

describe("validation", () => {
  test("body and option errors", async () => {
    for (const b of [null, [], {}, { records: [] }, { records: [{ id: 1 }], keep: ["a"] }, { records: [{ id: 1 }], deidentify: { k: 1 } }, { records: [{ id: 1 }], deidentify: { k: 51 } }, { records: [{ id: 1 }], deidentify: { salt: "short" } }, { records: [{ id: 1 }], deidentify: { dates: "shift" } }, { records: [{ id: 1 }], deidentify: { typo: 1 } }, { records: [{ id: 1 }], include_columns: "a" }, { records: [{ id: 1 }], include_qc: "yes" }, { records: [{ id: 1 }], deidentify: { pseudonymise_columns: ["missing"] } }]) assert.equal((await run(b)).ok, false, JSON.stringify(b));
  });
  test("keep gives a pointer to include_columns", async () => { assert.match((await run({ records: [{ id: 1 }], keep: ["a"] })).error, /include_columns/); });
  test("record limit comes from the research engine", async () => {
    assert.equal((await run({ records: Array.from({ length: EXPORT_LIMITS.max_records + 1 }, (_, i) => ({ id: i })) })).ok, false);
  });
  test("a column missing from the records is reported, not an error", async () => {
    const d = await ok({ records: [{ id: 1, weight_kg: 9 }], include_columns: ["ghost"] });
    assert.equal(d.columns_dropped[0].reason, "not_in_records");
  });
});

describe("helpers and drift", () => {
  test("csv escaping and format", () => {
    assert.equal(csvField('a,"b"'), '"a,""b"""'); assert.equal(csvField(null), ""); assert.equal(csvField(" x"), '" x"');
    assert.equal(toCsv(["a", "b"], [[1, "x\ny"]]), 'a,b\n1,"x\ny"\n');
  });
  test("canonicalJson ignores key order", () => { assert.equal(canonicalJson({ b: 1, a: [{ d: 1, c: 2 }] }), canonicalJson({ a: [{ c: 2, d: 1 }], b: 1 })); });
  test("derived level lists match the source functions", () => {
    const bmi = new Set(); for (let b = 5; b <= 60; b += 0.25) bmi.add(whoAdultBmiClass(b).code);
    assert.deepEqual([...bmi].sort(), [...DERIVED_META["bmi-category"].levels].sort());
    const wl = new Set(); for (const days of [7, 30, 91, 182, 50]) for (const pct of [0.5, 3, 6, 8, 12, 25]) { const s = weightLossSignificance(pct, days); if (s) wl.add(s.level); }
    for (const l of wl) assert.ok(DERIVED_META["weight-loss-significance"].levels.includes(l), l);
    const mu = new Set(); for (const mo of [8, 30, 70, 120, 400]) for (const cm of [9, 11.4, 12, 13, 20, 30]) for (const scheme of ["cmam", "who_hiv_2008"]) { try { mu.add(classifyMuacFixed(mo, cm, scheme).status); } catch { /* scheme not defined for that age */ } }
    for (const l of mu) assert.ok(DERIVED_META["muac-status"].levels.includes(l), l);
  });
  test("reference sections", () => {
    const all = exportReference().data;
    assert.deepEqual(all.sections, ["request", "deidentification", "files", "naming", "provenance", "limits"]);
    assert.equal(exportReference("limits").data.limits.k_default, 5);
    assert.equal(exportReference("nope").ok, false);
  });
});
