import { test } from "node:test";
import assert from "node:assert/strict";
import { blockedByGateway, resolveOpenmrs, parseConceptMap, collectObservations, growthNote, buildOpenmrsObservations, sendToOpenmrs, checkOpenmrs, handleOpenmrs, outcomeMessage } from "../src/openmrsPush.js";

const mk = (status, body) => new Response(JSON.stringify(body), { status });
const helpers = {
  success: (data, extras = {}) => ({ ok: true, data, ...extras }),
  err: (message, status = 400) => ({ ok: false, message, status }),
  json: (data, status = 200) => ({ ok: false, data, status }),
  parseBody: async (req) => req.body,
};
const env = { OPENMRS_URL: "https://demo.example/openmrs/ws/fhir2/R4/", OPENMRS_USERNAME: "u", OPENMRS_PASSWORD: "p" };
const PATIENT = "0a1b2c3d-1111-2222-3333-444455556666";

const comps = (ind, z, status) => [
  { code: { coding: [{ code: "indicator" }] }, valueCodeableConcept: { coding: [{ display: ind }] } },
  { code: { coding: [{ code: "z-score" }] }, valueQuantity: { value: z } },
  { code: { coding: [{ code: "status" }] }, valueCodeableConcept: { coding: [{ code: status }] } },
];
const weightFA = { resourceType: "Observation", status: "final", code: { coding: [{ system: "http://loinc.org", code: "29463-7", display: "Body weight" }] }, valueQuantity: { value: 9.1, unit: "kg", system: "http://unitsofmeasure.org", code: "kg" }, component: comps("Weight-for-age", -2.31, "underweight") };
const weightWFH = { ...weightFA, component: comps("Weight-for-length/height", -1.2, "normal") };
const height = { resourceType: "Observation", status: "final", code: { coding: [{ system: "http://loinc.org", code: "8302-2" }] }, valueQuantity: { value: 72, unit: "cm", system: "http://unitsofmeasure.org", code: "cm" }, component: comps("Length/height-for-age", -2.9, "severely stunted") };
const acute = { resourceType: "Observation", status: "final", code: { coding: [{ system: "https://x/fhir/CodeSystem/growth-indicator", code: "acute-malnutrition-signals" }] }, component: [] };
const bundle = { resourceType: "Bundle", type: "collection", entry: [weightFA, weightWFH, height, acute].map((resource) => ({ resource })) };

test("config: https only, credentials required", () => {
  assert.equal(resolveOpenmrs({}).error, "openmrs_not_configured");
  assert.equal(resolveOpenmrs({ OPENMRS_URL: "http://demo.example/x", OPENMRS_USERNAME: "u", OPENMRS_PASSWORD: "p" }).error, "openmrs_url_must_be_https");
  assert.equal(resolveOpenmrs({ OPENMRS_URL: "https://demo.example/x" }).error, "openmrs_credentials_missing");
  assert.equal(resolveOpenmrs({ OPENMRS_URL: "http://localhost:8080/x", OPENMRS_USERNAME: "u", OPENMRS_PASSWORD: "p" }).base, "http://localhost:8080/x");
  const r = resolveOpenmrs(env);
  assert.equal(r.base, "https://demo.example/openmrs/ws/fhir2/R4");
  assert.match(r.headers.Authorization, /^Basic /);
});

test("concept map parsing", () => {
  assert.deepEqual(parseConceptMap(undefined), { map: {} });
  assert.equal(parseConceptMap("{bad").error, "OPENMRS_CONCEPT_MAP is not valid JSON");
  assert.equal(parseConceptMap({ "29463-7": { system: "s" } }).error, "OPENMRS_CONCEPT_MAP.29463-7 needs a code");
  assert.equal(parseConceptMap('{"29463-7":{"system":"http://cielterminology.org","code":"5089"}}').map["29463-7"].code, "5089");
});

test("collect: bundle, list, single, and limits", () => {
  assert.equal(collectObservations({ bundle }).observations.length, 4);
  assert.equal(collectObservations({ observation: height }).observations.length, 1);
  assert.equal(collectObservations({}).error, "Send 'bundle', 'observations' or 'observation'");
  assert.equal(collectObservations({ observations: new Array(26).fill(height) }).error, "Send at most 25 observations per request");
  assert.equal(collectObservations({ observations: [{ resourceType: "Patient" }] }).error, "No Observation resources found");
});

test("note text comes from the components", () => {
  assert.equal(growthNote(weightFA), "Chakudya growth screen: Weight-for-age, z-score -2.31, status underweight.");
  assert.equal(growthNote(acute), null);
});

test("build: one Observation per measurement, merged notes, skipped list, mapping", () => {
  const { resources, skipped } = buildOpenmrsObservations(collectObservations({ bundle }).observations, { patient: PATIENT, encounter: "enc-1", effectiveDateTime: "2026-11-03T08:00:00Z" });
  assert.equal(resources.length, 2); // weight once, height once
  const w = resources.find((r) => r.code.coding[0].code === "29463-7");
  assert.equal(w.subject.reference, `Patient/${PATIENT}`);
  assert.equal(w.encounter.reference, "Encounter/enc-1");
  assert.equal(w.valueQuantity.value, 9.1);
  assert.match(w.note[0].text, /Weight-for-age/);
  assert.match(w.note[0].text, /Weight-for-length\/height/);
  assert.match(w.note[0].text, /not a diagnosis/);
  assert.equal(skipped.length, 1);
  assert.match(skipped[0].reason, /no LOINC code/);
  const mapped = buildOpenmrsObservations([height], { patient: PATIENT, effectiveDateTime: "2026-11-03T08:00:00Z", conceptMap: { "8302-2": { system: "http://cielterminology.org", code: "5090" } } });
  assert.deepEqual(mapped.resources[0].code.coding, [{ system: "http://cielterminology.org", code: "5090" }]);
  const noValue = buildOpenmrsObservations([{ ...height, valueQuantity: undefined }], { patient: PATIENT, effectiveDateTime: "x" });
  assert.equal(noValue.resources.length, 0);
});

test("send: posts each resource, reads the id from Location or body, reports failures", async () => {
  const { resources } = buildOpenmrsObservations([weightFA, height], { patient: PATIENT, effectiveDateTime: "2026-11-03T08:00:00Z" });
  const calls = [];
  const ok = async (url, init) => { calls.push({ url, init }); return new Response(JSON.stringify({ id: `obs-${calls.length}` }), { status: 201 }); };
  const r = await sendToOpenmrs(env, resources, ok);
  assert.equal(r.sent, true);
  assert.equal(r.pushed, 2);
  assert.equal(calls[0].url, "https://demo.example/openmrs/ws/fhir2/R4/Observation");
  assert.equal(calls[1].init.method, "POST");
  assert.deepEqual(r.results.map((x) => x.id), ["obs-1", "obs-2"]);
  let n = 0;
  const half = async () => (++n === 1 ? mk(201, { id: "a" }) : mk(400, { resourceType: "OperationOutcome", issue: [{ diagnostics: "Concept not found for code 8302-2" }] }));
  const p = await sendToOpenmrs(env, resources, half);
  assert.equal(p.sent, false);
  assert.equal(p.pushed, 1);
  assert.match(p.results[1].error, /Concept not found/);
  const down = await sendToOpenmrs(env, resources, async () => { throw new Error("x"); });
  assert.equal(down.results[0].error, "network_error");
  assert.equal((await sendToOpenmrs({}, resources, ok)).reason, "openmrs_not_configured");
});

test("outcome message is short and single line", () => {
  assert.equal(outcomeMessage({ issue: [{ diagnostics: "a\n b" }] }), "a b");
  assert.equal(outcomeMessage(null), "");
  assert.equal(outcomeMessage({ message: "x".repeat(500) }).length, 200);
});

test("status check: ok, rejected login, unreachable", async () => {
  assert.deepEqual(await checkOpenmrs(env, async () => mk(200, { fhirVersion: "4.0.1", software: { name: "OpenMRS", version: "2.x" } })), { ok: true, fhir_version: "4.0.1", software: "OpenMRS", software_version: "2.x" });
  assert.equal((await checkOpenmrs(env, async () => mk(401, {}))).reason, "login_rejected");
  const challenge = async () => new Response("<html>Just a moment...</html>", { status: 403, headers: { "content-type": "text/html", "cf-mitigated": "challenge" } });
  assert.equal((await checkOpenmrs(env, challenge)).reason, "blocked_by_gateway");
  assert.equal(blockedByGateway(new Response("{}", { status: 403, headers: { "content-type": "application/json" } })), false);
  assert.equal((await checkOpenmrs(env, async () => { throw new Error("x"); })).reason, "network_error");
});

const req = (method, path, body) => ({ method, url: `https://x/openmrs/${path}`, body });

test("route: validation, preview by default, send with ?send=true", async () => {
  const ok = async () => new Response(JSON.stringify({ id: "o1" }), { status: 201 });
  assert.equal((await handleOpenmrs(req("POST", "push", {}), {}, "push", helpers, ok)).status, 503);
  assert.equal((await handleOpenmrs(req("GET", "push"), env, "push", helpers, ok)).status, 405);
  assert.equal((await handleOpenmrs(req("POST", "push", { bundle }), env, "push", helpers, ok)).message, "'patient' must be the OpenMRS patient uuid");
  assert.match((await handleOpenmrs(req("POST", "push", { patient: "bad id!", bundle }), env, "push", helpers, ok)).message, /patient/);
  assert.match((await handleOpenmrs(req("POST", "push", { patient: PATIENT, bundle, effectiveDateTime: "nope" }), env, "push", helpers, ok)).message, /effectiveDateTime/);
  const prev = await handleOpenmrs(req("POST", "push", { patient: PATIENT, bundle }), env, "push", helpers, ok);
  assert.equal(prev.ok, true);
  assert.equal(prev.data.preview, true);
  assert.equal(prev.data.would_send.length, 2);
  const sent = await handleOpenmrs(req("POST", "push?send=true", { patient: PATIENT, bundle }), env, "push", helpers, ok);
  assert.equal(sent.ok, true);
  assert.equal(sent.data.pushed, 2);
  const fail = await handleOpenmrs(req("POST", "push?send=true", { patient: PATIENT, bundle }), env, "push", helpers, async () => mk(500, {}));
  assert.equal(fail.status, 502);
  assert.equal(fail.data.data.failed, 2);
  const st = await handleOpenmrs(req("GET", "status"), env, "status", helpers, async () => mk(200, { fhirVersion: "4.0.1" }));
  assert.equal(st.ok, true);
});
