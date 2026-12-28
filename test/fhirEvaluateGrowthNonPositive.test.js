import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

// Made-up reference row: the request must be refused before it matters.
const realFetch = globalThis.fetch;
const env = { SUPABASE_URL: "https://x.supabase.co", SUPABASE_KEY: "svc", ADMIN_API_KEY: "root-secret",
  RATE_LIMIT_KV: { get: async () => null, put: async () => {} } };

const body = (type, value, unit) => ({
  resourceType: "Parameters",
  parameter: [
    { name: "sex", valueCode: "female" },
    { name: "gestationalAgeWeeks", valueInteger: 30 },
    { name: "measurement", part: [{ name: "type", valueCode: type }, { name: "value", valueQuantity: { value, unit, code: unit } }] },
  ],
});

test("Fenton $evaluate-growth refuses zero and negative measurements", async () => {
  globalThis.fetch = async () => new Response(JSON.stringify([{ time_days: 56, l: 1, m: 1000, s: 0.1 }]), { headers: { "Content-Type": "application/json" } });
  try {
    for (const [type, value, unit] of [["weight", -500, "g"], ["weight", 0, "kg"], ["length", -30, "cm"], ["hc", -1, "cm"]]) {
      const res = await worker.fetch(new Request("https://api.test/fhir/Observation/$evaluate-growth", {
        method: "POST", headers: { Authorization: "Bearer root-secret", "Content-Type": "application/json" }, body: JSON.stringify(body(type, value, unit)),
      }), env, { waitUntil: () => {} });
      const out = await res.json();
      assert.equal(res.status, 400, `${type} ${value}: ${JSON.stringify(out)}`);
      assert.equal(out.resourceType, "OperationOutcome");
      assert.equal(out.issue[0].diagnostics ?? out.issue[0].details?.text, `measurement.value for "${type}" must be greater than zero.`);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});
