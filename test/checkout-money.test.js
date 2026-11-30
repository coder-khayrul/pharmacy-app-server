import assert from "node:assert/strict";
import test from "node:test";

import {
  calculateCartDiscountMinor,
  convertBdtMinorToUsdCents,
  isStripeBdtUnsupportedError,
  isValidBdtUsdRate,
  isVerifiedStripePayment,
  toMinorUnitsBDT,
  toSafeMinorUnitsTotal,
} from "../src/checkout-money.js";

test("BDT amounts use paisa as safe integer minor units", () => {
  assert.equal(toMinorUnitsBDT(1250), 125000);
  assert.equal(toMinorUnitsBDT("12.5"), 1250);
  assert.equal(toMinorUnitsBDT("0.01"), 1);
  assert.equal(toMinorUnitsBDT("12.345"), null);
});

test("order totals stay in integer paisa", () => {
  assert.equal(toSafeMinorUnitsTotal([
    { unitPriceMinor: 125000, quantity: 2 },
    { unitPriceMinor: 1, quantity: 5 },
  ]), 250005);
  assert.equal(toSafeMinorUnitsTotal([{ unitPriceMinor: Number.MAX_SAFE_INTEGER, quantity: 2 }]), null);
});

test("20% cart discount applies at ৳100 subtotal and rounds to paisa", () => {
  assert.equal(calculateCartDiscountMinor(9999), 0);
  assert.equal(calculateCartDiscountMinor(10000), 2000);
  assert.equal(calculateCartDiscountMinor(10003), 2001);
  assert.equal(calculateCartDiscountMinor(Number.MAX_SAFE_INTEGER), Number((BigInt(Number.MAX_SAFE_INTEGER) * 20n + 50n) / 100n));
  assert.equal(calculateCartDiscountMinor(-1), null);
});

test("USD fallback converts BDT paisa to USD cents using only the supplied rate", () => {
  assert.equal(convertBdtMinorToUsdCents(125000, "0.008"), 1000);
  assert.equal(convertBdtMinorToUsdCents(125000, ""), null);
  assert.equal(convertBdtMinorToUsdCents(125000, "0"), null);
  assert.equal(isValidBdtUsdRate("0.008"), true);
  assert.equal(isValidBdtUsdRate(""), false);
  assert.equal(isValidBdtUsdRate("1.234567891"), false);
});

test("BDT fallback is limited to Stripe currency-support errors", () => {
  assert.equal(isStripeBdtUnsupportedError({
    type: "StripeInvalidRequestError",
    message: "This account cannot accept payments in this currency.",
  }), true);
  assert.equal(isStripeBdtUnsupportedError({
    type: "StripeInvalidRequestError",
    message: "Invalid API key",
  }), false);
  assert.equal(isStripeBdtUnsupportedError({
    type: "StripeCardError",
    message: "The card was declined.",
  }), false);
});

test("Stripe payment confirmation checks session, payment status, currency, and amount", () => {
  const order = { stripeSessionId: "cs_test_1", stripeCurrency: "bdt", stripeAmountMinor: 125000 };
  assert.equal(isVerifiedStripePayment({
    id: "cs_test_1", payment_status: "paid", currency: "bdt", amount_total: 125000,
  }, order), true);
  assert.equal(isVerifiedStripePayment({
    id: "cs_test_1", payment_status: "unpaid", currency: "bdt", amount_total: 125000,
  }, order), false);
  assert.equal(isVerifiedStripePayment({
    id: "cs_test_1", payment_status: "paid", currency: "usd", amount_total: 125000,
  }, order), false);
});
