// /refeeding routes through the Worker entry point. Supabase is faked: clinical_reference_values returns the seed rows.
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker from "../src/index.js";
import { clearRefeedingReferenceCache } from "../src/refeedingNutrition.js";

const seed = JSON.parse(readFileSync(new URL("../scripts/refeeding_reference_seed.json", import.meta.url), "utf8"));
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
beforeEach(() => { clearRefeedingReferenceCache(); tableMode = "seed"; });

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

describe("/refeeding", () => {
  test("needs a key; method and path checks", async () => {
    assert.equal((await call("POST", "/refeeding/risk-adult", { bmi: 15 }, null)).status, 401);
    assert.equal((await call("GET", "/refeeding/reference", null, null)).status, 401);
    assert.equal((await call("GET", "/refeeding/initiation")).status, 405);
    assert.equal((await call("POST", "/refeeding/reference", {})).status, 405);
    assert.equal((await call("POST", "/refeeding/nope", {})).status, 404);
  });
  test("calculators read the stored rows", async () => {
    const a = await read(await call("POST", "/refeeding/risk-adult", { bmi: 15, caloric_intake_level: "moderate" }));
    assert.equal(a.status, 200); assert.equal(a.body.data.overallRisk, "significant"); assert.match(a.body.data.citation, /da Silva/);
    const p = await read(await call("POST", "/refeeding/risk-pediatric", { low_intake_days: 7 }));
    assert.equal(p.body.data.criteria[0].level, "moderate");
    const s = await read(await call("POST", "/refeeding/severity", { potassium_baseline: 4, potassium_current: 3 }));
    assert.equal(s.body.data.severityClassification, "moderate");
    const i = await read(await call("POST", "/refeeding/initiation", { population: "adult", weight_kg: 50 }));
    assert.deepEqual(i.body.data.initialCalories.rangeTotalKcalFirst24h, [500, 1000]);
  });
  test("bad input is a 400, bad JSON is a 400", async () => {
    assert.equal((await call("POST", "/refeeding/risk-adult", {})).status, 400);
    assert.equal((await call("POST", "/refeeding/initiation", { population: "adult" })).status, 400);
    const raw = await worker.fetch(new Request("https://api.test/refeeding/severity", { method: "POST", headers: { Authorization: "Bearer root-secret", "Content-Type": "application/json", "CF-Connecting-IP": "10.9.9.9" }, body: "{" }), env, ctx);
    assert.equal(raw.status, 400);
  });
  test("reference catalog and section", async () => {
    const c = await read(await call("GET", "/refeeding/reference"));
    assert.equal(c.status, 200); assert.ok(c.body.data.sections.includes("adult_bmi"));
    assert.equal((await read(await call("GET", "/refeeding/reference?section=adult_bmi"))).body.data.rows.length, 2);
    assert.equal((await call("GET", "/refeeding/reference?section=nope")).status, 400);
  });
  test("an empty or unreadable table is a 503 that names the SQL file", async () => {
    tableMode = "empty";
    const e = await read(await call("POST", "/refeeding/risk-adult", { bmi: 15 }));
    assert.equal(e.status, 503); assert.match(JSON.stringify(e.body), /040_add_refeeding_reference_values/);
    clearRefeedingReferenceCache(); tableMode = "down";
    assert.equal((await call("GET", "/refeeding/reference")).status, 503);
  });
});
