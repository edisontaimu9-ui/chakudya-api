// /research routes through the Worker entry point. The ncp_diagnosis_terms read is faked.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

const realFetch = globalThis.fetch;
globalThis.caches = { default: { match: async () => undefined, put: async () => {}, delete: async () => false } };
let termReads = 0;
let termsFail = false;
const TERMS = [{ code: "NI-5.2", term: "Evident protein-energy malnutrition" }, { code: "NC-3.1", term: "Underweight" }];
before(() => {
  globalThis.fetch = async (url) => {
    if (String(url).includes("/ncp_diagnosis_terms")) {
      termReads++;
      if (termsFail) return new Response(JSON.stringify({ message: "boom" }), { status: 500, headers: { "Content-Type": "application/json" } });
      return new Response(JSON.stringify(TERMS), { status: 200, headers: { "Content-Type": "application/json", "Content-Range": `0-${TERMS.length}/${TERMS.length}` } });
    }
    return new Response("[]", { status: 200, headers: { "Content-Type": "application/json", "Content-Range": "0-0/0" } });
  };
});
after(() => { globalThis.fetch = realFetch; });

const kv = new Map();
const env = { SUPABASE_URL: "https://x.supabase.co", SUPABASE_KEY: "svc", ADMIN_API_KEY: "root-secret", RATE_LIMIT_KV: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, v); } } };
const ctx = { waitUntil: () => {} };
let ip = 10;
const call = (method, path, body, token = "root-secret") =>
  worker.fetch(new Request("https://api.test" + path, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json", "CF-Connecting-IP": `10.9.${Math.floor(ip / 250)}.${ip++ % 250}` },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  }), env, ctx);
const read = async (res) => ({ status: res.status, body: await res.json() });

describe("/research", () => {
  test("every route needs a key; method and path checks", async () => {
    assert.equal((await call("POST", "/research/harmonise", { records: [{}] }, null)).status, 401);
    assert.equal((await call("POST", "/research/convert", {}, null)).status, 401);
    assert.equal((await call("GET", "/research/variables", undefined, null)).status, 401);
    assert.equal((await call("GET", "/research/reference", undefined, null)).status, 401);
    assert.equal((await call("GET", "/research/harmonise")).status, 405);
    assert.equal((await call("POST", "/research/variables", {})).status, 405);
    assert.equal((await call("POST", "/research/reference", {})).status, 405);
    assert.equal((await call("GET", "/research/convert")).status, 405);
    assert.equal((await call("POST", "/research/nope", {})).status, 404);
  });

  test("POST /research/harmonise converts and derives without touching the database", async () => {
    termReads = 0;
    const r = await read(await call("POST", "/research/harmonise", { study_id: "t", records: [{ id: "a", age: 40, weight_lb: 150, height_in: 66, albumin: "32 g/L" }] }));
    assert.equal(r.status, 200);
    const rec = r.body.data.records[0];
    assert.equal(rec.standardised.weight.value, 68.039);
    assert.equal(rec.standardised.albumin.value, 3.2);
    assert.equal(rec.derived["bmi-category"].value, "normal");
    assert.equal(r.body.data.study_id, "t");
    assert.equal(termReads, 0);
  });

  test("diagnoses read the NCP terminology once and add the term text", async () => {
    termReads = 0;
    const r = await read(await call("POST", "/research/harmonise", { records: [{ dx: "severe acute malnutrition; underweight" }, { dx: "NI-5.2" }, { dx: "NI-9.9" }] }));
    assert.equal(r.status, 200);
    assert.equal(termReads, 1);
    const [a, b, c] = r.body.data.records;
    assert.equal(a.diagnoses[0].ncp_candidates[0].term, "Evident protein-energy malnutrition");
    assert.equal(a.diagnoses[1].ncp_candidates[0].term, "Underweight");
    assert.equal(b.diagnoses[0].ncp.term, "Evident protein-energy malnutrition");
    assert.equal(c.diagnoses[0].status, "invalid_code");
  });

  test("a failed terminology read degrades to codes without term text", async () => {
    termsFail = true;
    try {
      const r = await read(await call("POST", "/research/harmonise", { records: [{ dx: "SAM" }, { dx: "NI-9.9" }] }));
      assert.equal(r.status, 200);
      assert.equal(r.body.data.records[0].diagnoses[0].concept, "severe-malnutrition");
      assert.equal(r.body.data.records[0].diagnoses[0].ncp_candidates[0].term, null);
      assert.equal(r.body.data.records[1].diagnoses[0].status, "mapped");
      assert.ok(r.body.data.warnings.some((w) => /NCP term names could not be read/.test(w)));
    } finally { termsFail = false; }
  });

  test("several studies pool into one table", async () => {
    const r = await read(await call("POST", "/research/harmonise", {
      unit_system: "si",
      studies: [
        { study_id: "A", units: { albumin: "g/dL" }, records: [{ id: 1, albumin: 3.1 }] },
        { study_id: "B", records: [{ id: 2, albumin: "28 g/L" }] },
      ],
    }));
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.data.pooled.table.rows, [["A", 1, 31], ["B", 2, 28]]);
  });

  test("bad requests return 400 with a reason", async () => {
    assert.equal((await call("POST", "/research/harmonise", "{not json")).status, 400);
    const noRecords = await read(await call("POST", "/research/harmonise", {}));
    assert.equal(noRecords.status, 400);
    assert.match(noRecords.body.message, /records/);
    assert.equal((await call("POST", "/research/convert", "{not json")).status, 400);
    assert.equal((await call("POST", "/research/convert", { variable: "nope", value: 1, from: "kg" })).status, 400);
    assert.equal((await call("GET", "/research/variables?domain=x")).status, 400);
    assert.equal((await call("GET", "/research/reference?section=x")).status, 400);
  });

  test("POST /research/convert", async () => {
    const r = await read(await call("POST", "/research/convert", { conversions: [{ variable: "glucose", value: 5.5, from: "mmol/L" }, { variable: "hba1c", value: 48, from: "mmol/mol" }] }));
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.data.results[0].output, { value: 99.088, unit: "mg/dL" });
    assert.equal(r.body.data.results[1].output.unit, "%");
  });

  test("GET /research/variables and /research/reference", async () => {
    const v = await read(await call("GET", "/research/variables?domain=anthropometry"));
    assert.equal(v.status, 200);
    assert.ok(v.body.data.variables.some((x) => x.name === "muac"));
    assert.ok(v.body.data.derived.length > 5);
    const one = await read(await call("GET", "/research/variables?name=wt"));
    assert.equal(one.body.data.variables[0].name, "weight");
    const ref = await read(await call("GET", "/research/reference?section=rules"));
    assert.equal(ref.status, 200);
    assert.ok(ref.body.data.rules.unit_resolution);
  });

  test("the root lists the routes and reports the version", async () => {
    const r = await read(await call("GET", "/"));
    assert.match(r.body.data.version, /^1\.\d+\.\d+$/);
    assert.ok(JSON.stringify(r.body.data).includes("POST /research/harmonise"));
  });
});
