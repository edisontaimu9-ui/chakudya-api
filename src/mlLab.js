// CNR <-> ML Laboratory integration (v1.83.0). Contract: cnr-ml-contract/1 (see the lab repo, docs/CNR_INTEGRATION.md).
//
// CNR -> lab (admin key, nothing stored here):
//   GET  /ml/status                 is the lab configured and reachable, is our key accepted, which models are deployed
//   GET  /ml/models                 deployed models and the exact features each expects, plus the last event the lab sent
//   POST /ml/assess/{slug}          { cases: [{ case_ref, features }] }  up to 50 cases -> risk estimates, one per case_ref
// lab -> CNR (signed webhook, no API key):
//   POST /hooks/ml-lab              model.deployed | model.rolled_back | model.retired. Verified with HMAC-SHA256 over
//                                   "<x-ml-lab-timestamp>.<raw body>" (header x-ml-lab-signature: sha256=<hex>), five-minute
//                                   window, one event_id accepted once. Sends a Telegram notice and remembers the last event per model.
//
// Config: ML_LAB_URL ([vars], e.g. https://ml.chakudya.xyz), secrets ML_LAB_KEY (a lab key with the "service" role) and
// ML_LAB_WEBHOOK_SECRET (>= 32 chars, the same value as CNR_WEBHOOK_SECRET on the lab).
//
// Safety, as agreed with the lab: case_ref is an opaque reference only CNR can map back to a person (never a name, phone or ID);
// features are measurements only (the lab rejects unknown fields). Request and response bodies are never logged or stored here.
// Every estimate is decision support: the lab's safety notice, model version and caveats are passed through untouched.
// The lab is the authority on whether a model is deployed: a 409 from it is relayed as is, whatever a stored event says.

import { notify } from "./notify.js";

export const CONTRACT = "cnr-ml-contract/1";
const CASE_REF = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const CORRELATION = /^[A-Za-z0-9_.:-]{1,64}$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,80}$/;
const MAX_CASES = 50;
const TIMEOUT_MS = 20000;
const WEBHOOK_WINDOW_S = 300;
const MAX_WEBHOOK_BYTES = 16 * 1024;
const EVENT_TTL_S = 86400;
const STATE_TTL_S = 90 * 86400;
const WEBHOOK_EVENTS = new Set(["model.deployed", "model.rolled_back", "model.retired"]);

const str = (x) => (typeof x === "string" && x.trim() ? x.trim() : null);
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);

export function mlLabConfigured(env) {
  return Boolean(str(env?.ML_LAB_URL) && str(env?.ML_LAB_KEY));
}

/** The lab address, or null when it is not an http(s) URL without credentials. https is required unless the host is local. */
export function labBase(env) {
  try {
    const u = new URL(str(env?.ML_LAB_URL) || "");
    if (u.username || u.password) return null;
    const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
    if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) return null;
    return u.origin;
  } catch (_) { return null; }
}

/** One call to the lab. Never throws. Returns { ok, status, data } or { ok:false, status:0, reason }. Bodies are not logged. */
export async function callLab(env, path, { method = "GET", body, correlationId, auth = true } = {}, fetchImpl = fetch) {
  const base = labBase(env);
  if (!base) return { ok: false, status: 0, reason: "ML_LAB_URL is not a valid https address" };
  const headers = { Accept: "application/json", "User-Agent": "chakudya-api" };
  if (auth) headers["X-API-Key"] = env.ML_LAB_KEY;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (correlationId) headers["X-Request-Id"] = correlationId;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: ctl.signal, redirect: "manual" });
    let data = null;
    try { data = await res.json(); } catch (_) { /* not JSON */ }
    return { ok: res.status >= 200 && res.status < 300, status: res.status, data, retryAfter: res.headers?.get?.("Retry-After") || null };
  } catch (e) {
    return { ok: false, status: 0, reason: e?.name === "AbortError" ? "timeout" : "unreachable" };
  } finally { clearTimeout(timer); }
}

/** Turns a lab reply into one of our responses. The lab's own message is kept for 4xx (it never echoes values); 5xx and network errors become 502. */
function relay(r, { success, err, json }, message) {
  if (r.ok) return success(r.data, { message });
  if (r.status === 0) return err(`ML laboratory unreachable (${r.reason})`, 502);
  const detail = typeof r.data?.detail === "string" ? r.data.detail : "The laboratory refused the request";
  if (r.status === 429) return json({ status: "error", message: detail }, 429, { "Retry-After": r.retryAfter || "60" });
  if ([401, 403].includes(r.status)) return err("The laboratory did not accept this service's key. Check ML_LAB_KEY.", 502);
  if (r.status >= 400 && r.status < 500) return err(detail, r.status);
  return err("The laboratory had a problem. Try again shortly.", 502);
}

async function lastEvents(env) {
  const kv = env?.RATE_LIMIT_KV;
  if (!kv?.list) return {};
  try {
    const out = {};
    const { keys } = await kv.list({ prefix: "mllab:model:" });
    for (const k of keys || []) {
      const v = await kv.get(k.name);
      if (v) out[k.name.slice("mllab:model:".length)] = JSON.parse(v);
    }
    return out;
  } catch (_) { return {}; }
}

export function validateCases(body) {
  if (!isObj(body) || !Array.isArray(body.cases) || !body.cases.length) return { error: "'cases' must be a non-empty array" };
  if (body.cases.length > MAX_CASES) return { error: `At most ${MAX_CASES} cases per request` };
  const seen = new Set();
  for (const [i, c] of body.cases.entries()) {
    if (!isObj(c)) return { error: `Case ${i + 1} must be an object` };
    if (typeof c.case_ref !== "string" || !CASE_REF.test(c.case_ref)) return { error: `Case ${i + 1}: case_ref must be 1-64 letters, digits or . _ : -` };
    if (c.case_ref.includes("@") || /\d{9,}/.test(c.case_ref)) return { error: `Case ${i + 1}: case_ref looks like an email, phone or ID number. Use an opaque reference` };
    if (seen.has(c.case_ref)) return { error: "Each case_ref may appear once per request" };
    seen.add(c.case_ref);
    if (!isObj(c.features) || !Object.keys(c.features).length) return { error: `Case ${i + 1}: features must be an object of measurements` };
  }
  return { cases: body.cases.map((c) => ({ case_ref: c.case_ref, features: c.features })) };
}

export async function handleMlLab(request, env, param, slug, { success, err, json, parseBody }, fetchImpl = fetch) {
  if (!mlLabConfigured(env)) return err("The ML laboratory is not configured (set ML_LAB_URL and the ML_LAB_KEY secret)", 503);
  const helpers = { success, err, json };

  if (param === "status") {
    if (request.method !== "GET") return err("Method not allowed", 405);
    const [health, models] = await Promise.all([
      callLab(env, "/health", { auth: false }, fetchImpl),
      callLab(env, "/v1/integration/cnr/models", {}, fetchImpl),
    ]);
    return success({
      contract: CONTRACT,
      lab_reachable: health.ok,
      lab_status: health.ok ? health.data?.status || "ok" : health.reason || `HTTP ${health.status}`,
      key_accepted: models.ok,
      deployed_models: models.ok ? (models.data?.models || []).map((m) => ({ slug: m.slug, version: m.version, available: m.available })) : [],
      webhook_secret_configured: Boolean(str(env.ML_LAB_WEBHOOK_SECRET)),
      last_events: await lastEvents(env),
    }, { message: "ML laboratory status" });
  }

  if (param === "models") {
    if (request.method !== "GET") return err("Method not allowed", 405);
    const r = await callLab(env, "/v1/integration/cnr/models", {}, fetchImpl);
    if (!r.ok) return relay(r, helpers);
    return success({ ...r.data, last_events: await lastEvents(env) }, { message: "Deployed models" });
  }

  if (param === "assess") {
    if (request.method !== "POST") return err("Method not allowed", 405);
    if (!slug || !SLUG.test(slug)) return err("Use POST /ml/assess/{model-slug}");
    const body = await parseBody(request);
    const v = validateCases(body);
    if (v.error) return err(v.error);
    const hdr = request.headers.get("x-request-id");
    const correlationId = hdr && CORRELATION.test(hdr) ? hdr : undefined;
    const r = await callLab(env, `/v1/integration/cnr/assess/${encodeURIComponent(slug)}`, { method: "POST", body: { cases: v.cases }, correlationId }, fetchImpl);
    return relay(r, helpers, "Risk estimates (decision support only, not diagnoses)");
  }

  return err("Use GET /ml/status, GET /ml/models or POST /ml/assess/{slug}", 404);
}

// ─── lab -> CNR webhook ─────────────────────────────────────────────────────

const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

export async function signEvent(secret, timestamp, rawBody) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return "sha256=" + hex(await crypto.subtle.sign("HMAC", key, enc.encode(`${timestamp}.${rawBody}`)));
}

function safeEqual(a, b) {
  const x = enc.encode(String(a)); const y = enc.encode(String(b));
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

/**
 * POST /hooks/ml-lab. 503 without the secret, 401 for a missing or stale timestamp or a wrong signature (checked before the body is parsed),
 * 413 over 16 KB, 400 for a malformed event, 200 { duplicate: true } for an event_id seen in the last day, 200 { received: true } otherwise.
 * `nowMs` is injectable for tests.
 */
export async function handleMlLabWebhook(request, env, ctx, { success, err }, nowMs = Date.now()) {
  if (request.method !== "POST") return err("Method not allowed", 405);
  const secret = str(env.ML_LAB_WEBHOOK_SECRET);
  if (!secret || secret.length < 32) return err("ML_LAB_WEBHOOK_SECRET is not configured (32+ characters)", 503);

  const ts = request.headers.get("x-ml-lab-timestamp") || "";
  const sig = request.headers.get("x-ml-lab-signature") || "";
  if (!/^\d{9,12}$/.test(ts) || Math.abs(nowMs / 1000 - Number(ts)) > WEBHOOK_WINDOW_S) return err("Unauthorized", 401);

  let raw;
  try { raw = await request.text(); } catch (_) { return err("Unreadable body"); }
  if (raw.length > MAX_WEBHOOK_BYTES) return err("Payload too large", 413);
  if (!safeEqual(sig, await signEvent(secret, ts, raw))) return err("Unauthorized", 401);

  let ev;
  try { ev = JSON.parse(raw); } catch (_) { return err("A JSON body is required"); }
  const slug = ev?.model?.slug;
  const version = ev?.model?.version;
  if (!isObj(ev) || !WEBHOOK_EVENTS.has(ev.event) || typeof ev.event_id !== "string" || !/^[a-f0-9]{8,64}$/.test(ev.event_id)
      || typeof slug !== "string" || !SLUG.test(slug) || !Number.isInteger(version) || version < 1) return err("Not a recognised laboratory event");

  const kv = env.RATE_LIMIT_KV;
  if (kv) {
    try {
      if (await kv.get(`mllab:evt:${ev.event_id}`)) return success({ received: true, duplicate: true });
      await kv.put(`mllab:evt:${ev.event_id}`, "1", { expirationTtl: EVENT_TTL_S });
      await kv.put(`mllab:model:${slug}`, JSON.stringify({ event: ev.event, version, at: typeof ev.occurred_at === "string" ? ev.occurred_at.slice(0, 40) : null }), { expirationTtl: STATE_TTL_S });
    } catch (_) { /* a KV problem must not make the lab retry forever; the lab stays the authority */ }
  }
  try { ctx?.waitUntil?.(notify(env, "ml.model", { model: slug, version: String(version), event: ev.event }, { dedupeKey: `ml.model:${ev.event_id}`, ttlS: EVENT_TTL_S })); } catch (_) { /* never break the reply */ }
  return success({ received: true });
}
