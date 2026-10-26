// /export routes through the Worker entry point. No database access is needed unless diagnoses are sent.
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
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json", "CF-Connecting-IP": `10.7.${Math.floor(ip / 250)}.${ip++ % 250}` },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  }), env, ctx);
const read = async (res) => ({ status: res.status, body: await res.json() });

const records = [
  { id: "MW-1", "Full Name": "Chikondi Banda", sex: "F", age_months: 20, weight_kg: 9.4, hb: "<7 g/dL" },
  { id: "MW-1", "Full Name": "Chikondi Banda", sex: "F", age_months: 23, weight_kg: 10.1, hb: "9 g/dL" },
  { id: "MW-2", "Full Name": "Yamikani Phiri", sex: "M", age_months: 30, weight_kg: 11.2, hb: "11 g/dL" },
];

describe("/export", () => {
  test("every route needs a key", async () => {
    assert.equal((await call("POST", "/export/dataset", {}, null)).status, 401);
    assert.equal((await call("POST", "/export/verify", {}, null)).status, 401);
    assert.equal((await call("GET", "/export/reference", undefined, null)).status, 401);
  });
  test("method checks and unknown paths", async () => {
    assert.equal((await call("GET", "/export/dataset")).status, 405);
    assert.equal((await call("GET", "/export/verify")).status, 405);
    assert.equal((await call("POST", "/export/reference", {})).status, 405);
    assert.equal((await call("GET", "/export/nothing")).status, 404);
  });
  test("reference sections", async () => {
    const all = await read(await call("GET", "/export/reference"));
    assert.equal(all.status, 200);
    assert.deepEqual(all.body.data.sections, ["request", "deidentification", "files", "naming", "provenance", "limits"]);
    assert.equal((await read(await call("GET", "/export/reference?section=limits"))).body.data.limits.k_default, 5);
    assert.equal((await call("GET", "/export/reference?section=nope")).status, 400);
  });
  test("bad JSON and bad options are 400", async () => {
    assert.equal((await call("POST", "/export/dataset", "{nope")).status, 400);
    assert.equal((await call("POST", "/export/dataset", { records })).status, 200);
    assert.equal((await call("POST", "/export/dataset", { records, deidentify: { k: 0 } })).status, 400);
    assert.equal((await call("POST", "/export/dataset", { records: [] })).status, 400);
    assert.equal((await call("POST", "/export/verify", "{nope")).status, 400);
  });
  test("export then verify round trip; the engine stamps the API version and time", async () => {
    const r = await read(await call("POST", "/export/dataset", { records, dataset: { id: "demo" }, deidentify: { salt: "a-long-secret-salt-value" } }));
    assert.equal(r.status, 200);
    const d = r.body.data;
    assert.ok(d.files.every((f) => f.sha256.length === 64));
    const text = JSON.stringify(d);
    for (const s of ["Chikondi", "Yamikani", "MW-1", "a-long-secret-salt-value"]) assert.ok(!text.includes(s), s);
    const prov = JSON.parse(d.files.find((f) => f.role === "provenance").content);
    assert.match(prov.export.api_version, /^1\.\d+\.\d+$/);
    assert.ok(!Number.isNaN(Date.parse(prov.export.generated_at)));
    const v = await read(await call("POST", "/export/verify", { files: d.files.map((f) => ({ name: f.name, content: f.content })) }));
    assert.equal(v.status, 200); assert.equal(v.body.data.verified, true);
    const files = d.files.map((f) => ({ name: f.name, content: f.role === "data" ? f.content.replace("female", "male") : f.content }));
    assert.equal((await read(await call("POST", "/export/verify", { files }))).body.data.verified, false);
  });
  test("diagnoses read the NCP terms once and the export still succeeds", async () => {
    const r = await read(await call("POST", "/export/dataset", { records: [{ id: 1, diagnosis: "severe acute malnutrition" }] }));
    assert.equal(r.status, 200);
    assert.ok(r.body.data.files[0].content.includes("diagnosis_concepts"));
  });
  test("the root lists the routes", async () => {
    const r = await read(await call("GET", "/"));
    assert.match(r.body.data.version, /^1\.\d+\.\d+$/);
    const t = JSON.stringify(r.body.data);
    for (const route of ["POST /export/dataset", "POST /export/verify", "GET  /export/reference"]) assert.ok(t.includes(route), route);
  });
});
