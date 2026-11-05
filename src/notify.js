// Telegram notifications for Chakudya API events (v1.54.0).
//
// One module, one path: every notification goes through notify(). It
//   - builds a short HTML message with the event, a few safe details and a CAT (UTC+2) timestamp,
//   - drops anything sensitive (see "Safety" below),
//   - skips duplicates with a KV key (RATE_LIMIT_KV) and a TTL,
//   - caps the total per hour so an error storm cannot flood the chat,
//   - never throws and never blocks a response (callers use ctx.waitUntil).
//
// The bot and chat come from, in order:
//   1. TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID (optional secrets), or
//   2. the existing ALERT_WEBHOOK_URL when it is a Telegram URL (https://api.telegram.org/bot<token>/sendMessage?chat_id=<id>),
//      so the bot that already sends the health alerts is reused with no new secrets.
// Off when neither is available.
// Optional [vars]: TELEGRAM_MAX_PER_HOUR (default 30, 1-200).
//
// Safety: callers pass a flat object of details. Keys that look sensitive (token, secret, password, key,
// auth, email, phone, ip, body, query, stack, ...) are dropped by name, object values are dropped, and every
// string is scrubbed for bearer tokens, JWTs, API-key prefixes, long token-like strings, bot tokens, emails,
// IP addresses and URL query strings, then cut to 200 characters. Only a message and an id belong here.

export const SERVICE_LABEL = "chakudya-api";

/** Every event that can notify. `critical` events skip the hourly cap. */
export const EVENTS = {
  "food.submitted":        { emoji: "🆕", title: "Food submitted for review" },
  "food.approved":         { emoji: "✅", title: "Food approved" },
  "food.rejected":         { emoji: "❌", title: "Food rejected" },
  "user.signup":           { emoji: "👋", title: "New developer sign-up" },
  "user.new":              { emoji: "👤", title: "New developer (first API key)" },
  "key.created":           { emoji: "🔑", title: "API key created" },
  "key.revoked":           { emoji: "🗝️", title: "API key revoked" },
  "email.failed":          { emoji: "📧", title: "Developer email not sent" },
  "ml.model":              { emoji: "🧠", title: "ML laboratory: model status changed" },
  "dhis2.push_failed":     { emoji: "📤", title: "DHIS2 / OpenHIM push failed" },
  "api.error":             { emoji: "🚨", title: "API error (5xx)" },
  "upstream.failure":      { emoji: "⚠️", title: "Upstream service failing" },
  "security.auth_failures": { emoji: "🛡️", title: "Repeated failed authentication", critical: true },
  "security.rate_limit":   { emoji: "🛡️", title: "Rate-limit abuse" },
  "security.admin_denied": { emoji: "🛡️", title: "Admin route denied", critical: true },
  "system.down":           { emoji: "🔴", title: "System degraded", critical: true },
  "system.recovered":      { emoji: "🟢", title: "System recovered", critical: true },
};

const SENSITIVE_KEY_PARTS = new Set([
  "token", "secret", "password", "passwd", "authorization", "auth", "key", "apikey", "cookie", "email", "phone",
  "ip", "address", "body", "query", "stack", "payload", "bearer", "jwt", "session", "signature", "credentials", "cred",
]);

const MAX_FIELDS = 10;
const MAX_VALUE_LEN = 200;
const MAX_MESSAGE_LEN = 3800; // Telegram's limit is 4096
const SEND_TIMEOUT_MS = 5000;
const DEFAULT_TTL_S = 3600;
const DEFAULT_MAX_PER_HOUR = 30;

/** Reads the bot token and chat id out of a Telegram sendMessage URL, or returns null for any other URL. */
export function parseTelegramUrl(raw) {
  try {
    const u = new URL(String(raw || ""));
    if (u.protocol !== "https:" || u.hostname !== "api.telegram.org") return null;
    const m = u.pathname.match(/^\/bot([^/]+)\/sendMessage\/?$/);
    const chat = u.searchParams.get("chat_id");
    return m && chat ? { token: decodeURIComponent(m[1]), chatId: chat } : null;
  } catch (_) {
    return null;
  }
}

/** { token, chatId } or null. */
export function resolveTelegram(env) {
  if (env?.TELEGRAM_BOT_TOKEN && env?.TELEGRAM_CHAT_ID) return { token: env.TELEGRAM_BOT_TOKEN, chatId: env.TELEGRAM_CHAT_ID };
  return parseTelegramUrl(env?.ALERT_WEBHOOK_URL);
}

export function telegramConfigured(env) {
  return !!resolveTelegram(env);
}

export function isSensitiveKey(key) {
  const parts = String(key)
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return parts.some((p) => SENSITIVE_KEY_PARTS.has(p));
}

/** Scrubs secrets and personal data out of a string, then shortens it. */
export function scrub(value, max = MAX_VALUE_LEN) {
  let s = String(value ?? "");
  s = s
    .replace(/\b\d{6,}:[A-Za-z0-9_-]{30,}\b/g, "[redacted]")                      // Telegram bot token
    .replace(/Bearer\s+[A-Za-z0-9._~+\/=-]+/gi, "Bearer [redacted]")
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, "[redacted]") // JWT
    .replace(/\b(?:sk|gsk|sbp|sb_secret|sb_publishable|pk|ghp|github_pat)_[A-Za-z0-9_]{8,}/g, "[redacted]")
    .replace(/\b[A-Za-z0-9_]{32,}\b/g, "[redacted]")                                // long token-like strings (UUIDs have hyphens and are kept)
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "[ip]")
    .replace(/\b(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}\b/gi, "[ip]")                  // IPv6 (4+ groups, so clock times are safe)
    .replace(/\?[^\s]*=[^\s]*/g, "")                                                // URL query strings
    .replace(/\s+/g, " ")
    .trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Keeps only safe, flat, primitive details, scrubbed and capped. Returns [[key, value], ...]. */
export function safeFields(fields) {
  const out = [];
  for (const [k, v] of Object.entries(fields || {})) {
    if (out.length >= MAX_FIELDS) break;
    if (isSensitiveKey(k) || v == null) continue;
    let val;
    if (Array.isArray(v)) {
      const prim = v.filter((x) => ["string", "number", "boolean"].includes(typeof x)).slice(0, 5);
      if (!prim.length) continue;
      val = prim.map((x) => scrub(x, 80)).join(", ");
    } else if (typeof v === "string" && ISO_UTC.test(v)) {
      val = formatTimestamp(v); // ISO times in details are shown in CAT too
    } else if (["string", "number", "boolean"].includes(typeof v)) {
      val = scrub(v);
    } else continue;
    if (val === "") continue;
    out.push([String(k).replace(/[^A-Za-z0-9 _.-]/g, "").slice(0, 30), val]);
  }
  return out;
}

export function escapeHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const CAT_OFFSET_MS = 2 * 3600 * 1000; // Central Africa Time, UTC+2, no daylight saving
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

/** "2026-10-27 16:05:09 CAT". Takes a Date, an ISO string or nothing (now). */
export function formatTimestamp(at) {
  let d = at ? new Date(at) : new Date();
  if (!Number.isFinite(d.getTime())) d = new Date();
  return new Date(d.getTime() + CAT_OFFSET_MS).toISOString().replace("T", " ").slice(0, 19) + " CAT";
}

/** The Telegram HTML message for an event. */
export function formatMessage(type, fields, at) {
  const ev = EVENTS[type] || { emoji: "ℹ️", title: type };
  const lines = [`${ev.emoji} <b>${escapeHtml(ev.title)}</b>`];
  for (const [k, v] of safeFields(fields)) lines.push(`<b>${escapeHtml(k)}:</b> ${escapeHtml(v)}`);
  lines.push(`🕒 ${formatTimestamp(at)}`);
  lines.push(`🏷 ${SERVICE_LABEL} · ${escapeHtml(type)}`);
  const text = lines.join("\n");
  return text.length > MAX_MESSAGE_LEN ? `${text.slice(0, MAX_MESSAGE_LEN - 1)}…` : text;
}

async function sendTelegram(env, text, fetchImpl) {
  const tg = resolveTelegram(env);
  if (!tg) return false;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), SEND_TIMEOUT_MS);
  try {
    const res = await fetchImpl(`https://api.telegram.org/bot${tg.token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: tg.chatId,
        text,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
      signal: ctl.signal,
    });
    return !!res && res.ok;
  } catch (_) {
    return false; // never log the error object: its URL holds the bot token
  } finally {
    clearTimeout(timer);
  }
}

function maxPerHour(env) {
  const n = parseInt(env?.TELEGRAM_MAX_PER_HOUR || "", 10);
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 200) : DEFAULT_MAX_PER_HOUR;
}

/**
 * Sends one notification. Returns { sent, reason? } and never throws.
 * opts: { dedupeKey, ttlS, at, fetchImpl }
 *  - dedupeKey: the same key is not sent again until ttlS (default 1 hour) has passed. Build it from the event
 *    and a stable id, e.g. `food.submitted:${row.id}` or `api.error:${method} ${route}:${status}`.
 */
export async function notify(env, type, fields = {}, opts = {}) {
  try {
    if (!telegramConfigured(env)) return { sent: false, reason: "not_configured" };
    const kv = env?.RATE_LIMIT_KV;
    const fetchImpl = opts.fetchImpl || fetch;
    const ev = EVENTS[type];

    // Duplicate check. If KV errors we send anyway: a repeat is better than a lost alert.
    const dedupe = opts.dedupeKey ? `notify:d:${scrub(opts.dedupeKey, 150)}` : null;
    if (dedupe && kv) {
      try {
        if (await kv.get(dedupe)) return { sent: false, reason: "duplicate" };
      } catch (_) { /* send anyway */ }
    }

    // Hourly cap (critical events skip it).
    if (kv && !ev?.critical) {
      try {
        const bucket = `notify:cap:${new Date().toISOString().slice(0, 13)}`;
        const used = parseInt((await kv.get(bucket)) || "0", 10) || 0;
        const limit = maxPerHour(env);
        if (used >= limit) {
          if (used === limit) {
            await kv.put(bucket, String(used + 1), { expirationTtl: 7200 });
            await sendTelegram(env, `⏸ <b>Notification limit reached</b>\nMore than ${limit} alerts this hour; the rest are held back until the next hour.\n🕒 ${formatTimestamp()}\n🏷 ${SERVICE_LABEL}`, fetchImpl);
          }
          return { sent: false, reason: "capped" };
        }
        await kv.put(bucket, String(used + 1), { expirationTtl: 7200 });
      } catch (_) { /* cap is best effort */ }
    }

    const ok = await sendTelegram(env, formatMessage(type, fields, opts.at), fetchImpl);
    if (!ok) return { sent: false, reason: "send_failed" };

    if (dedupe && kv) {
      try { await kv.put(dedupe, "1", { expirationTtl: Math.max(60, opts.ttlS || DEFAULT_TTL_S) }); } catch (_) { /* ignore */ }
    }
    return { sent: true };
  } catch (_) {
    return { sent: false, reason: "error" };
  }
}
