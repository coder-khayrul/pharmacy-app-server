import assert from "node:assert/strict";
import test from "node:test";

import {
  normalizeCustomerCart,
  normalizeCustomerWishlist,
} from "../src/customer-state.js";

test("customer cart accepts valid product IDs and bounded quantities", () => {
  assert.deepEqual(normalizeCustomerCart({
    "507f1f77bcf86cd799439011": 2,
  }), {
    "507f1f77bcf86cd799439011": 2,
  });
  assert.deepEqual(normalizeCustomerCart({}), {});
  assert.equal(normalizeCustomerCart({ invalid: 1 }), null);
  assert.equal(normalizeCustomerCart({ "507f1f77bcf86cd799439011": 51 }), null);
  assert.equal(normalizeCustomerCart([]), null);
});

test("customer wishlist validates IDs and removes duplicates", () => {
  assert.deepEqual(normalizeCustomerWishlist([
    "507f1f77bcf86cd799439011",
    "507f1f77bcf86cd799439011",
    "507f1f77bcf86cd799439012",
  ]), [
    "507f1f77bcf86cd799439011",
    "507f1f77bcf86cd799439012",
  ]);
  assert.equal(normalizeCustomerWishlist(["invalid"]), null);
  assert.equal(normalizeCustomerWishlist({}), null);
});
