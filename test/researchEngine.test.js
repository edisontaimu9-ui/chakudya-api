import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { harmonise, convertValues, researchVariables, researchReference, needsNcpTerms, RESEARCH_LIMITS } from "../src/researchEngine.js";

const near = (a, b, tol = 0.01) => assert.ok(Math.abs(a - b) <= tol, `${a} is not within ${tol} of ${b}`);
const run = (records, extra = {}) => { const r = harmonise({ records, ...extra }); assert.equal(r.ok, true, r.error); return r.data; };
const one = (rec, extra) => run([rec], extra).records[0];
const val = (rec, name, extra) => one(rec, extra).standardised[name]?.value;
const flagCodes = (rec) => (rec.flags ?? []).map((f) => f.code);

describe("unit conversion", () => {
  test("known clinical conversions", () => {
    assert.equal(val({ weight: "150 lb" }, "weight"), 68.039);
    assert.equal(val({ height: { value: 70, unit: "in" } }, "height"), 177.8);
    assert.equal(val({ albumin: "32 g/L" }, "albumin"), 3.2);
    assert.equal(val({ glucose: "5.5 mmol/L" }, "glucose"), 99.088);
    assert.equal(val({ creatinine: "88.4 umol/L" }, "creatinine"), 1);
    assert.equal(val({ temperature: "98.6 F" }, "temperature"), 37);
    near(val({ hba1c: "48 mmol/mol" }, "hba1c"), 6.5, 0.05);
    near(val({ "vitamin-d-25oh": "25 nmol/L" }, "vitamin-d-25oh"), 10, 0.02);
    near(val({ "serum-calcium": "2.5 mmol/L" }, "serum-calcium"), 10.02, 0.01);
    near(val({ "serum-phosphate": "1 mmol/L" }, "serum-phosphate"), 3.097, 0.001);
    near(val({ hemoglobin: "8 mmol/L" }, "hemoglobin"), 12.89, 0.01);
    assert.equal(val({ energy: "4184 kJ" }, "energy-intake-kcal"), 1000);
    assert.equal(val({ energy: "8.368 MJ/d" }, "energy-intake-kcal"), 2000);
    assert.equal(val({ "length-of-stay": "2 weeks" }, "length-of-stay"), 14);
    assert.equal(val({ age: "18 months" }, "age-years"), 1.5);
  });
  test("original value and unit are kept when converted", () => {
    const c = one({ weight: "150 lb" }).standardised.weight;
    assert.deepEqual(c.original, { value: 150, unit: "lb" });
    assert.equal(c.unit, "kg");
    assert.equal(one({ weight: 70 }).standardised.weight.original, undefined);
  });
  test("SI unit system and target_units", () => {
    const r = one({ albumin: "3.2 g/dL", glucose: "99 mg/dL", energy: "2000 kcal", hba1c: "6.5 %" }, { unit_system: "si" }).standardised;
    assert.equal(r.albumin.value, 32);
    assert.equal(r.albumin.unit, "g/L");
    near(r.glucose.value, 5.5, 0.01);
    near(r["energy-intake-kcal"].value, 8368, 1);
    near(r.hba1c.value, 47.5, 0.1);
    assert.equal(one({ glucose: "99 mg/dL" }, { unit_system: "si", target_units: { glucose: "mg/dL" } }).standardised.glucose.unit, "mg/dL");
  });
  test("every accepted unit of every quantity variable round-trips", () => {
    const vars = researchVariables().data.variables.filter((v) => v.kind === "quantity");
    assert.ok(vars.length > 40);
    for (const v of vars) for (const u of v.accepted_units) {
      const there = convertValues({ variable: v.name, value: 10, from: v.canonical_unit, to: u }).data.results[0].output;
      const back = convertValues({ variable: v.name, value: there.value, from: u, to: v.canonical_unit }).data.results[0].output;
      near(back.value, 10, 0.01);
    }
  });
});

describe("units are resolved in a fixed order and never guessed", () => {
  test("cell unit > column mapping > column name > study units > assumed", () => {
    const d = run([{ a: "3 g/dL", b: 30, weight_lb: 150, alb: 3.1, glucose: 100, hb: 12 }], { columns: { b: { variable: "albumin", unit: "g/L" } }, units: { glucose: "mg/dL" } });
    const rec = d.records[0].standardised;
    assert.equal(d.columns.find((c) => c.column === "weight_lb").unit_sources.column_name, 1);
    assert.equal(rec.weight.value, 68.039);
    assert.equal(rec.glucose.value, 100);
    assert.equal(d.columns.find((c) => c.column === "glucose").unit_sources.study_units, 1);
    assert.equal(d.columns.find((c) => c.column === "alb").unit_sources.assumed_canonical, 1);
    assert.ok(d.warnings.some((w) => /canonical unit \(g\/dL\) was assumed/.test(w)));
    assert.equal(d.columns.find((c) => c.column === "b").unit_sources.mapping, 1);
    assert.equal(d.columns.find((c) => c.column === "a").variable, undefined);
  });
  test("age in years does not warn about an assumed unit", () => {
    assert.equal(run([{ age: 40 }]).warnings.length, 0);
  });
  test("unrecognised units are reported, the value is left out", () => {
    const rec = one({ albumin: "3 stone" });
    assert.equal(rec.standardised.albumin, undefined);
    assert.deepEqual(flagCodes(rec), ["unrecognised_unit"]);
    assert.equal(one({ weight: "70 g/dL" }).flags[0].code, "unrecognised_unit");
  });
  test("a unit that means different things is not accepted for the wrong variable", () => {
    assert.equal(one({ age: "6 m" }).flags[0].code, "unrecognised_unit");
  });
});

describe("values: plausibility, censoring, missing", () => {
  test("out-of-range values are flagged with the plausible unit and not changed", () => {
    const rec = one({ albumin: 32 });
    assert.equal(rec.standardised.albumin.value, 32);
    assert.equal(rec.flags[0].code, "out_of_range");
    assert.deepEqual(rec.flags[0].possible_units, ["g/L"]);
  });
  test("implausible: null sets them to null and keeps the flag", () => {
    const d = run([{ albumin: 32, weight: 70 }], { implausible: "null" });
    assert.equal(d.records[0].standardised.albumin.value, null);
    assert.equal(d.records[0].standardised.albumin.excluded, "out_of_range");
    assert.equal(d.variables.find((v) => v.variable === "albumin").n, 1);
    assert.equal(d.variables.find((v) => v.variable === "albumin").mean, undefined);
  });
  test("censored lab values keep the number and the marker", () => {
    const c = one({ crp: "<5" }).standardised.crp;
    assert.equal(c.value, 5);
    assert.equal(c.censored, "<");
    assert.equal(one({ crp: ">=200 mg/L" }).standardised.crp.censored, ">=");
  });
  test("not-a-number values, decimal commas and thousands separators are rejected, not guessed", () => {
    for (const bad of ["abc", "12,5", "1,200", {}, [1], true]) assert.equal(one({ weight: bad }).flags[0].code, "not_numeric", String(bad));
  });
  test("missing values: null, empty, NA tokens and declared missing_codes", () => {
    const d = run([{ id: 1, weight: "", height: "NA" }, { id: 2, weight: -99, height: null }, { id: 3, weight: 70, height: "n/a" }], { missing_codes: [-99] });
    assert.equal(d.variables.find((v) => v.variable === "weight").n, 1);
    assert.equal(d.records.find((r) => r.id === 2).standardised.weight, undefined);
    assert.equal(d.variables.find((v) => v.variable === "height"), undefined);
  });
  test("integers", () => {
    assert.equal(one({ "meals-per-day": 3.5 }).flags[0].code, "not_integer");
    assert.equal(val({ oedema: "2" }, "oedema"), 2);
    assert.equal(one({ oedema: 5 }).flags[0].code, "out_of_range");
  });
});

describe("coded answers and dates", () => {
  test("yes/no words and symptoms", () => {
    assert.equal(val({ nausea: "Yes" }, "nausea"), true);
    assert.equal(val({ nausea: 0 }, "nausea"), false);
    assert.equal(val({ "died-in-hospital": "Deceased" }, "died-in-hospital"), true);
    assert.equal(val({ "died-in-hospital": "Discharged alive" }, "died-in-hospital"), false);
    assert.equal(one({ nausea: "maybe" }).flags[0].code, "invalid_value");
  });
  test("numeric codes are never guessed; value_map decides", () => {
    assert.equal(one({ sex: 1 }).flags[0].code, "unrecognised_category");
    const rec = one({ gender_code: "2" }, { columns: { gender_code: { variable: "sex", value_map: { 1: "male", 2: "female" } } } });
    assert.equal(rec.standardised.sex.value, "female");
    assert.equal(val({ sex: "F" }, "sex"), "female");
    assert.equal(val({ sex: "Girl" }, "sex"), "female");
  });
  test("CMAM outcomes", () => {
    const m = { cured: "Recovered", died: "death", defaulted: "Lost to follow-up", "non-responder": "Non recovered", transferred: "Referred" };
    for (const [code, word] of Object.entries(m)) assert.equal(val({ "treatment-outcome": word }, "cmam-outcome"), code, word);
  });
  test("dates: ISO only unless date_format is given", () => {
    assert.equal(val({ "admission-date": "2026-03-05" }, "admission-date"), "2026-03-05");
    assert.equal(val({ "admission-date": "2026-03-05T10:30:00Z" }, "admission-date"), "2026-03-05");
    assert.equal(one({ "admission-date": "05/03/2026" }).flags[0].code, "invalid_date");
    assert.equal(val({ "admission-date": "05/03/2026" }, "admission-date", { date_format: "dmy" }), "2026-03-05");
    assert.equal(val({ "admission-date": "05/03/2026" }, "admission-date", { date_format: "mdy" }), "2026-05-03");
    assert.equal(one({ "admission-date": "2026-02-30" }).flags[0].code, "invalid_date");
  });
});

describe("derived anthropometry and diet", () => {
  test("BMI and WHO adult category; supplied BMI is checked", () => {
    const r = one({ age: 30, weight: 70, height: 170 }).derived;
    near(r.bmi.value, 24.22);
    assert.equal(r["bmi-category"].value, "normal");
    assert.equal(one({ age: 30, weight: 80, height: 170 }).derived["bmi-category"].value, "overweight")
    assert.equal(one({ age: 30, weight: 95, height: 170 }).derived["bmi-category"].value, "obesity-class-1");
    assert.deepEqual(flagCodes(one({ age: 30, weight: 70, height: 170, bmi: 30 })), ["bmi_mismatch"]);
  });
  test("children and pregnancy get no adult BMI class", () => {
    assert.deepEqual(flagCodes(one({ age: 9, weight: 25, height: 130 })), ["needs_growth_reference"]);
    assert.equal(one({ age: 9, weight: 25, height: 130 }).derived["bmi-category"], undefined);
    assert.deepEqual(flagCodes(one({ age: 28, weight: 80, height: 165, pregnant: true })), ["not_applicable_pregnancy"]);
    assert.deepEqual(flagCodes(one({ weight: 70, height: 170 })), ["age_needed"]);
    assert.equal(one({ weight: 70, height: 170 }, { population: "adult" }).derived["bmi-category"].value, "normal");
  });
  test("waist-to-height ratio", () => {
    assert.equal(one({ waist: 85, height: 170 }).derived["waist-to-height-ratio"].value, 0.5);
  });
  test("% weight change is positive for loss and graded only at standard intervals", () => {
    const r = one({ weight: 54, "weight-previous": 60, "weight-change-interval": "1 month" }).derived;
    assert.equal(r["weight-change-percent"].value, 10);
    assert.equal(r["weight-loss-significance"].value, "severe");
    assert.equal(one({ weight: 66, "weight-previous": 60, "weight-change-interval": "1 month" }).derived["weight-change-percent"].value, -10);
    assert.equal(one({ weight: 54, "weight-previous": 60, "weight-change-interval": "50 days" }).derived["weight-loss-significance"].value, "no-standard-threshold");
  });
  test("MUAC status: CMAM cut-offs under 5 years, WHO 2008 above, scheme override", () => {
    const m = (age, muac, extra) => one({ age, muac }, extra).derived["muac-status"]?.value;
    assert.equal(m(2, 11), "severe");
    assert.equal(m(2, 12), "moderate");
    assert.equal(m(2, 12.5), "normal");
    assert.equal(m(8, 13.4), "severe");
    assert.equal(m(2, 11.8, { muac_scheme: "who_hiv_2008" }), "moderate");
    assert.deepEqual(flagCodes(one({ age: 0.3, muac: 11 })), ["muac_under_6_months"]);
    assert.deepEqual(flagCodes(one({ age: 8, muac: 13 }, { muac_scheme: "cmam" })), ["cmam_scheme_age"]);
  });
  test("dietary ratios", () => {
    const r = one({ weight: 50, energy: 2000, protein: 75, fat: 70, carbohydrate: 270 }).derived;
    assert.equal(r["protein-percent-energy"].value, 15);
    assert.equal(r["fat-percent-energy"].value, 31.5);
    assert.equal(r["carbohydrate-percent-energy"].value, 54);
    assert.equal(r["protein-intake-g-per-kg"].value, 1.5);
    assert.equal(r["energy-intake-kcal-per-kg"].value, 40);
  });
  test("age from dates", () => {
    near(one({ "date-of-birth": "2000-01-01", "assessment-date": "2026-01-01" }).derived["age-years"].value, 26, 0.01);
  });
});

describe("GLIM", () => {
  const adult = { age: 40, weight: 70, height: 170 };
  test("not computed when the dataset has no GLIM inputs", () => {
    assert.equal(one(adult).derived["glim-status"], undefined);
  });
  test("moderate, severe, not met, insufficient data", () => {
    assert.equal(one({ age: 40, weight: 55, height: 170, "inflammation-status": "acute" }).derived["glim-status"].value, "malnutrition-moderate");
    const severe = one({ age: 71, weight: 52, height: 170, "weight-previous": 60, "weight-change-interval": "6 months", "inflammation-status": "chronic", "intake-percent-of-requirement": 40, "intake-reduction-duration": "2 weeks" }).derived["glim-status"];
    assert.equal(severe.value, "malnutrition-severe");
    assert.deepEqual(severe.phenotypic, ["weight-loss", "low-bmi"]);
    assert.equal(one({ ...adult, "weight-previous": 70, "weight-change-interval": "6 months", "muscle-mass-reduction": "none", "inflammation-status": "none", "intake-percent-of-requirement": 100, "intake-reduction-duration": 7 }).derived["glim-status"].value, "criteria-not-met");
    const ins = one({ ...adult, "inflammation-status": "chronic" }).derived["glim-status"];
    assert.equal(ins.value, "insufficient-data");
    assert.ok(ins.not_assessed.includes("reduced-muscle-mass"));
  });
  test("Asian BMI cut-offs and screening", () => {
    const rec = { age: 40, weight: 56.4, height: 170, "inflammation-status": "chronic" };
    assert.equal(one(rec).derived["glim-status"].value, "malnutrition-moderate");
    assert.equal(one(rec, { glim_bmi_cutoffs: "asian" }).derived["glim-status"].value, "insufficient-data");
    assert.equal(one({ ...rec, "malnutrition-screen-positive": "no" }).derived["glim-status"].value, "screen-negative");
  });
  test("adults only", () => {
    const rec = one({ age: 10, weight: 25, height: 130, "inflammation-status": "chronic" });
    assert.equal(rec.derived["glim-status"], undefined);
    assert.ok(flagCodes(rec).includes("glim_adult_only"));
  });
});

describe("outcomes", () => {
  test("length of stay from dates, supplied value kept, negative flagged", () => {
    assert.equal(one({ "admission-date": "2026-01-02", "discharge-date": "2026-01-12" }).derived["length-of-stay"].value, 10);
    assert.equal(one({ "admission-date": "2026-01-02", "discharge-date": "2026-01-02" }).derived["length-of-stay"].value, 0);
    assert.equal(one({ "admission-date": "2026-01-02", "discharge-date": "2026-01-12", los: 7 }).derived["length-of-stay"], undefined);
    assert.deepEqual(flagCodes(one({ "admission-date": "2026-01-12", "discharge-date": "2026-01-02" })), ["discharge_before_admission"]);
  });
  test("28- and 90-day mortality are true, false or unknown with a reason", () => {
    const m = (rec, extra) => { const d = one({ "admission-date": "2026-01-01", ...rec }, extra).derived; return [d["mortality-28d"], d["mortality-90d"]]; };
    let [a, b] = m({ "death-date": "2026-01-20" });
    assert.equal(a.value, true); assert.equal(b.value, true);
    [a, b] = m({ "death-date": "2026-03-01" });
    assert.equal(a.value, false); assert.equal(b.value, true);
    [a, b] = m({ "last-followup-date": "2026-05-01" });
    assert.equal(a.value, false); assert.equal(b.value, false);
    [a, b] = m({ "last-followup-date": "2026-01-10" });
    assert.equal(a.value, null); assert.equal(a.reason, "follow_up_shorter_than_window");
    [a] = m({ "last-followup-date": "" , "death-date": ""});
    assert.equal(a.reason, "no_death_date_and_no_follow_up_date");
    [a] = m({ "death-date": "" }, { assume_alive_without_death_date: true });
    assert.equal(a.value, false); assert.equal(a.reason, "assumed_alive_no_death_date");
    assert.equal(m({})[0], undefined);
    assert.deepEqual(flagCodes(one({ "admission-date": "2026-01-10", "death-date": "2026-01-01" })), ["death_before_index", "death_before_index"]);
  });
});

describe("diagnoses", () => {
  const dx = (raw, ctx) => { const r = harmonise({ records: [{ diagnosis: raw }] }, ctx); assert.equal(r.ok, true); return r.data.records[0].diagnoses; };
  const concept = (raw) => dx(raw)[0].concept;
  test("free text maps to one concept, specific before generic", () => {
    assert.equal(concept("Severe Acute Malnutrition (SAM)"), "severe-malnutrition");
    assert.equal(concept("kwashiorkor"), "severe-malnutrition");
    assert.equal(concept("moderate acute malnutrition"), "moderate-malnutrition");
    assert.equal(concept("malnutrition"), "protein-energy-malnutrition");
    assert.equal(concept("Iron deficiency anaemia"), "iron-deficiency-anaemia");
    assert.equal(concept("anemia"), "anaemia");
    assert.equal(concept("Type 2 diabetes"), "type-2-diabetes");
    assert.equal(concept("diabetes mellitus"), "diabetes-unspecified");
    assert.equal(concept("overweight/obesity"), "overweight-obesity");
    assert.equal(concept("stunted"), "stunting");
    assert.equal(concept("wasted"), "wasting");
    assert.equal(concept("muscle wasting"), null);
  });
  test("negation, uncertainty and several conditions go to review", () => {
    for (const t of ["not obese", "HIV negative", "history of TB", "suspected malnutrition", "no evidence of anaemia"]) {
      const r = dx(t)[0];
      assert.equal(r.status, "review", t);
      assert.equal(r.concept, null);
      assert.ok(r.candidates.length >= 1);
    }
    const many = dx("Type 2 diabetes and hypertension")[0];
    assert.equal(many.status, "review");
    assert.deepEqual(many.candidates, ["type-2-diabetes", "hypertension"]);
  });
  test("lists split on ; and |, arrays and objects are accepted", () => {
    assert.deepEqual(dx("SAM; HIV | tuberculosis").map((x) => x.concept), ["severe-malnutrition", "hiv-infection", "tuberculosis"]);
    assert.deepEqual(dx(["E43", { text: "obesity" }, { code: "E11" }]).map((x) => x.concept), ["severe-malnutrition", "obesity", "type-2-diabetes"]);
    assert.equal(dx("something unusual")[0].status, "unmapped");
  });
  test("ICD-10 uses the longest matching prefix", () => {
    assert.equal(concept("E44.0"), "moderate-malnutrition");
    assert.equal(concept("E44.1"), "mild-malnutrition");
    assert.equal(concept("E44"), "protein-energy-malnutrition");
    assert.equal(concept("E46"), "protein-energy-malnutrition");
    assert.equal(concept("E66.9"), "obesity");
    assert.equal(concept("O24.4"), "gestational-diabetes");
    const other = dx("Z99.1")[0];
    assert.equal(other.status, "unmapped");
    assert.equal(other.flags[0].code, "icd10_not_in_concept_list");
    assert.equal(dx([{ code: "banana" }])[0].status, "invalid_code");
  });
  test("NCP codes are checked against the terminology when it is supplied", () => {
    const terms = { "NI-5.2": { code: "NI-5.2", term: "Evident protein-energy malnutrition" } };
    const ok = dx("NI-5.2", { ncpTerms: terms })[0];
    assert.equal(ok.ncp.term, "Evident protein-energy malnutrition");
    assert.ok(ok.concepts_listing_this_code.includes("severe-malnutrition"));
    assert.equal(dx("NI-9.9", { ncpTerms: terms })[0].status, "invalid_code");
    assert.equal(dx("NI-9.9")[0].status, "mapped");
    assert.equal(dx("SAM", { ncpTerms: terms })[0].ncp_candidates[0].term, "Evident protein-energy malnutrition");
  });
  test("records carry concept lists and the summary counts them", () => {
    const d = run([{ diagnosis: "SAM; HIV" }, { diagnosis: "SAM" }, { diagnosis: "NI-5.2" }]);
    assert.deepEqual(d.records[0].diagnosis_concepts, ["severe-malnutrition", "hiv-infection"]);
    assert.equal(d.summary.diagnosis_concepts["severe-malnutrition"], 2);
    assert.equal(d.summary.diagnosis_concepts["ncp:NI-5.2"], 1);
    assert.equal(d.table.rows[0].at(-1), "severe-malnutrition;hiv-infection");
  });
  test("needsNcpTerms", () => {
    assert.equal(needsNcpTerms({ records: [{ weight: 1 }] }), false);
    assert.equal(needsNcpTerms({ records: [{ dx: "SAM" }] }), true);
    assert.equal(needsNcpTerms({ records: [{ admission_reason: "SAM" }], columns: { admission_reason: { variable: "diagnosis" } } }), true);
    assert.equal(needsNcpTerms({ studies: [{ study_id: "a", records: [{ weight: 1 }] }, { study_id: "b", records: [{ diagnoses: "x" }] }] }), true);
    assert.equal(needsNcpTerms(null), false);
  });
});

describe("columns, dataset report and table", () => {
  test("unmapped columns are reported, kept columns are copied, nothing disappears silently", () => {
    const d = run([{ id: "p1", arm: "A", mystery: 5, weight: 70 }], { keep: ["arm"] });
    assert.equal(d.records[0].id, "p1");
    assert.equal(d.records[0].kept.arm, "A");
    assert.deepEqual(d.columns.filter((c) => c.role === "unmapped").map((c) => c.column), ["mystery"]);
    assert.ok(d.warnings.some((w) => /mystery/.test(w)));
  });
  test("a variable in two columns keeps the first value and says so", () => {
    const rec = one({ weight: 70, wt: 71 });
    assert.equal(rec.standardised.weight.value, 70);
    assert.deepEqual(flagCodes(rec), ["duplicate_variable"]);
  });
  test("per-variable statistics and the flat table", () => {
    const d = run([{ id: 1, weight: 60 }, { id: 2, weight: 70 }, { id: 3, weight: 80 }]);
    const w = d.variables.find((v) => v.variable === "weight");
    assert.deepEqual([w.n, w.mean, w.median, w.min, w.max, w.unit], [3, 70, 70, 60, 80, "kg"]);
    assert.deepEqual(d.table.columns, ["id", "weight"]);
    assert.deepEqual(d.table.rows, [[1, 60], [2, 70], [3, 80]]);
    assert.deepEqual(d.table.units, { weight: "kg" });
  });
  test("prototype-style names do not break anything", () => {
    const rec = JSON.parse('{"__proto__": {"x": 1}, "constructor": 5, "weight": 70}');
    const r = harmonise({ records: [rec], columns: JSON.parse('{"constructor": {"variable": "height"}}') });
    assert.equal(r.ok, true);
    assert.equal(r.data.records[0].standardised.height.value, 5);
    assert.equal(({}).x, undefined);
  });
});

describe("several studies", () => {
  const body = () => ({
    unit_system: "si",
    studies: [
      { study_id: "QECH", units: { albumin: "g/dL", glucose: "mg/dL", weight: "lb", height: "in" }, records: [{ pid: "q1", age: 40, sex: "M", weight: 160, height: 70, albumin: 3.1, glucose: 100 }] },
      { study_id: "KUHeS", columns: { alb: { variable: "albumin", unit: "g/L" }, g: { variable: "sex", value_map: { 1: "male", 2: "female" } } }, records: [{ id: "k1", age: 35, g: 2, weight_kg: 60, height_cm: 160, alb: 28, glucose: "5.0 mmol/L", crp: 4 }] },
    ],
  });
  test("each study keeps its own mapping and units; the pooled table is in one unit system", () => {
    const r = harmonise(body());
    assert.equal(r.ok, true, r.error);
    const t = r.data.pooled.table;
    assert.deepEqual(t.columns.slice(0, 3), ["study_id", "id", "age-years"]);
    const at = (c) => t.columns.indexOf(c);
    assert.equal(t.rows[0][at("albumin")], 31);
    assert.equal(t.rows[1][at("albumin")], 28);
    near(t.rows[0][at("glucose")], 5.55, 0.01);
    assert.equal(t.rows[1][at("glucose")], 5);
    assert.equal(t.rows[0][at("weight")], 72.575);
    assert.equal(t.rows[0][at("height")], 177.8);
    assert.equal(t.units.albumin, "g/L");
    assert.equal(r.data.studies.length, 2);
    assert.equal(r.data.studies[0].table, undefined);
  });
  test("coverage shows what cannot be pooled", () => {
    const g = harmonise(body()).data.pooled.coverage;
    const crp = g.gaps.find((x) => x.variable === "crp");
    assert.deepEqual(crp.present_in, ["KUHeS"]);
    assert.deepEqual(crp.absent_in, ["QECH"]);
    assert.ok(g.in_all_studies.includes("albumin"));
  });
  test("validation", () => {
    const b = body();
    assert.match(harmonise({ ...b, records: [{}] }).error, /not both/);
    assert.match(harmonise({ studies: [] }).error, /1 to 10/);
    assert.match(harmonise({ studies: [{ records: [{}] }] }).error, /study_id is required/);
    assert.match(harmonise({ studies: [{ study_id: "a", records: [{}] }, { study_id: "a", records: [{}] }] }).error, /used twice/);
    b.studies[1].unit_system = "conventional";
    assert.match(harmonise(b).error, /cannot differ between studies/);
    const big = { studies: [{ study_id: "a", records: Array(300).fill({ weight: 1 }) }, { study_id: "b", records: Array(300).fill({ weight: 1 }) }] };
    assert.match(harmonise(big).error, /limit is 500/);
    assert.match(harmonise({ studies: [{ study_id: "a", records: [{}], columns: { x: { variable: "nope" } } }] }).error, /studies\[0\] \(a\): columns\.x: unknown variable/);
  });
});

describe("request validation", () => {
  test("records", () => {
    assert.match(harmonise(null).error, /JSON object/);
    assert.match(harmonise({}).error, /non-empty array/);
    assert.match(harmonise({ records: [] }).error, /non-empty array/);
    assert.match(harmonise({ records: [1] }).error, /must be an object/);
    assert.match(harmonise({ records: Array(RESEARCH_LIMITS.max_records + 1).fill({}) }).error, /limited to 500/);
    assert.match(harmonise({ records: [Object.fromEntries(Array.from({ length: 151 }, (_, i) => [`c${i}`, 1]))] }).error, /distinct columns/);
  });
  test("options", () => {
    for (const [k, v] of [["unit_system", "metric"], ["date_format", "x"], ["population", "x"], ["glim_bmi_cutoffs", "x"], ["muac_scheme", "x"], ["implausible", "x"]]) assert.match(harmonise({ records: [{}], [k]: v }).error, new RegExp(k));
    assert.match(harmonise({ records: [{}], missing_codes: "x" }).error, /missing_codes/);
    assert.match(harmonise({ records: [{}], keep: [1] }).error, /keep/);
    assert.match(harmonise({ records: [{}], columns: [] }).error, /'columns' must be an object/);
  });
  test("column mapping, study units and target units", () => {
    assert.match(harmonise({ records: [{}], columns: { a: "weight" } }).error, /'variable' name/);
    assert.match(harmonise({ records: [{}], columns: { a: { variable: "nope" } } }).error, /unknown variable/);
    assert.match(harmonise({ records: [{}], columns: { a: { variable: "weight", unit: "mg/dL" } } }).error, /not accepted for weight/);
    assert.match(harmonise({ records: [{}], columns: { a: { variable: "sex", unit: "kg" } } }).error, /not accepted for sex/);
    assert.match(harmonise({ records: [{}], columns: { a: { variable: "sex", value_map: [] } } }).error, /value_map/);
    assert.match(harmonise({ records: [{}], units: { sex: "kg" } }).error, /not a quantity/);
    assert.match(harmonise({ records: [{}], units: { weight: "furlong" } }).error, /units\.weight/);
    assert.match(harmonise({ records: [{}], target_units: { weight: "furlong" } }).error, /target_units\.weight/);
  });
});

describe("convertValues", () => {
  test("single and batch", () => {
    const one = convertValues({ variable: "glucose", value: 5.5, from: "mmol/L" }).data.results[0];
    assert.deepEqual(one.output, { value: 99.088, unit: "mg/dL" });
    assert.equal(one.plausible, true);
    const batch = convertValues({ unit_system: "si", conversions: [{ variable: "albumin", value: 3.2, from: "g/dL" }, { variable: "weight", value: 150, from: "lb", to: "kg" }] }).data;
    assert.equal(batch.count, 2);
    assert.deepEqual(batch.results[0].output, { value: 32, unit: "g/L" });
    assert.equal(batch.results[1].output.value, 68.039);
  });
  test("implausible values are converted and marked", () => {
    const r = convertValues({ variable: "albumin", value: 32, from: "g/dL" }).data.results[0];
    assert.equal(r.plausible, false);
    assert.equal(r.flags[0].possible_units[0], "g/L");
  });
  test("validation", () => {
    assert.match(convertValues({}).error, /Send/);
    assert.match(convertValues({ variable: "nope", value: 1, from: "kg" }).error, /unknown variable/);
    assert.match(convertValues({ variable: "calcium", value: 1, from: "mmol/L" }).error, /unknown variable/);
    assert.match(convertValues({ variable: "sex", value: 1, from: "kg" }).error, /not a quantity/);
    assert.match(convertValues({ variable: "weight", value: 1 }).error, /'from'/);
    assert.match(convertValues({ variable: "weight", from: "kg" }).error, /'value' is required/);
    assert.match(convertValues({ variable: "weight", value: 1, from: "kg", to: "mmol/L" }).error, /'to' unit/);
    assert.match(convertValues({ unit_system: "x", variable: "weight", value: 1, from: "kg" }).error, /unit_system/);
    assert.match(convertValues({ conversions: Array(101).fill({ variable: "weight", value: 1, from: "kg" }) }).error, /limited to 100/);
    assert.match(convertValues({ conversions: [1] }).error, /must be an object/);
  });
});

describe("dictionary and reference", () => {
  test("registry variables keep their LOINC codes; aliases are unique", () => {
    const all = researchVariables().data;
    const by = (n) => all.variables.find((v) => v.name === n);
    assert.equal(by("albumin").loinc, "1751-7");
    assert.equal(by("albumin").canonical_unit, "g/dL");
    assert.equal(by("albumin").si_unit, "g/L");
    assert.equal(by("weight").loinc, "29463-7");
    assert.equal(by("prealbumin").loinc, null);
    assert.equal(by("sex").values.includes("female"), true);
    assert.ok(all.derived.some((d) => d.name === "glim-status"));
    assert.deepEqual(Object.keys(all.domains).sort(), ["anthropometry", "biochemical", "clinical", "demographic", "diagnosis", "dietary", "nfpe", "outcome", "timeline"]);
  });
  test("filters", () => {
    assert.ok(researchVariables({ domain: "biochemical" }).data.variables.every((v) => v.domain === "biochemical"));
    assert.ok(researchVariables({ q: "vitamin" }).data.variables.some((v) => v.name === "vitamin-b12"));
    assert.equal(researchVariables({ name: "HbA1c" }).data.variables[0].name, "hba1c");
    assert.equal(researchVariables({ name: "wt" }).data.variables[0].name, "weight");
    assert.match(researchVariables({ domain: "x" }).error, /domain/);
    assert.match(researchVariables({ name: "x" }).error, /Unknown variable/);
  });
  test("reference sections", () => {
    assert.deepEqual(Object.keys(researchReference("units").data).slice(0, 1), ["units"]);
    assert.ok(researchReference().data.diagnoses.concepts.length > 30);
    assert.ok(researchReference("outcomes").data.outcomes.variables.includes("cmam-outcome"));
    assert.match(researchReference("x").error, /section/);
  });
  test("every NCP code the concept list names exists in the seeded terminology", async () => {
    const { readFileSync } = await import("node:fs");
    const sql = readFileSync(new URL("../sql/017_add_ncp_diagnosis_terms.sql", import.meta.url), "utf8");
    const seeded = new Set([...sql.matchAll(/\('(N[IBC]-[0-9.]+)'/g)].map((m) => m[1]));
    assert.ok(seeded.size >= 60);
    for (const c of researchReference("diagnoses").data.diagnoses.concepts) for (const code of c.ncp_candidates) assert.ok(seeded.has(code), `${c.key} names ${code}`);
  });
});
