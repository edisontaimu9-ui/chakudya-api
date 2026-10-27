// Telegram security alerts (v1.73.0), called from authAndRateGate() in src/index.js.
//   security.auth_failures  one client failed authentication N times within a window (default 10 in 10 min)
//   security.admin_denied   a valid key (a developer, reviewer or other non-root key) tried an admin route it is not allowed to use
//   security.rate_limit     one client was rate limited N times within a window (default 20 in 10 min)
// Failed authentication means a bearer token that did not match any key, or no key at all on an admin route. A missing key
// on an ordinary route is not counted, so developers who forgot their key do not trip it.
// A client is shown as a short tag (an HMAC of its IP, keyed with a Worker secret), never as the IP, so repeats can be
// told apart without exposing anyone. Also sent: the normalised route, the country code Cloudflare reports, counts and the
// window. Never sent: the IP, the token or key, headers, query strings or bodies.
// Tuning (optional [vars]): SECURITY_AUTH_FAIL_THRESHOLD, SECURITY_RATE_LIMIT_THRESHOLD, SECURITY_WINDOW_MIN (1-120).
// Counters live in RATE_LIMIT_KV; without it nothing is sent. Every function here never throws and is meant for ctx.waitUntil.

import { notify } from "./notify.js";
import { routePattern } from "./requestLog.js";

const DEFAULT_AUTH_FAIL = 10;
const DEFAULT_RATE_LIMIT = 20;
const DEFAULT_WINDOW_MIN = 10;
const DENIED_TTL_S = 3600;

function intEnv(env, name, dflt, min, max) {
  const n = parseInt(env?.[name] || "", 10);
  return Number.isFinite(n) && n >= min ? Math.min(n, max) : dflt;
}

export const authFailThreshold = (env) => intEnv(env, "SECURITY_AUTH_FAIL_THRESHOLD", DEFAULT_AUTH_FAIL, 2, 1000);
export const rateLimitThreshold = (env) => intEnv(env, "SECURITY_RATE_LIMIT_THRESHOLD", DEFAULT_RATE_LIMIT, 2, 5000);
export const windowMinutes = (env) => intEnv(env, "SECURITY_WINDOW_MIN", DEFAULT_WINDOW_MIN, 1, 120);

/** A short, stable, non-reversible tag for the caller (8 hex chars of HMAC-SHA256 over the IP). */
export async function clientTag(env, request) {
  try {
    const ip = request?.headers?.get("CF-Connecting-IP") || "unknown";
    const secret = String(env?.ADMIN_API_KEY || env?.SUPABASE_KEY || "chakudya-tag");
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(ip)));
    return Array.from(sig.slice(0, 4)).map((b) => b.toString(16).padStart(2, "0")).join("");
  } catch (_) {
    return "unknown";
  }
}

function routeOf(request) {
  try { return `${request.method} ${routePattern(new URL(request.url).pathname)}`; } catch (_) { return "unknown"; }
}

function countryOf(request) {
  const c = request?.cf?.country;
  return typeof c === "string" && /^[A-Z]{2}$/.test(c) ? c : undefined;
}

/**
 * Counts one event for `counterKey` inside a fixed window and alerts once when the count reaches the threshold.
 * Returns { count, alerted } and never throws.
 */
async function countAndAlert(env, { counterKey, threshold, type, fields, now = Date.now() }) {
  try {
    const kv = env?.RATE_LIMIT_KV;
    if (!kv) return { count: 0, alerted: false, reason: "no_kv" };
    const windowS = windowMinutes(env) * 60;
    const key = `notify:sec:${counterKey}`;
    let state = null;
    try { state = JSON.parse((await kv.get(key)) || "null"); } catch (_) { state = null; }
    if (!state || now - state.first >= windowS * 1000) state = { n: 0, first: now, alerted: false };
    state.n += 1;

    let alerted = state.alerted;
    if (!alerted && state.n >= threshold) {
      const r = await notify(env, type, { ...fields, attempts: state.n, window: `${windowMinutes(env)} min` }, {
        dedupeKey: `${counterKey}:${Math.floor(state.first / 1000)}`,
        ttlS: windowS,
        at: new Date(now).toISOString(),
      });
      if (r.sent) { state.alerted = true; alerted = true; }
    }
    const left = Math.max(60, Math.ceil(windowS - (now - state.first) / 1000));
    await kv.put(key, JSON.stringify(state), { expirationTtl: left });
    return { count: state.n, alerted };
  } catch (_) {
    return { count: 0, alerted: false, reason: "error" };
  }
}

/** A failed authentication from this client. */
export async function notifyAuthFailure(env, request, { now } = {}) {
  const tag = await clientTag(env, request);
  return countAndAlert(env, {
    counterKey: `auth:${tag}`,
    threshold: authFailThreshold(env),
    type: "security.auth_failures",
    fields: { client: tag, country: countryOf(request), route: routeOf(request) },
    now,
  });
}

/** A rate-limited reply. `keyId` is set when the caller used a consumer key (counted per key instead of per client). */
export async function notifyRateLimited(env, request, { keyId = null, now } = {}) {
  const tag = await clientTag(env, request);
  const subject = keyId != null ? `developer key #${keyId}` : `client ${tag}`;
  return countAndAlert(env, {
    counterKey: `rate:${keyId != null ? `k${keyId}` : tag}`,
    threshold: rateLimitThreshold(env),
    type: "security.rate_limit",
    fields: { who: subject, country: countryOf(request), route: routeOf(request) },
    now,
  });
}

/**
 * A valid, non-root credential was refused on an admin route. info: { role, required, label }.
 * Alerts at once, then stays quiet about the same caller and route for an hour.
 */
export async function notifyAdminDenied(env, request, info = {}) {
  try {
    const tag = await clientTag(env, request);
    const route = routeOf(request);
    return await notify(env, "security.admin_denied", {
      route,
      role: info.role,
      needed: info.required,
      label: info.label,
      client: tag,
      country: countryOf(request),
    }, { dedupeKey: `sec.denied:${info.label || tag}:${route}`, ttlS: DENIED_TTL_S });
  } catch (_) {
    return { sent: false, reason: "error" };
  }
}
