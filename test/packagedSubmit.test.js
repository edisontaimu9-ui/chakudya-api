import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

const realFetch = globalThis.fetch;
globalThis.caches = { default: { match: async () => undefined, put: async () => {}, delete: async () => false } };

let existing = [];
let saved;
before(() => {
  globalThis.fetch = async (url, init = {}) => {
    const json = (b) => new Response(JSON.stringify(b), { headers: { "Content-Type": "application/json" } });
    if (new URL(url).pathname !== "/rest/v1/packaged_foods") return json([]);
    if (!init.method || init.method === "GET") return json(existing);
    saved = { method: init.method, row: JSON.parse(init.body) };
    return json([saved.row]);
  };
});
after(() => { globalThis.fetch = realFetch; });

const env = { SUPABASE_URL: "https://x.supabase.co", SUPABASE_KEY: "svc", ADMIN_API_KEY: "root-secret" };
const submit = async (body) => {
  const res = await worker.fetch(new Request("https://x/packaged/submit", {
    method: "POST",
    headers: { Authorization: "Bearer root-secret", "Content-Type": "application/json" },
    body: JSON.stringify({ barcode: "000", product_name: "Made-up drink", ...body }),
  }), env, { waitUntil() {} });
  assert.equal(res.status, 200);
};

describe("POST /packaged/submit", () => {
  test("scales per-serving values sent as text", async () => {
    existing = [];
    await submit({ per: "serving", serving_size: "50 g", energy_kcal: "40", protein_g: 2, fat_g: "trace" });
    assert.equal(saved.row.energy_kcal, 80);
    assert.equal(saved.row.protein_g, 4);
    assert.equal(saved.row.fat_g, "trace");
  });

  test("a resubmission keeps nothing of the rejected entry", async () => {
    existing = [{ id: 8, status: "rejected", product_name: "Old", energy_kcal: 999, allergens: "made-up" }];
    await submit({ protein_g: 1 });
    assert.equal(saved.method, "PATCH");
    for (const field of ["energy_kcal", "allergens", "ingredients_text", "brand", "ocr_raw"]) {
      assert.equal(saved.row[field], null, field);
    }
    assert.equal(saved.row.protein_g, 1);
    assert.equal(saved.row.status, "pending");
  });
});
