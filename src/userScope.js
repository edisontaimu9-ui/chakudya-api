/**
 * Keeps each developer's user data separate.
 *
 * Favorites, history, the food log and assistant memory use an id the client
 * picks (user_id or session_id). On its own that id is not private: any key
 * could read any user's data by sending the same id. So before we store or
 * look up an id, we put the caller's owner tag in front of it:
 *
 *   client sends  user_id = "alice"
 *   we store      user_id = "u:<developer id>:alice"
 *
 * Another developer sending "alice" gets "u:<their id>:alice", a different
 * row. On the way out we strip the tag, so clients always see their own id.
 *
 * Owner tags:
 *   - developer key (api_keys.owner_user_id set) -> "u:<owner_user_id>"
 *     All keys of one developer share data, so rotating a key loses nothing.
 *   - admin or reviewer key with no owner         -> "k:<key id>"
 *   - root key                                    -> "root"
 *
 * Rows written before this change have no tag, so no key can reach them.
 */

export const MAX_CLIENT_ID_LENGTH = 200;

// The resolved caller for each request, set by the auth gate. A WeakMap keyed
// by the Request, so nothing leaks between requests (or /batch sub-requests).
const CALLERS = new WeakMap();

export function setCaller(request, caller) {
  if (request && caller?.valid) CALLERS.set(request, caller);
}

export function callerOf(request) {
  return CALLERS.get(request) || null;
}

/** The tag for a caller, or null if we can't tell who they are. */
export function ownerTag(caller) {
  if (!caller?.valid) return null;
  if (caller.isRoot) return "root";
  if (caller.ownerUserId) return `u:${caller.ownerUserId}`;
  if (caller.keyId != null) return `k:${caller.keyId}`;
  return null;
}

/**
 * Turns a client id into the stored id.
 * Returns { id } on success, or { error, status } when the id is missing,
 * too long, or the caller is unknown.
 */
export function scopeId(caller, rawId, field = "user_id") {
  const tag = ownerTag(caller);
  if (!tag) return { error: "A valid API key is required for user data", status: 401 };
  const clientId = rawId == null ? "" : String(rawId).trim();
  if (!clientId) return { error: `'${field}' is required`, status: 400 };
  if (clientId.length > MAX_CLIENT_ID_LENGTH) {
    return { error: `'${field}' must be ${MAX_CLIENT_ID_LENGTH} characters or fewer`, status: 400 };
  }
  return { id: `${tag}:${clientId}` };
}

/** True when a stored id belongs to this caller. */
export function ownsId(caller, storedId) {
  const tag = ownerTag(caller);
  return Boolean(tag) && typeof storedId === "string" && storedId.startsWith(`${tag}:`);
}

/** Turns a stored id back into the client's id. Ids without this caller's tag are returned unchanged. */
export function unscopeId(caller, storedId) {
  if (!ownsId(caller, storedId)) return storedId;
  return storedId.slice(ownerTag(caller).length + 1);
}

/** Copy of a row with `field` changed back to the client's id. */
export function unscopeRow(caller, row, field = "user_id") {
  if (!row || typeof row !== "object" || !(field in row)) return row;
  return { ...row, [field]: unscopeId(caller, row[field]) };
}

/** Same as unscopeRow for an array, a single row, or anything else (returned as is). */
export function unscopeRows(caller, rows, field = "user_id") {
  if (Array.isArray(rows)) return rows.map((r) => unscopeRow(caller, r, field));
  return unscopeRow(caller, rows, field);
}
