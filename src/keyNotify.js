// Telegram notifications for API keys and new developers (v1.71.0).
//   key.created   a developer key (POST /developer/keys) or an admin/reviewer key (POST /admin/keys)
//   key.revoked   DELETE /developer/keys/:id or DELETE /admin/keys/:id
//   user.new      a developer creating their very first API key (Supabase sign-ups happen outside the Worker, so this is
//                 the first moment the API itself sees a new developer)
// The handlers call this with plain details after the database write succeeded. The raw key, the key hash, the
// key prefix and the developer's email or user id are never passed in, and notify.js drops fields with those names anyway.
// The user id is used only inside the dedupe key, which is stored in KV and never sent to Telegram.

import { notify } from "./notify.js";

const TTL_S = 6 * 3600;
const NEW_USER_TTL_S = 30 * 86400;

/**
 * kind: "created" | "revoked" | "new_user".
 * info: { via: "developer" | "admin", id, label, role, userRef }. Never throws.
 */
export async function notifyKeyEvent(env, kind, info = {}) {
  try {
    if (kind === "new_user") {
      return await notify(env, "user.new", { via: "first API key", label: info.label }, {
        dedupeKey: `user.new:${info.userRef || info.id}`,
        ttlS: NEW_USER_TTL_S,
      });
    }
    if (kind !== "created" && kind !== "revoked") return { sent: false, reason: "unknown_kind" };
    if (info.id == null) return { sent: false, reason: "no_id" };
    const fields = { id: info.id, owner: info.via === "admin" ? "admin/reviewer key" : "developer key" };
    if (kind === "created") {
      fields.label = info.label;
      if (info.role) fields.role = info.role;
    }
    return await notify(env, `key.${kind}`, fields, { dedupeKey: `key.${kind}:${info.id}`, ttlS: TTL_S });
  } catch (_) {
    return { sent: false, reason: "error" };
  }
}
