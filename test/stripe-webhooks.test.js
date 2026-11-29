import assert from "node:assert/strict";
import test from "node:test";
import Stripe from "stripe";

import {
  processStripeWebhookEventOnce,
  verifyStripeWebhookEvent,
} from "../src/stripe-webhooks.js";

test("Stripe webhook signature verification rejects invalid signatures", () => {
  const stripe = new Stripe("sk_test_webhook_verification");
  const secret = "whsec_test_secret";
  const payload = JSON.stringify({ id: "evt_test_1", type: "checkout.session.completed" });
  const signature = stripe.webhooks.generateTestHeaderString({ payload, secret });

  assert.equal(verifyStripeWebhookEvent(stripe, payload, signature, secret).id, "evt_test_1");
  assert.throws(
    () => verifyStripeWebhookEvent(stripe, payload, signature, "whsec_wrong_secret"),
    /No signatures found matching the expected signature/,
  );
});

test("duplicate Stripe webhook deliveries are processed once", async () => {
  const documents = new Map();
  const collection = {
    async findOne({ _id }) {
      return documents.get(_id) || null;
    },
    async insertOne(document) {
      if (documents.has(document._id)) {
        throw Object.assign(new Error("duplicate key"), { code: 11000 });
      }
      documents.set(document._id, document);
    },
  };
  const event = { id: "evt_duplicate_test", type: "checkout.session.expired" };
  let processCount = 0;
  const processEvent = async () => {
    processCount += 1;
  };

  assert.equal(await processStripeWebhookEventOnce(collection, event, processEvent), true);
  assert.equal(await processStripeWebhookEventOnce(collection, event, processEvent), false);
  assert.equal(processCount, 1);
});
