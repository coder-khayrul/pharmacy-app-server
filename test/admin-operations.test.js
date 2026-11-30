import test from "node:test";
import assert from "node:assert/strict";

import {
  getLocalDateKey,
  getTimezoneLabel,
  normalizeAdminMedicine,
  resolveRoleForEmail,
} from "../src/admin-operations.js";

test("admin assignments always take precedence over staff assignments", () => {
  const role = resolveRoleForEmail("admin@example.com", {
    adminEmails: new Set(["admin@example.com"]),
    staffEmails: new Set(["admin@example.com"]),
    staffMember: { active: false },
  });

  assert.equal(role, "admin");
});

test("managed staff assignments can grant and revoke configured staff access", () => {
  const options = {
    adminEmails: new Set(),
    staffEmails: new Set(["staff@example.com"]),
  };

  assert.equal(
    resolveRoleForEmail("staff@example.com", {
      ...options,
      staffMember: { active: false },
    }),
    "customer",
  );
  assert.equal(
    resolveRoleForEmail("new@example.com", {
      ...options,
      staffMember: { active: true },
    }),
    "staff",
  );
  assert.equal(
    resolveRoleForEmail("staff@example.com", {
      ...options,
      staffMember: null,
    }),
    "staff",
  );
  assert.equal(
    resolveRoleForEmail("customer@example.com", {
      ...options,
      staffMember: null,
    }),
    "customer",
  );
});

test("report dates use the requested local timezone offset", () => {
  assert.equal(getTimezoneLabel(-360), "+06:00");
  assert.equal(getTimezoneLabel(300), "-05:00");
  assert.equal(getLocalDateKey(new Date("2026-11-29T18:00:00.000Z"), -360), "2026-11-30");
});

test("admin medicine input requires valid prices, integer stock, and real expiry dates", () => {
  const medicine = normalizeAdminMedicine({
    name: "  Paracetamol 500 mg ",
    price: "12.50",
    currentStock: 20,
    reorderLevel: 5,
    expiryDate: "2027-03-31",
  }, { includeStock: true });

  assert.equal(medicine.name, "Paracetamol 500 mg");
  assert.equal(medicine.price, 12.5);
  assert.equal(medicine.expiryDate.toISOString(), "2027-03-31T00:00:00.000Z");
  assert.equal(normalizeAdminMedicine({
    name: "Medicine",
    price: 12.555,
    currentStock: 2,
    reorderLevel: 1,
  }, { includeStock: true }), null);
  assert.equal(normalizeAdminMedicine({
    name: "Medicine",
    price: 12,
    currentStock: 2.5,
    reorderLevel: 1,
  }, { includeStock: true }), null);
  assert.equal(normalizeAdminMedicine({
    name: "Medicine",
    price: 12,
    reorderLevel: 1,
    expiryDate: "2027-02-30",
  }), null);
});
