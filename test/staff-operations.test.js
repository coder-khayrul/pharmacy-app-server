import assert from "node:assert/strict";
import test from "node:test";

import {
  getLocalDayStart,
  getMedicineExpiryDate,
  getNextFulfillmentStatus,
  isMedicineExpiringWithinDays,
} from "../src/staff-operations.js";

test("staff daily overview starts at local midnight using the supplied timezone offset", () => {
  const now = new Date("2026-11-30T04:28:00.000Z");
  assert.equal(
    getLocalDayStart(now, -360)?.toISOString(),
    "2026-11-29T18:00:00.000Z",
  );
  assert.equal(getLocalDayStart(now, 900), null);
});

test("expiry dates are read from supported medicine fields and limited to the next 30 days", () => {
  const now = new Date("2026-11-30T00:00:00.000Z");
  assert.equal(getMedicineExpiryDate({ expiry_date: "2026-12-10" })?.toISOString(), "2026-12-10T00:00:00.000Z");
  assert.equal(isMedicineExpiringWithinDays({ expiresAt: "2026-12-10" }, now), true);
  assert.equal(isMedicineExpiringWithinDays({ expiryDate: "2027-01-15" }, now), false);
  assert.equal(isMedicineExpiringWithinDays({ expiryDate: "2026-11-29" }, now), false);
  assert.equal(isMedicineExpiringWithinDays({}, now), false);
});

test("staff can advance fulfillment only when payment is due or verified", () => {
  assert.equal(getNextFulfillmentStatus("pending", "due"), "processing");
  assert.equal(getNextFulfillmentStatus("not_started", "paid"), "processing");
  assert.equal(getNextFulfillmentStatus("processing", "paid"), "ready");
  assert.equal(getNextFulfillmentStatus("ready", "due"), "completed");
  assert.equal(getNextFulfillmentStatus("pending", "pending"), null);
  assert.equal(getNextFulfillmentStatus("pending", "pending_verification"), null);
  assert.equal(getNextFulfillmentStatus("pending", "rejected"), null);
  assert.equal(getNextFulfillmentStatus("completed", "paid"), null);
});
