import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ANALYTES, canonUnit, convertUnit, indexBiochemistry, biochemistryInterpret, biochemistryLookup, biochemistryAnalytes, biochemistryReferenceCatalog,
  loadBiochemistryReference, clearBiochemistryReferenceCache,
} from "../src/biochemistryInterpret.js";

const read = (f) => JSON.parse(readFileSync(new URL(`../scripts/${f}`, import.meta.url), "utf8"));
const adultSeed = read("biochemistry_adult_reference_seed.json");
const paedSeed = read("biochemistry_paediatric_reference_seed.json");
const ref = indexBiochemistry([...adultSeed, ...paedSeed]);
const d = (r) => { assert.equal(r.ok, true, r.error); return r.data; };
const near = (a, b, eps = 0.01) => assert.ok(Math.abs(a - b) < eps, `${a} is not within ${eps} of ${b}`);
const one = (patient, item) => d(biochemistryInterpret({ ...patient, results: [item] }, ref)).results[0];

describe("registry", () => {
  test("aliases are unique across analytes and every analyte matches stored rows", () => {
    const seen = new Map();
    for (const a of ANALYTES) {
      for (const n of [a.id, a.label, ...a.aliases]) {
        const k = n.toLowerCase().replace(/[^a-z0-9]+/g, "");
        assert.ok(!seen.has(k) || seen.get(k) === a.id, `alias '${n}' used by ${seen.get(k)} and ${a.id}`);
        seen.set(k, a.id);
      }
      const hits = (re, set) => (re ? set.filter((r) => re.test(r.item_key)).length : 0);
      assert.ok(hits(a.adult, ref.sets.adult) + hits(a.paed, ref.sets.paediatric) > 0, `${a.id} matches no stored row`);
    }
    assert.equal(new Set(ANALYTES.map((a) => a.id)).size, ANALYTES.length);
  });
  test("no row is claimed by two analytes (but urea and BUN share theirs), and the only unclaimed rows are the known note/category rows", () => {
    const claimed = new Map();
    for (const a of ANALYTES.filter((x) => x.id !== "bun")) for (const [re, set, name] of [[a.adult, ref.sets.adult, "adult"], [a.paed, ref.sets.paediatric, "paediatric"]]) {
      if (!re) continue;
      for (const r of set.filter((x) => re.test(x.item_key))) {
        const k = `${name}/${r.item_key}`;
        assert.ok(!claimed.has(k), `${k} claimed by ${claimed.get(k)} and ${a.id}`);
        claimed.set(k, a.id);
      }
    }
    const unclaimed = [...ref.sets.adult.map((r) => `adult/${r.item_key}`), ...ref.sets.paediatric.map((r) => `paediatric/${r.item_key}`)].filter((k) => !claimed.has(k)).sort();
    assert.deepEqual(unclaimed, [
      "adult/alt_ast_isolated_elevation_note", "adult/dx_diabetes", "adult/dx_ifg", "adult/dx_igt", "adult/dx_normal", "adult/egfr", "adult/fasting_conditions",
      "adult/ferritin_inflammation_rule", "adult/hba1c_interference_note", "adult/metabolic_syndrome_criteria", "adult/secondary_causes_note", "adult/total_cholesterol_screen",
    ]);
  });
  test("every stored unit can be read, and every analyte with a conversion family converts its stored units", () => {
    for (const a of ANALYTES) {
      const rows = [...(a.adult ? ref.sets.adult.filter((r) => a.adult.test(r.item_key)) : []), ...(a.paed ? ref.sets.paediatric.filter((r) => a.paed.test(r.item_key)) : [])];
      for (const r of rows) assert.ok(r.unit === null || canonUnit(a.unitOverride?.[r.set] ?? r.unit), `${a.id}/${r.item_key}`);
    }
  });
});

describe("units", () => {
  test("canonical forms and conversions", () => {
    assert.equal(canonUnit("µmol/L"), "umol/l");
    assert.equal(canonUnit("mL/min/1.73 m²"), "ml/min/1.73m2");
    assert.equal(canonUnit("10^3 cells/mm³"), "10^9/l");
    assert.equal(canonUnit("mcg/dL"), "ug/dl");
    assert.ok(Math.abs(convertUnit("crea", 1, "mg/dl", "umol/l") - 88.4) < 1e-9);
    assert.ok(Math.abs(convertUnit("glucose", 90, "mg/dl", "mmol/l") - 4.9956) < 1e-3);
    assert.ok(Math.abs(convertUnit("hba1c", 53, "mmol/mol", "%") - 7.0) < 0.01);
    assert.ok(Math.abs(convertUnit("hba1c", 7, "%", "mmol/mol") - 53.0) < 0.1);
    assert.equal(convertUnit("crea", 5, "umol/l", "umol/l"), 5);
    assert.equal(convertUnit("crea", 5, "mg/dl", "g/l"), null);
    assert.equal(convertUnit(undefined, 5, "a", "b"), null);
  });
});

describe("adult interpretation", () => {
  const male35 = { age_years: 35, sex: "male" };
  test("creatinine: low, normal, high, and the same value in two units", () => {
    assert.equal(one(male35, { analyte: "creatinine", value: 130, unit: "umol/L" }).status, "high");
    assert.equal(one(male35, { analyte: "creatinine", value: 80, unit: "umol/L" }).status, "normal");
    assert.equal(one(male35, { analyte: "creatinine", value: 40, unit: "umol/L" }).status, "low");
    const mg = one(male35, { analyte: "creatinine", value: 1.5, unit: "mg/dL" });
    assert.equal(mg.status, "high"); assert.equal(mg.converted, true); assert.equal(mg.reference_unit, "µmol/l"); assert.equal(mg.value_in_reference_unit, 132.6);
    assert.equal(mg.reference_set, "adult"); assert.equal(mg.range.min, 64);
    assert.match(mg.possible_causes, /renal failure/);
  });
  test("sex picks the row; a missing sex gives both candidates that agree or not", () => {
    assert.equal(one({ age_years: 35, sex: "female" }, { analyte: "creatinine", value: 95, unit: "umol/l" }).status, "high");
    assert.equal(one(male35, { analyte: "creatinine", value: 95, unit: "umol/l" }).status, "normal");
    const unknown = one({ age_years: 35 }, { analyte: "creatinine", value: 95, unit: "umol/l" });
    assert.equal(unknown.status, "indeterminate"); assert.deepEqual(unknown.needs, ["sex"]); assert.equal(unknown.candidates.length, 2);
    const agree = one({ age_years: 35 }, { analyte: "creatinine", value: 200, unit: "umol/l" });
    assert.equal(agree.status, "high"); assert.equal(agree.candidates.length, 2);
  });
  test("altitude and platform: agree -> answer, disagree -> indeterminate with needs, selector settles it", () => {
    assert.equal(one(male35, { analyte: "Hb", value: 12.5, unit: "g/dL" }).status, "low");
    const mid = one(male35, { analyte: "Hb", value: 13.5, unit: "g/dL" });
    assert.equal(mid.status, "indeterminate"); assert.deepEqual(mid.needs, ["altitude"]);
    assert.equal(one(male35, { analyte: "Hb", value: 13.5, unit: "g/dL", altitude: "inland" }).status, "low");
    assert.equal(one(male35, { analyte: "Hb", value: 13.5, unit: "g/dL", altitude: "sea level" }).status, "normal");
    const f = one({ age_years: 30, sex: "female" }, { analyte: "ferritin", value: 15, unit: "ng/ml" });
    assert.equal(f.status, "normal"); // inside both 10-120 (Beckman) and 13-150 (Roche)
    assert.equal(one({ age_years: 30, sex: "female" }, { analyte: "ferritin", value: 11, unit: "ug/l" }).status, "indeterminate");
    assert.equal(one({ age_years: 30, sex: "female" }, { analyte: "ferritin", value: 11, unit: "ug/l", method: "roche" }).status, "low");
    assert.match(one({ age_years: 30, sex: "female" }, { analyte: "ferritin", value: 11, unit: "ng/ml", method: "roche" }).notes.join(" "), /acute-phase/);
  });
  test("category analytes: eGFR G-category, vitamin D band, ACR, triglycerides", () => {
    const g = one(male35, { analyte: "eGFR", value: 52, unit: "mL/min/1.73m2" });
    assert.equal(g.category.key, "gfr_g3a"); assert.equal(g.status, "low");
    assert.equal(one(male35, { analyte: "egfr", value: 95, unit: "ml/min/1.73m2" }).status, "normal");
    assert.equal(one(male35, { analyte: "egfr", value: 29.5, unit: "ml/min/1.73m2" }).category.key, "gfr_g4"); // between stored G4 and G3b: lower band
    assert.equal(one(male35, { analyte: "egfr", value: 10, unit: "ml/min/1.73m2" }).category.key, "gfr_g5");
    assert.equal(one(male35, { analyte: "vitamin D", value: 22, unit: "ng/ml" }).category.key, "vitamin_d_mild_moderate_deficiency");
    assert.equal(one(male35, { analyte: "vitamin D", value: 55, unit: "nmol/l" }).category.key, "vitamin_d_mild_moderate_deficiency"); // 55 nmol/l = 22 ng/ml
    assert.equal(one(male35, { analyte: "vitamin D", value: 45, unit: "ng/ml" }).status, "normal");
    const vd = one(male35, { analyte: "vitamin D", value: 150, unit: "ng/ml" });
    assert.equal(vd.status, "high"); assert.match(vd.notes.join(" "), /Above the highest/);
    assert.equal(one(male35, { analyte: "acr", value: 2, unit: "mg/mmol" }).category.key, "acr_a1");
    assert.equal(one(male35, { analyte: "acr", value: 30, unit: "mg/mmol" }).category.key, "acr_a2");
    assert.equal(one(male35, { analyte: "acr", value: 31, unit: "mg/mmol" }).category.key, "acr_a3");
    assert.equal(one(male35, { analyte: "triglycerides", value: 1.2, unit: "mmol/l" }).status, "normal");
    assert.equal(one(male35, { analyte: "triglycerides", value: 2.4, unit: "mmol/l" }).status, "high");
    assert.equal(one(male35, { analyte: "triglycerides", value: 16, unit: "mmol/l" }).category.key, "triglycerides_pancreatitis_risk");
    near(one(male35, { analyte: "triglycerides", value: 212.57, unit: "mg/dL" }).value_in_reference_unit, 2.4);
  });
  test("glucose adds the fasting diagnostic category; HDL is a low cut-point; goals take a CVD risk class", () => {
    const g = one(male35, { analyte: "glucose", value: 6.5, unit: "mmol/l" });
    assert.equal(g.status, "high"); assert.equal(g.diagnostic_category.key, "dx_ifg");
    assert.equal(one(male35, { analyte: "fasting glucose", value: 7.4, unit: "mmol/l" }).diagnostic_category.key, "dx_diabetes");
    assert.equal(one(male35, { analyte: "glucose", value: 5, unit: "mmol/l" }).diagnostic_category.key, "dx_normal");
    assert.equal(one(male35, { analyte: "glucose", value: 80, unit: "mg/dl" }).status, "normal");
    assert.equal(one(male35, { analyte: "glucose", value: 70, unit: "mg/dl" }).status, "low"); // 70 mg/dl = 3.89 mmol/l, just under the 3.9 limit
    assert.equal(one(male35, { analyte: "hdl", value: 0.9, unit: "mmol/l" }).status, "low");
    assert.equal(one(male35, { analyte: "hdl", value: 1.1, unit: "mmol/l" }).status, "normal");
    assert.equal(one({ age_years: 40, sex: "female" }, { analyte: "hdl", value: 1.1, unit: "mmol/l" }).status, "low");
    const ldl = one(male35, { analyte: "ldl", value: 2.7, unit: "mmol/l" });
    assert.equal(ldl.status, "indeterminate"); assert.deepEqual(ldl.needs, ["cvd_risk"]); assert.equal(ldl.candidates.length, 3);
    const lo = one(male35, { analyte: "ldl", value: 2.7, unit: "mmol/l", cvd_risk: "low" });
    assert.equal(lo.status, "normal"); assert.equal(lo.goal_status, "within_goal");
    const hi = one(male35, { analyte: "ldl", value: 2.7, unit: "mmol/l", cvd_risk: "high" });
    assert.equal(hi.status, "high"); assert.equal(hi.goal_status, "above_goal");
    assert.match(hi.notes.join(" "), /fast/);
    near(one(male35, { analyte: "hba1c", value: 53, unit: "mmol/mol", method: "roche" }).value_in_reference_unit, 7.0);
    assert.equal(one(male35, { analyte: "hba1c_target", value: 7.4, unit: "%", diabetes_target: "general" }).goal_status, "above_goal");
    assert.equal(one(male35, { analyte: "homocysteine", value: 17, unit: "umol/l" }).status, "indeterminate");
    assert.equal(one(male35, { analyte: "homocysteine", value: 17, unit: "umol/l", elderly: true }).status, "normal");
  });
  test("an adult analyte with no adult row uses the paediatric table's adult row and says so", () => {
    const ck = one(male35, { analyte: "CK", value: 900, unit: "U/L" });
    assert.equal(ck.status, "high"); assert.equal(ck.reference_set, "paediatric"); assert.match(ck.notes.join(" "), /paediatric-table row/);
    const ph = one(male35, { analyte: "ph", value: 7.3, unit: "", sample: "arterial" });
    assert.equal(ph.status, "low");
    const open = one(male35, { analyte: "ph", value: 7.38 }); // 7.38 sits inside the arterial, capillary and venous ranges
    assert.equal(open.status, "normal"); assert.equal(open.candidates.length, 3);
    assert.equal(one(male35, { analyte: "ph", value: 7.43 }).status, "indeterminate"); // inside arterial/capillary, above venous
  });
});

describe("paediatric interpretation", () => {
  test("uses the age band and the paediatric unit; adult-only analytes have no range", () => {
    const alt = one({ age_years: 6, sex: "female" }, { analyte: "ALT", value: 70, unit: "U/L" });
    assert.equal(alt.status, "high"); assert.equal(alt.item_key, "alt_1_19y"); assert.equal(alt.reference_set, "paediatric");
    assert.equal(one({ age_years: 0.5 }, { analyte: "potassium", value: 5.0, unit: "mmol/L" }).item_key, "potassium_3mo_1y");
    const cr = one({ age_years: 8, sex: "male" }, { analyte: "creatinine", value: 80, unit: "umol/L" });
    assert.equal(cr.status, "high"); near(cr.value_in_reference_unit, 0.905); assert.equal(cr.age_window_basis, "label_assumed");
    const nr = one({ age_years: 8, sex: "male" }, { analyte: "ferritin", value: 20, unit: "ng/ml" });
    assert.equal(nr.status, "no_reference"); assert.match(nr.message, /under 18/);
  });
  test("age bounds are half-open and gaps use the nearest band within 35 days", () => {
    assert.equal(one({ age_days: 365 }, { analyte: "potassium", value: 4.5, unit: "mmol/l" }).item_key, "potassium_1_16y");
    assert.equal(one({ age_days: 364 }, { analyte: "potassium", value: 4.5, unit: "mmol/l" }).item_key, "potassium_3mo_1y");
    const gap = one({ age_days: 29 }, { analyte: "potassium", value: 5, unit: "mmol/l" });
    assert.ok(["potassium_newborn", "potassium_1_3mo"].includes(gap.item_key) || gap.candidates?.length === 2);
    assert.match(JSON.stringify(gap.notes), /nearest band/);
    const far = one({ age_days: 200 }, { analyte: "creatinine", value: 0.3, unit: "mg/dl" });
    assert.equal(far.status, "no_reference"); assert.match(far.message, /Stored age bands/);
  });
  test("premature: undetermined gives candidates, a stated value settles it; cord rows are never used", () => {
    const open = one({ age_days: 3, sex: "male" }, { analyte: "bilirubin_total", value: 14, unit: "mg/dL" });
    assert.equal(open.status, "indeterminate"); assert.deepEqual(open.needs, ["premature"]);
    assert.equal(one({ age_days: 3, sex: "male", premature: true }, { analyte: "bilirubin_total", value: 14, unit: "mg/dL" }).status, "normal");
    assert.equal(one({ age_days: 3, sex: "male", premature: false }, { analyte: "bilirubin_total", value: 14, unit: "mg/dL" }).status, "high");
    for (const age of [0, 0.5, 3]) {
      const r = biochemistryInterpret({ age_days: age, premature: false, results: [{ analyte: "creatinine", value: 0.5, unit: "mg/dl" }] }, ref).data.results[0];
      assert.ok(!JSON.stringify(r).includes("cord"));
    }
  });
  test("blood gas needs a sample; each sample has its own range", () => {
    const open = one({ age_years: 10 }, { analyte: "pco2", value: 55, unit: "mm Hg" });
    assert.equal(open.status, "high"); assert.equal(open.candidates.length, 3);
    assert.equal(one({ age_years: 10 }, { analyte: "pco2", value: 50, unit: "mmHg", sample: "venous" }).status, "normal");
    assert.equal(one({ age_years: 10 }, { analyte: "pco2", value: 50, unit: "mmHg", sample: "arterial" }).status, "high");
  });
  test("haematology units: platelets and white cells in x10^9/l", () => {
    const p = one({ age_years: 1 }, { analyte: "platelets", value: 600, unit: "10^9/L" });
    assert.equal(p.status, "high");
    assert.equal(one({ age_years: 5 }, { analyte: "white cell count", value: 8, unit: "10^9/L" }).status, "normal");
  });
});

describe("validation", () => {
  test("patient fields", () => {
    for (const bad of [{}, { age_years: 5, age_days: 5 }, { age_years: -1 }, { age_years: "x" }, { age_years: 200 }, { age_years: 5, sex: "x" }, { age_years: 5, premature: "maybe" }, { age_years: 5, method: "nope" }]) {
      assert.equal(biochemistryInterpret({ ...bad, results: [{ analyte: "sodium", value: 140, unit: "mmol/l" }] }, ref).ok, false, JSON.stringify(bad));
    }
    assert.equal(biochemistryInterpret(null, ref).ok, false);
    assert.equal(biochemistryInterpret({ age_years: 5 }, ref).ok, false);
    assert.equal(biochemistryInterpret({ age_years: 5, results: [] }, ref).ok, false);
    assert.equal(biochemistryInterpret({ age_years: 5, results: Array(41).fill({ analyte: "sodium", value: 140, unit: "mmol/l" }) }, ref).ok, false);
  });
  test("a bad item fails alone; the rest of the panel is still read", () => {
    const r = d(biochemistryInterpret({ age_years: 30, sex: "male", results: [
      { analyte: "sodium", value: 140, unit: "mmol/l" }, { analyte: "sodium", value: 140 }, { analyte: "sodium", value: 140, unit: "mg/dl" },
      { analyte: "nonsense", value: 1, unit: "x" }, { analyte: "sodium", value: "abc", unit: "mmol/l" }, { analyte: "sodium", value: -1, unit: "mmol/l" }, { analyte: "sodium", unit: "mmol/l" }, "text",
      { analyte: "Hb", value: 14, unit: "g/dL", altitude: "mars" },
    ] }, ref));
    assert.deepEqual(r.results.map((x) => x.status), ["normal", "error", "error", "error", "error", "error", "error", "error", "error"]);
    assert.deepEqual(r.results.map((x) => x.code).slice(1), ["unit_required", "unit_not_supported", "unknown_analyte", "invalid_value", "invalid_value", "invalid_value", "invalid_item", "invalid_selector"]);
    assert.match(r.results[1].message, /mmol\/l/); assert.deepEqual(r.summary.errors.length, 8);
    assert.match(r.results[3].message, /GET \/biochemistry\/analytes/);
  });
  test("unknown analyte suggests close ids; INR is only offered as the warfarin target", () => {
    const r = one({ age_years: 30 }, { analyte: "inr", value: 1, unit: "" });
    assert.equal(r.code, "unknown_analyte"); assert.match(r.message, /inr_on_warfarin/);
    assert.equal(one({ age_years: 30 }, { analyte: "INR on warfarin", value: 4.2 }).status, "high");
  });
  test("single-result shape and summary", () => {
    const r = d(biochemistryInterpret({ age_years: 30, sex: "female", analyte: "potassium", value: 5.9, unit: "mmol/l" }, ref));
    assert.equal(r.count, 1); assert.deepEqual(r.summary.high, ["potassium"]); assert.match(r.summary.headline, /1 outside range/);
    assert.equal(r.patient.reference_set, "adult"); assert.match(r.disclaimers.adult, /Ampath/); assert.ok(r.source);
  });
  test("a cholinesterase range is stored for men only", () => {
    const r = one({ age_years: 30, sex: "female" }, { analyte: "cholinesterase", value: 8000, unit: "U/l" });
    assert.equal(r.status, "no_reference"); assert.match(r.message, /sex = female/);
  });
});

describe("lookup, analytes, reference", () => {
  test("lookup returns the ranges for the patient and can convert the unit", () => {
    const r = d(biochemistryLookup({ analyte: "creatinine", age_years: "8", sex: "male", unit: "umol/L" }, ref));
    assert.equal(r.ranges.length, 1); assert.equal(r.ranges[0].item_key, "creatinine_child");
    assert.equal(r.ranges[0].range_in_requested_unit.min, 26.52); assert.equal(r.ranges[0].range_in_requested_unit.max, 61.88);
    const alt = d(biochemistryLookup({ analyte: "haemoglobin", age_years: "30", sex: "female" }, ref));
    assert.equal(alt.ranges.length, 2); assert.deepEqual(alt.needs, ["altitude"]);
    const none = d(biochemistryLookup({ analyte: "ferritin", age_years: "5" }, ref));
    assert.equal(none.status, "no_reference");
    assert.equal(biochemistryLookup({ analyte: "zzz", age_years: "5" }, ref).ok, false);
    assert.equal(biochemistryLookup({ age_years: "5" }, ref).ok, false);
    assert.equal(biochemistryLookup({ analyte: "sodium" }, ref).ok, false);
    const bad = d(biochemistryLookup({ analyte: "creatinine", age_years: "30", sex: "male", unit: "g/l" }, ref));
    assert.equal(bad.ranges[0].range_in_requested_unit.error, "cannot convert to that unit");
  });
  test("analytes list covers both sets and filters", () => {
    const all = d(biochemistryAnalytes({}, ref));
    assert.equal(all.count, ANALYTES.length);
    const ped = d(biochemistryAnalytes({ set: "paediatric" }, ref)).analytes.map((a) => a.id);
    assert.ok(ped.includes("ck") && !ped.includes("ferritin"));
    assert.ok(d(biochemistryAnalytes({ set: "adult" }, ref)).analytes.every((a) => a.available_in.includes("adult")));
    assert.deepEqual(d(biochemistryAnalytes({ q: "haemoglobin" }, ref)).analytes.map((a) => a.id).includes("haemoglobin"), true);
    assert.equal(biochemistryAnalytes({ set: "x" }, ref).ok, false);
    const hb = all.analytes.find((a) => a.id === "haemoglobin");
    assert.ok(hb.selectors.includes("altitude") && hb.selectors.includes("sex") && hb.accepted_units.includes("g/l"));
  });
  test("reference catalog", () => {
    const c = d(biochemistryReferenceCatalog(ref, {}));
    assert.equal(c.sets.adult.rows, adultSeed.length - 1); assert.equal(c.sets.paediatric.rows, paedSeed.length - 1); // the disclaimer row is kept apart
    const sec = d(biochemistryReferenceCatalog(ref, { set: "adult", section: "thyroid" }));
    assert.equal(sec.rows.length, 3);
    assert.equal(biochemistryReferenceCatalog(ref, { section: "thyroid" }).ok, false);
    assert.equal(biochemistryReferenceCatalog(ref, { set: "adult", section: "nope" }).ok, false);
    assert.equal(biochemistryReferenceCatalog(ref, { set: "x" }).ok, false);
  });
  test("a missing set is reported per result, not as a crash", () => {
    const only = indexBiochemistry(adultSeed);
    const r = d(biochemistryInterpret({ age_years: 5, results: [{ analyte: "sodium", value: 140, unit: "mmol/l" }] }, only)).results[0];
    assert.equal(r.status, "no_reference"); assert.match(r.message, /sql\/046/);
  });
});

describe("loading", () => {
  const rows = [...adultSeed, ...paedSeed];
  const db = (res) => ({ select: async (t, o) => { db.last = { t, o }; return res; } });
  test("loads both conditions, caches, serves stale on failure, 503 when empty or unreadable", async () => {
    clearBiochemistryReferenceCache();
    const ok = await loadBiochemistryReference(db({ ok: true, body: rows }), { now: 1000 });
    assert.equal(ok.ok, true); assert.match(db.last.o.filters.condition, /biochemistry_adult,biochemistry_paediatric/);
    const again = await loadBiochemistryReference(db({ ok: false, body: [] }), { now: 2000 });
    assert.equal(again.ok, true); assert.equal(again.stale, undefined);
    const stale = await loadBiochemistryReference(db({ ok: false, body: [] }), { now: 1000 + 6 * 60 * 1000 });
    assert.equal(stale.stale, true);
    clearBiochemistryReferenceCache();
    const down = await loadBiochemistryReference(db({ ok: false, body: {} }), { now: 1 });
    assert.equal(down.ok, false); assert.equal(down.status, 503);
    const empty = await loadBiochemistryReference(db({ ok: true, body: [] }), { now: 1 });
    assert.equal(empty.ok, false); assert.match(empty.error, /sql\/045/);
    clearBiochemistryReferenceCache();
  });
});

describe("urea and BUN are two analytes", () => {
  test("they share the same two stored rows", () => {
    const [urea, bun] = ["urea", "bun"].map((id) => ANALYTES.find((a) => a.id === id));
    assert.deepEqual([String(bun.adult), String(bun.paed)], [String(urea.adult), String(urea.paed)]);
  });
  const adult = { age_years: 30, sex: "female" }, child = { age_years: 5, sex: "female" };
  test("urea in mg/dL is not read as BUN", () => {
    const urea = one(adult, { analyte: "urea", value: 40, unit: "mg/dL" }), bun = one(adult, { analyte: "BUN", value: 40, unit: "mg/dL" });
    assert.equal(urea.analyte, "urea"); near(urea.value_in_reference_unit, 6.67);
    assert.equal(bun.analyte, "bun"); near(bun.value_in_reference_unit, 14.28);
    assert.equal(bun.status, "high"); assert.notEqual(urea.status, bun.status);
  });
  test("mmol/L gives what it gave before", () => {
    for (const analyte of ["urea", "bun"]) near(one(adult, { analyte, value: 6.7, unit: "mmol/L" }).value_in_reference_unit, 6.7);
    near(one(child, { analyte: "urea", value: 3.57, unit: "mmol/L" }).value_in_reference_unit, 10);
  });
  test("the conversion is shown and the result that was sent is kept", () => {
    const r = one(child, { analyte: "urea", value: 21.4, unit: "mg/dL" });
    assert.deepEqual(r.input, { value: 21.4, unit: "mg/dL" });
    assert.deepEqual(r.conversion.from, { analyte: "urea", value: 21.4, unit: "mg/dL" });
    assert.equal(r.conversion.to.analyte, "bun"); assert.equal(r.conversion.to.value, 10);
    assert.equal(r.conversion.formula, "BUN (mg/dL) = Urea (mg/dL) / 2.14");
    assert.equal(r.range_analyte, "bun"); assert.match(r.range.display, /\(as BUN\)$/);
    for (const same of [one(child, { analyte: "bun", value: 10, unit: "mg/dL" }), one(adult, { analyte: "urea", value: 5, unit: "mmol/L" })]) {
      assert.equal(same.conversion, undefined); assert.equal(same.range_analyte, undefined);
    }
  });
  test("a range can be asked for in the unit of the result", () => {
    const bun = d(biochemistryLookup({ ...child, analyte: "bun", unit: "mg/dL" }, ref)).ranges[0], urea = d(biochemistryLookup({ ...child, analyte: "urea", unit: "mg/dL" }, ref)).ranges[0];
    near(urea.range_in_requested_unit.max, bun.range_in_requested_unit.max * 2.14, 0.05);
  });
  test("a name that says both is refused, and both are listed with their units", () => {
    for (const analyte of ["urea/BUN", "Urea / blood urea nitrogen"]) assert.equal(one(adult, { analyte, value: 40, unit: "mg/dL" }).code, "unknown_analyte");
    const list = d(biochemistryAnalytes({}, ref)).analytes.filter((a) => ["urea", "bun"].includes(a.id));
    assert.deepEqual(list.map((a) => [a.id, [...a.accepted_units].sort()]), [["urea", ["mg/dl", "mmol/l"]], ["bun", ["mg/dl", "mmol/l"]]]);
  });
});
