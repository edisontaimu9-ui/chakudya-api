// End to end through the Worker: user data (favorites, history, food log,
// memory) must stay with the developer whose key wrote it.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import worker from "../src/index.js";

const sha = (s) => createHash("sha256").update(s).digest("hex");

// ── A tiny in-memory Supabase REST ──────────────────────────────────────────
const tables = { api_keys: [], favorites: [], view_history: [], food_log_entries: [], assistant_memory: [] };
let nextId = 1;
const KEYS = {
  devA: { token: "cnr_dev_a_key_1", owner_user_id: "dev-a", role: "consumer" },
  devA2: { token: "cnr_dev_a_key_2", owner_user_id: "dev-a", role: "consumer" },
  devB: { token: "cnr_dev_b_key_1", owner_user_id: "dev-b", role: "consumer" },
};

function matches(row, filters) {
  return Object.entries(filters).every(([k, f]) => {
    if (f === "is.null") return row[k] == null;
    if (f.startsWith("eq.")) return String(row[k]) === f.slice(3);
    if (f.startsWith("gte.")) return String(row[k]) >= f.slice(4);
    if (f.startsWith("gt.")) return Number(row[k]) > Number(f.slice(3));
    return true;
  });
}
const RESERVED = ["select", "order", "limit", "offset", "on_conflict"];
const filtersOf = (u) => Object.fromEntries([...u.searchParams].filter(([k]) => !RESERVED.includes(k)));
const json = (b, s = 200, h = {}) => new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json", ...h } });

/** Every REST call the worker makes, so tests can check what was sent. */
const sent = [];

async function fakeFetch(url, init = {}) {
  const u = new URL(typeof url === "string" ? url : url.url);
  const method = init.method || "GET";
  if (u.hostname === "api.cohere.com") return json({ embeddings: [[0.1, 0.2, 0.3]] });

  if (u.pathname === "/rest/v1/rpc/match_memory") {
    const p = JSON.parse(init.body);
    sent.push({ method, table: "rpc:match_memory", body: p });
    return json(tables.assistant_memory.filter((r) => r.session_id === p.match_session_id).slice(0, p.match_count)
      .map(({ embedding, ...r }) => ({ ...r, similarity: 0.9 })));
  }

  const table = u.pathname.replace("/rest/v1/", "");
  const rows = tables[table];
  if (!rows) return json([]);
  const filters = filtersOf(u);
  const body = init.body ? JSON.parse(init.body) : null;
  sent.push({ method, table, filters, body });

  if (method === "GET") {
    const hit = rows.filter((r) => matches(r, filters));
    const offset = Number(u.searchParams.get("offset") || 0);
    const limit = Number(u.searchParams.get("limit") || hit.length);
    return json(hit.slice(offset, offset + limit), 200, { "Content-Range": `0-${hit.length}/${hit.length}` });
  }
  if (method === "POST") {
    const conflict = u.searchParams.get("on_conflict");
    if (conflict) {
      const keys = conflict.split(",");
      const existing = rows.find((r) => keys.every((k) => String(r[k]) === String(body[k])));
      if (existing) { Object.assign(existing, body); return json([existing], 201); }
    }
    const row = { id: nextId++, created_at: new Date().toISOString(), ...body };
    rows.push(row);
    return json([row], 201);
  }
  if (method === "PATCH") {
    const hit = rows.filter((r) => matches(r, filters));
    hit.forEach((r) => Object.assign(r, body));
    return json(hit);
  }
  if (method === "DELETE") {
    const hit = rows.filter((r) => matches(r, filters));
    tables[table] = rows.filter((r) => !hit.includes(r));
    return json(hit);
  }
  return json([]);
}

const realFetch = globalThis.fetch;
before(() => {
  globalThis.fetch = fakeFetch;
  for (const k of Object.values(KEYS)) {
    tables.api_keys.push({ id: nextId++, key_hash: sha(k.token), label: "test", role: k.role, owner_user_id: k.owner_user_id, revoked_at: null });
  }
});
after(() => { globalThis.fetch = realFetch; });

const kv = new Map();
const env = {
  SUPABASE_URL: "https://x.supabase.co", SUPABASE_KEY: "svc", ADMIN_API_KEY: "root-secret", COHERE_API_KEY: "c",
  RATE_LIMIT_KV: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, v); }, delete: async (k) => { kv.delete(k); } },
};
const ctx = { waitUntil: () => {} };
let ip = 1;
export async function call(who, method, path, body) {
  const token = who === "root" ? "root-secret" : who ? KEYS[who].token : null;
  const res = await worker.fetch(new Request("https://api.test" + path, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json", "CF-Connecting-IP": `10.9.0.${ip++ % 250}` },
    body: body ? JSON.stringify(body) : undefined,
  }), env, ctx);
  return { status: res.status, body: await res.json().catch(() => null) };
}

// ── Favorites ───────────────────────────────────────────────────────────────
describe("favorites are kept per developer", () => {
  const fav = { user_id: "alice", resource_type: "food", resource_id: 12 };

  test("saving returns the client's own user_id", async () => {
    const r = await call("devA", "POST", "/favorites", fav);
    assert.equal(r.status, 200);
    const row = Array.isArray(r.body.data) ? r.body.data[0] : r.body.data;
    assert.equal(row.user_id, "alice");
  });

  test("the stored id carries the developer tag", () => {
    assert.ok(tables.favorites.some((r) => r.user_id === "u:dev-a:alice"));
    assert.ok(!tables.favorites.some((r) => r.user_id === "alice"));
  });

  test("the same developer can read it, with any of their keys", async () => {
    for (const who of ["devA", "devA2"]) {
      const r = await call(who, "GET", "/favorites?user_id=alice");
      assert.equal(r.status, 200);
      assert.equal(r.body.data.length, 1);
      assert.equal(r.body.data[0].user_id, "alice");
    }
  });

  test("another developer using the same user_id sees nothing", async () => {
    const r = await call("devB", "GET", "/favorites?user_id=alice");
    assert.equal(r.status, 200);
    assert.equal(r.body.data.length, 0);
  });

  test("another developer cannot delete it", async () => {
    const r = await call("devB", "DELETE", "/favorites", fav);
    assert.equal(r.status, 200);
    assert.equal(r.body.removed, false);
    assert.equal(tables.favorites.length, 1);
  });

  test("old rows saved without a tag are not returned", async () => {
    tables.favorites.push({ id: nextId++, user_id: "legacy", resource_type: "food", resource_id: 1 });
    const r = await call("devA", "GET", "/favorites?user_id=legacy");
    assert.equal(r.body.data.length, 0);
  });

  test("missing user_id is a 400", async () => {
    assert.equal((await call("devA", "GET", "/favorites")).status, 400);
    assert.equal((await call("devA", "POST", "/favorites", { resource_type: "food", resource_id: 1 })).status, 400);
  });

  test("a user_id over 200 characters is a 400", async () => {
    const r = await call("devA", "POST", "/favorites", { ...fav, user_id: "x".repeat(201) });
    assert.equal(r.status, 400);
    assert.match(r.body.message, /200 characters/);
  });

  test("no key is refused", async () => {
    assert.equal((await call(null, "GET", "/favorites?user_id=alice")).status, 401);
  });

  test("the owner can delete it", async () => {
    const r = await call("devA", "DELETE", "/favorites", fav);
    assert.equal(r.body.removed, true);
    assert.equal(tables.favorites.filter((x) => x.user_id.startsWith("u:dev-a:")).length, 0);
  });
});

// ── History ─────────────────────────────────────────────────────────────────
describe("history is kept per developer", () => {
  const view = { user_id: "bob", resource_type: "packaged", resource_id: 5 };

  test("logging a view returns the client's own user_id", async () => {
    const r = await call("devA", "POST", "/history", view);
    assert.equal(r.status, 200);
    const row = Array.isArray(r.body.data) ? r.body.data[0] : r.body.data;
    assert.equal(row.user_id, "bob");
    assert.ok(tables.view_history.some((x) => x.user_id === "u:dev-a:bob"));
  });

  test("the owner reads it back", async () => {
    const r = await call("devA2", "GET", "/history?user_id=bob");
    assert.equal(r.status, 200);
    assert.equal(r.body.data.length, 1);
    assert.equal(r.body.data[0].user_id, "bob");
  });

  test("another developer sees nothing", async () => {
    const r = await call("devB", "GET", "/history?user_id=bob");
    assert.equal(r.status, 200);
    assert.equal(r.body.data.length, 0);
  });

  test("another developer logging the same user_id gets a separate row", async () => {
    await call("devB", "POST", "/history", view);
    assert.equal(tables.view_history.filter((x) => x.resource_id === 5).length, 2);
    assert.equal((await call("devA", "GET", "/history?user_id=bob")).body.data.length, 1);
  });

  test("missing or too long user_id is a 400", async () => {
    assert.equal((await call("devA", "GET", "/history")).status, 400);
    assert.equal((await call("devA", "POST", "/history", { ...view, user_id: "y".repeat(201) })).status, 400);
  });
});

// ── Food log ────────────────────────────────────────────────────────────────
describe("food log entries are kept per developer", () => {
  const entry = { user_id: "carol", meal_type: "lunch", calories: 450, food_name: "nsima", entry_date: "2026-11-10" };
  let entryId;

  test("logging a meal returns the client's own user_id", async () => {
    const r = await call("devA", "POST", "/log", entry);
    assert.equal(r.status, 200);
    assert.equal(r.body.data.user_id, "carol");
    entryId = r.body.data.id;
    assert.equal(tables.food_log_entries.find((x) => x.id === entryId).user_id, "u:dev-a:carol");
  });

  test("the owner lists it", async () => {
    const r = await call("devA2", "GET", "/log?user_id=carol&date=2026-11-10");
    assert.equal(r.status, 200);
    assert.equal(r.body.data.length, 1);
    assert.equal(r.body.data[0].user_id, "carol");
  });

  test("another developer lists nothing", async () => {
    const r = await call("devB", "GET", "/log?user_id=carol");
    assert.equal(r.status, 200);
    assert.equal(r.body.data.length, 0);
  });

  test("another developer cannot delete it, even with the right id and user_id", async () => {
    const r = await call("devB", "DELETE", `/log/${entryId}?user_id=carol`);
    assert.equal(r.status, 404);
    assert.ok(tables.food_log_entries.some((x) => x.id === entryId));
  });

  test("bad input is refused", async () => {
    assert.equal((await call("devA", "GET", "/log")).status, 400);
    assert.equal((await call("devA", "POST", "/log", { ...entry, user_id: "" })).status, 400);
    assert.equal((await call("devA", "POST", "/log", { ...entry, user_id: "z".repeat(201) })).status, 400);
    assert.equal((await call("devA", "DELETE", `/log/${entryId}`)).status, 400);
    assert.equal((await call(null, "GET", "/log?user_id=carol")).status, 401);
  });
});

describe("reading one food log entry by id", () => {
  let entryId;
  before(async () => {
    const r = await call("devA", "POST", "/log", { user_id: "dan", meal_type: "dinner", calories: 300 });
    entryId = r.body.data.id;
  });

  test("the owner can read it", async () => {
    const r = await call("devA", "GET", `/log/${entryId}`);
    assert.equal(r.status, 200);
    assert.equal(r.body.data.user_id, "dan");
  });

  test("another developer gets 404, the same as a missing entry", async () => {
    const other = await call("devB", "GET", `/log/${entryId}`);
    const missing = await call("devB", "GET", "/log/999999");
    assert.equal(other.status, 404);
    assert.equal(missing.status, 404);
    assert.equal(other.body.message, missing.body.message);
  });

  test("an old entry without a tag gets 404", async () => {
    const id = nextId++;
    tables.food_log_entries.push({ id, user_id: "dan", meal_type: "snack", calories: 1 });
    assert.equal((await call("devA", "GET", `/log/${id}`)).status, 404);
  });
});

describe("food log summary is kept per developer", () => {
  before(async () => {
    await call("devA", "POST", "/log", { user_id: "erin", meal_type: "breakfast", calories: 200, entry_date: "2026-11-11" });
    await call("devB", "POST", "/log", { user_id: "erin", meal_type: "breakfast", calories: 900, entry_date: "2026-11-11" });
  });

  test("daily totals only count the caller's own entries", async () => {
    const a = await call("devA", "GET", "/log/summary?user_id=erin&date=2026-11-11");
    const b = await call("devB", "GET", "/log/summary?user_id=erin&date=2026-11-11");
    assert.equal(a.status, 200);
    assert.equal(a.body.data.total_calories, 200);
    assert.equal(a.body.data.user_id, "erin");
    assert.equal(b.body.data.total_calories, 900);
  });

  test("weekly totals only count the caller's own entries", async () => {
    const r = await call("devA", "GET", "/log/summary?user_id=erin&period=weekly&date=2026-11-12");
    assert.equal(r.status, 200);
    assert.equal(r.body.data.total_calories, 200);
  });

  test("a developer with no entries for that user gets zero", async () => {
    tables.api_keys.push({ id: nextId++, key_hash: sha("cnr_dev_c"), label: "t", role: "consumer", owner_user_id: "dev-c", revoked_at: null });
    KEYS.devC = { token: "cnr_dev_c" };
    const r = await call("devC", "GET", "/log/summary?user_id=erin&date=2026-11-11");
    assert.equal(r.body.data.total_calories, 0);
  });

  test("missing or too long user_id is a 400", async () => {
    assert.equal((await call("devA", "GET", "/log/summary")).status, 400);
    assert.equal((await call("devA", "GET", `/log/summary?user_id=${"q".repeat(201)}`)).status, 400);
  });
});

// ── Assistant memory ────────────────────────────────────────────────────────
describe("assistant memory is kept per developer", () => {
  test("writing returns the client's own session_id", async () => {
    const r = await call("devA", "POST", "/memory/write", { session_id: "visit-1", content: "Allergic to groundnuts" });
    assert.equal(r.status, 200);
    assert.equal(r.body.data.session_id, "visit-1");
    assert.ok(tables.assistant_memory.some((x) => x.session_id === "u:dev-a:visit-1"));
  });

  test("the owner recalls it (POST and GET)", async () => {
    const post = await call("devA", "POST", "/memory/recall", { session_id: "visit-1", query: "allergies" });
    assert.equal(post.status, 200);
    assert.equal(post.body.data.length, 1);
    assert.equal(post.body.data[0].session_id, "visit-1");
    assert.equal(post.body.session_id, "visit-1");
    const get = await call("devA2", "GET", "/memory/recall?session_id=visit-1&query=allergy");
    assert.equal(get.body.data.length, 1);
  });

  test("another developer recalls nothing, even right after the owner (no cache leak)", async () => {
    const r = await call("devB", "POST", "/memory/recall", { session_id: "visit-1", query: "allergies" });
    assert.equal(r.status, 200);
    assert.equal(r.body.data.length, 0);
  });

  test("the lookup sent to the database uses the tagged id", () => {
    const rpc = sent.filter((s) => s.table === "rpc:match_memory").map((s) => s.body.match_session_id);
    assert.ok(rpc.includes("u:dev-b:visit-1"));
    assert.ok(!rpc.includes("visit-1"));
  });

  test("bad input is refused", async () => {
    assert.equal((await call("devA", "POST", "/memory/write", { content: "x" })).status, 400);
    assert.equal((await call("devA", "POST", "/memory/write", { session_id: "s".repeat(201), content: "x" })).status, 400);
    assert.equal((await call("devA", "POST", "/memory/recall", { query: "x" })).status, 400);
    assert.equal((await call(null, "POST", "/memory/recall", { session_id: "visit-1", query: "x" })).status, 401);
  });
});

describe("/rag/ask only pulls in the caller's own memory", () => {
  test("the memory lookup uses the caller's tagged session id", async () => {
    sent.length = 0;
    await call("devB", "POST", "/rag/ask", { query: "what should this patient avoid?", session_id: "visit-1" });
    const ids = sent.filter((s) => s.table === "rpc:match_memory").map((s) => s.body.match_session_id);
    assert.ok(ids.length > 0, "memory lookup should have run");
    assert.ok(ids.every((id) => id === "u:dev-b:visit-1"), `got ${ids.join(", ")}`);
  });

  test("a session_id over 200 characters is a 400", async () => {
    const r = await call("devA", "POST", "/rag/ask", { query: "x", session_id: "s".repeat(201) });
    assert.equal(r.status, 400);
  });
});

describe("/batch sub-requests are scoped the same way", () => {
  before(async () => {
    await call("devA", "POST", "/favorites", { user_id: "fay", resource_type: "food", resource_id: 77 });
  });

  test("the owner sees the row through /batch", async () => {
    const r = await call("devA", "POST", "/batch", { requests: [{ id: "f", method: "GET", path: "/favorites?user_id=fay" }] });
    assert.equal(r.status, 200);
    const sub = r.body.data?.[0] ?? r.body.responses?.[0];
    assert.equal(sub.status, 200);
    assert.equal(sub.body.data.length, 1);
    assert.equal(sub.body.data[0].user_id, "fay");
  });

  test("another developer sees nothing through /batch", async () => {
    const r = await call("devB", "POST", "/batch", { requests: [{ id: "f", method: "GET", path: "/favorites?user_id=fay" }] });
    const sub = r.body.data?.[0] ?? r.body.responses?.[0];
    assert.equal(sub.status, 200);
    assert.equal(sub.body.data.length, 0);
  });
});

export { tables, sent };
