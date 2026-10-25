// /data-quality routes through the Worker entry point. The WHO reference read is faked empty: unit, range and consistency checks need no reference rows.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

const realFetch = globalThis.fetch;
globalThis.caches = { default: { match: async () => undefined, put: async () => {}, delete: async () => false } };
let reads = [];
before(() => { globalThis.fetch = async (url) => { reads.push(String(url)); return new Response("[]", { status: 200, headers: { "Content-Type": "application/json", "Content-Range": "0-0/0" } }); }; });
after(() => { globalThis.fetch = realFetch; });

const kv = new Map();
const env = { SUPABASE_URL: "https://x.supabase.co", SUPABASE_KEY: "svc", ADMIN_API_KEY: "root-secret", RATE_LIMIT_KV: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, v); } } };
const ctx = { waitUntil: () => {} };
let ip = 10;
const call = (method, path, body, token = "root-secret") =>
  worker.fetch(new Request("https://api.test" + path, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json", "CF-Connecting-IP": `10.6.${Math.floor(ip / 250)}.${ip++ % 250}` },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  }), env, ctx);
const read = async (res) => ({ status: res.status, body: await res.json() });

const records = [
  { id: "a", sex: "F", age_months: 30, weight_kg: 12.1, height_cm: 90 },
  { id: "b", sex: "M", age_months: 30, weight_kg: 12000, height_cm: 91 },
  { id: "a", sex: "F", age_months: 30, weight_kg: 12.1, height_cm: 90 },
];
const columns = { age_months: { variable: "age-years", unit: "mo" }, weight_kg: { variable: "weight", unit: "kg" }, height_cm: { variable: "height", unit: "cm" } };

describe("/data-quality", () => {
  test("every route needs a key", async () => {
    assert.equal((await call("POST", "/data-quality/audit", {}, null)).status, 401);
    assert.equal((await call("GET", "/data-quality/reference", undefined, null)).status, 401);
  });
  test("method checks and unknown paths", async () => {
    assert.equal((await call("GET", "/data-quality/audit")).status, 405);
    assert.equal((await call("POST", "/data-quality/reference", {})).status, 405);
    assert.equal((await call("GET", "/data-quality/nothing")).status, 404);
  });
  test("reference sections", async () => {
    const all = await read(await call("GET", "/data-quality/reference"));
    assert.equal(all.status, 200);
    assert.deepEqual(all.body.data.sections, ["checks", "survey_indicators", "input", "limits"]);
    assert.equal((await read(await call("GET", "/data-quality/reference?section=limits"))).body.data.limits.max_records, 2000);
    assert.equal((await call("GET", "/data-quality/reference?section=nope")).status, 400);
  });
  test("audit: a unit error, a duplicate, and a clear message for bad input", async () => {
    const r = await read(await call("POST", "/data-quality/audit", { records, columns }));
    assert.equal(r.status, 200);
    const codes = r.body.data.issues.map((i) => i.code);
    assert.ok(codes.includes("out_of_range")); assert.ok(codes.includes("duplicate_record"));
    assert.deepEqual(r.body.data.suspected_unit_errors[0].would_be_plausible_in, ["g"]);
    assert.equal(r.body.data.summary.records, 3);
    assert.equal((await call("POST", "/data-quality/audit", "{nope")).status, 400);
    const e = await read(await call("POST", "/data-quality/audit", { records: [] }));
    assert.equal(e.status, 400);
  });
  test("a WHO reference read that finds nothing does not fail the audit", async () => {
    const before = reads.length;
    const r = await read(await call("POST", "/data-quality/audit", { records, columns }));
    assert.equal(r.status, 200);
    assert.ok(reads.length > before, "the WHO tables were read");
    assert.ok(reads.some((u) => u.includes("/who_weight_for_age")), "weight-for-age rows were requested");
  });
  test("the root lists the routes", async () => {
    const r = await read(await call("GET", "/"));
    assert.match(r.body.data.version, /^1\.\d+\.\d+$/);
    assert.ok(JSON.stringify(r.body.data).includes("POST /data-quality/audit"));
  });
});
