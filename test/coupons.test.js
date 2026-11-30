import assert from "node:assert/strict";
import test from "node:test";

import {
  calculateBestCartDiscounts,
  calculateCouponDiscountMinor,
  normalizeCouponCode,
  normalizeCouponDefinition,
} from "../src/coupons.js";

test("coupon codes normalize to uppercase and reject malformed values", () => {
  assert.equal(normalizeCouponCode("  save_20 "), "SAVE_20");
  assert.equal(normalizeCouponCode("ab"), null);
  assert.equal(normalizeCouponCode("bad code"), null);
  assert.equal(normalizeCouponCode(123), null);
});

test("coupon definitions validate percentage and fixed-amount discounts", () => {
  assert.deepEqual(normalizeCouponDefinition({
    code: "save10",
    discountType: "percentage",
    value: "10",
  }), {
    code: "SAVE10",
    discountType: "percentage",
    discountPercent: 10,
  });
  assert.deepEqual(normalizeCouponDefinition({
    code: "fixed10",
    discountType: "fixed",
    value: "10.25",
  }), {
    code: "FIXED10",
    discountType: "fixed",
    discountAmountMinor: 1025,
  });
  assert.equal(normalizeCouponDefinition({
    code: "invalid",
    discountType: "percentage",
    value: 101,
  }), null);
  assert.equal(normalizeCouponDefinition({
    code: "invalid",
    discountType: "fixed",
    value: "0.001",
  }), null);
});

test("coupon discounts are rounded to paisa and fixed discounts never exceed subtotal", () => {
  assert.equal(calculateCouponDiscountMinor(10001, {
    discountType: "percentage",
    discountPercent: 15,
  }), 1500);
  assert.equal(calculateCouponDiscountMinor(500, {
    discountType: "fixed",
    discountAmountMinor: 1000,
  }), 500);
});

test("the larger single discount is used instead of stacking with the automatic offer", () => {
  assert.deepEqual(calculateBestCartDiscounts(10000, {
    discountType: "percentage",
    discountPercent: 10,
  }), {
    automaticDiscountMinor: 2000,
    couponDiscountMinor: 1000,
    discountMinor: 2000,
    discountSource: "automatic",
    totalMinor: 8000,
  });
  assert.deepEqual(calculateBestCartDiscounts(10000, {
    discountType: "fixed",
    discountAmountMinor: 2500,
  }), {
    automaticDiscountMinor: 2000,
    couponDiscountMinor: 2500,
    discountMinor: 2500,
    discountSource: "coupon",
    totalMinor: 7500,
  });
});
