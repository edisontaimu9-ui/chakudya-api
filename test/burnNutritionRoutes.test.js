// /burns routes through the Worker entry point. Supabase is faked: clinical_reference_values returns the seed rows.
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker from "../src/index.js";
import { clearBurnReferenceCache } from "../src/burnNutrition.js";

const seed = JSON.parse(readFileSync(new URL("../scripts/burn_reference_seed.json", import.meta.url), "utf8"));
const realFetch = globalThis.fetch;
globalThis.caches = { default: { match: async () => undefined, put: async () => {}, delete: async () => false } };
let tableMode = "seed";
let tableReads = 0;
before(() => {
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes("/clinical_reference_values")) {
      tableReads++;
      if (tableMode === "down") return new Response("{}", { status: 404, headers: { "Content-Type": "application/json" } });
      const rows = tableMode === "empty" ? [] : seed;
      return new Response(JSON.stringify(rows), { status: 200, headers: { "Content-Type": "application/json", "Content-Range": `0-${rows.length}/${rows.length}` } });
    }
    return new Response("[]", { status: 200, headers: { "Content-Type": "application/json", "Content-Range": "0-0/0" } });
  };
});
after(() => { globalThis.fetch = realFetch; });
beforeEach(() => { clearBurnReferenceCache(); tableMode = "seed"; tableReads = 0; });

const kv = new Map();
const env = { SUPABASE_URL: "https://x.supabase.co", SUPABASE_KEY: "svc", ADMIN_API_KEY: "root-secret", RATE_LIMIT_KV: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, v); } } };
const ctx = { waitUntil: () => {} };
let ip = 10;
const call = (method, path, body, token = "root-secret") =>
  worker.fetch(new Request("https://api.test" + path, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json", "CF-Connecting-IP": `10.8.${Math.floor(ip / 250)}.${ip++ % 250}` },
    body: body ? JSON.stringify(body) : undefined,
  }), env, ctx);
const read = async (res) => ({ status: res.status, body: await res.json() });

describe("/burns", () => {
  test("needs a key; method and path checks", async () => {
    assert.equal((await call("POST", "/burns/fluid-resuscitation", { weight_kg: 70, tbsa_burned_percent: 40 }, null)).status, 401);
    assert.equal((await call("GET", "/burns/reference", null, null)).status, 401);
    assert.equal((await call("GET", "/burns/energy")).status, 405);
    assert.equal((await call("POST", "/burns/reference", {})).status, 405);
    assert.equal((await call("POST", "/burns/nope", {})).status, 404);
  });

  test("calculators read the stored rows", async () => {
    const f = await read(await call("POST", "/burns/fluid-resuscitation", { weight_kg: 70, tbsa_burned_percent: 40 }));
    assert.equal(f.status, 200); assert.equal(f.body.data.total_24h_ml, 11200); assert.match(f.body.data.citation, /Baxter/);
    const p = await read(await call("POST", "/burns/protein", { tbsa_burned_percent: 35, weight_kg: 70 }));
    assert.deepEqual(p.body.data.total_grams_per_day_range, { low: 105, high: 140 });
    const e = await read(await call("POST", "/burns/energy", { weight_kg: 70, height_cm: 170, age_years: 35, sex: "male", tbsa_burned_percent: 20, kcal_intake_past_24h: 1500, body_temp_c: 37.5, days_post_burn: 3 }));
    assert.equal(e.body.data.toronto_ree_kcal, 1854);
    for (const [path, body] of [["nitrogen-balance", { protein_intake_g: 100, uun_g: 10 }], ["micronutrients", { tbsa_burned_percent: 30 }], ["glycemic-targets", {}], ["maintenance-fluid", { weight_kg: 15 }],
      ["indirect-calorimetry", { vo2_ml_per_min: 250, vco2_ml_per_min: 200 }], ["pediatric-equations", { sex: "male", age_years: 5, weight_kg: 18 }], ["pharmacology", {}]]) {
      assert.equal((await call("POST", `/burns/${path}`, body)).status, 200, path);
    }
  });

  test("the table is read once, not on every call", async () => {
    await call("POST", "/burns/maintenance-fluid", { weight_kg: 10 }); await call("POST", "/burns/maintenance-fluid", { weight_kg: 12 });
    assert.equal(tableReads, 1);
  });

  test("validation errors are 400", async () => {
    const r = await read(await call("POST", "/burns/fluid-resuscitation", { weight_kg: 70 }));
    assert.equal(r.status, 400); assert.match(r.body.message ?? r.body.error ?? JSON.stringify(r.body), /tbsa_burned_percent/);
    assert.equal((await call("POST", "/burns/energy", { weight_kg: 70, height_cm: 170, age_years: 35, sex: "male" })).status, 400);
  });

  test("an empty or unreadable table is a 503, not hardcoded numbers", async () => {
    tableMode = "empty";
    assert.equal((await call("POST", "/burns/fluid-resuscitation", { weight_kg: 70, tbsa_burned_percent: 40 })).status, 503);
    clearBurnReferenceCache(); tableMode = "down";
    const r = await read(await call("GET", "/burns/reference"));
    assert.equal(r.status, 503); assert.match(JSON.stringify(r.body), /039_add_clinical_reference_values/);
  });

  test("reference lists sections and returns one section", async () => {
    const all = await read(await call("GET", "/burns/reference"));
    assert.equal(all.status, 200); assert.ok(all.body.data.sections.includes("holliday_segar"));
    const one = await read(await call("GET", "/burns/reference?section=glycemic"));
    assert.equal(one.body.data.rows[0].item_key, "targets");
    assert.equal((await call("GET", "/burns/reference?section=nope")).status, 400);
  });
});
