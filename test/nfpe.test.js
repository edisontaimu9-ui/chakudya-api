// NFPE: interpretation logic and /nfpe routes through the Worker entry point. Supabase is faked: clinical_reference_values returns the seed.
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker from "../src/index.js";
import { indexNfpe, nfpeInterpret, nfpeFindings, nfpeSites, nfpeAspen, clearNfpeReferenceCache } from "../src/nfpe.js";

const seed = JSON.parse(readFileSync(new URL("../scripts/nfpe_reference_seed.json", import.meta.url), "utf8"));
const ref = indexNfpe(seed);
const ok = (r) => { assert.equal(r.ok, true, r.error); return r.data; };

describe("seed", () => {
  test("sections are complete", () => {
    for (const k of ["energy_intake", "weight_loss", "body_fat", "muscle_mass", "fluid_accumulation", "grip_strength", "rule"]) assert.ok(ref.aspen[k], k);
    assert.ok(ref.findings.length >= 80);
    assert.equal(new Set(ref.findings.map((f) => f.key)).size, ref.findings.length);
    for (const f of ref.findings) { assert.ok(f.value.nutrition_etiologies.length > 0, f.key); assert.ok(f.value.abnormal_finding, f.key); }
    assert.ok(ref.systems.some((s) => s.key === "neurologic"));
  });
});

describe("GET handlers", () => {
  test("sites filter by domain", () => {
    const d = ok(nfpeSites({ domain: "fluid" }, ref));
    assert.deepEqual(d.sites.map((s) => s.key), ["edema"]);
    assert.equal(nfpeSites({ domain: "x" }, ref).ok, false);
    assert.equal(ok(nfpeSites({}, ref)).count, ref.sites.length);
  });
  test("findings by etiology, text and system", () => {
    const vitA = ok(nfpeFindings({ etiology: "vitamin A" }, ref));
    assert.ok(vitA.count >= 6 && vitA.findings.every((f) => f.nutrition_etiologies.some((e) => /vitamin a/i.test(e))));
    assert.ok(ok(nfpeFindings({ q: "bitot" }, ref)).findings.length === 1);
    assert.ok(ok(nfpeFindings({ system: "eyes" }, ref)).findings.every((f) => f.system === "eyes"));
    assert.equal(nfpeFindings({ system: "nope" }, ref).ok, false);
  });
  test("aspen by context", () => {
    const a = ok(nfpeAspen({ context: "chronic" }, ref));
    assert.equal(a.characteristics.energy_intake.contexts.chronic.severe.text, "≤75% of estimated energy requirement for ≥1 month");
    assert.equal(nfpeAspen({ context: "x" }, ref).ok, false);
  });
});

describe("interpret: ASPEN", () => {
  const run = (context, aspen, extra = {}) => ok(nfpeInterpret({ context, aspen, ...extra }, ref)).aspen;
  test("acute: two severe characteristics -> severe", () => {
    const a = run("acute", { energy_intake_pct: 40, energy_intake_days: 6, weight_loss_pct: 3, weight_loss_days: 7 });
    assert.equal(a.status, "severe_malnutrition_criteria_met"); assert.equal(a.characteristics_severe, 2);
  });
  test("acute: weight loss 1-2%/week is non-severe, >2% severe", () => {
    assert.equal(run("acute", { weight_loss_pct: 1.5, weight_loss_days: 7, energy_intake_pct: 60, energy_intake_days: 8 }).status, "non_severe_malnutrition_criteria_met");
    assert.equal(run("acute", { weight_loss_pct: 2.5, weight_loss_days: 5 }).characteristics.find((c) => c.characteristic === "weight_loss").classification, "severe");
  });
  test("chronic: energy and weight bands", () => {
    const a = run("chronic", { energy_intake_pct: 70, energy_intake_days: 35, weight_loss_pct: 11, weight_loss_days: 150 });
    assert.equal(a.characteristics.find((c) => c.characteristic === "energy_intake").classification, "severe"); // ≤75% for ≥1 month
    assert.equal(a.characteristics.find((c) => c.characteristic === "weight_loss").classification, "severe"); // >10% in 6 months
    assert.equal(a.status, "severe_malnutrition_criteria_met");
  });
  test("social: 3-month intake rule and 7.5%/3 months", () => {
    assert.equal(run("social", { energy_intake_pct: 70, energy_intake_days: 60, weight_loss_pct: 1, weight_loss_days: 30 }).status, "criteria_not_met");
    const a = run("social", { energy_intake_pct: 70, energy_intake_days: 95, weight_loss_pct: 8, weight_loss_days: 80 });
    assert.equal(a.status, "non_severe_malnutrition_criteria_met"); // one severe + one non-severe does not reach two severe
    assert.equal(a.characteristics.find((c) => c.characteristic === "weight_loss").classification, "severe");
    assert.equal(a.characteristics.find((c) => c.characteristic === "energy_intake").classification, "non_severe");
  });
  test("physical grades use the context's severe column", () => {
    const acute = run("acute", { body_fat: "moderate", muscle_mass: "moderate" });
    assert.equal(acute.status, "severe_malnutrition_criteria_met");
    const chronic = run("chronic", { body_fat: "moderate", muscle_mass: "moderate" });
    assert.equal(chronic.status, "non_severe_malnutrition_criteria_met");
    assert.equal(run("chronic", { body_fat: "severe", muscle_mass: "severe" }).status, "severe_malnutrition_criteria_met");
    assert.equal(run("acute", { fluid_accumulation: "mild", grip_strength_reduced: true }).status, "non_severe_malnutrition_criteria_met");
  });
  test("one characteristic is insufficient; none positive is not met", () => {
    assert.equal(run("acute", { body_fat: "severe" }).status, "insufficient_data");
    assert.equal(run("acute", { body_fat: "none", muscle_mass: "none" }).status, "criteria_not_met");
  });
  test("derives physical characteristics from site grades", () => {
    const d = ok(nfpeInterpret({ context: "chronic", sites: [{ site: "temporalis_muscle", grade: "severe" }, { site: "orbital_fat", grade: "severe" }] }, ref));
    assert.equal(d.aspen.status, "severe_malnutrition_criteria_met");
    assert.equal(d.sites.flagged, 2);
  });
  test("validation", () => {
    assert.equal(nfpeInterpret({}, ref).ok, false);
    assert.equal(nfpeInterpret({ aspen: { body_fat: "severe" } }, ref).ok, false); // context missing
    assert.equal(nfpeInterpret({ context: "acute", aspen: { energy_intake_pct: 50 } }, ref).ok, false);
    assert.equal(nfpeInterpret({ context: "acute", aspen: { body_fat: "huge" } }, ref).ok, false);
    assert.equal(nfpeInterpret({ context: "weird", aspen: {} }, ref).ok, false);
    assert.equal(nfpeInterpret({ sites: [{ site: "elbow", grade: "severe" }] }, ref).ok, false);
    assert.equal(nfpeInterpret({ sites: [{ site: "edema", grade: "huge" }] }, ref).ok, false);
  });
});

describe("interpret: sites and findings", () => {
  test("site descriptors", () => {
    const d = ok(nfpeInterpret({ sites: [{ site: "edema", grade: "mild" }, { site: "calf", grade: "normal" }].slice(0, 1) }, ref));
    assert.match(d.sites.results[0].printed_descriptor, /Mild to moderate pitting/);
  });
  test("findings by key and text rank the etiologies", () => {
    const d = ok(nfpeInterpret({ findings: [{ system: "eyes", text: "Bitot spots" }, { text: "night blindness" }, { key: "skin.pallor" }, "spoon-shaped nails (koilonychia)"] }, ref)).findings;
    assert.equal(d.matched, 4);
    const vitA = d.possible_nutrition_etiologies.find((e) => e.etiology === "Vitamin A deficiency");
    assert.equal(vitA.supporting_findings, 2);
    assert.equal(d.possible_nutrition_etiologies[0].supporting_findings, 2); // vitamin A and iron tie at 2, listed alphabetically
    const iron = d.possible_nutrition_etiologies.find((e) => e.etiology === "Iron deficiency");
    assert.equal(iron.supporting_findings, 2);
    assert.ok(d.nonnutritional_causes_to_exclude.includes("Pterygium"));
  });
  test("unmatched and bad input", () => {
    const d = ok(nfpeInterpret({ findings: [{ text: "zzzz qqqq" }] }, ref)).findings;
    assert.equal(d.matched, 0); assert.equal(d.unmatched.length, 1);
    assert.equal(nfpeInterpret({ findings: [{ key: "nope" }] }, ref).ok, false);
    assert.equal(nfpeInterpret({ findings: [{ system: "zz", text: "pallor" }] }, ref).ok, false);
    assert.equal(nfpeInterpret({ findings: [] }, ref).ok, false);
  });
});

describe("/nfpe routes", () => {
  const realFetch = globalThis.fetch;
  globalThis.caches = { default: { match: async () => undefined, put: async () => {}, delete: async () => false } };
  let tableMode = "seed";
  before(() => {
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.includes("/clinical_reference_values")) {
        if (tableMode === "down") return new Response("{}", { status: 404, headers: { "Content-Type": "application/json" } });
        const rows = tableMode === "empty" ? [] : seed;
        return new Response(JSON.stringify(rows), { status: 200, headers: { "Content-Type": "application/json", "Content-Range": `0-${rows.length}/${rows.length}` } });
      }
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json", "Content-Range": "0-0/0" } });
    };
  });
  after(() => { globalThis.fetch = realFetch; });
  beforeEach(() => { clearNfpeReferenceCache(); tableMode = "seed"; });
  const kv = new Map();
  const env = { SUPABASE_URL: "https://x.supabase.co", SUPABASE_KEY: "svc", ADMIN_API_KEY: "root-secret", RATE_LIMIT_KV: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, v); } } };
  const ctx = { waitUntil: () => {} };
  let ip = 10;
  const call = (method, path, body, token = "root-secret") =>
    worker.fetch(new Request("https://api.test" + path, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json", "CF-Connecting-IP": `10.9.${Math.floor(ip / 250)}.${ip++ % 250}` }, body: body ? JSON.stringify(body) : undefined }), env, ctx);
  const read = async (res) => ({ status: res.status, body: await res.json() });

  test("needs a key; method and path checks", async () => {
    assert.equal((await call("POST", "/nfpe/interpret", { findings: ["pallor"] }, null)).status, 401);
    assert.equal((await call("GET", "/nfpe/sites", null, null)).status, 401);
    assert.equal((await call("GET", "/nfpe/interpret")).status, 405);
    assert.equal((await call("POST", "/nfpe/sites", {})).status, 405);
    assert.equal((await call("POST", "/nfpe/reference", {})).status, 405);
    assert.equal((await call("POST", "/nfpe/nope", {})).status, 404);
    assert.equal((await call("POST", "/nfpe/constructor", {})).status, 404);
  });
  test("interpret, lookups and reference", async () => {
    const r = await read(await call("POST", "/nfpe/interpret", { context: "chronic", aspen: { body_fat: "severe", muscle_mass: "severe" }, findings: [{ text: "pallor" }] }));
    assert.equal(r.status, 200); assert.equal(r.body.data.aspen.status, "severe_malnutrition_criteria_met");
    assert.equal((await read(await call("GET", "/nfpe/sites?domain=muscle"))).body.data.sites.length > 5, true);
    assert.equal((await read(await call("GET", "/nfpe/findings?etiology=zinc"))).body.data.count >= 4, true);
    assert.equal((await read(await call("GET", "/nfpe/systems"))).body.data.count, ref.systems.length);
    assert.equal((await read(await call("GET", "/nfpe/aspen?context=acute"))).status, 200);
    const c = await read(await call("GET", "/nfpe/reference"));
    assert.equal(c.status, 200); assert.equal(c.body.data.sections.findings, ref.findings.length);
    assert.equal((await call("POST", "/nfpe/interpret", "{")).status, 400);
    assert.equal((await call("GET", "/nfpe/aspen?context=zz")).status, 400);
  });
  test("table missing or empty gives 503", async () => {
    tableMode = "down"; assert.equal((await call("GET", "/nfpe/sites")).status, 503);
    clearNfpeReferenceCache(); tableMode = "empty"; assert.equal((await call("GET", "/nfpe/sites")).status, 503);
  });
});
