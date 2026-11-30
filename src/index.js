import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import cors from "cors";
import dotenv from "dotenv";
import express from "express";
import { applicationDefault, cert, getApp, getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import jwt from "jsonwebtoken";
import { MongoClient, ObjectId } from "mongodb";
import nodemailer from "nodemailer";
import Stripe from "stripe";
import {
  convertBdtMinorToUsdCents,
  calculateCartDiscountMinor,
  isStripeBdtUnsupportedError,
  isValidBdtUsdRate,
  isVerifiedStripePayment,
  toMinorUnitsBDT,
  toSafeMinorUnitsTotal,
} from "./checkout-money.js";
import {
  processStripeWebhookEventOnce,
  verifyStripeWebhookEvent,
} from "./stripe-webhooks.js";

dotenv.config();

const requiredEnvironment = ["MONGODB_URI", "JWT_SECRET"];
const missingEnvironment = requiredEnvironment.filter((name) => !process.env[name]);
if (missingEnvironment.length > 0) {
  throw new Error(`Missing environment variables: ${missingEnvironment.join(", ")}`);
}

const firebaseCredentials = process.env.FIREBASE_SERVICE_ACCOUNT_JSON
  ? JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON)
  : null;
const firebaseApp = getApps().length
  ? getApp()
  : initializeApp({
      credential: firebaseCredentials ? cert(firebaseCredentials) : applicationDefault(),
      ...(process.env.FIREBASE_PROJECT_ID ? { projectId: process.env.FIREBASE_PROJECT_ID } : {}),
    });
const firebaseAuth = getAuth(firebaseApp);
const app = express();
const port = Number(process.env.PORT || 4000);
const mongoClient = new MongoClient(process.env.MONGODB_URI);
const databaseName = process.env.MONGODB_DB?.trim() || "pharmacyadmin";
const database = mongoClient.db(databaseName);
const verifications = database.collection("signupVerifications");
const medicines = database.collection("medicines");
const orders = database.collection("customerOrders");
const stripeWebhookEvents = database.collection("stripeWebhookEvents");
let databaseInitialization;
const otpLifetimeMs = 10 * 60 * 1000;
const maxOtpAttempts = 5;
const adminEmails = new Set(
  (process.env.ADMIN_EMAILS || "")
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean),
);
const staffEmails = new Set(
  (process.env.STAFF_EMAILS || "")
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean),
);
const stripeBdtToUsdRate = process.env.STRIPE_BDT_TO_USD_RATE?.trim() || "";
const paymentReturnUrl = process.env.PAYMENT_RETURN_URL?.trim() || "pharmacyapp://checkout-result";
const publicApiUrl = process.env.PUBLIC_API_URL?.trim().replace(/\/+$/, "");
const bkashBaseUrl = (process.env.BKASH_BASE_URL || "https://tokenized.sandbox.bka.sh/v2/tokenized-checkout")
  .trim()
  .replace(/\/+$/, "");
let cachedBkashToken;
let cachedBkashTokenExpiresAt = 0;
let bkashTokenRequest;

app.use(cors());
app.use(async (_request, response, next) => {
  try {
    await initializeDatabase();
    return next();
  } catch (error) {
    console.error("Database initialization failed", error);
    return response.status(503).json({ message: "The service is temporarily unavailable." });
  }
});

const isStripeConfigured = () =>
  Boolean(process.env.STRIPE_SECRET_KEY && process.env.STRIPE_WEBHOOK_SECRET && publicApiUrl);
const isUsdFallbackConfigured = () => isValidBdtUsdRate(stripeBdtToUsdRate);
const isBkashConfigured = () =>
  Boolean(
    publicApiUrl &&
    process.env.BKASH_USERNAME &&
    process.env.BKASH_PASSWORD &&
    process.env.BKASH_APP_KEY &&
    process.env.BKASH_APP_SECRET,
  );
const stripeClient = () => {
  if (!process.env.STRIPE_SECRET_KEY) {
    throw new Error("Stripe test payments are not configured.");
  }
  return new Stripe(process.env.STRIPE_SECRET_KEY);
};
const createStripeCheckoutSession = async (order, currencyMode) => {
  const isUsdFallback = currencyMode === "usd";
  const currency = isUsdFallback ? "usd" : "bdt";
  const amountMinor = isUsdFallback
    ? convertBdtMinorToUsdCents(order.totalMinor, stripeBdtToUsdRate)
    : order.totalMinor;
  if (!amountMinor) {
    throw new Error(isUsdFallback
      ? "The configured BDT-to-USD rate produces an invalid Stripe amount."
      : "The BDT order total is invalid.");
  }
  if (isUsdFallback && amountMinor < 50) {
    throw new Error("The converted USD amount is below Stripe's minimum card charge.");
  }

  const lineItems = isUsdFallback
    ? [{
        price_data: {
          currency,
          product_data: { name: `PharmaCare order ${order._id.toString()}` },
          unit_amount: amountMinor,
        },
        quantity: 1,
      }]
    : order.items.map((item) => ({
        price_data: {
          currency,
          product_data: { name: item.name },
          unit_amount: item.unitPriceMinor,
        },
        quantity: item.quantity,
      }));
  const session = await stripeClient().checkout.sessions.create({
    mode: "payment",
    line_items: lineItems,
    client_reference_id: order._id.toString(),
    metadata: { orderId: order._id.toString() },
    payment_intent_data: { metadata: { orderId: order._id.toString() } },
    customer_email: order.customerEmail || undefined,
    success_url: `${publicApiUrl}/checkout/stripe/return?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${publicApiUrl}/checkout/stripe/cancel?orderId=${order._id.toString()}`,
    expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
  }, { idempotencyKey: `${order._id.toString()}:${currency}` });
  if (!session.url) throw new Error("Stripe did not return a hosted checkout page.");
  return {
    session,
    currency,
    amountMinor,
    rate: isUsdFallback ? stripeBdtToUsdRate : null,
  };
};
const makePaymentReturnUrl = (orderId, status) => {
  const url = new URL(paymentReturnUrl);
  url.searchParams.set("orderId", orderId);
  url.searchParams.set("status", status);
  return url.toString();
};
const getMedicinePriceMinor = (medicine) => {
  for (const key of ["price", "sellingPrice", "salePrice", "unitPrice"]) {
    const priceMinor = toMinorUnitsBDT(medicine[key]);
    if (priceMinor !== null) return priceMinor;
  }
  return null;
};
const restoreInventoryItems = async (items) => {
  for (const item of items) {
    await medicines.updateOne(
      { _id: item.medicineId },
      { $inc: { currentStock: item.quantity } },
    );
  }
};
const reserveInventoryItems = async (items) => {
  const reserved = [];
  try {
    for (const item of items) {
      const result = await medicines.updateOne(
        {
          _id: item.medicineId,
          isActive: { $ne: false },
          currentStock: { $gte: item.quantity },
        },
        { $inc: { currentStock: -item.quantity } },
      );
      if (result.matchedCount !== 1) {
        await restoreInventoryItems(reserved);
        return false;
      }
      reserved.push(item);
    }
    return true;
  } catch (error) {
    await restoreInventoryItems(reserved);
    throw error;
  }
};
const cancelPendingOrder = async (order, paymentStatus = "cancelled") => {
  const update = await orders.updateOne(
    {
      _id: order._id,
      paymentStatus: "pending",
      stockReservationStatus: "reserved",
    },
    {
      $set: {
        status: "cancelled",
        paymentStatus,
        fulfillmentStatus: "not_started",
        stockReservationStatus: "released",
      },
    },
  );
  if (update.modifiedCount !== 1) return false;
  await restoreInventoryItems(order.items);
  return true;
};
const releaseExpiredCurrencyQuotes = async () => {
  const expiredOrders = await orders.find({
    paymentMethod: "stripe",
    paymentStatus: "pending",
    stockReservationStatus: "reserved",
    requiresCurrencyConfirmation: true,
    currencyQuoteExpiresAt: { $lte: new Date() },
  }).toArray();
  for (const order of expiredOrders) await cancelPendingOrder(order);
};
const getBkashToken = async () => {
  if (cachedBkashToken && cachedBkashTokenExpiresAt > Date.now() + 60_000) {
    return cachedBkashToken;
  }

  if (!bkashTokenRequest) {
    bkashTokenRequest = (async () => {
      const response = await fetch(`${bkashBaseUrl}/auth/grant-token`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          username: process.env.BKASH_USERNAME,
          password: process.env.BKASH_PASSWORD,
        },
        body: JSON.stringify({
          app_key: process.env.BKASH_APP_KEY,
          app_secret: process.env.BKASH_APP_SECRET,
        }),
        signal: AbortSignal.timeout(30_000),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || typeof result.id_token !== "string") {
        throw new Error("Unable to authorize with the bKash payment gateway.");
      }
      cachedBkashToken = result.id_token;
      cachedBkashTokenExpiresAt = Date.now() + Math.max(60, Number(result.expires_in) || 3600) * 1000;
      return cachedBkashToken;
    })();
  }
  try {
    return await bkashTokenRequest;
  } finally {
    bkashTokenRequest = undefined;
  }
};
const bkashRequest = async (path, body) => {
  const response = await fetch(`${bkashBaseUrl}/${path}`, {
    method: "POST",
    headers: {
      Authorization: await getBkashToken(),
      "X-App-Key": process.env.BKASH_APP_KEY,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.statusCode && result.statusCode !== "0000" || result.errorMessageEn) {
    throw new Error("The bKash payment gateway could not process this request.");
  }
  return result;
};
const markStripeOrderPaid = async (session) => {
  const orderId = session.client_reference_id || session.metadata?.orderId;
  if (!orderId || !ObjectId.isValid(orderId)) return false;
  const order = await orders.findOne({ _id: new ObjectId(orderId), paymentMethod: "stripe" });
  if (!isVerifiedStripePayment(session, order)) return false;
  if (order.paymentStatus === "paid") return true;
  const update = await orders.updateOne(
    {
      _id: order._id,
      stripeSessionId: session.id,
      paymentStatus: "pending",
      stockReservationStatus: "reserved",
    },
    {
      $set: {
        status: "placed",
        paymentStatus: "paid",
        fulfillmentStatus: "pending",
        stockReservationStatus: "committed",
        stripePaymentIntentId: typeof session.payment_intent === "string" ? session.payment_intent : null,
        paidAt: new Date(),
      },
    },
  );
  return update.modifiedCount === 1;
};

app.post("/api/checkout/stripe/webhook", express.raw({ type: "application/json" }), async (request, response) => {
  if (!process.env.STRIPE_WEBHOOK_SECRET) {
    return response.status(503).json({ message: "Stripe webhook verification is not configured." });
  }
  let event;
  try {
    event = verifyStripeWebhookEvent(
      stripeClient(),
      request.body,
      request.headers["stripe-signature"],
      process.env.STRIPE_WEBHOOK_SECRET,
    );
  } catch (error) {
    console.error("Stripe webhook signature verification failed", error.message);
    return response.status(400).json({ message: "Invalid Stripe webhook signature." });
  }

  try {
    const processed = await processStripeWebhookEventOnce(
      stripeWebhookEvents,
      event,
      async () => {
        if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
          await markStripeOrderPaid(event.data.object);
        } else if (event.type === "checkout.session.expired") {
          const session = event.data.object;
          const order = await orders.findOne({ stripeSessionId: session.id, paymentMethod: "stripe" });
          if (order) await cancelPendingOrder(order);
        } else if (event.type === "checkout.session.async_payment_failed") {
          const order = await orders.findOne({
            stripeSessionId: event.data.object.id,
            paymentMethod: "stripe",
          });
          if (order) await cancelPendingOrder(order, "failed");
        } else if (event.type === "payment_intent.payment_failed") {
          const orderId = event.data.object.metadata?.orderId;
          if (orderId && ObjectId.isValid(orderId)) {
            await orders.updateOne({
              _id: new ObjectId(orderId),
              paymentMethod: "stripe",
              paymentStatus: "pending",
            }, { $set: { lastPaymentAttemptFailedAt: new Date() } });
          }
        }
      }
    );
    return response.json({ received: true, duplicate: !processed });
  } catch (error) {
    console.error("Stripe webhook processing failed", error);
    return response.status(500).json({ message: "Unable to process the Stripe event." });
  }
});

app.use(express.json({ limit: "16kb" }));

const normalizeEmail = (email) => email.trim().toLowerCase();
const roleForEmail = (email) => {
  if (adminEmails.has(email)) return "admin";
  if (staffEmails.has(email)) return "staff";
  return "customer";
};
const validRoles = new Set(["customer", "staff", "admin"]);
const authenticate = async (request, response, next) => {
  const idToken = request.headers.authorization?.replace(/^Bearer\s+/i, "");
  if (!idToken) return response.status(401).json({ message: "Sign in to continue." });

  try {
    const decodedToken = await firebaseAuth.verifyIdToken(idToken);
    const isProvisionedAccount =
      decodedToken.email_verified === true &&
      decodedToken.emailOtpVerified === true &&
      validRoles.has(decodedToken.role);
    request.authUser = {
      uid: decodedToken.uid,
      email: decodedToken.email || "",
      role: isProvisionedAccount ? roleForEmail((decodedToken.email || "").toLowerCase()) : "customer",
    };
    return next();
  } catch (error) {
    console.error("Authentication token verification failed", error);
    const invalidToken = [
      "auth/argument-error",
      "auth/id-token-expired",
      "auth/invalid-id-token",
      "auth/user-disabled",
    ].includes(error.code);
    return response.status(invalidToken ? 401 : 500).json({
      message: invalidToken ? "Your session has expired. Please log in again." : "Unable to verify your session.",
    });
  }
};
const requireRoles = (...roles) => (request, response, next) => {
  if (!roles.includes(request.authUser?.role)) {
    return response.status(403).json({ message: "You do not have permission to access this resource." });
  }
  return next();
};
const hashCode = (code) => createHash("sha256").update(code).digest();
const toBuffer = (value) => {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  if (
    value &&
    typeof value === "object" &&
    value.buffer instanceof Uint8Array &&
    Number.isInteger(value.position) &&
    value.position >= 0 &&
    value.position <= value.buffer.byteLength
  ) {
    return Buffer.from(value.buffer.buffer, value.buffer.byteOffset, value.position);
  }
  throw new TypeError("Stored signup verification hash is not a valid binary value.");
};
const isFirebaseCredentialError = (error) => error?.code === "app/invalid-credential";
const isFirebasePermissionError = (error) => error?.code === "auth/insufficient-permission";
const isFirebaseConfigurationError = (error) => error?.code === "auth/configuration-not-found";
const firebaseCredentialMessage =
  "Firebase Admin credentials are unavailable. Set FIREBASE_SERVICE_ACCOUNT_JSON on the server or configure Google Application Default Credentials.";
const firebasePermissionMessage =
  "Firebase Admin lacks permission to access Authentication. Grant the service account the Firebase Authentication Admin role in the configured Firebase project, then restart the server.";
const firebaseConfigurationMessage =
  "Firebase Authentication is not configured for the project used by the server. In Firebase Console, finish setting up Authentication and enable Email/Password sign-in for that project.";
const firebaseProjectMismatchMessage =
  "This app is connected to a different Firebase project than the server. Restart the app with a fresh bundle configured for the server's Firebase project, then try signing up again.";
const createMailer = () => {
  const { SMTP_HOST: host, SMTP_USER: user, SMTP_PASSWORD: password, SMTP_FROM: from } = process.env;
  if (!host || !user || !password || !from) {
    throw new Error("Email delivery is not configured. Set SMTP_HOST, SMTP_USER, SMTP_PASSWORD, and SMTP_FROM on the server.");
  }

  return nodemailer.createTransport({
    host,
    port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === "true",
    auth: { user, pass: password },
  });
};

app.get("/api/health", (_request, response) => response.json({ ok: true }));
app.get("/", (_request, response) => response.json({ ok: true, service: "PharmaCare API" }));

app.get("/api/auth/me", authenticate, (request, response) => {
  return response.json({ uid: request.authUser.uid, role: request.authUser.role });
});

app.get("/api/medicines", authenticate, requireRoles("admin", "staff"), async (_request, response) => {
  try {
    const records = await medicines
      .find({ isActive: { $ne: false } })
      .project({ name: 1, currentStock: 1, reorderLevel: 1 })
      .sort({ name: 1 })
      .toArray();
    const inventory = records.map((medicine) => {
      if (
        typeof medicine.name !== "string" ||
        typeof medicine.currentStock !== "number" ||
        !Number.isFinite(medicine.currentStock) ||
        typeof medicine.reorderLevel !== "number" ||
        !Number.isFinite(medicine.reorderLevel)
      ) {
        throw new Error(`Medicine ${medicine._id} is missing a valid name, currentStock, or reorderLevel.`);
      }

      return {
        id: medicine._id.toString(),
        name: medicine.name,
        currentStock: medicine.currentStock,
        reorderLevel: medicine.reorderLevel,
      };
    });

    return response.json({ medicines: inventory });
  } catch (error) {
    console.error("Medicine inventory request failed", error);
    return response.status(500).json({ message: "Unable to load medicine inventory." });
  }
});

app.get("/api/shop/medicines", async (_request, response) => {
  try {
    const records = await medicines
      .find({ isActive: { $ne: false } })
      .sort({ name: 1 })
      .toArray();
    const products = records.map((medicine) => {
      if (
        typeof medicine.name !== "string" ||
        typeof medicine.currentStock !== "number" ||
        !Number.isFinite(medicine.currentStock)
      ) {
        throw new Error(`Medicine ${medicine._id} is missing a valid name or currentStock.`);
      }

      const { _id, ...details } = medicine;
      return {
        ...details,
        id: _id.toString(),
        inStock: medicine.currentStock > 0,
      };
    });

    return response.json({ medicines: products });
  } catch (error) {
    console.error("Customer medicine catalog request failed", error);
    return response.status(500).json({ message: "Unable to load the medicine catalog." });
  }
});

app.get("/api/checkout/payment-options", (_request, response) => {
  return response.json({
    bkash: isBkashConfigured(),
    stripe: isStripeConfigured(),
    stripeCurrency: "bdt",
    stripeUsdFallback: isStripeConfigured() && isUsdFallbackConfigured(),
  });
});

app.post("/api/checkout/orders", authenticate, requireRoles("customer"), async (request, response) => {
  try {
    const { items, paymentMethod, customer, idempotencyKey } = request.body || {};
    if (typeof idempotencyKey !== "string" || !/^[a-zA-Z0-9_-]{16,100}$/.test(idempotencyKey)) {
      return response.status(400).json({ message: "Refresh checkout and try again with a valid request key." });
    }
    if (!["cash", "bkash", "stripe"].includes(paymentMethod)) {
      return response.status(400).json({ message: "Choose a valid payment method." });
    }
    if (!Array.isArray(items) || items.length < 1 || items.length > 30) {
      return response.status(400).json({ message: "Your cart must contain between 1 and 30 medicines." });
    }
    if (
      !customer ||
      typeof customer.name !== "string" ||
      customer.name.trim().length < 2 ||
      customer.name.trim().length > 100 ||
      typeof customer.phone !== "string" ||
      customer.phone.replace(/\D/g, "").length < 8 ||
      customer.phone.replace(/\D/g, "").length > 15 ||
      typeof customer.address !== "string" ||
      customer.address.trim().length < 8 ||
      customer.address.trim().length > 500
    ) {
      return response.status(400).json({ message: "Enter a valid delivery name, phone number, and address." });
    }

    const seenIds = new Set();
    const requestedItems = [];
    for (const item of items) {
      if (
        !item ||
        typeof item.medicineId !== "string" ||
        !ObjectId.isValid(item.medicineId) ||
        !Number.isInteger(item.quantity) ||
        item.quantity < 1 ||
        item.quantity > 50 ||
        seenIds.has(item.medicineId)
      ) {
        return response.status(400).json({ message: "Your cart contains an invalid medicine or quantity." });
      }
      seenIds.add(item.medicineId);
      requestedItems.push({ _id: new ObjectId(item.medicineId), quantity: item.quantity });
    }

    const fingerprint = createHash("sha256").update(JSON.stringify({
      paymentMethod,
      customer: {
        name: customer.name.trim(),
        phone: customer.phone.trim(),
        address: customer.address.trim(),
      },
      items: requestedItems.map((item) => ({
        medicineId: item._id.toString(),
        quantity: item.quantity,
      })).sort((a, b) => a.medicineId.localeCompare(b.medicineId)),
    })).digest("hex");
    const existingOrder = await orders.findOne({
      customerUid: request.authUser.uid,
      idempotencyKey,
    });
    if (existingOrder) {
      if (existingOrder.requestFingerprint !== fingerprint) {
        return response.status(409).json({ message: "This checkout request was already used for different order details." });
      }
      if (["cancelled", "failed"].includes(existingOrder.paymentStatus)) {
        return response.status(409).json({ message: "This checkout was cancelled or expired. Start a new checkout." });
      }
      return response.status(200).json({
        orderId: existingOrder._id.toString(),
        checkoutUrl: existingOrder.checkoutUrl || undefined,
        requiresCurrencyConfirmation: existingOrder.requiresCurrencyConfirmation || false,
        currencyQuote: existingOrder.currencyQuote || undefined,
      });
    }

    const records = await medicines.find({
      _id: { $in: requestedItems.map((item) => item._id) },
      isActive: { $ne: false },
    }).toArray();
    if (records.length !== requestedItems.length) {
      return response.status(409).json({ message: "A medicine in your cart is no longer available. Refresh the shop and try again." });
    }

    const itemsForOrder = [];
    for (const requested of requestedItems) {
      const medicine = records.find((record) => record._id.equals(requested._id));
      const unitPriceMinor = medicine ? getMedicinePriceMinor(medicine) : null;
      if (
        !medicine ||
        typeof medicine.currentStock !== "number" ||
        !Number.isFinite(medicine.currentStock) ||
        medicine.currentStock < requested.quantity
      ) {
        return response.status(409).json({ message: `${medicine?.name || "A medicine"} no longer has enough stock.` });
      }
      if (unitPriceMinor === null) {
        return response.status(409).json({ message: `${medicine.name} does not have a valid price yet. Please contact the pharmacy.` });
      }
      itemsForOrder.push({
        medicineId: medicine._id,
        name: medicine.name,
        quantity: requested.quantity,
        unitPriceMinor,
      });
    }
    const subtotalMinor = toSafeMinorUnitsTotal(itemsForOrder);
    if (subtotalMinor === null) {
      return response.status(400).json({ message: "The order total is invalid." });
    }
    const discountMinor = calculateCartDiscountMinor(subtotalMinor);
    if (discountMinor === null) {
      return response.status(400).json({ message: "The order discount is invalid." });
    }
    const totalMinor = subtotalMinor - discountMinor;
    if (paymentMethod === "bkash" && !isBkashConfigured()) {
      return response.status(503).json({ message: "bKash sandbox payments are not configured on the server." });
    }
    if (paymentMethod === "stripe" && !isStripeConfigured()) {
      return response.status(503).json({ message: "Stripe test payments are not configured on the server." });
    }

    if (!await reserveInventoryItems(itemsForOrder)) {
      return response.status(409).json({ message: "A medicine in your cart no longer has enough stock." });
    }
    const orderId = new ObjectId();
    const order = {
      _id: orderId,
      customerUid: request.authUser.uid,
      customerEmail: request.authUser.email,
      customer: {
        name: customer.name.trim(),
        phone: customer.phone.trim(),
        address: customer.address.trim(),
      },
      items: itemsForOrder,
      subtotalMinor,
      discountMinor,
      totalMinor,
      currency: "BDT",
      paymentMethod,
      paymentStatus: paymentMethod === "cash" ? "due" : "pending",
      status: paymentMethod === "cash" ? "placed" : "awaiting_payment",
      fulfillmentStatus: paymentMethod === "cash" ? "pending" : "not_started",
      stockReservationStatus: "reserved",
      idempotencyKey,
      requestFingerprint: fingerprint,
      createdAt: new Date(),
    };
    try {
      await orders.insertOne(order);
    } catch (insertError) {
      await restoreInventoryItems(itemsForOrder);
      if (insertError.code === 11000) {
        const duplicateOrder = await orders.findOne({
          customerUid: request.authUser.uid,
          idempotencyKey,
        });
        if (duplicateOrder?.requestFingerprint === fingerprint) {
          return response.status(200).json({
            orderId: duplicateOrder._id.toString(),
            checkoutUrl: duplicateOrder.checkoutUrl || undefined,
            requiresCurrencyConfirmation: duplicateOrder.requiresCurrencyConfirmation || false,
            currencyQuote: duplicateOrder.currencyQuote || undefined,
          });
        }
        return response.status(409).json({ message: "This checkout request has already been processed." });
      }
      throw insertError;
    }

    try {
      if (paymentMethod === "cash") {
        await orders.updateOne(
          { _id: orderId, stockReservationStatus: "reserved" },
          { $set: { stockReservationStatus: "committed" } },
        );
        return response.status(201).json({ orderId: orderId.toString() });
      }

      if (paymentMethod === "bkash") {
        const apiBase = publicApiUrl.replace(/\/+$/, "");
        const callbackURL = `${apiBase}/checkout/bkash/callback/${orderId.toString()}`;
        const payment = await bkashRequest("payment/create", {
          payerReference: request.authUser.uid.slice(0, 100),
          callbackURL,
          amount: (totalMinor / 100).toFixed(2),
          currency: "BDT",
          intent: "sale",
          merchantInvoiceNumber: orderId.toString(),
        });
        if (typeof payment.paymentId !== "string" || typeof payment.bkashURL !== "string") {
          throw new Error("The bKash gateway returned an invalid checkout response.");
        }
        await orders.updateOne(
          { _id: orderId },
          { $set: { bkashPaymentId: payment.paymentId, checkoutUrl: payment.bkashURL } },
        );
        return response.status(201).json({ orderId: orderId.toString(), checkoutUrl: payment.bkashURL });
      }

      let checkout;
      try {
        checkout = await createStripeCheckoutSession(order, "bdt");
      } catch (error) {
        if (!isStripeBdtUnsupportedError(error)) throw error;
        if (!isUsdFallbackConfigured()) {
          await cancelPendingOrder(order, "failed");
          return response.status(503).json({
            message: "Stripe declined direct BDT. Configure STRIPE_BDT_TO_USD_RATE before offering USD checkout.",
          });
        }
        const usdAmountMinor = convertBdtMinorToUsdCents(totalMinor, stripeBdtToUsdRate);
        if (!usdAmountMinor) throw new Error("The configured BDT-to-USD rate produces an invalid amount.");
        const currencyQuote = {
          bdtTotalMinor: totalMinor,
          usdAmountMinor,
          rate: stripeBdtToUsdRate,
        };
        if (usdAmountMinor < 50) {
          await cancelPendingOrder(order, "failed");
          return response.status(409).json({
            message: "The USD equivalent is below Stripe's minimum charge, so this order cannot use the USD fallback.",
          });
        }
        await orders.updateOne(
          { _id: orderId, paymentStatus: "pending" },
          {
            $set: {
              stripeCurrency: "usd",
              stripeAmountMinor: usdAmountMinor,
              stripeRateSnapshot: stripeBdtToUsdRate,
              requiresCurrencyConfirmation: true,
              currencyQuote,
              currencyQuoteExpiresAt: new Date(Date.now() + 30 * 60 * 1000),
            },
          },
        );
        return response.status(201).json({
          orderId: orderId.toString(),
          requiresCurrencyConfirmation: true,
          currencyQuote,
        });
      }
      await orders.updateOne(
        { _id: orderId },
        {
          $set: {
            stripeSessionId: checkout.session.id,
            stripeAmountMinor: checkout.amountMinor,
            stripeCurrency: checkout.currency,
            checkoutUrl: checkout.session.url,
          },
        },
      );
      return response.status(201).json({
        orderId: orderId.toString(),
        checkoutUrl: checkout.session.url,
        paymentCurrency: checkout.currency,
        amountMinor: checkout.amountMinor,
      });
    } catch (paymentError) {
      await cancelPendingOrder(order, "failed");
      throw paymentError;
    }
  } catch (error) {
    console.error("Checkout order creation failed", error);
    if (error?.code === "amount_too_small") {
      return response.status(400).json({
        message: "Stripe card payments require a payable total of about ৳65 after discounts. The exact minimum can vary with exchange rates.",
      });
    }
    return response.status(502).json({ message: "Unable to start your payment. Please try again." });
  }
});

app.get("/api/checkout/orders/:orderId", authenticate, requireRoles("customer"), async (request, response) => {
  if (!ObjectId.isValid(request.params.orderId)) {
    return response.status(400).json({ message: "The order ID is invalid." });
  }
  try {
    const order = await orders.findOne({
      _id: new ObjectId(request.params.orderId),
      customerUid: request.authUser.uid,
    });
    if (!order) return response.status(404).json({ message: "Order not found." });
    return response.json({
      order: {
        id: order._id.toString(),
        status: order.status,
        fulfillmentStatus: order.fulfillmentStatus || "pending",
        paymentMethod: order.paymentMethod,
        paymentStatus: order.paymentStatus,
        subtotal: (order.subtotalMinor ?? order.totalMinor) / 100,
        discount: (order.discountMinor ?? 0) / 100,
        total: order.totalMinor / 100,
        currency: order.currency,
        paymentCurrency: order.stripeCurrency || order.currency.toLowerCase(),
        paymentAmountMinor: order.stripeAmountMinor || order.totalMinor,
        currencyQuote: order.currencyQuote || undefined,
        items: order.items.map((item) => ({
          name: item.name,
          quantity: item.quantity,
          unitPrice: item.unitPriceMinor / 100,
        })),
        createdAt: order.createdAt.toISOString(),
      },
    });
  } catch (error) {
    console.error("Checkout order lookup failed", error);
    return response.status(500).json({ message: "Unable to load this order." });
  }
});

app.post("/api/checkout/orders/:orderId/confirm-usd", authenticate, requireRoles("customer"), async (request, response) => {
  if (!ObjectId.isValid(request.params.orderId)) {
    return response.status(400).json({ message: "The order ID is invalid." });
  }
  if (request.body?.confirmCurrencyConversion !== true) {
    return response.status(400).json({ message: "Confirm the USD conversion before continuing." });
  }
  try {
    const order = await orders.findOne({
      _id: new ObjectId(request.params.orderId),
      customerUid: request.authUser.uid,
      paymentMethod: "stripe",
      paymentStatus: "pending",
      stockReservationStatus: "reserved",
      requiresCurrencyConfirmation: true,
    });
    if (!order) return response.status(404).json({ message: "Order not found or no longer awaiting currency confirmation." });
    if (order.currencyQuoteExpiresAt && order.currencyQuoteExpiresAt <= new Date()) {
      await cancelPendingOrder(order);
      return response.status(410).json({ message: "This USD quote expired. Return to your cart to request a new quote." });
    }
    if (!isUsdFallbackConfigured() || order.stripeRateSnapshot !== stripeBdtToUsdRate) {
      await cancelPendingOrder(order);
      return response.status(409).json({ message: "The configured USD rate changed. Recreate checkout to review the current quote." });
    }
    if (order.stripeAmountMinor < 50) {
      await cancelPendingOrder(order);
      return response.status(409).json({ message: "The USD equivalent is below Stripe's minimum charge." });
    }

    const checkout = await createStripeCheckoutSession(order, "usd");
    await orders.updateOne(
      { _id: order._id, paymentStatus: "pending", stockReservationStatus: "reserved" },
      {
        $set: {
          stripeSessionId: checkout.session.id,
          stripeAmountMinor: checkout.amountMinor,
          stripeCurrency: checkout.currency,
          checkoutUrl: checkout.session.url,
          requiresCurrencyConfirmation: false,
          currencyConversionConfirmedAt: new Date(),
        },
      },
    );
    return response.json({
      orderId: order._id.toString(),
      checkoutUrl: checkout.session.url,
      paymentCurrency: checkout.currency,
      amountMinor: checkout.amountMinor,
    });
  } catch (error) {
    console.error("USD fallback checkout creation failed", error);
    return response.status(502).json({ message: "Unable to start USD checkout. Please try again." });
  }
});

app.post("/api/checkout/orders/:orderId/cancel", authenticate, requireRoles("customer"), async (request, response) => {
  if (!ObjectId.isValid(request.params.orderId)) {
    return response.status(400).json({ message: "The order ID is invalid." });
  }
  try {
    const order = await orders.findOne({
      _id: new ObjectId(request.params.orderId),
      customerUid: request.authUser.uid,
      paymentStatus: "pending",
    });
    if (!order) return response.status(404).json({ message: "Order not found or no longer pending." });
    if (order.paymentMethod === "stripe" && order.stripeSessionId) {
      let session = await stripeClient().checkout.sessions.retrieve(order.stripeSessionId);
      if (session.payment_status === "paid") {
        await markStripeOrderPaid(session);
      } else {
        if (session.status === "open") {
          session = await stripeClient().checkout.sessions.expire(order.stripeSessionId);
        }
        if (session.status === "expired") await cancelPendingOrder(order);
      }
    } else {
      await cancelPendingOrder(order);
    }
    const updatedOrder = await orders.findOne({ _id: order._id, customerUid: request.authUser.uid });
    return response.json({
      orderId: order._id.toString(),
      paymentStatus: updatedOrder?.paymentStatus,
      status: updatedOrder?.status,
    });
  } catch (error) {
    console.error("Checkout cancellation failed", error);
    return response.status(502).json({ message: "Unable to cancel this checkout right now." });
  }
});

app.get("/api/checkout/bkash/callback/:orderId", async (request, response) => {
  const { paymentID, status } = request.query;
  const orderId = request.params.orderId;
  if (typeof paymentID !== "string" || typeof status !== "string" || !ObjectId.isValid(orderId)) {
    return response.status(400).send("Invalid bKash callback.");
  }
  try {
    const order = await orders.findOne({
      _id: new ObjectId(orderId),
      paymentMethod: "bkash",
      bkashPaymentId: paymentID,
    });
    if (!order) return response.status(404).send("Order not found.");
    if (order.paymentStatus === "paid") {
      return response.redirect(303, makePaymentReturnUrl(orderId, "success"));
    }
    if (status !== "success") {
      await cancelPendingOrder(order);
      return response.redirect(303, makePaymentReturnUrl(orderId, "cancelled"));
    }

    const result = await bkashRequest("payment/execute", { paymentId: paymentID });
    const amountMinor = toMinorUnitsBDT(result.amount);
    if (
      result.transactionStatus !== "Completed" ||
      result.currency !== "BDT" ||
      amountMinor !== order.totalMinor ||
      result.merchantInvoiceNumber !== orderId
    ) {
      throw new Error("bKash payment verification did not match the order.");
    }
    const paidUpdate = await orders.updateOne(
      { _id: order._id, paymentStatus: "pending", stockReservationStatus: "reserved" },
      {
        $set: {
          status: "placed",
          paymentStatus: "paid",
          fulfillmentStatus: "pending",
          stockReservationStatus: "committed",
          bkashTransactionId: result.trxId,
          paidAt: new Date(),
        },
      },
    );
    if (paidUpdate.modifiedCount !== 1) {
      const currentOrder = await orders.findOne({ _id: order._id });
      if (currentOrder?.paymentStatus !== "paid") {
        throw new Error("The bKash order is no longer awaiting payment.");
      }
    }
    return response.redirect(303, makePaymentReturnUrl(orderId, "success"));
  } catch (error) {
    console.error("bKash payment callback failed", error);
    return response.redirect(303, makePaymentReturnUrl(orderId, "failed"));
  }
});

app.get("/api/checkout/stripe/return", async (request, response) => {
  const sessionId = typeof request.query.session_id === "string" ? request.query.session_id : "";
  if (!sessionId) return response.status(400).send("Missing Stripe Checkout Session.");
  try {
    const session = await stripeClient().checkout.sessions.retrieve(sessionId);
    const orderId = session.client_reference_id || session.metadata?.orderId;
    if (!orderId || !ObjectId.isValid(orderId)) {
      return response.status(400).send("The Stripe session is not associated with an order.");
    }
    await markStripeOrderPaid(session);
    const order = await orders.findOne({ _id: new ObjectId(orderId) });
    const status = order?.paymentStatus === "paid" ? "success" : "pending";
    return response.redirect(303, makePaymentReturnUrl(orderId, status));
  } catch (error) {
    console.error("Stripe Checkout return verification failed", error);
    return response.status(502).send("Unable to verify your Stripe payment. Please reopen PharmaCare and refresh the order.");
  }
});

app.get("/api/checkout/stripe/cancel", async (request, response) => {
  const orderId = typeof request.query.orderId === "string" ? request.query.orderId : "";
  if (!ObjectId.isValid(orderId)) return response.status(400).send("Invalid order ID.");
  try {
    const order = await orders.findOne({ _id: new ObjectId(orderId), paymentMethod: "stripe" });
    if (order?.paymentStatus === "pending") {
      if (order.stripeSessionId) {
        let session = await stripeClient().checkout.sessions.retrieve(order.stripeSessionId);
        if (session.payment_status === "paid") {
          await markStripeOrderPaid(session);
        } else if (session.status === "open") {
          session = await stripeClient().checkout.sessions.expire(order.stripeSessionId);
          if (session.status === "expired") await cancelPendingOrder(order);
        } else if (session.status === "expired") {
          await cancelPendingOrder(order);
        }
      } else {
        await cancelPendingOrder(order);
      }
    }
    const updatedOrder = await orders.findOne({ _id: new ObjectId(orderId) });
    return response.redirect(303, makePaymentReturnUrl(
      orderId,
      updatedOrder?.paymentStatus === "paid"
        ? "success"
        : updatedOrder?.paymentStatus === "pending"
          ? "pending"
          : "cancelled",
    ));
  } catch (error) {
    console.error("Stripe Checkout cancellation failed", error);
    return response.status(500).send("Unable to update the order.");
  }
});

app.post("/api/auth/signup/request-code", async (request, response) => {
  try {
    const name = typeof request.body.name === "string" ? request.body.name.trim() : "";
    const email = typeof request.body.email === "string" ? normalizeEmail(request.body.email) : "";
    if (name.length < 2 || name.length > 100 || !/^\S+@\S+\.\S+$/.test(email)) {
      return response.status(400).json({ message: "Enter a valid name and email address." });
    }

    let existingUser;
    try {
      existingUser = await firebaseAuth.getUserByEmail(email);
    } catch (error) {
      if (error.code !== "auth/user-not-found") throw error;
    }
    if (existingUser?.emailVerified) {
      return response.status(409).json({ message: "An account with this email already exists. Please log in." });
    }

    const pendingVerification = await verifications.findOne({ email });
    if (pendingVerification?.createdAt && Date.now() - pendingVerification.createdAt.getTime() < 60_000) {
      return response.status(429).json({ message: "Wait a minute before requesting another code." });
    }

    const code = randomInt(0, 1_000_000).toString().padStart(6, "0");
    const expiresAt = new Date(Date.now() + otpLifetimeMs);
    await createMailer().sendMail({
      from: process.env.SMTP_FROM,
      to: email,
      subject: "Your PharmaCare verification code",
      text: `Your PharmaCare email verification code is ${code}. It expires in 10 minutes. If you did not request this, you can ignore this email.`,
      html: `<div style="font-family:Arial,sans-serif;color:#123129;max-width:520px;margin:auto"><h2>Verify your email</h2><p>Use this code to finish creating your PharmaCare account:</p><p style="font-size:30px;font-weight:700;letter-spacing:8px;color:#0d7d5d">${code}</p><p>This code expires in 10 minutes. If you did not request it, you can ignore this email.</p></div>`,
    });
    await verifications.replaceOne(
      { email },
      { email, name, codeHash: hashCode(code), attempts: 0, expiresAt, createdAt: new Date() },
      { upsert: true },
    );
    return response.json({ message: "A 6-digit verification code was sent to your email." });
  } catch (error) {
    console.error("Signup verification request failed", error);
    const configurationError = error.message?.startsWith("Email delivery is not configured");
    const firebaseError = isFirebaseCredentialError(error);
    const permissionError = isFirebasePermissionError(error);
    const firebaseAuthConfigurationError = isFirebaseConfigurationError(error);
    return response.status(
      configurationError || firebaseError || permissionError || firebaseAuthConfigurationError ? 503 : 500,
    ).json({
      message: permissionError
        ? firebasePermissionMessage
        : firebaseAuthConfigurationError
          ? firebaseConfigurationMessage
          : firebaseError
            ? firebaseCredentialMessage
            : configurationError
              ? error.message
              : "Unable to send a verification code right now.",
    });
  }
});

app.post("/api/auth/signup/verify-code", async (request, response) => {
  try {
    const email = typeof request.body.email === "string" ? normalizeEmail(request.body.email) : "";
    const code = typeof request.body.code === "string" ? request.body.code : "";
    if (!/^\S+@\S+\.\S+$/.test(email) || !/^\d{6}$/.test(code)) {
      return response.status(400).json({ message: "Enter a valid email and 6-digit code." });
    }

    const record = await verifications.findOne({ email });
    if (!record || record.expiresAt <= new Date()) {
      return response.status(400).json({ message: "That code has expired. Request a new one." });
    }
    if (record.attempts >= maxOtpAttempts) {
      await verifications.deleteOne({ _id: record._id });
      return response.status(429).json({ message: "Too many incorrect attempts. Request a new code." });
    }

    const storedCodeHash = toBuffer(record.codeHash);
    const submittedCodeHash = hashCode(code);
    if (
      storedCodeHash.length !== submittedCodeHash.length ||
      !timingSafeEqual(storedCodeHash, submittedCodeHash)
    ) {
      const attempts = record.attempts + 1;
      await verifications.updateOne({ _id: record._id }, { $set: { attempts } });
      return response.status(attempts >= maxOtpAttempts ? 429 : 400).json({
        message: attempts >= maxOtpAttempts
          ? "Too many incorrect attempts. Request a new code."
          : "The verification code is incorrect.",
      });
    }

    await verifications.deleteOne({ _id: record._id });
    const verificationToken = jwt.sign(
      { email, name: record.name, purpose: "signup-email-otp" },
      process.env.JWT_SECRET,
      { expiresIn: "10m" },
    );
    return response.json({ verificationToken });
  } catch (error) {
    console.error("Signup code verification failed", error);
    return response.status(500).json({ message: "Unable to verify your code right now." });
  }
});

app.post("/api/auth/signup/complete", async (request, response) => {
  try {
    const idToken = request.headers.authorization?.replace(/^Bearer\s+/i, "");
    if (!idToken) return response.status(401).json({ message: "Sign in to complete account setup." });

    const decodedIdToken = await firebaseAuth.verifyIdToken(idToken);
    const verification = jwt.verify(request.body.verificationToken || "", process.env.JWT_SECRET);
    if (
      verification.purpose !== "signup-email-otp" ||
      verification.email !== decodedIdToken.email ||
      decodedIdToken.email_verified
    ) {
      return response.status(403).json({ message: "The verification proof does not match this account." });
    }

    const user = await firebaseAuth.updateUser(decodedIdToken.uid, {
      displayName: verification.name,
      emailVerified: true,
    });
    const role = roleForEmail(verification.email);
    await firebaseAuth.setCustomUserClaims(user.uid, {
      ...(user.customClaims || {}),
      emailOtpVerified: true,
      role,
    });
    return response.json({ message: "Your email is verified and your account is ready.", role });
  } catch (error) {
    console.error("Signup completion failed", error);
    const badToken = error.name === "JsonWebTokenError" || error.name === "TokenExpiredError";
    const firebaseProjectMismatch =
      error.code === "auth/argument-error" &&
      /incorrect "aud" \(audience\) claim/i.test(error.message || "");
    const firebaseError = isFirebaseCredentialError(error);
    const permissionError = isFirebasePermissionError(error);
    const firebaseAuthConfigurationError = isFirebaseConfigurationError(error);
    return response.status(
      firebaseError || permissionError || firebaseAuthConfigurationError
        ? 503
        : firebaseProjectMismatch
          ? 401
          : badToken
            ? 403
            : 500,
    ).json({
      message: permissionError
        ? firebasePermissionMessage
        : firebaseAuthConfigurationError
          ? firebaseConfigurationMessage
          : firebaseProjectMismatch
            ? firebaseProjectMismatchMessage
            : firebaseError
              ? firebaseCredentialMessage
              : badToken
                ? "Your verification session expired. Request and verify a new code."
                : "Unable to complete your account setup.",
    });
  }
});

const initializeDatabase = () => {
  if (!databaseInitialization) {
    databaseInitialization = (async () => {
      await mongoClient.connect();
      await verifications.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
      await verifications.createIndex({ email: 1 }, { unique: true });
      await orders.createIndex({ customerUid: 1, createdAt: -1 });
      await orders.createIndex(
        { customerUid: 1, idempotencyKey: 1 },
        { unique: true, partialFilterExpression: { idempotencyKey: { $type: "string" } } },
      );
    })().catch((error) => {
      databaseInitialization = undefined;
      throw error;
    });
  }
  return databaseInitialization;
};

const start = async () => {
  await initializeDatabase();
  const quoteExpiryTimer = setInterval(() => {
    void releaseExpiredCurrencyQuotes().catch((error) => {
      console.error("Expired USD checkout quote cleanup failed", error);
    });
  }, 60_000);
  quoteExpiryTimer.unref();
  app.listen(port, () => console.log(`PharmaCare API listening on port ${port}`));
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  start().catch((error) => {
    console.error("Server startup failed", error);
    process.exit(1);
  });
}

export default app;
