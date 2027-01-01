// GET /admin/summary shows system figures, so it needs the root key like the other admin pages.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import worker from "../src/index.js";

const json = (b, h = {}) => new Response(JSON.stringify(b), { status: 200, headers: { "Content-Type": "application/json", ...h } });
const sha = (s) => createHash("sha256").update(s).digest("hex");
const ROLES = { cnr_dev: "consumer", cnr_rev: "reviewer", cnr_ops: "admin" };

async function call(method, token) {
  const real = globalThis.fetch;
  globalThis.fetch = async (u) => {
    const held = Object.entries(ROLES).find(([raw]) => String(u).includes(sha(raw)));
    if (String(u).includes("/api_keys?") && held) return json([{ id: 7, label: "t", role: held[1], owner_user_id: null, revoked_at: null }]);
    return json([], { "Content-Range": "*/0" });
  };
  try {
    const res = await worker.fetch(
      new Request("https://api.test/admin/summary", { method, headers: { Authorization: `Bearer ${token}` } }),
      { SUPABASE_URL: "https://db.test", SUPABASE_KEY: "k", ADMIN_API_KEY: "root-key" }, { waitUntil() {} });
    return res.status;
  } finally {
    globalThis.fetch = real;
  }
}

test("only the root key reaches /admin/summary", async () => {
  for (const token of Object.keys(ROLES)) {
    assert.equal(await call("GET", token), 401, token);
    assert.equal(await call("POST", token), 401, token);
  }
  assert.equal(await call("GET", "root-key"), 200);
  assert.equal(await call("POST", "root-key"), 400); // needs ?send=true
});
