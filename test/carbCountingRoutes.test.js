// /carb-counting routes through the Worker entry point. Supabase is faked: clinical_reference_values returns the seed rows.
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker from "../src/index.js";
import { clearCarbCountingReferenceCache } from "../src/carbCounting.js";

const seed = JSON.parse(readFileSync(new URL("../scripts/carb_counting_reference_seed.json", import.meta.url), "utf8"));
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
beforeEach(() => { clearCarbCountingReferenceCache(); tableMode = "seed"; });

const kv = new Map();
const env = { SUPABASE_URL: "https://x.supabase.co", SUPABASE_KEY: "svc", ADMIN_API_KEY: "root-secret", RATE_LIMIT_KV: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, v); } } };
const ctx = { waitUntil: () => {} };
let ip = 10;
const call = (method, path, body, token = "root-secret") =>
  worker.fetch(new Request("https://api.test" + path, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json", "CF-Connecting-IP": `10.9.${Math.floor(ip / 250)}.${ip++ % 250}` },
    body: body ? JSON.stringify(body) : undefined,
  }), env, ctx);
const read = async (res) => ({ status: res.status, body: await res.json() });

describe("/carb-counting", () => {
  test("needs a key; method and path checks", async () => {
    assert.equal((await call("POST", "/carb-counting/insulin-dose", { total_carb_g: 50, icr_units_per_10g: 1 }, null)).status, 401);
    assert.equal((await call("GET", "/carb-counting/foods", null, null)).status, 401);
    assert.equal((await call("GET", "/carb-counting/insulin-dose")).status, 405);
    assert.equal((await call("POST", "/carb-counting/foods", {})).status, 405);
    assert.equal((await call("POST", "/carb-counting/reference", {})).status, 405);
    assert.equal((await call("POST", "/carb-counting/nope", {})).status, 404);
    assert.equal((await call("POST", "/carb-counting/constructor", {})).status, 404);
  });
  test("calculators read the stored rows", async () => {
    const c = await read(await call("POST", "/carb-counting/carbohydrate-content", { carb_per_100g: 60, portion_weight_g: 150 }));
    assert.equal(c.status, 200); assert.equal(c.body.data.carb_in_portion_g, 90); assert.match(c.body.data.citation, /UK diabetes network/);
    const i = await read(await call("POST", "/carb-counting/insulin-dose", { total_carb_g: 50, icr_units_per_10g: 1, current_bg_mmol_l: 12, target_bg_low_mmol_l: 6, target_bg_high_mmol_l: 8 }));
    assert.equal(i.status, 200); assert.equal(i.body.data.total_qa_dose_units, 7);
  });
  test("reference lookups, with query filters", async () => {
    const f = await read(await call("GET", "/carb-counting/foods?list=does_not_affect_blood_glucose"));
    assert.equal(f.status, 200); assert.equal(f.body.data.does_not_affect_blood_glucose.length, 14); assert.equal(f.body.data.affects_blood_glucose, undefined);
    assert.equal((await read(await call("GET", "/carb-counting/handy-measures"))).body.data.handy_measures.length, 12);
    const t = await read(await call("GET", "/carb-counting/insulin-types?category=quick_acting"));
    assert.equal(t.body.data.quick_acting_insulins.length, 4); assert.equal(t.body.data.background_insulins, undefined);
    const a = await read(await call("GET", "/carb-counting/dose-adjustment?section=dose_adjustment_checklist"));
    assert.equal(a.body.data.dose_adjustment_checklist.length, 6);
    assert.equal((await call("GET", "/carb-counting/foods?list=nope")).status, 400);
  });
  test("bad input is a 400, bad JSON is a 400", async () => {
    assert.equal((await call("POST", "/carb-counting/insulin-dose", {})).status, 400);
    assert.equal((await call("POST", "/carb-counting/carbohydrate-content", { carb_per_100g: 20 })).status, 400);
    const raw = await worker.fetch(new Request("https://api.test/carb-counting/insulin-dose", { method: "POST", headers: { Authorization: "Bearer root-secret", "Content-Type": "application/json", "CF-Connecting-IP": "10.9.9.9" }, body: "{" }), env, ctx);
    assert.equal(raw.status, 400);
  });
  test("reference catalog and section", async () => {
    const c = await read(await call("GET", "/carb-counting/reference"));
    assert.equal(c.status, 200); assert.ok(c.body.data.sections.includes("handy_measure"));
    assert.equal((await read(await call("GET", "/carb-counting/reference?section=weighing_rule"))).body.data.rows.length, 3);
    assert.equal((await call("GET", "/carb-counting/reference?section=nope")).status, 400);
  });
  test("an empty or unreadable table is a 503 that names the SQL file", async () => {
    tableMode = "empty";
    const e = await read(await call("POST", "/carb-counting/carbohydrate-content", { carb_per_100g: 20, portion_weight_g: 100 }));
    assert.equal(e.status, 503); assert.match(JSON.stringify(e.body), /042_add_carb_counting_reference_values/);
    clearCarbCountingReferenceCache(); tableMode = "down";
    assert.equal((await call("GET", "/carb-counting/reference")).status, 503);
  });
});
