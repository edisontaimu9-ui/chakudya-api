// Telegram notifications for API errors and upstream failures (v1.72.0).
//   api.error         any 5xx reply from the Worker (except GET /health, which the health alert covers)
//   upstream.failure  a failed call to Cohere, Groq, USDA or FatSecret (thrown error, timeout or non-2xx reply)
// Grouped so one bad endpoint cannot flood the chat: the first failure of a kind alerts at once; further failures of
// the same kind are only counted in KV; once the window has passed, the next failure sends one summary with the count.
// After a quiet window the kind starts fresh. The message holds the method, a normalised route (/foods/:id), the status,
// the request id and counts - never the URL query, headers, body, error text or caller. A send that fails is retried by
// the next failure because the group state only moves forward after a successful send.

import { notify } from "./notify.js";
import { routePattern } from "./requestLog.js";

export const API_ERROR_WINDOW_S = 15 * 60;
export const UPSTREAM_WINDOW_S = 30 * 60;

/**
 * Sends the first failure of a kind immediately, counts the rest, and sends a summary once per window.
 * Returns { sent, grouped?, reason? }. Never throws.
 */
export async function notifyGrouped(env, type, sig, fields, { windowS, now = Date.now(), requestId } = {}) {
  try {
    const kv = env?.RATE_LIMIT_KV;
    if (!kv) return { sent: false, reason: "no_kv" }; // grouping needs KV; without it we stay quiet rather than flood
    const key = `notify:grp:${sig}`;
    let state = null;
    try { state = JSON.parse((await kv.get(key)) || "null"); } catch (_) { state = null; }

    const bucket = Math.floor(now / 60000);
    const at = new Date(now).toISOString();

    if (!state) {
      const r = await notify(env, type, fields, { dedupeKey: `${sig}:${bucket}`, ttlS: 90, at });
      if (r.sent) await kv.put(key, JSON.stringify({ n: 0, sentAt: now }), { expirationTtl: windowS * 2 });
      return { sent: r.sent, ...(r.reason ? { reason: r.reason } : {}) };
    }

    const n = (state.n || 0) + 1;
    const elapsedMs = now - (state.sentAt || now);
    if (elapsedMs < windowS * 1000) {
      await kv.put(key, JSON.stringify({ n, sentAt: state.sentAt }), { expirationTtl: windowS * 2 });
      return { sent: false, grouped: true, count: n };
    }

    const mins = Math.max(1, Math.round(elapsedMs / 60000));
    const r = await notify(env, type, { ...fields, repeats: `${n} more in the last ${mins} min` }, { dedupeKey: `${sig}:${bucket}`, ttlS: 90, at });
    if (r.sent) await kv.put(key, JSON.stringify({ n: 0, sentAt: now }), { expirationTtl: windowS * 2 });
    else await kv.put(key, JSON.stringify({ n, sentAt: state.sentAt }), { expirationTtl: windowS * 2 });
    return { sent: r.sent, count: n, ...(r.reason ? { reason: r.reason } : {}) };
  } catch (_) {
    return { sent: false, reason: "error" };
  }
}

/** info: { method, path, status, requestId, now? }. Only 5xx replies notify. */
export async function notifyApiError(env, info = {}) {
  try {
    const { method, path, status, requestId } = info;
    if (!(status >= 500)) return { sent: false, reason: "not_5xx" };
    if (method === "OPTIONS" || path === "/health") return { sent: false, reason: "excluded" };
    const route = routePattern(path);
    return await notifyGrouped(
      env,
      "api.error",
      `api:${method} ${route}:${status}`,
      { route: `${method} ${route}`, status, request_id: requestId },
      { windowS: API_ERROR_WINDOW_S, now: info.now }
    );
  } catch (_) {
    return { sent: false, reason: "error" };
  }
}

/** info: { service, detail, now? } where detail is a short, safe reason such as "HTTP 429" or "network error or timeout". */
export async function notifyUpstreamFailure(env, info = {}) {
  try {
    const { service, detail } = info;
    if (!service) return { sent: false, reason: "no_service" };
    return await notifyGrouped(
      env,
      "upstream.failure",
      `upstream:${service}`,
      { service, detail },
      { windowS: UPSTREAM_WINDOW_S, now: info.now }
    );
  } catch (_) {
    return { sent: false, reason: "error" };
  }
}
