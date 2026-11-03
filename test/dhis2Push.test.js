import { test } from "node:test";
import assert from "node:assert/strict";
import { dhis2Period, parseMapping, buildDataValueSet, resolveTarget, parseImportSummary, pushDue, pushMonth, runScheduledDhis2Push, handleDhis2 } from "../src/dhis2Push.js";

const helpers = { success: (data) => ({ ok: true, data }), err: (message, status = 400) => ({ ok: false, message, status }) };
const U = (c) => c.repeat(11);
const mapping = {
  dataSet: U("D"),
  orgUnits: { Zomba: U("Z"), Dedza: U("E") },
  elements: { stunting: { screened: U("S"), cases: U("C") } },
  groupCombos: { under5: U("G") },
};
const rows = [
  { district: "Zomba", population_group: "under5", indicator: "stunting", counts: { normal: 70, moderate: 20, severe: 10 } },
  { district: "Dedza", population_group: "under5", indicator: "stunting", counts: { normal: 4, moderate: 3 } },           // small cell
  { district: "Mzimba", population_group: "under5", indicator: "stunting", counts: { normal: 50, severe: 5 } },           // no org unit
  { district: "Zomba", population_group: "under5", indicator: "wasting", counts: { normal: 40, moderate: 10 } },          // no element
];
const env = { SURVEILLANCE_STORE: "true", DHIS2_PUSH: "true", DHIS2_MAPPING: JSON.stringify(mapping), OPENHIM_URL: "https://hie.example/dhis2/", OPENHIM_USERNAME: "u", OPENHIM_PASSWORD: "p" };
const fakeDb = { async rpc() { return { ok: true, status: 200, body: rows }; } };

test("period format and mapping validation", () => {
  assert.equal(dhis2Period("2026-10-01"), "202610");
  assert.equal(parseMapping(JSON.stringify(mapping)).ok, true);
  assert.equal(parseMapping("{nope").ok, false);
  const bad = parseMapping({ orgUnits: { Zomba: "x" }, elements: { bogus: { cases: U("C") } } });
  assert.equal(bad.ok, false);
  assert.ok(bad.problems.some((p) => /orgUnits.Zomba/.test(p)));
  assert.ok(bad.problems.some((p) => /not a surveillance indicator/.test(p)));
});

test("payload: counts, suppression, gaps, disaggregation", () => {
  const { dataValueSet, stats, gaps } = buildDataValueSet(rows, "2026-10-01", mapping, 10);
  assert.equal(dataValueSet.period, "202610");
  assert.equal(dataValueSet.dataSet, mapping.dataSet);
  assert.equal(dataValueSet.dataValues.length, 2);
  const byEl = Object.fromEntries(dataValueSet.dataValues.map((v) => [v.dataElement, v]));
  assert.equal(byEl[U("S")].value, "100");
  assert.equal(byEl[U("C")].value, "30");
  assert.equal(byEl[U("C")].categoryOptionCombo, U("G"));
  assert.equal(byEl[U("C")].orgUnit, U("Z"));
  assert.equal(stats.cells_suppressed_small, 1);
  assert.deepEqual(gaps.districts_without_org_unit, ["Mzimba"]);
  assert.deepEqual(gaps.indicators_without_data_element, ["wasting"]);
  // the small cell's real numbers never appear
  assert.ok(!JSON.stringify(dataValueSet).includes('"7"'));
});

test("target: OpenHIM first, then DHIS2 token or basic, else error", () => {
  const o = resolveTarget(env);
  assert.equal(o.via, "openhim");
  assert.equal(o.url, "https://hie.example/dhis2/api/dataValueSets?importStrategy=CREATE_AND_UPDATE&async=false");
  assert.match(o.headers.Authorization, /^Basic /);
  assert.equal(resolveTarget({ DHIS2_URL: "https://d.mw", DHIS2_TOKEN: "t" }).headers.Authorization, "ApiToken t");
  assert.equal(resolveTarget({ OPENHIM_URL: "https://h" }).error, "openhim_credentials_missing");
  assert.equal(resolveTarget({ DHIS2_URL: "https://d.mw" }).error, "dhis2_credentials_missing");
  assert.equal(resolveTarget({}).error, "no_target");
});

test("import summary: nested and flat shapes", () => {
  const a = parseImportSummary({ status: "OK", response: { status: "SUCCESS", importCount: { imported: 3, updated: 1, ignored: 0 }, conflicts: [] } });
  assert.deepEqual([a.status, a.imported, a.updated], ["SUCCESS", 3, 1]);
  const b = parseImportSummary({ status: "WARNING", importCount: { imported: 0, ignored: 2 }, conflicts: [{ value: "bad org unit" }] });
  assert.equal(b.ignored, 2);
  assert.equal(b.conflict_samples[0], "bad org unit");
});

test("due: day 2 at 08:00 CAT, previous month", () => {
  assert.equal(pushDue(new Date("2026-11-02T06:10:00Z")), "2026-10-01");
  assert.equal(pushDue(new Date("2026-11-03T06:10:00Z")), null);
  assert.equal(pushDue(new Date("2026-11-02T05:10:00Z")), null);
  assert.equal(pushDue(new Date("2027-01-05T06:10:00Z"), { DHIS2_PUSH_DAY: "5" }), "2026-12-01");
});

test("pushMonth posts the payload and reports the import", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200, json: async () => ({ response: { status: "SUCCESS", importCount: { imported: 2 } } }) }; };
  const r = await pushMonth(env, fakeDb, "2026-10-01", fetchImpl);
  assert.equal(r.sent, true);
  assert.equal(r.import.imported, 2);
  assert.equal(calls.length, 1);
  assert.equal(JSON.parse(calls[0].init.body).dataValues.length, 2);
  const failed = await pushMonth(env, fakeDb, "2026-10-01", async () => ({ ok: false, status: 502, json: async () => ({}) }));
  assert.equal(failed.sent, false);
  assert.equal(failed.reason, "http_502");
  const down = await pushMonth(env, fakeDb, "2026-10-01", async () => { throw new Error("x"); });
  assert.equal(down.reason, "network_error");
  const noMap = await pushMonth({ ...env, DHIS2_MAPPING: "" }, fakeDb, "2026-10-01", fetchImpl);
  assert.equal(noMap.reason, "mapping_invalid");
});

test("scheduler: opt-in, once per month, retries on failure", async () => {
  const t = new Date("2026-11-02T06:10:00Z");
  const ok = async () => ({ ok: true, status: 200, json: async () => ({ response: { status: "SUCCESS", importCount: { imported: 2 } } }) });
  assert.deepEqual(await runScheduledDhis2Push({ ...env, DHIS2_PUSH: "false" }, fakeDb, t, ok), []);
  assert.deepEqual(await runScheduledDhis2Push(env, fakeDb, new Date("2026-11-03T06:10:00Z"), ok), []);
  const store = new Map();
  const kv = { async get(k) { return store.get(k) ?? null; }, async put(k, v) { store.set(k, v); } };
  const e = { ...env, RATE_LIMIT_KV: kv };
  const bad = await runScheduledDhis2Push(e, fakeDb, t, async () => ({ ok: false, status: 500, json: async () => ({}) }));
  assert.equal(bad[0].sent, false);
  assert.equal(store.size, 0);
  const good = await runScheduledDhis2Push(e, fakeDb, t, ok);
  assert.equal(good[0].sent, true);
  assert.ok(store.has("dhis2-push:2026-10"));
  assert.deepEqual(await runScheduledDhis2Push(e, fakeDb, t, ok), []);
});

test("admin route: preview sends nothing, POST needs ?send=true", async () => {
  const get = await handleDhis2({ method: "GET", url: "https://x/surveillance/dhis2?month=2026-10" }, fakeDb, env, helpers);
  assert.equal(get.ok, true);
  assert.equal(get.data.target.via, "openhim");
  assert.equal(get.data.dataValueSet.dataValues.length, 2);
  const post = await handleDhis2({ method: "POST", url: "https://x/surveillance/dhis2?month=2026-10" }, fakeDb, env, helpers);
  assert.equal(post.status, 400);
  const badMonth = await handleDhis2({ method: "GET", url: "https://x/surveillance/dhis2?month=nope" }, fakeDb, env, helpers);
  assert.equal(badMonth.status, 400);
});
