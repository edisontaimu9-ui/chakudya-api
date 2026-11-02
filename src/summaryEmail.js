// Daily and weekly system summary emails (v1.79.0), sent through the existing Gmail sender (src/welcomeEmail.js).
//   daily   every day at SUMMARY_HOUR_CAT (default 06:00 Malawi time), covering the previous Malawi day
//   weekly  every Monday at the same hour, covering the previous 7 days (Monday to Sunday)
// Recipient: SUMMARY_EMAIL_TO (default edisontaimu3@gmail.com). Off with SUMMARY_EMAIL="false".
//
// No new cron: the existing "*/5 * * * *" trigger calls runScheduledSummaries(), which only acts during the
// send hour and sends each summary once (KV key summary:<period>:<last day covered>, written after a successful
// send, so a failed send is retried by the next 5-minute run within the hour).
//
// Every figure is read from tables the API already keeps: route_usage, request_log, health_checks,
// upstream_failures, api_keys, rag_ingest_jobs, packaged_foods, surveillance_records. A table that is missing
// or switched off shows as "not available" instead of failing the email. The email holds counts, routes and
// service names only: no API keys, key owners' emails, IPs, query strings or request bodies.
//
// Manual use (root key): GET /admin/summary?period=daily|weekly[&day=YYYY-MM-DD] previews it (JSON plus text),
// POST /admin/summary?period=...&send=true sends it now (no duplicate check).

import { estimateP95, BUCKET_COLUMNS } from "./routeUsage.js";
import { localDay } from "./tz.js";
import { sendGmail, emailEnabled, isValidEmail, cleanLine } from "./welcomeEmail.js";
import { notify } from "./notify.js";

export const DEFAULT_SUMMARY_TO = "edisontaimu3@gmail.com";
const DEFAULT_HOUR_CAT = 6;
const CAT_OFFSET_H = 2;
const DAY_MS = 86400000;
const PAGE = 1000;
const PROBE_MIN = 5;

// ── Dates ─────────────────────────────────────────────────────────────────────────────────────────

/** "YYYY-MM-DD" shifted by n days. */
export function addDays(day, n) {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** UTC instant at which a Malawi (CAT) calendar day starts. */
export function dayStartUtc(day) {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d) - CAT_OFFSET_H * 3600000);
}

/** The window a summary covers. `lastDay` is the last Malawi day included (default: yesterday). */
export function summaryWindow(period, lastDay) {
  const days = period === "weekly" ? 7 : 1;
  const firstDay = addDays(lastDay, -(days - 1));
  const prevLast = addDays(firstDay, -1);
  return {
    period: days === 7 ? "weekly" : "daily",
    days,
    firstDay,
    lastDay,
    prevFirstDay: addDays(prevLast, -(days - 1)),
    prevLastDay: prevLast,
    startIso: dayStartUtc(firstDay).toISOString(),
    endIso: dayStartUtc(addDays(lastDay, 1)).toISOString(),
  };
}

/** Which summaries are due at this instant ([] outside the send hour). Weekly goes out on Monday (CAT). */
export function summariesDue(now, env = {}) {
  const hour = Number.isInteger(parseInt(env.SUMMARY_HOUR_CAT, 10)) ? Math.min(Math.max(parseInt(env.SUMMARY_HOUR_CAT, 10), 0), 23) : DEFAULT_HOUR_CAT;
  const cat = new Date(now.getTime() + CAT_OFFSET_H * 3600000);
  if (cat.getUTCHours() !== hour) return [];
  const yesterday = addDays(localDay(now), -1);
  const due = [{ period: "daily", lastDay: yesterday }];
  if (cat.getUTCDay() === 1) due.push({ period: "weekly", lastDay: yesterday });
  return due;
}

// ── Data ──────────────────────────────────────────────────────────────────────────────────────────

const range = (col, a, b) => ({ and: `(${col}.gte.${a},${col}.lt.${b})` });
const dayRange = (col, a, b) => ({ and: `(${col}.gte.${a},${col}.lte.${b})` });

async function safe(fn) {
  try { return await fn(); } catch (_) { return null; }
}

async function selectAll(db, table, opts, pages = 1) {
  const rows = [];
  for (let p = 0; p < pages; p++) {
    const r = await db.select(table, { ...opts, limit: PAGE, offset: p * PAGE });
    if (!r.ok || !Array.isArray(r.body)) return p === 0 ? null : rows;
    rows.push(...r.body);
    if (r.body.length < PAGE) break;
  }
  return rows;
}

async function countOf(db, table, filters) {
  const r = await db.select(table, { filters, limit: 1, select: "*" });
  return r.ok && typeof r.total === "number" ? r.total : null;
}

/** Totals, top routes and estimated p95 from route_usage rows. */
export function summariseUsage(rows) {
  if (!Array.isArray(rows)) return null;
  const buckets = BUCKET_COLUMNS.map(() => 0);
  const routes = new Map();
  let calls = 0, errors = 0, totalMs = 0;
  for (const r of rows) {
    const c = Number(r.calls) || 0, e = Number(r.errors) || 0, ms = Number(r.total_ms) || 0;
    calls += c; errors += e; totalMs += ms;
    BUCKET_COLUMNS.forEach((col, i) => { buckets[i] += Number(r[col]) || 0; });
    const key = `${r.method} ${r.route}`;
    const cur = routes.get(key) || { route: key, calls: 0, errors: 0, ms: 0 };
    cur.calls += c; cur.errors += e; cur.ms += ms;
    routes.set(key, cur);
  }
  const list = [...routes.values()];
  const p95 = estimateP95(buckets);
  return {
    calls,
    errors,
    error_rate_pct: calls ? Math.round((errors / calls) * 1000) / 10 : 0,
    avg_ms: calls ? Math.round(totalMs / calls) : null,
    p95_ms: p95 ? p95.p95_ms : null,
    p95_over_cap: p95 ? p95.over_cap : false,
    routes: list.length,
    top: [...list].sort((a, b) => b.calls - a.calls).slice(0, 8).map((x) => ({ route: x.route, calls: x.calls, errors: x.errors, avg_ms: x.calls ? Math.round(x.ms / x.calls) : null })),
    top_errors: list.filter((x) => x.errors > 0).sort((a, b) => b.errors - a.errors).slice(0, 5).map((x) => ({ route: x.route, errors: x.errors, calls: x.calls })),
  };
}

/** Uptime and outages from health_checks rows (oldest first). */
export function summariseHealth(rows, win) {
  if (!Array.isArray(rows)) return null;
  const sorted = [...rows].sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const expected = Math.round(((Date.parse(win.endIso) - Date.parse(win.startIso)) / 60000) / PROBE_MIN);
  const healthy = sorted.filter((r) => r.status === "healthy").length;
  const svc = {};
  let incidents = 0, prev = "healthy";
  for (const r of sorted) {
    if (r.status === "degraded" && prev !== "degraded") incidents++;
    prev = r.status;
    for (const [name, s] of Object.entries(r.services || {})) {
      const o = (svc[name] ||= { checks: 0, failed: 0 });
      o.checks++;
      if (s?.status && s.status !== "ok") o.failed++;
    }
  }
  return {
    probes: sorted.length,
    expected,
    coverage_pct: expected ? Math.min(100, Math.round((sorted.length / expected) * 1000) / 10) : null,
    uptime_pct: sorted.length ? Math.round((healthy / sorted.length) * 10000) / 100 : null,
    incidents,
    degraded_minutes: (sorted.length - healthy) * PROBE_MIN,
    services_with_failures: Object.entries(svc).filter(([, v]) => v.failed > 0).map(([name, v]) => ({ name, failed: v.failed, checks: v.checks })),
  };
}

const tally = (rows, field) => rows.reduce((a, r) => ((a[r[field] ?? "unknown"] = (a[r[field] ?? "unknown"] || 0) + 1), a), {});

/** Collects every section for a window. Each section is null when its table is unavailable. */
export async function collectSummary(db, env, win) {
  const usage = safe(async () => summariseUsage(await selectAll(db, "route_usage", { filters: dayRange("day", win.firstDay, win.lastDay), select: `method,route,calls,errors,total_ms,${BUCKET_COLUMNS.join(",")}`, order: "calls.desc" }, 1)));
  const prevUsage = safe(async () => summariseUsage(await selectAll(db, "route_usage", { filters: dayRange("day", win.prevFirstDay, win.prevLastDay), select: "method,route,calls,errors,total_ms" }, 1)));
  const health = safe(async () => summariseHealth(await selectAll(db, "health_checks", { filters: range("at", win.startIso, win.endIso), select: "at,status,services", order: "at.asc" }, win.days === 7 ? 3 : 1), win));
  const failedLog = safe(async () => {
    const [errors, slow, rows] = await Promise.all([
      countOf(db, "request_log", { ...range("at", win.startIso, win.endIso), kind: "in.(error,both)" }),
      countOf(db, "request_log", { ...range("at", win.startIso, win.endIso), kind: "in.(slow,both)" }),
      selectAll(db, "request_log", { filters: { ...range("at", win.startIso, win.endIso), kind: "in.(error,both)" }, select: "route,status" }, 1),
    ]);
    if (errors === null && slow === null) return null;
    const byRoute = {};
    for (const r of rows || []) { const k = `${r.route} (${r.status})`; byRoute[k] = (byRoute[k] || 0) + 1; }
    return { errors, slow, top: Object.entries(byRoute).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([route, count]) => ({ route, count })) };
  });
  const upstream = safe(async () => {
    const rows = await selectAll(db, "upstream_failures", { filters: dayRange("day", win.firstDay, win.lastDay), select: "service,failures" }, 1);
    if (!rows) return null;
    const by = {};
    for (const r of rows) by[r.service] = (by[r.service] || 0) + (Number(r.failures) || 0);
    return Object.entries(by).map(([service, failures]) => ({ service, failures })).sort((a, b) => b.failures - a.failures);
  });
  const keys = safe(async () => {
    const [active, created, revoked] = await Promise.all([
      countOf(db, "api_keys", { revoked_at: "is.null" }),
      selectAll(db, "api_keys", { filters: range("created_at", win.startIso, win.endIso), select: "role" }, 1),
      countOf(db, "api_keys", range("revoked_at", win.startIso, win.endIso)),
    ]);
    if (active === null && created === null) return null;
    return { active, created: created ? created.length : null, created_by_role: created ? tally(created, "role") : {}, revoked };
  });
  const ingest = safe(async () => {
    const rows = await selectAll(db, "rag_ingest_jobs", { filters: range("created_at", win.startIso, win.endIso), select: "status" }, 1);
    return rows ? { total: rows.length, by_status: tally(rows, "status") } : null;
  });
  const review = safe(async () => countOf(db, "packaged_foods", { status: "eq.pending" }));
  const surveillance = safe(async () => countOf(db, "surveillance_records", range("created_at", win.startIso, win.endIso)));

  const [u, pu, h, f, up, k, ing, rev, sv] = await Promise.all([usage, prevUsage, health, failedLog, upstream, keys, ingest, review, surveillance]);
  return { window: win, usage: u, previous_usage: pu, health: h, failed_requests: f, upstream_failures: up, keys: k, ingest: ing, packaged_pending_review: rev, surveillance_records: sv };
}

// ── Text ──────────────────────────────────────────────────────────────────────────────────────────

const n = (v) => (v === null || v === undefined ? "not available" : Number(v).toLocaleString("en-US"));
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function prettyDay(day, withDow = true) {
  const [y, m, d] = day.split("-").map(Number);
  const dow = DOW[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  return `${withDow ? dow + " " : ""}${d} ${MONTHS[m - 1]} ${y}`;
}

function change(cur, prev) {
  if (cur === null || cur === undefined || prev === null || prev === undefined) return "";
  if (!prev) return cur ? " (no calls in the previous period)" : "";
  const pct = Math.round(((cur - prev) / prev) * 100);
  return ` (${pct >= 0 ? "+" : ""}${pct}% vs previous period)`;
}

/** Verdict for the subject line. */
export function verdict(data) {
  const h = data.health;
  if (h && h.uptime_pct !== null && h.incidents > 0) return `${h.incidents} incident${h.incidents > 1 ? "s" : ""}`;
  if (data.usage && data.usage.error_rate_pct >= 5) return "high error rate";
  if (h && h.uptime_pct !== null) return "all healthy";
  return "no health data";
}

export function composeSubject(data) {
  const w = data.window;
  const label = w.period === "weekly" ? `${prettyDay(w.firstDay, false)} to ${prettyDay(w.lastDay, false)}` : prettyDay(w.lastDay);
  const calls = data.usage ? `${n(data.usage.calls)} calls` : "usage n/a";
  return `Chakudya ${w.period} summary, ${label}: ${verdict(data)}, ${calls}`;
}

export function composeText(data) {
  const w = data.window, L = [];
  const label = w.period === "weekly" ? `${prettyDay(w.firstDay)} to ${prettyDay(w.lastDay)}` : prettyDay(w.lastDay);
  L.push(`Chakudya API ${w.period} summary`, `Period: ${label} (Malawi time, CAT)`, "");

  L.push("USAGE");
  if (!data.usage) L.push("  Not available (route_usage is off or missing).");
  else {
    const u = data.usage, p = data.previous_usage;
    L.push(`  Calls: ${n(u.calls)}${p ? change(u.calls, p.calls) : ""}`);
    L.push(`  Errors: ${n(u.errors)} (${u.error_rate_pct}% of calls; 5xx, 429 and 4xx except 401/404)`);
    L.push(`  Speed: average ${n(u.avg_ms)} ms, p95 ${u.p95_ms === null ? "n/a" : (u.p95_over_cap ? "over " : "about ") + n(u.p95_ms) + " ms"}`);
    if (u.top.length) { L.push("  Busiest endpoints:"); u.top.forEach((t, i) => L.push(`    ${i + 1}. ${t.route}  ${n(t.calls)} calls${t.errors ? `, ${n(t.errors)} errors` : ""}, avg ${n(t.avg_ms)} ms`)); }
    if (u.top_errors.length) { L.push("  Endpoints with errors:"); u.top_errors.forEach((t) => L.push(`    - ${t.route}  ${n(t.errors)} of ${n(t.calls)} calls`)); }
  }

  L.push("", "UPTIME");
  const h = data.health;
  if (!h) L.push("  Not available (health_checks is off or missing).");
  else if (!h.probes) L.push("  No health probes stored in this period.");
  else {
    L.push(`  Uptime: ${h.uptime_pct}% from ${n(h.probes)} probes (${h.coverage_pct}% of the ${n(h.expected)} expected)`);
    L.push(h.incidents ? `  Incidents: ${h.incidents}, about ${n(h.degraded_minutes)} minutes degraded` : "  Incidents: none");
    h.services_with_failures.forEach((s) => L.push(`  - ${s.name} failed ${n(s.failed)} of ${n(s.checks)} checks`));
  }

  L.push("", "FAILED AND SLOW REQUESTS");
  const f = data.failed_requests;
  if (!f) L.push("  Not available (request_log is off or missing).");
  else {
    L.push(`  Failed: ${n(f.errors)}   Slow: ${n(f.slow)}`);
    f.top.forEach((t) => L.push(`  - ${t.route}  x${n(t.count)}`));
  }

  L.push("", "UPSTREAM SERVICES (Cohere, Groq, USDA, FatSecret)");
  if (!data.upstream_failures) L.push("  Not available.");
  else if (!data.upstream_failures.length) L.push("  No failed upstream calls.");
  else data.upstream_failures.forEach((s) => L.push(`  - ${s.service}: ${n(s.failures)} failed calls`));

  L.push("", "DEVELOPERS AND KEYS");
  const k = data.keys;
  if (!k) L.push("  Not available.");
  else {
    const roles = Object.entries(k.created_by_role).map(([r, c]) => `${c} ${r}`).join(", ");
    L.push(`  Active keys: ${n(k.active)}`, `  Created: ${n(k.created)}${roles ? ` (${roles})` : ""}   Revoked: ${n(k.revoked)}`);
  }

  L.push("", "DATA AND PIPELINES");
  const g = data.ingest;
  L.push(`  RAG ingestion jobs: ${g ? `${n(g.total)}${g.total ? " (" + Object.entries(g.by_status).map(([s, c]) => `${c} ${s}`).join(", ") + ")" : ""}` : "not available"}`);
  L.push(`  Packaged foods waiting for review: ${n(data.packaged_pending_review)}`);
  L.push(`  Surveillance records received: ${n(data.surveillance_records)}`);

  L.push("", "Sent automatically by the Chakudya API Worker.", "Preview or resend: GET/POST /admin/summary?period=daily|weekly (root key).");
  return L.join("\n");
}

// ── Sending ───────────────────────────────────────────────────────────────────────────────────────

export function summaryEnabled(env) {
  return env?.SUMMARY_EMAIL !== "false" && emailEnabled(env);
}

export function summaryRecipient(env) {
  const to = cleanLine(env?.SUMMARY_EMAIL_TO || DEFAULT_SUMMARY_TO, 254);
  return isValidEmail(to) ? to : DEFAULT_SUMMARY_TO;
}

/** Builds and sends one summary. Returns { sent, reason?, subject }. Never throws. */
export async function sendSummary(env, db, period, lastDay, fetchImpl = fetch) {
  try {
    const win = summaryWindow(period, lastDay);
    const data = await collectSummary(db, env, win);
    const subject = composeSubject(data);
    const result = await sendGmail(env, { to: summaryRecipient(env), subject, text: composeText(data) }, fetchImpl);
    if (!result.sent) await notify(env, "email.failed", { reason: result.reason, kind: `${period}_summary` }, { dedupeKey: `email.failed:${result.reason}`, ttlS: 6 * 3600 }).catch(() => {});
    return { ...result, subject };
  } catch (_) {
    return { sent: false, reason: "error" };
  }
}

/** Called by every cron run. Does nothing outside the send hour, and sends each summary at most once. */
export async function runScheduledSummaries(env, db, now = new Date(), fetchImpl = fetch) {
  if (!db || !summaryEnabled(env)) return [];
  const due = summariesDue(now, env);
  const out = [];
  const kv = env.RATE_LIMIT_KV;
  for (const { period, lastDay } of due) {
    const key = `summary:${period}:${lastDay}`;
    // Without KV there is no memory of what was sent, so only the first 5-minute run of the hour sends.
    if (kv ? await kv.get(key).catch(() => null) : now.getUTCMinutes() >= PROBE_MIN) continue;
    const r = await sendSummary(env, db, period, lastDay, fetchImpl);
    if (r.sent && kv) await kv.put(key, "1", { expirationTtl: 3 * DAY_MS / 1000 }).catch(() => {});
    out.push({ period, lastDay, sent: r.sent, reason: r.reason });
  }
  return out;
}

// ── Admin route: GET (preview) and POST ?send=true ────────────────────────────────────────────────

export async function handleAdminSummary(request, db, env, { success, err }) {
  if (request.method !== "GET" && request.method !== "POST") return err("Method not allowed", 405);
  const url = new URL(request.url);
  const period = url.searchParams.get("period") === "weekly" ? "weekly" : "daily";
  const dayParam = url.searchParams.get("day");
  if (dayParam && !/^\d{4}-\d{2}-\d{2}$/.test(dayParam)) return err("day must be YYYY-MM-DD (Malawi date of the last day to include)", 400);
  const lastDay = dayParam || addDays(localDay(new Date()), -1);
  if (request.method === "POST") {
    if (url.searchParams.get("send") !== "true") return err("Add ?send=true to send the email now", 400);
    if (!summaryEnabled(env)) return err("Email is not configured (GMAIL_* secrets) or SUMMARY_EMAIL is false", 400);
    const r = await sendSummary(env, db, period, lastDay);
    return r.sent ? success({ sent: true, to_configured_recipient: true, period, last_day: lastDay, subject: r.subject }) : err(`Not sent: ${r.reason}`, 502);
  }
  const data = await collectSummary(db, env, summaryWindow(period, lastDay));
  return success({ subject: composeSubject(data), text: composeText(data), data });
}
