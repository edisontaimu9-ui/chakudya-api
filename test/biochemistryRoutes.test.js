// /biochemistry routes through the Worker entry point. Supabase is faked: clinical_reference_values returns the two seed sets.
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker from "../src/index.js";
import { clearBiochemistryReferenceCache } from "../src/biochemistryInterpret.js";

const read_ = (f) => JSON.parse(readFileSync(new URL(`../scripts/${f}`, import.meta.url), "utf8"));
const seed = [...read_("biochemistry_adult_reference_seed.json"), ...read_("biochemistry_paediatric_reference_seed.json")];
const realFetch = globalThis.fetch;
globalThis.caches = { default: { match: async () => undefined, put: async () => {}, delete: async () => false } };
let tableMode = "seed";
let lastUrl = "";
before(() => {
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes("/clinical_reference_values")) {
      lastUrl = url;
      if (tableMode === "down") return new Response("{}", { status: 404, headers: { "Content-Type": "application/json" } });
      const rows = tableMode === "empty" ? [] : seed;
      return new Response(JSON.stringify(rows), { status: 200, headers: { "Content-Type": "application/json", "Content-Range": `0-${rows.length}/${rows.length}` } });
    }
    return new Response("[]", { status: 200, headers: { "Content-Type": "application/json", "Content-Range": "0-0/0" } });
  };
});
after(() => { globalThis.fetch = realFetch; });
beforeEach(() => { clearBiochemistryReferenceCache(); tableMode = "seed"; });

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

describe("/biochemistry", () => {
  test("needs a key; method and path checks", async () => {
    assert.equal((await call("POST", "/biochemistry/interpret", { age_years: 30, analyte: "sodium", value: 140, unit: "mmol/l" }, null)).status, 401);
    assert.equal((await call("GET", "/biochemistry/lookup?analyte=sodium&age_years=30", null, null)).status, 401);
    assert.equal((await call("GET", "/biochemistry/interpret")).status, 405);
    assert.equal((await call("POST", "/biochemistry/lookup", {})).status, 405);
    assert.equal((await call("POST", "/biochemistry/analytes", {})).status, 405);
    assert.equal((await call("POST", "/biochemistry/reference", {})).status, 405);
    assert.equal((await call("POST", "/biochemistry/nope", {})).status, 404);
    assert.equal((await call("POST", "/biochemistry/constructor", {})).status, 404);
  });
  test("interpret reads both stored sets and asks for both conditions in one query", async () => {
    const r = await read(await call("POST", "/biochemistry/interpret", { age_years: 35, sex: "male", results: [{ analyte: "creatinine", value: 130, unit: "umol/L" }, { analyte: "ALT", value: 20, unit: "U/L" }] }));
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.data.results.map((x) => x.status), ["high", "normal"]);
    assert.deepEqual(r.body.data.summary.high, ["creatinine"]);
    assert.match(decodeURIComponent(lastUrl), /condition=in\.\(biochemistry_adult,biochemistry_paediatric\)/);
    const k = await read(await call("POST", "/biochemistry/interpret", { age_years: 6, sex: "female", analyte: "potassium", value: 5.9, unit: "mmol/L" }));
    assert.equal(k.body.data.results[0].reference_set, "paediatric"); assert.equal(k.body.data.results[0].status, "high");
  });
  test("lookup, analytes and reference", async () => {
    const l = await read(await call("GET", "/biochemistry/lookup?analyte=creatinine&age_years=8&sex=male&unit=umol/L"));
    assert.equal(l.status, 200); assert.equal(l.body.data.ranges[0].item_key, "creatinine_child"); assert.equal(l.body.data.ranges[0].range_in_requested_unit.max, 61.88);
    const h = await read(await call("GET", "/biochemistry/lookup?analyte=haemoglobin&age_years=30&sex=female&altitude=inland"));
    assert.equal(h.body.data.ranges.length, 1); assert.equal(h.body.data.ranges[0].range.min, 12.1);
    const a = await read(await call("GET", "/biochemistry/analytes?set=paediatric&q=creatin"));
    assert.equal(a.status, 200); assert.ok(a.body.data.analytes.some((x) => x.id === "creatinine"));
    const c = await read(await call("GET", "/biochemistry/reference"));
    assert.equal(c.status, 200); assert.equal(c.body.data.sets.adult.rows, 133); assert.equal(c.body.data.sets.paediatric.rows, 145);
    assert.equal((await read(await call("GET", "/biochemistry/reference?set=adult&section=thyroid"))).body.data.rows.length, 3);
    assert.equal((await call("GET", "/biochemistry/reference?set=adult&section=nope")).status, 400);
    assert.equal((await call("GET", "/biochemistry/lookup?analyte=zzz&age_years=3")).status, 400);
    assert.equal((await call("GET", "/biochemistry/analytes?set=x")).status, 400);
  });
  test("bad input is a 400, bad JSON is a 400", async () => {
    assert.equal((await call("POST", "/biochemistry/interpret", {})).status, 400);
    assert.equal((await call("POST", "/biochemistry/interpret", { age_years: 30 })).status, 400);
    assert.equal((await call("POST", "/biochemistry/interpret", { analyte: "sodium", value: 1, unit: "mmol/l" })).status, 400);
    const raw = await worker.fetch(new Request("https://api.test/biochemistry/interpret", { method: "POST", headers: { Authorization: "Bearer root-secret", "Content-Type": "application/json", "CF-Connecting-IP": "10.8.99.99" }, body: "{" }), env, ctx);
    assert.equal(raw.status, 400);
  });
  test("a bad result inside a panel is reported in the result, not as an HTTP error", async () => {
    const r = await read(await call("POST", "/biochemistry/interpret", { age_years: 30, sex: "male", results: [{ analyte: "sodium", value: 140 }] }));
    assert.equal(r.status, 200); assert.equal(r.body.data.results[0].code, "unit_required");
  });
  test("an empty or unreadable table is a 503 that names the SQL files", async () => {
    tableMode = "empty";
    const e = await read(await call("POST", "/biochemistry/interpret", { age_years: 30, analyte: "sodium", value: 140, unit: "mmol/l" }));
    assert.equal(e.status, 503); assert.match(JSON.stringify(e.body), /sql\/045/);
    clearBiochemistryReferenceCache(); tableMode = "down";
    assert.equal((await call("GET", "/biochemistry/reference")).status, 503);
  });
});
