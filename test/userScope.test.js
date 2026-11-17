import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  ownerTag, scopeId, ownsId, unscopeId, unscopeRow, unscopeRows, setCaller, callerOf, MAX_CLIENT_ID_LENGTH,
} from "../src/userScope.js";

const dev = { valid: true, isRoot: false, keyId: 7, ownerUserId: "dev-a" };
const dev2ndKey = { valid: true, isRoot: false, keyId: 8, ownerUserId: "dev-a" };
const otherDev = { valid: true, isRoot: false, keyId: 9, ownerUserId: "dev-b" };
const adminKey = { valid: true, isRoot: false, keyId: 3, ownerUserId: null };
const root = { valid: true, isRoot: true, keyId: null };

describe("ownerTag", () => {
  test("developer key uses the developer id", () => assert.equal(ownerTag(dev), "u:dev-a"));
  test("two keys of one developer share a tag", () => assert.equal(ownerTag(dev2ndKey), ownerTag(dev)));
  test("admin key without an owner uses the key id", () => assert.equal(ownerTag(adminKey), "k:3"));
  test("root key", () => assert.equal(ownerTag(root), "root"));
  test("no caller, invalid caller or no id gives null", () => {
    assert.equal(ownerTag(null), null);
    assert.equal(ownerTag({ valid: false }), null);
    assert.equal(ownerTag({ valid: true, isRoot: false, keyId: null }), null);
  });
});

describe("scopeId", () => {
  test("adds the tag and trims", () => assert.deepEqual(scopeId(dev, "  alice "), { id: "u:dev-a:alice" }));
  test("different developers get different ids", () => {
    assert.notEqual(scopeId(dev, "alice").id, scopeId(otherDev, "alice").id);
  });
  test("missing id is a 400 naming the field", () => {
    assert.deepEqual(scopeId(dev, "", "session_id"), { error: "'session_id' is required", status: 400 });
    assert.equal(scopeId(dev, undefined).status, 400);
    assert.equal(scopeId(dev, "   ").status, 400);
  });
  test("too long id is a 400", () => {
    assert.equal(scopeId(dev, "x".repeat(MAX_CLIENT_ID_LENGTH)).id.endsWith("x"), true);
    assert.equal(scopeId(dev, "x".repeat(MAX_CLIENT_ID_LENGTH + 1)).status, 400);
  });
  test("unknown caller is a 401", () => assert.equal(scopeId(null, "alice").status, 401));
  test("numbers are accepted as ids", () => assert.equal(scopeId(dev, 42).id, "u:dev-a:42"));
});

describe("ownsId / unscope", () => {
  test("owner sees their own id back, colons included", () => {
    const stored = scopeId(dev, "a:b").id;
    assert.equal(ownsId(dev, stored), true);
    assert.equal(unscopeId(dev, stored), "a:b");
  });
  test("another developer does not own it", () => {
    assert.equal(ownsId(otherDev, scopeId(dev, "alice").id), false);
  });
  test("a tag that is only a prefix of another does not match", () => {
    const longer = { ...dev, ownerUserId: "dev-ab" };
    assert.equal(ownsId(dev, scopeId(longer, "alice").id), false);
  });
  test("old rows without a tag are not owned by anyone", () => {
    assert.equal(ownsId(dev, "alice"), false);
    assert.equal(ownsId(root, "alice"), false);
  });
  test("unscopeRow leaves other fields and missing fields alone", () => {
    assert.deepEqual(unscopeRow(dev, { id: 1, user_id: "u:dev-a:alice", calories: 5 }), { id: 1, user_id: "alice", calories: 5 });
    assert.deepEqual(unscopeRow(dev, { id: 1 }), { id: 1 });
    assert.equal(unscopeRow(dev, null), null);
  });
  test("unscopeRows handles arrays, single rows and a custom field", () => {
    assert.deepEqual(unscopeRows(dev, [{ session_id: "u:dev-a:s1" }], "session_id"), [{ session_id: "s1" }]);
    assert.deepEqual(unscopeRows(dev, { user_id: "u:dev-a:x" }), { user_id: "x" });
  });
});

describe("setCaller / callerOf", () => {
  test("stores the caller per request", () => {
    const a = new Request("https://x.test/a");
    const b = new Request("https://x.test/b");
    setCaller(a, dev);
    assert.equal(callerOf(a), dev);
    assert.equal(callerOf(b), null);
  });
  test("ignores invalid callers", () => {
    const r = new Request("https://x.test/c");
    setCaller(r, { valid: false });
    assert.equal(callerOf(r), null);
  });
});
