import assert from "node:assert/strict";
import test from "node:test";

import { buildOrderInvoiceEmail } from "../src/invoice-email.js";

const sampleOrder = {
  _id: { toString: () => "64f123456789abcdef012345" },
  customerEmail: "customer@example.com",
  customer: {
    name: "<Customer>",
    phone: "01712345678",
    address: "12 Pharmacy Road",
  },
  items: [{
    name: "<img src=x onerror=alert(1)>",
    quantity: 2,
    unitPriceMinor: 1250,
  }],
  subtotalMinor: 2500,
  discountMinor: 500,
  totalMinor: 2000,
  paymentMethod: "bkash",
  paymentStatus: "paid",
  createdAt: new Date("2026-12-01T00:00:00.000Z"),
};

test("invoice email includes the customer, order totals, payment, and itemized lines", () => {
  const invoice = buildOrderInvoiceEmail(sampleOrder);

  assert.equal(invoice.to, "customer@example.com");
  assert.match(invoice.subject, /PC-EF012345/);
  assert.match(invoice.text, /Subtotal: ৳25\.00/);
  assert.match(invoice.text, /Discount: -৳5\.00/);
  assert.match(invoice.text, /Total: ৳20\.00/);
  assert.match(invoice.text, /Payment method: bKash/);
  assert.match(invoice.html, /৳20\.00/);
});

test("invoice email escapes customer and medicine text in HTML", () => {
  const invoice = buildOrderInvoiceEmail(sampleOrder);

  assert.match(invoice.html, /&lt;Customer&gt;/);
  assert.match(invoice.html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(invoice.html, /<img src=x/);
});

test("invoice email requires a valid customer email address", () => {
  assert.throws(
    () => buildOrderInvoiceEmail({ ...sampleOrder, customerEmail: "invalid" }),
    /valid email address/,
  );
});
