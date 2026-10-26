// /malnutrition routes through the Worker entry point. The WHO reference read is faked empty: supplied z-scores need no reference rows.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

const realFetch = globalThis.fetch;
globalThis.caches = { default: { match: async () => undefined, put: async () => {}, delete: async () => false } };
before(() => { globalThis.fetch = async () => new Response("[]", { status: 200, headers: { "Content-Type": "application/json", "Content-Range": "0-0/0" } }); });
after(() => { globalThis.fetch = realFetch; });

const kv = new Map();
const env = { SUPABASE_URL: "https://x.supabase.co", SUPABASE_KEY: "svc", ADMIN_API_KEY: "root-secret", RATE_LIMIT_KV: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, v); } } };
const ctx = { waitUntil: () => {} };
let ip = 10;
const call = (method, path, body, token = "root-secret") =>
  worker.fetch(new Request("https://api.test" + path, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json", "CF-Connecting-IP": `10.5.${Math.floor(ip / 250)}.${ip++ % 250}` },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  }), env, ctx);
const read = async (res) => ({ status: res.status, body: await res.json() });

const records = Array.from({ length: 50 }, (_, i) => ({ sex: i % 2 ? "F" : "M", age_months: 6 + (i % 50), haz: i < 15 ? -2.5 : -0.5, whz: i < 5 ? -3.5 : 0 }));
const columns = { sex: { variable: "sex" }, age_months: { variable: "age-years", unit: "mo" } };
const body = { records, columns, z_columns: { haz: "haz", whz: "whz" } };

describe("/malnutrition", () => {
  test("every route needs a key", async () => {
    assert.equal((await call("POST", "/malnutrition/analyse", {}, null)).status, 401);
    assert.equal((await call("GET", "/malnutrition/reference", undefined, null)).status, 401);
  });
  test("method checks and unknown paths", async () => {
    assert.equal((await call("GET", "/malnutrition/analyse")).status, 405);
    assert.equal((await call("POST", "/malnutrition/reference", {})).status, 405);
    assert.equal((await call("GET", "/malnutrition/nothing")).status, 404);
  });
  test("reference sections", async () => {
    const all = await read(await call("GET", "/malnutrition/reference"));
    assert.equal(all.status, 200);
    assert.deepEqual(all.body.data.sections, ["indicators", "acute_malnutrition", "thresholds", "anthropometric_failure", "input", "limits"]);
    assert.equal((await read(await call("GET", "/malnutrition/reference?section=thresholds"))).body.data.thresholds.muac_cm.severe_below, 11.5);
    assert.equal((await call("GET", "/malnutrition/reference?section=nope")).status, 400);
  });
  test("analyse: prevalence from supplied z-scores", async () => {
    const r = await read(await call("POST", "/malnutrition/analyse", body));
    assert.equal(r.status, 200);
    assert.equal(r.body.data.indicators.stunting.cases, 15);
    assert.equal(r.body.data.indicators.stunting.percent, 30);
    assert.equal(r.body.data.indicators.wasting.cases, 5);
    assert.equal(r.body.data.indicators.stunting.public_health_significance.level, "very high");
  });
  test("analyse: bad JSON, no usable children and a bad option are 400", async () => {
    assert.equal((await call("POST", "/malnutrition/analyse", "{nope")).status, 400);
    assert.equal((await call("POST", "/malnutrition/analyse", { records: [{ a: 1 }] })).status, 400);
    assert.equal((await call("POST", "/malnutrition/analyse", { ...body, options: { age_range: [9, 3] } })).status, 400);
  });
  test("the root lists the routes", async () => {
    const r = await read(await call("GET", "/"));
    assert.match(r.body.data.version, /^1\.\d+\.\d+$/);
    assert.ok(JSON.stringify(r.body.data).includes("POST /malnutrition/analyse"));
  });
});
