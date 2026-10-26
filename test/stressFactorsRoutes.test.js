// /stress-factors routes through the Worker entry point. Supabase is faked: clinical_reference_values returns the seed rows.
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker from "../src/index.js";
import { clearStressFactorReferenceCache } from "../src/stressFactors.js";

const seed = JSON.parse(readFileSync(new URL("../scripts/stress_factor_reference_seed.json", import.meta.url), "utf8"));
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
beforeEach(() => { clearStressFactorReferenceCache(); tableMode = "seed"; });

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

describe("/stress-factors", () => {
  test("needs a key; method and path checks", async () => {
    assert.equal((await call("POST", "/stress-factors/fever", { ree_kcal_per_day: 1500, body_temp_c: 39 }, null)).status, 401);
    assert.equal((await call("GET", "/stress-factors/conditions", null, null)).status, 401);
    assert.equal((await call("GET", "/stress-factors/harris-benedict")).status, 405);
    assert.equal((await call("POST", "/stress-factors/conditions", {})).status, 405);
    assert.equal((await call("POST", "/stress-factors/reference", {})).status, 405);
    assert.equal((await call("POST", "/stress-factors/nope", {})).status, 404);
    assert.equal((await call("POST", "/stress-factors/constructor", {})).status, 404);
  });
  test("calculators read the stored rows", async () => {
    const h = await read(await call("POST", "/stress-factors/harris-benedict", { sex: "male", weight_kg: 70, height_cm: 175, age_years: 40, stress_factor: 1.2 }));
    assert.equal(h.status, 200); assert.equal(h.body.data.bee_kcal_per_day, 1636); assert.match(h.body.data.citation, /Barak/);
    const f = await read(await call("POST", "/stress-factors/fever", { ree_kcal_per_day: 1500, body_temp_c: 39 }));
    assert.equal(f.body.data.adjusted_ree_kcal_per_day, 1890);
  });
  test("tables", async () => {
    const all = await read(await call("GET", "/stress-factors/conditions"));
    assert.equal(all.status, 200); assert.equal(all.body.data.conditions.length, 26);
    const one = await read(await call("GET", "/stress-factors/conditions?condition_key=cva"));
    assert.equal(one.body.data.factor_low, 1.05);
    assert.equal((await call("GET", "/stress-factors/conditions?condition_key=nope")).status, 400);
    const a = await read(await call("GET", "/stress-factors/adjustments"));
    assert.equal(a.body.data.ventilation.factor, 0.95);
  });
  test("bad input is a 400, bad JSON is a 400", async () => {
    assert.equal((await call("POST", "/stress-factors/harris-benedict", {})).status, 400);
    assert.equal((await call("POST", "/stress-factors/fever", { ree_kcal_per_day: 1500 })).status, 400);
    const raw = await worker.fetch(new Request("https://api.test/stress-factors/fever", { method: "POST", headers: { Authorization: "Bearer root-secret", "Content-Type": "application/json", "CF-Connecting-IP": "10.8.9.9" }, body: "{" }), env, ctx);
    assert.equal(raw.status, 400);
  });
  test("reference catalog and section", async () => {
    const c = await read(await call("GET", "/stress-factors/reference"));
    assert.equal(c.status, 200); assert.ok(c.body.data.sections.includes("stress_factor"));
    assert.equal((await read(await call("GET", "/stress-factors/reference?section=fever"))).body.data.rows.length, 2);
    assert.equal((await call("GET", "/stress-factors/reference?section=nope")).status, 400);
  });
  test("an empty or unreadable table is a 503 that names the SQL file", async () => {
    tableMode = "empty";
    const e = await read(await call("POST", "/stress-factors/fever", { ree_kcal_per_day: 1500, body_temp_c: 39 }));
    assert.equal(e.status, 503); assert.match(JSON.stringify(e.body), /041_add_stress_factor_reference_values/);
    clearStressFactorReferenceCache(); tableMode = "down";
    assert.equal((await call("GET", "/stress-factors/reference")).status, 503);
  });
});
