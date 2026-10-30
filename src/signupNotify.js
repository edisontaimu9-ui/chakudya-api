// Telegram notification for every new developer sign-up (v1.74.0).
//   POST /hooks/signup   called by a Supabase database trigger on auth.users (sql/044), authenticated with the
//                        shared secret in x-webhook-secret (SIGNUP_WEBHOOK_SECRET), exactly like POST /rag/webhook.
// Only the sign-up method (email, google, ...) and whether the address is already confirmed are sent to Telegram.
// The email, the user id and any profile data are never sent there; notify.js would drop them anyway. The user id is
// used only inside the dedupe key, which lives in KV and never reaches Telegram.
// v1.76.0: the same hook also drives the welcome email (src/welcomeEmail.js). The trigger (sql/047) now sends the
// address and also fires when email_confirmed_at is set, so the email goes only to a confirmed address.

import { notify } from "./notify.js";
import { sendDeveloperEmail } from "./welcomeEmail.js";

const NEW_USER_TTL_S = 30 * 86400;
const MAX_BODY_BYTES = 64 * 1024;

function safeEqual(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(String(a));
  const y = enc.encode(String(b));
  let diff = x.length ^ y.length;
  const len = Math.max(x.length, y.length);
  for (let i = 0; i < len; i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

/** Pulls only the safe facts out of a Supabase database-webhook payload for auth.users. Null if it is not a sign-up. */
export function parseSignup(body) {
  if (!body || body.type !== "INSERT" || body.schema !== "auth" || body.table !== "users") return null;
  const rec = body.record;
  if (!rec || typeof rec !== "object" || !rec.id) return null;
  const provider = String(rec.raw_app_meta_data?.provider || "email").toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 30) || "email";
  const confirmed = !!(rec.email_confirmed_at || rec.confirmed_at);
  return { userRef: String(rec.id), provider, confirmed };
}

/**
 * For the welcome email (v1.76.0): the account is confirmed and has an address. True for a sign-up that arrives already
 * confirmed (Google, Facebook) and for an UPDATE where email_confirmed_at went from empty to set (email sign-up, after the
 * developer clicks the link). The address is returned for the emailer only; it never goes to Telegram. Null otherwise.
 */
export function parseConfirmedAccount(body) {
  if (!body || body.schema !== "auth" || body.table !== "users") return null;
  const rec = body.record;
  if (!rec || typeof rec !== "object" || !rec.id || !rec.email) return null;
  const nowConfirmed = !!(rec.email_confirmed_at || rec.confirmed_at);
  if (!nowConfirmed) return null;
  if (body.type === "UPDATE") {
    const old = body.old_record;
    if (old && (old.email_confirmed_at || old.confirmed_at)) return null; // already confirmed before: not new
  } else if (body.type !== "INSERT") {
    return null;
  }
  return { userRef: String(rec.id), to: String(rec.email).trim().toLowerCase() };
}

/** Sends the Telegram message for one sign-up. Never throws. */
export async function notifySignup(env, info = {}) {
  try {
    if (!info.userRef) return { sent: false, reason: "no_user" };
    return await notify(
      env,
      "user.signup",
      { method: info.provider || "email", confirmed: info.confirmed ? "yes" : "no" },
      { dedupeKey: `user.signup:${info.userRef}`, ttlS: NEW_USER_TTL_S }
    );
  } catch (_) {
    return { sent: false, reason: "error" };
  }
}

/**
 * POST /hooks/signup. 503 if the secret is not set, 401 on a wrong secret, 200 for anything that is not a
 * sign-up (so Supabase does not retry), 200 { notified: true } once the message is queued. The message is
 * sent in ctx.waitUntil so the database trigger gets its answer straight away.
 */
export async function handleSignupWebhook(request, env, ctx, { success, err }) {
  if (request.method !== "POST") return err("Method not allowed", 405);
  const secret = env.SIGNUP_WEBHOOK_SECRET;
  if (!secret) return err("SIGNUP_WEBHOOK_SECRET is not configured", 503);
  if (!safeEqual(request.headers.get("x-webhook-secret") || "", secret)) return err("Unauthorized", 401);

  let body = null;
  try {
    const text = await request.text();
    if (text.length > MAX_BODY_BYTES) return err("Payload too large", 413);
    body = JSON.parse(text);
  } catch (_) { /* handled below */ }
  if (!body) return err("A JSON body is required");

  const info = parseSignup(body);
  const account = parseConfirmedAccount(body);
  if (!info && !account) return success({ notified: false }, { message: "Ignored: not a sign-up" });

  // Telegram notice: only for the sign-up itself (INSERT). Welcome email: once the address is confirmed.
  const tasks = [];
  if (info) tasks.push(notifySignup(env, info));
  if (account) tasks.push(sendDeveloperEmail(env, "welcome", account));
  for (const task of tasks) {
    try { if (ctx?.waitUntil) ctx.waitUntil(task); } catch (_) { /* never break the reply */ }
  }
  return success(account ? { notified: !!info, emailed: true } : { notified: true });
}
