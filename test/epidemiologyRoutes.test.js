// /epidemiology routes through the Worker entry point. The engine reads no database, so fetch is never used.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

const realFetch = globalThis.fetch;
globalThis.caches = { default: { match: async () => undefined, put: async () => {}, delete: async () => false } };
let fetched = 0;
before(() => { globalThis.fetch = async () => { fetched++; return new Response("[]", { status: 200, headers: { "Content-Type": "application/json", "Content-Range": "0-0/0" } }); }; });
after(() => { globalThis.fetch = realFetch; });

const kv = new Map();
const env = { SUPABASE_URL: "https://x.supabase.co", SUPABASE_KEY: "svc", ADMIN_API_KEY: "root-secret", RATE_LIMIT_KV: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, v); } } };
const ctx = { waitUntil: () => {} };
let ip = 10;
const call = (method, path, body, token = "root-secret") =>
  worker.fetch(new Request("https://api.test" + path, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json", "CF-Connecting-IP": `10.7.${Math.floor(ip / 250)}.${ip++ % 250}` },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  }), env, ctx);
const read = async (res) => ({ status: res.status, body: await res.json() });

const records = [];
for (let i = 0; i < 100; i++) records.push({ fi: "yes", haz: i < 40 ? -2.5 : 0 });
for (let i = 0; i < 100; i++) records.push({ fi: "no", haz: i < 20 ? -2.5 : 0 });

describe("/epidemiology", () => {
  test("every route needs a key", async () => {
    assert.equal((await call("POST", "/epidemiology/analyse", {}, null)).status, 401);
    assert.equal((await call("POST", "/epidemiology/counts", {}, null)).status, 401);
    assert.equal((await call("GET", "/epidemiology/reference", undefined, null)).status, 401);
  });
  test("method checks and unknown paths", async () => {
    assert.equal((await call("GET", "/epidemiology/analyse")).status, 405);
    assert.equal((await call("GET", "/epidemiology/counts")).status, 405);
    assert.equal((await call("POST", "/epidemiology/reference", {})).status, 405);
    assert.equal((await call("GET", "/epidemiology/nothing")).status, 404);
  });
  test("reference sections", async () => {
    const all = await read(await call("GET", "/epidemiology/reference"));
    assert.equal(all.status, 200);
    assert.deepEqual(all.body.data.sections, ["designs", "measures", "methods", "input", "limits"]);
    assert.equal((await read(await call("GET", "/epidemiology/reference?section=limits"))).body.data.limits.max_records, 5000);
    assert.equal((await call("GET", "/epidemiology/reference?section=nope")).status, 400);
  });
  test("analyse: prevalence ratio from records", async () => {
    const r = await read(await call("POST", "/epidemiology/analyse", { design: "cross_sectional", records, outcome: { variable: "haz", below: -2 }, exposure: { variable: "fi", positive: "yes" } }));
    assert.equal(r.status, 200);
    assert.equal(r.body.data.overall.percent, 30);
    assert.equal(r.body.data.comparisons[0].measures.prevalence_ratio.estimate, 2);
  });
  test("analyse: bad JSON, bad design and no usable outcome are 400", async () => {
    assert.equal((await call("POST", "/epidemiology/analyse", "{nope")).status, 400);
    assert.equal((await call("POST", "/epidemiology/analyse", { design: "x", records })).status, 400);
    const r = await read(await call("POST", "/epidemiology/analyse", { design: "cross_sectional", records: [{ a: "zzz" }], outcome: { variable: "a" } }));
    assert.equal(r.status, 400);
    assert.match(r.body.error ?? r.body.message ?? JSON.stringify(r.body), /usable outcome/);
  });
  test("counts: odds ratio only for case_control", async () => {
    const r = await read(await call("POST", "/epidemiology/counts", { design: "case_control", table: { a: 20, b: 80, c: 10, d: 90 } }));
    assert.equal(r.status, 200);
    assert.deepEqual(Object.keys(r.body.data.table.measures), ["odds_ratio"]);
    assert.equal(r.body.data.table.measures.odds_ratio.estimate, 2.25);
    assert.equal((await call("POST", "/epidemiology/counts", { design: "case_control", proportions: [{ events: 1, n: 5 }] })).status, 400);
  });
  test("the root lists the routes, and no request touched the database", async () => {
    const r = await read(await call("GET", "/"));
    assert.match(r.body.data.version, /^1\.\d+\.\d+$/);
    assert.ok(JSON.stringify(r.body.data).includes("POST /epidemiology/analyse"));
    const before = fetched;
    await call("POST", "/epidemiology/counts", { design: "cohort", table: { a: 1, b: 2, c: 3, d: 4 } });
    assert.equal(fetched, before);
  });
});
