import { test } from "node:test";
import assert from "node:assert/strict";
import { localDay, recentLocalDays, APP_TIME_ZONE } from "../src/tz.js";

test("zone is Africa/Blantyre", () => assert.equal(APP_TIME_ZONE, "Africa/Blantyre"));

test("localDay rolls over at 22:00 UTC (midnight CAT)", () => {
  assert.equal(localDay(new Date("2026-10-14T21:59:59Z")), "2026-10-14");
  assert.equal(localDay(new Date("2026-10-14T22:00:00Z")), "2026-10-15");
  assert.equal(localDay(new Date("2026-10-15T00:30:00Z")), "2026-10-15");
});

test("localDay handles month and year boundaries", () => {
  assert.equal(localDay(new Date("2026-12-31T22:00:00Z")), "2027-01-01");
  assert.equal(localDay(new Date("2026-02-28T23:00:00Z")), "2026-03-01");
});

test("recentLocalDays is newest first and contiguous", () => {
  assert.deepEqual(recentLocalDays(3, new Date("2026-10-14T23:00:00Z")), ["2026-10-15", "2026-10-14", "2026-10-13"]);
});
