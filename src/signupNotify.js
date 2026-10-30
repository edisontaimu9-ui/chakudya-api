// Telegram notification for every new developer sign-up (v1.74.0).
//   POST /hooks/signup   called by a Supabase database trigger on auth.users (sql/044), authenticated with the
//                        shared secret in x-webhook-secret (SIGNUP_WEBHOOK_SECRET), exactly like POST /rag/webhook.
// Only the sign-up method (email, google, ...) and whether the address is already confirmed are sent to Telegram.
// The email, the user id and any profile data are never sent there; notify.js would drop them anyway. The user id is
// used only inside the dedupe key, which lives in KV and never reaches Telegram.
// v1.76.0: the same hook also drives the welcome email (src/welcomeEmail.js). The trigger (sql/047) sends the
// address on INSERT, so the welcome email goes out as soon as an account is created (no need to wait for confirmation).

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
 * For the welcome email: a brand-new account that has an address. The email goes out as soon as the account is created
 * (INSERT), whether or not the address is confirmed yet. An UPDATE (the later email confirmation) returns null, because
 * the welcome email was already sent at sign-up (and welcomeEmail.js dedupes per user anyway). The address is returned
 * for the emailer only; it never goes to Telegram. Null otherwise.
 */
export function parseNewAccount(body) {
  if (!body || body.schema !== "auth" || body.table !== "users") return null;
  if (body.type !== "INSERT") return null;
  const rec = body.record;
  if (!rec || typeof rec !== "object" || !rec.id || !rec.email) return null;
  return { userRef: String(rec.id), to: String(rec.email).trim().toLowerCase() };
}

/** Kept for backward compatibility with older imports. */
export const parseConfirmedAccount = parseNewAccount;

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
  const account = parseNewAccount(body);
  if (!info && !account) return success({ notified: false }, { message: "Ignored: not a sign-up" });

  // Telegram notice: only for the sign-up itself (INSERT). Welcome email: right when the account is created, confirmed or not.
  const tasks = [];
  if (info) tasks.push(notifySignup(env, info));
  if (account) {
    // Log the outcome (reason only, never the address). A send that was skipped before reaching Gmail (duplicate,
    // daily cap, bad address, not configured...) is also sent to Telegram, so it is visible without the Worker logs.
    // Real Gmail failures (token_*, gmail_*) are already alerted by welcomeEmail.js.
    tasks.push(
      sendDeveloperEmail(env, "welcome", account).then(async (r) => {
        try { console.log("welcome email:", JSON.stringify({ sent: !!r?.sent, reason: r?.reason || null, source: r?.source || null })); } catch (_) {}
        try {
          const reason = String(r?.reason || "");
          if (!r?.sent && reason && !/^(token_|gmail_)/.test(reason)) {
            await notify(env, "email.failed", { kind: "welcome", reason }, { dedupeKey: `email.skipped:${reason}`, ttlS: 3600 });
          }
        } catch (_) { /* never break the reply */ }
        return r;
      })
    );
  }
  for (const task of tasks) {
    try { if (ctx?.waitUntil) ctx.waitUntil(task); } catch (_) { /* never break the reply */ }
  }
  return success(account ? { notified: !!info, emailed: true } : { notified: true });
}
