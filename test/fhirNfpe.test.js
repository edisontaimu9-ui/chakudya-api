// $nutrition-assessment with interpretNfpe = true: one derived Observation from the grades the examiner entered.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { evaluateNutritionAssessment } from "../src/fhirAssessment.js";
import { indexNfpe } from "../src/nfpe.js";

const nfpeRef = indexNfpe(JSON.parse(readFileSync(new URL("../scripts/nfpe_reference_seed.json", import.meta.url), "utf8")));
const BASE = "https://x.test";
let n = 0;
const mk = (extra = {}) => ({ base: BASE, now: "2026-10-11T08:00:00.000Z", uuid: () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`, ...extra });
const P = (parameter) => ({ resourceType: "Parameters", parameter });
const part = (name, parts) => ({ name, part: parts });
const obs = (code, value) => part("observation", [{ name: "code", valueCode: code }, { name: "value", ...value }]);
const refs = (...rest) => P([{ name: "subject", valueString: "Patient/123" }, { name: "encounter", valueString: "Encounter/456" }, ...rest]);
const ok = (r) => { assert.equal(r.ok, true, JSON.stringify(r.outcome)); return r.body; };
const all = (b, t) => b.entry.map((e) => e.resource).filter((r) => r.resourceType === t);
const interp = (b) => all(b, "Observation").find((o) => o.code.text?.startsWith("NFPE interpretation"));
const comp = (o, text) => o.component.find((c) => c.code.text === text);
const notes = (b) => all(b, "OperationOutcome")[0]?.issue ?? [];

const NFPE = [obs("temple-muscle", { valueCode: "severe" }), obs("orbital-fat", { valueCode: "severe" }), obs("oedema", { valueInteger: 1 }), obs("pallor", { valueBoolean: true }), obs("glossitis", { valueBoolean: false })];

test("off by default: no interpretation Observation", () => {
  const b = ok(evaluateNutritionAssessment(refs(...NFPE), mk({ nfpeRef })));
  assert.equal(interp(b), undefined);
});

test("chronic context: two severe characteristics from the entered grades", () => {
  const b = ok(evaluateNutritionAssessment(refs(...NFPE, { name: "interpretNfpe", valueBoolean: true }, { name: "nfpeContext", valueCode: "chronic" }), mk({ nfpeRef })));
  const o = interp(b);
  assert.ok(o); assert.equal(o.status, "preliminary");
  assert.equal(comp(o, "Academy/ASPEN status").valueString, "severe_malnutrition_criteria_met");
  assert.equal(comp(o, "NFPE sites graded").valueInteger, 3);
  assert.match(comp(o, "Possible nutrition etiologies").valueString, /Iron deficiency \(1\)/);
  assert.equal(o.derivedFrom.length, 5); // every NFPE Observation read, including the sign recorded absent
  const urls = new Set(b.entry.map((e) => e.fullUrl));
  for (const d of o.derivedFrom) assert.ok(urls.has(d.reference));
  assert.match(o.note[0].text, /does not grade findings/);
  // the entered Observations are unchanged and still present
  assert.ok(all(b, "Observation").some((x) => x.code.coding?.some((c) => c.code === "temple-muscle" ) && x.valueCodeableConcept.coding[0].code === "severe"));
});

test("acute context: a moderate grade counts as severe; other ASPEN inputs are used", () => {
  const b = ok(evaluateNutritionAssessment(refs(obs("temple-muscle", { valueCode: "moderate" }), obs("rib-fat", { valueCode: "moderate" }),
    { name: "interpretNfpe", valueBoolean: true }, { name: "nfpeContext", valueCode: "acute" }, { name: "weightLossPercent", valueDecimal: 3 }, { name: "weightLossDays", valueInteger: 7 }), mk({ nfpeRef })));
  const o = interp(b);
  assert.equal(comp(o, "Academy/ASPEN status").valueString, "severe_malnutrition_criteria_met");
  assert.equal(comp(o, "Academy/ASPEN characteristics positive (minimum 2)").valueInteger, 3);
});

test("without nfpeContext the ASPEN part is skipped with a note; findings still interpreted", () => {
  const b = ok(evaluateNutritionAssessment(refs(...NFPE, { name: "interpretNfpe", valueBoolean: true }), mk({ nfpeRef })));
  const o = interp(b);
  assert.equal(comp(o, "Academy/ASPEN status"), undefined);
  assert.ok(comp(o, "Possible nutrition etiologies"));
  assert.ok(notes(b).some((i) => /nfpeContext/.test(i.diagnostics)));
});

test("warnings, not errors, when the reference is missing or there is nothing to interpret", () => {
  const noRef = ok(evaluateNutritionAssessment(refs(...NFPE, { name: "interpretNfpe", valueBoolean: true }), mk()));
  assert.equal(interp(noRef), undefined);
  assert.ok(notes(noRef).some((i) => i.severity === "warning" && /NFPE interpretation not produced/.test(i.diagnostics)));
  const none = ok(evaluateNutritionAssessment(refs(obs("weight", { valueQuantity: { value: 60, unit: "kg", system: "http://unitsofmeasure.org", code: "kg" } }), { name: "interpretNfpe", valueBoolean: true }), mk({ nfpeRef })));
  assert.equal(interp(none), undefined);
  assert.ok(notes(none).some((i) => /no NFPE site or sign/.test(i.diagnostics)));
});

test("interpretNfpe must be a boolean", () => {
  const r = evaluateNutritionAssessment(refs(...NFPE, { name: "interpretNfpe", valueString: "yes" }), mk({ nfpeRef }));
  assert.equal(r.ok, false); assert.equal(r.status, 400);
});
