// A tiny stand-in for the Supabase REST API, for the Docker check only.
// Holds rows in memory and understands the few query forms the Worker uses.
// Seeds two developer keys (dev-a, dev-b). Never use with real data.
import { createServer } from "node:http";
import { createHash } from "node:crypto";

const sha = (s) => createHash("sha256").update(s).digest("hex");
const tables = { api_keys: [], favorites: [], view_history: [], food_log_entries: [] };
let nextId = 1;

for (const [token, owner] of [["cnr_docker_dev_a", "dev-a"], ["cnr_docker_dev_b", "dev-b"]]) {
  tables.api_keys.push({ id: nextId++, key_hash: sha(token), label: "docker", role: "consumer", owner_user_id: owner, revoked_at: null });
}

const RESERVED = ["select", "order", "limit", "offset", "on_conflict"];
function matches(row, filters) {
  return Object.entries(filters).every(([k, f]) => {
    if (f === "is.null") return row[k] == null;
    if (f.startsWith("eq.")) return String(row[k]) === f.slice(3);
    if (f.startsWith("gte.")) return String(row[k]) >= f.slice(4);
    return true;
  });
}

createServer(async (req, res) => {
  const u = new URL(req.url, "http://x");
  let raw = "";
  for await (const c of req) raw += c;
  const body = raw ? JSON.parse(raw) : null;
  const send = (b, s = 200, h = {}) => { res.writeHead(s, { "Content-Type": "application/json", ...h }); res.end(JSON.stringify(b)); };

  // Lets the check script peek at what was stored.
  if (u.pathname === "/_dump") return send(tables);

  const name = u.pathname.replace("/rest/v1/", "");
  const rows = tables[name];
  if (!rows) return send([]);
  const filters = Object.fromEntries([...u.searchParams].filter(([k]) => !RESERVED.includes(k)));

  if (req.method === "GET") {
    const hit = rows.filter((r) => matches(r, filters));
    return send(hit, 200, { "Content-Range": `0-${hit.length}/${hit.length}` });
  }
  if (req.method === "POST") {
    const conflict = u.searchParams.get("on_conflict");
    const existing = conflict && rows.find((r) => conflict.split(",").every((k) => String(r[k]) === String(body[k])));
    if (existing) { Object.assign(existing, body); return send([existing], 201); }
    const row = { id: nextId++, created_at: new Date().toISOString(), ...body };
    rows.push(row);
    return send([row], 201);
  }
  if (req.method === "PATCH") {
    const hit = rows.filter((r) => matches(r, filters));
    hit.forEach((r) => Object.assign(r, body));
    return send(hit);
  }
  if (req.method === "DELETE") {
    const hit = rows.filter((r) => matches(r, filters));
    tables[name] = rows.filter((r) => !hit.includes(r));
    return send(hit);
  }
  send([]);
}).listen(54321, () => console.log("fake supabase on :54321"));
