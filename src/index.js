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
  isStripeBdtUnsupportedError,
  isValidBdtUsdRate,
  isVerifiedStripePayment,
  toMinorUnitsBDT,
  toSafeMinorUnitsTotal,
} from "./checkout-money.js";
import {
  calculateBestCartDiscounts,
  normalizeCouponCode,
  normalizeCouponDefinition,
} from "./coupons.js";
import { buildOrderInvoiceEmail } from "./invoice-email.js";
import {
  getLocalDateKey,
  getTimezoneLabel,
  normalizeAdminMedicine,
  resolveRoleForEmail,
} from "./admin-operations.js";
import {
  processStripeWebhookEventOnce,
  verifyStripeWebhookEvent,
} from "./stripe-webhooks.js";
import {
  normalizeCustomerCart,
  normalizeCustomerWishlist,
} from "./customer-state.js";
import {
  isValidProfileAvatar,
  syncUserProfile,
  userProfileFilter,
  validateUserProfileUpdate,
} from "./user-profiles.js";
import {
  getLocalDayStart,
  getMedicineExpiryDate,
  getNextFulfillmentStatus,
  isMedicineExpiringWithinDays,
} from "./staff-operations.js";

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
const userProfiles = database.collection("users");
const medicines = database.collection("medicines");
const orders = database.collection("customerOrders");
const bkashPaymentVerifications = database.collection("bkashPaymentVerifications");
const coupons = database.collection("coupons");
const staffMembers = database.collection("staffMembers");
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
const bkashReceiverNumber = process.env.BKASH_RECEIVER_NUMBER?.trim() || "";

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
    : order.discountMinor > 0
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
const toBkashPaymentInstructions = (order) => ({
  receiverNumber: order.bkashReceiverNumber || bkashReceiverNumber,
  amountMinor: order.totalMinor,
  reference: order._id.toString(),
});
const getMedicinePriceMinor = (medicine) => {
  for (const key of ["price", "sellingPrice", "salePrice", "unitPrice"]) {
    const priceMinor = toMinorUnitsBDT(medicine[key]);
    if (priceMinor !== null) return priceMinor;
  }
  return null;
};
const toStaffOrderResponse = (order) => ({
  id: order._id.toString(),
  orderNumber: `PC-${order._id.toString().slice(-8).toUpperCase()}`,
  status: order.status,
  fulfillmentStatus: order.fulfillmentStatus || "pending",
  invoiceEmailStatus: order.invoiceEmailStatus || undefined,
  paymentMethod: order.paymentMethod,
  paymentStatus: order.paymentStatus,
  customer: {
    name: order.customer?.name || "Customer",
    phone: order.customer?.phone || "",
  },
  ...(order.paymentMethod === "bkash" ? {
    bkashSenderNumber: order.bkashSenderNumber || "",
    bkashTransactionId: order.bkashTransactionId || "",
    bkashSubmittedAmount: Number.isSafeInteger(order.bkashSubmittedAmountMinor)
      ? order.bkashSubmittedAmountMinor / 100
      : null,
  } : {}),
  items: order.items.map((item) => ({
    name: item.name,
    quantity: item.quantity,
  })),
  total: order.totalMinor / 100,
  createdAt: order.createdAt.toISOString(),
});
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
const roleForEmail = async (email) => {
  if (adminEmails.has(email)) return "admin";
  const staffMember = await staffMembers.findOne({ email });
  return resolveRoleForEmail(email, { adminEmails, staffEmails, staffMember });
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
      name: typeof decodedToken.name === "string" ? decodedToken.name : "",
      allowEmailMatch: isProvisionedAccount,
      role: isProvisionedAccount
        ? await roleForEmail((decodedToken.email || "").toLowerCase())
        : "customer",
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
const toCouponResponse = (coupon) => ({
  id: coupon._id.toString(),
  code: coupon.code,
  discountType: coupon.discountType,
  value: coupon.discountType === "percentage"
    ? coupon.discountPercent
    : coupon.discountAmountMinor / 100,
  active: coupon.active === true,
  createdAt: coupon.createdAt.toISOString(),
});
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
const sendOrderInvoiceEmail = async (order) => {
  const invoice = buildOrderInvoiceEmail(order);
  await createMailer().sendMail({
    from: process.env.SMTP_FROM,
    ...invoice,
  });
};
const deliverOrderInvoice = async (order) => {
  try {
    await sendOrderInvoiceEmail(order);
  } catch (error) {
    await orders.updateOne(
      { _id: order._id, invoiceEmailStatus: "sending" },
      { $set: { invoiceEmailStatus: "failed", invoiceEmailFailedAt: new Date() } },
    );
    throw error;
  }
  const result = await orders.updateOne(
    { _id: order._id, invoiceEmailStatus: "sending" },
    {
      $set: { invoiceEmailStatus: "sent", invoiceEmailedAt: new Date() },
      $unset: { invoiceEmailFailedAt: "" },
    },
  );
  if (result.modifiedCount !== 1) {
    throw new Error("Invoice email was sent, but its delivery status could not be recorded.");
  }
  return orders.findOne({ _id: order._id });
};
const claimOrderInvoice = (orderId) => orders.updateOne(
  { _id: orderId, invoiceEmailStatus: { $nin: ["sending", "sent"] } },
  {
    $set: {
      invoiceEmailStatus: "sending",
      invoiceEmailSendingAt: new Date(),
    },
    $unset: { invoiceEmailFailedAt: "" },
  },
);

app.get("/api/health", (_request, response) => response.json({ ok: true }));
app.get("/", (_request, response) => response.json({ ok: true, service: "PharmaCare API" }));

app.get("/api/auth/me", authenticate, async (request, response) => {
  try {
    await syncUserProfile(userProfiles, request.authUser);
    return response.json({ uid: request.authUser.uid, role: request.authUser.role });
  } catch (error) {
    console.error("User profile synchronization failed", error);
    return response.status(500).json({ message: "Unable to load your account profile." });
  }
});

app.get("/api/auth/profile", authenticate, async (request, response) => {
  try {
    await syncUserProfile(userProfiles, request.authUser);
    const userProfile = await userProfiles.findOne(userProfileFilter(request.authUser.uid));
    return response.json({
      profile: {
        uid: request.authUser.uid,
        role: request.authUser.role,
        email: normalizeEmail(request.authUser.email),
        name: userProfile?.name || request.authUser.name,
        phoneNumber: userProfile?.phoneNumber || "",
        gender: userProfile?.gender || "",
        dateOfBirth: userProfile?.dateOfBirth || "",
        address: userProfile?.address || "",
        avatarDataUrl: userProfile?.avatarDataUrl || "",
      },
    });
  } catch (error) {
    console.error("User profile load failed", error);
    return response.status(500).json({ message: "Unable to load your profile." });
  }
});

app.put("/api/auth/profile", authenticate, async (request, response) => {
  const validation = validateUserProfileUpdate(request.body, request.authUser.role);
  if (validation.error) return response.status(400).json({ message: validation.error });

  try {
    await syncUserProfile(userProfiles, request.authUser);
    await firebaseAuth.updateUser(request.authUser.uid, { displayName: validation.values.name });
    await userProfiles.updateOne(
      userProfileFilter(request.authUser.uid),
      { $set: { ...validation.values, updatedAt: new Date() } },
    );
    const userProfile = await userProfiles.findOne(userProfileFilter(request.authUser.uid));
    return response.json({
      profile: {
        uid: request.authUser.uid,
        role: request.authUser.role,
        email: normalizeEmail(request.authUser.email),
        name: userProfile?.name || validation.values.name,
        phoneNumber: userProfile?.phoneNumber || "",
        gender: userProfile?.gender || "",
        dateOfBirth: userProfile?.dateOfBirth || "",
        address: userProfile?.address || "",
        avatarDataUrl: userProfile?.avatarDataUrl || "",
      },
    });
  } catch (error) {
    console.error("User profile update failed", error);
    return response.status(500).json({ message: "Unable to save your profile changes." });
  }
});

app.put(
  "/api/auth/profile/avatar",
  authenticate,
  express.text({ type: "text/plain", limit: "2mb" }),
  async (request, response) => {
    if (!isValidProfileAvatar(request.body)) {
      return response.status(400).json({ message: "Choose a valid JPEG image smaller than 1 MB." });
    }

    try {
      await syncUserProfile(userProfiles, request.authUser);
      const avatarDataUrl = `data:image/jpeg;base64,${request.body}`;
      await userProfiles.updateOne(
        userProfileFilter(request.authUser.uid),
        { $set: { avatarDataUrl, updatedAt: new Date() } },
      );
      return response.json({ avatarDataUrl });
    } catch (error) {
      console.error("User profile picture update failed", error);
      return response.status(500).json({ message: "Unable to update your profile picture." });
    }
  },
);

app.delete("/api/auth/me", authenticate, requireRoles("customer"), async (request, response) => {
  try {
    await firebaseAuth.deleteUser(request.authUser.uid);
    await userProfiles.deleteOne(userProfileFilter(request.authUser.uid));
    return response.json({ deleted: true });
  } catch (error) {
    console.error("Customer account deletion failed", error);
    return response.status(500).json({ message: "Unable to delete your account. Contact support for help." });
  }
});

app.get("/api/customer/state", authenticate, async (request, response) => {
  try {
    await syncUserProfile(userProfiles, request.authUser);
    const profile = await userProfiles.findOne(
      userProfileFilter(request.authUser.uid),
      { projection: { cart: 1, wishlist: 1 } },
    );
    return response.json({
      cart: normalizeCustomerCart(profile?.cart) || {},
      wishlist: normalizeCustomerWishlist(profile?.wishlist) || [],
    });
  } catch (error) {
    console.error("Customer state load failed", error);
    return response.status(500).json({ message: "Unable to load your saved cart and wishlist." });
  }
});

app.put("/api/customer/state/cart", authenticate, async (request, response) => {
  const cart = normalizeCustomerCart(request.body?.cart);
  if (!cart) return response.status(400).json({ message: "The cart contains invalid products or quantities." });
  try {
    await syncUserProfile(userProfiles, request.authUser);
    await userProfiles.updateOne(
      userProfileFilter(request.authUser.uid),
      { $set: { cart, updatedAt: new Date() } },
    );
    return response.json({ saved: true });
  } catch (error) {
    console.error("Customer cart save failed", error);
    return response.status(500).json({ message: "Unable to save your cart." });
  }
});

app.put("/api/customer/state/wishlist", authenticate, async (request, response) => {
  const wishlist = normalizeCustomerWishlist(request.body?.wishlist);
  if (!wishlist) return response.status(400).json({ message: "The wishlist contains invalid products." });
  try {
    await syncUserProfile(userProfiles, request.authUser);
    await userProfiles.updateOne(
      userProfileFilter(request.authUser.uid),
      { $set: { wishlist, updatedAt: new Date() } },
    );
    return response.json({ saved: true });
  } catch (error) {
    console.error("Customer wishlist save failed", error);
    return response.status(500).json({ message: "Unable to save your wishlist." });
  }
});

app.get("/api/medicines", authenticate, requireRoles("admin", "staff"), async (_request, response) => {
  try {
    const records = await medicines
      .find({ isActive: { $ne: false } })
      .project({
        name: 1,
        currentStock: 1,
        reorderLevel: 1,
        expiryDate: 1,
        expiry_date: 1,
        expirationDate: 1,
        expiration_date: 1,
        expiresAt: 1,
        expiry: 1,
      })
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
        expiryDate: getMedicineExpiryDate(medicine)?.toISOString() || null,
      };
    });

    return response.json({ medicines: inventory });
  } catch (error) {
    console.error("Medicine inventory request failed", error);
    return response.status(500).json({ message: "Unable to load medicine inventory." });
  }
});

app.get("/api/staff/overview", authenticate, requireRoles("admin", "staff"), async (request, response) => {
  const timezoneOffsetMinutes = request.query.timezoneOffsetMinutes === undefined
    ? 0
    : Number(request.query.timezoneOffsetMinutes);
  const now = new Date();
  const dayStart = getLocalDayStart(now, timezoneOffsetMinutes);
  if (!dayStart) {
    return response.status(400).json({ message: "The dashboard timezone offset is invalid." });
  }
  try {
    const [todayOrders, pendingOrders, medicineRecords] = await Promise.all([
      orders.countDocuments({ createdAt: { $gte: dayStart } }),
      orders.countDocuments({
        status: { $ne: "cancelled" },
        paymentStatus: { $nin: ["cancelled", "failed"] },
        fulfillmentStatus: { $nin: ["completed", "cancelled"] },
      }),
      medicines.find({ isActive: { $ne: false } })
        .project({
          currentStock: 1,
          reorderLevel: 1,
          expiryDate: 1,
          expiry_date: 1,
          expirationDate: 1,
          expiration_date: 1,
          expiresAt: 1,
          expiry: 1,
        })
        .toArray(),
    ]);
    const lowStockMedicines = medicineRecords.filter((medicine) =>
      Number.isFinite(medicine.currentStock) &&
      Number.isFinite(medicine.reorderLevel) &&
      medicine.currentStock <= medicine.reorderLevel).length;
    const expiringMedicines = medicineRecords.filter((medicine) =>
      isMedicineExpiringWithinDays(medicine, now)).length;
    return response.json({
      todayOrders,
      pendingOrders,
      lowStockMedicines,
      expiringMedicines,
    });
  } catch (error) {
    console.error("Staff dashboard overview request failed", error);
    return response.status(500).json({ message: "Unable to load the staff dashboard overview." });
  }
});

app.get("/api/staff/orders", authenticate, requireRoles("admin", "staff"), async (request, response) => {
  const limit = request.query.limit === undefined ? 30 : Number(request.query.limit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    return response.status(400).json({ message: "The order list limit must be between 1 and 100." });
  }
  const paymentOnly = request.query.paymentOnly === "true";
  const filter = paymentOnly ? {
    $or: [
      { paymentStatus: "due" },
      { paymentStatus: "pending", paymentMethod: { $ne: "bkash" } },
      { paymentStatus: "pending_verification" },
    ],
  } : {};
  try {
    const records = await orders.find(filter)
      .sort({ createdAt: -1 })
      .limit(limit)
      .toArray();
    return response.json({ orders: records.map(toStaffOrderResponse) });
  } catch (error) {
    console.error("Staff order list request failed", error);
    return response.status(500).json({ message: "Unable to load customer orders." });
  }
});

app.patch("/api/staff/medicines/:medicineId/stock", authenticate, requireRoles("admin", "staff"), async (request, response) => {
  const { expectedStock, currentStock } = request.body || {};
  if (
    !ObjectId.isValid(request.params.medicineId) ||
    !Number.isSafeInteger(expectedStock) ||
    expectedStock < 0 ||
    !Number.isSafeInteger(currentStock) ||
    currentStock < 0 ||
    expectedStock > 1_000_000_000 ||
    currentStock > 1_000_000_000
  ) {
    return response.status(400).json({ message: "Enter a valid medicine and stock quantity." });
  }
  try {
    const medicineId = new ObjectId(request.params.medicineId);
    const result = await medicines.updateOne(
      { _id: medicineId, isActive: { $ne: false }, currentStock: expectedStock },
      {
        $set: {
          currentStock,
          stockUpdatedAt: new Date(),
          stockUpdatedBy: request.authUser.uid,
        },
      },
    );
    if (result.matchedCount !== 1) {
      const currentMedicine = await medicines.findOne({ _id: medicineId, isActive: { $ne: false } });
      if (!currentMedicine) return response.status(404).json({ message: "Medicine not found." });
      return response.status(409).json({ message: "Stock changed. Refresh the inventory and try again." });
    }
    const medicine = await medicines.findOne({ _id: medicineId });
    return response.json({
      medicine: {
        id: medicine._id.toString(),
        name: medicine.name,
        currentStock: medicine.currentStock,
        reorderLevel: medicine.reorderLevel,
        expiryDate: getMedicineExpiryDate(medicine)?.toISOString() || null,
      },
    });
  } catch (error) {
    console.error("Staff medicine stock update failed", error);
    return response.status(500).json({ message: "Unable to update medicine stock." });
  }
});

app.patch("/api/staff/orders/:orderId/fulfillment", authenticate, requireRoles("admin", "staff"), async (request, response) => {
  const { fulfillmentStatus } = request.body || {};
  if (!ObjectId.isValid(request.params.orderId) ||
    !["processing", "ready", "completed"].includes(fulfillmentStatus)) {
    return response.status(400).json({ message: "Provide a valid order and fulfillment status." });
  }
  try {
    const orderId = new ObjectId(request.params.orderId);
    const order = await orders.findOne({ _id: orderId });
    if (!order) return response.status(404).json({ message: "Order not found." });
    const currentStatus = order.fulfillmentStatus || "pending";
    if (getNextFulfillmentStatus(currentStatus, order.paymentStatus) !== fulfillmentStatus) {
      return response.status(409).json({
        message: order.paymentStatus === "pending"
          ? "Verify payment before processing this order."
          : "This order cannot move to that fulfillment status.",
      });
    }
    const result = await orders.updateOne(
      { _id: orderId, fulfillmentStatus: currentStatus, paymentStatus: order.paymentStatus },
      {
        $set: {
          fulfillmentStatus,
          fulfillmentUpdatedAt: new Date(),
          fulfillmentUpdatedBy: request.authUser.uid,
        },
      },
    );
    if (result.matchedCount !== 1) {
      return response.status(409).json({ message: "This order changed. Refresh and try again." });
    }
    const updatedOrder = await orders.findOne({ _id: orderId });
    if (fulfillmentStatus === "processing") {
      try {
        const claim = await claimOrderInvoice(orderId);
        if (claim.modifiedCount !== 1) {
          const currentOrder = await orders.findOne({ _id: orderId });
          if (!currentOrder) return response.status(404).json({ message: "Order not found." });
          if (currentOrder.invoiceEmailStatus === "sent") {
            return response.json({ order: toStaffOrderResponse(currentOrder) });
          }
          return response.status(409).json({
            message: "The order was confirmed, but its invoice email is already being sent. Refresh this order shortly.",
          });
        }
        const claimedOrder = await orders.findOne({ _id: orderId });
        const invoicedOrder = await deliverOrderInvoice(claimedOrder);
        return response.json({ order: toStaffOrderResponse(invoicedOrder) });
      } catch (error) {
        console.error("Order confirmation invoice email failed", error);
        return response.status(error.message?.startsWith("Email delivery is not configured") ? 503 : 502)
          .json({ message: "The order was confirmed, but its invoice email could not be sent. Retry the invoice from the order card." });
      }
    }
    return response.json({ order: toStaffOrderResponse(updatedOrder) });
  } catch (error) {
    console.error("Staff order fulfillment update failed", error);
    return response.status(500).json({ message: "Unable to update order fulfillment." });
  }
});

app.post("/api/staff/orders/:orderId/invoice", authenticate, requireRoles("admin", "staff"), async (request, response) => {
  if (!ObjectId.isValid(request.params.orderId)) {
    return response.status(400).json({ message: "Provide a valid order." });
  }
  try {
    const orderId = new ObjectId(request.params.orderId);
    const order = await orders.findOne({ _id: orderId });
    if (!order) return response.status(404).json({ message: "Order not found." });
    const confirmedFulfillmentOrder = ["processing", "ready", "completed"].includes(order.fulfillmentStatus);
    if (!confirmedFulfillmentOrder) {
      return response.status(409).json({ message: "Confirm the order before sending its invoice." });
    }
    if (order.invoiceEmailStatus === "sent") {
      return response.json({ order: toStaffOrderResponse(order) });
    }

    const staleSendingAt = new Date(Date.now() - 10 * 60_000);
    const claim = await orders.updateOne(
      {
        _id: orderId,
        $and: [
          { fulfillmentStatus: { $in: ["processing", "ready", "completed"] } },
          {
            $or: [
              { invoiceEmailStatus: { $exists: false } },
              { invoiceEmailStatus: "failed" },
              {
                invoiceEmailStatus: "sending",
                invoiceEmailSendingAt: { $lte: staleSendingAt },
              },
            ],
          },
        ],
      },
      {
        $set: {
          invoiceEmailStatus: "sending",
          invoiceEmailSendingAt: new Date(),
        },
        $unset: { invoiceEmailFailedAt: "" },
      },
    );
    if (claim.modifiedCount !== 1) {
      const currentOrder = await orders.findOne({ _id: orderId });
      if (currentOrder?.invoiceEmailStatus === "sent") {
        return response.json({ order: toStaffOrderResponse(currentOrder) });
      }
      return response.status(409).json({
        message: currentOrder?.invoiceEmailStatus === "sending"
          ? "The invoice email is already being sent. Refresh this order shortly."
          : "The invoice email cannot be retried for this order yet.",
      });
    }

    const claimedOrder = await orders.findOne({ _id: orderId });
    try {
      const invoicedOrder = await deliverOrderInvoice(claimedOrder);
      return response.json({ order: toStaffOrderResponse(invoicedOrder) });
    } catch (error) {
      console.error("Order invoice email retry failed", error);
      return response.status(error.message?.startsWith("Email delivery is not configured") ? 503 : 502)
        .json({ message: "Unable to send the invoice email. Check the email configuration and try again." });
    }
  } catch (error) {
    console.error("Staff invoice email request failed", error);
    return response.status(500).json({ message: "Unable to send this invoice email." });
  }
});

app.patch("/api/staff/orders/:orderId/payment", authenticate, requireRoles("admin", "staff"), async (request, response) => {
  const isCashVerification = request.body?.verifyCashPayment === true;
  const isBkashDecision = ["approve", "reject"].includes(request.body?.decision);
  if (!ObjectId.isValid(request.params.orderId) || (!isCashVerification && !isBkashDecision)) {
    return response.status(400).json({ message: "Provide a valid payment verification request." });
  }
  try {
    const orderId = new ObjectId(request.params.orderId);
    const order = await orders.findOne({ _id: orderId });
    if (!order) return response.status(404).json({ message: "Order not found." });
    if (order.paymentMethod !== "cash") {
      if (
        order.paymentMethod !== "bkash" ||
        (request.body?.decision !== "approve" && request.body?.decision !== "reject")
      ) {
        return response.status(409).json({ message: "Choose an available payment verification action." });
      }
      if (order.paymentStatus !== "pending_verification") {
        return response.status(409).json({ message: "This bKash payment is not awaiting verification." });
      }

      const decision = request.body.decision;
      const update = decision === "approve"
        ? await orders.updateOne(
            {
              _id: orderId,
              paymentMethod: "bkash",
              paymentStatus: "pending_verification",
              stockReservationStatus: "reserved",
            },
            {
              $set: {
                status: "placed",
                paymentStatus: "paid",
                fulfillmentStatus: "pending",
                stockReservationStatus: "committed",
                paidAt: new Date(),
                paymentVerifiedAt: new Date(),
                paymentVerifiedBy: request.authUser.uid,
              },
            },
          )
        : await orders.updateOne(
            {
              _id: orderId,
              paymentMethod: "bkash",
              paymentStatus: "pending_verification",
              stockReservationStatus: "reserved",
            },
            {
              $set: {
                status: "cancelled",
                paymentStatus: "rejected",
                fulfillmentStatus: "not_started",
                stockReservationStatus: "released",
                paymentRejectedAt: new Date(),
                paymentRejectedBy: request.authUser.uid,
              },
            },
          );
      if (update.modifiedCount !== 1) {
        return response.status(409).json({ message: "This payment changed. Refresh and try again." });
      }
      if (decision === "reject") await restoreInventoryItems(order.items);
      const updatedOrder = await orders.findOne({ _id: orderId });
      return response.json({ order: toStaffOrderResponse(updatedOrder) });
    }
    if (!isCashVerification) {
      return response.status(409).json({ message: "Cash payments require cash verification." });
    }
    if (order.paymentStatus === "paid") {
      return response.json({ order: toStaffOrderResponse(order) });
    }
    if (order.paymentStatus !== "due") {
      return response.status(409).json({ message: "This cash order is not awaiting payment." });
    }
    const result = await orders.updateOne(
      { _id: orderId, paymentMethod: "cash", paymentStatus: "due" },
      {
        $set: {
          paymentStatus: "paid",
          paidAt: new Date(),
          paymentVerifiedAt: new Date(),
          paymentVerifiedBy: request.authUser.uid,
        },
      },
    );
    if (result.matchedCount !== 1) {
      return response.status(409).json({ message: "This payment changed. Refresh and try again." });
    }
    const updatedOrder = await orders.findOne({ _id: orderId });
    return response.json({ order: toStaffOrderResponse(updatedOrder) });
  } catch (error) {
    console.error("Staff payment verification failed", error);
    return response.status(500).json({ message: "Unable to verify this payment." });
  }
});

const toAdminMedicineResponse = (medicine) => {
  const priceMinor = getMedicinePriceMinor(medicine);
  return {
    id: medicine._id.toString(),
    name: medicine.name,
    currentStock: medicine.currentStock,
    reorderLevel: medicine.reorderLevel,
    expiryDate: getMedicineExpiryDate(medicine)?.toISOString() || null,
    price: priceMinor === null ? null : priceMinor / 100,
    active: medicine.isActive !== false,
  };
};
const listAdminStaffMembers = async () => {
  const records = (await staffMembers.find({}).sort({ email: 1 }).toArray())
    .filter((record) => !adminEmails.has(record.email));
  const membersByEmail = new Map(records.map((record) => [
    record.email,
    {
      id: record.email,
      email: record.email,
      name: record.name || "",
      active: record.active === true,
      source: "managed",
    },
  ]));
  for (const email of staffEmails) {
    if (!adminEmails.has(email) && !membersByEmail.has(email)) {
      membersByEmail.set(email, {
        id: email,
        email,
        name: "",
        active: true,
        source: "configuration",
      });
    }
  }
  return [...membersByEmail.values()].sort((first, second) =>
    Number(second.active) - Number(first.active) || first.email.localeCompare(second.email));
};
app.get("/api/admin/overview", authenticate, requireRoles("admin"), async (request, response) => {
  const timezoneOffsetMinutes = request.query.timezoneOffsetMinutes === undefined
    ? 0
    : Number(request.query.timezoneOffsetMinutes);
  const now = new Date();
  const dayStart = getLocalDayStart(now, timezoneOffsetMinutes);
  if (!dayStart) {
    return response.status(400).json({ message: "The dashboard timezone offset is invalid." });
  }
  try {
    const [totalMedicines, staffList, medicineRecords, salesSummary, recentOrders] = await Promise.all([
      medicines.countDocuments({ isActive: { $ne: false } }),
      listAdminStaffMembers(),
      medicines.find({ isActive: { $ne: false } })
        .project({
          currentStock: 1,
          reorderLevel: 1,
          expiryDate: 1,
          expiry_date: 1,
          expirationDate: 1,
          expiration_date: 1,
          expiresAt: 1,
          expiry: 1,
        })
        .toArray(),
      orders.aggregate([
        { $match: { createdAt: { $gte: dayStart } } },
        {
          $group: {
            _id: null,
            todayOrders: { $sum: 1 },
            todaySalesMinor: {
              $sum: {
                $cond: [
                  { $eq: ["$paymentStatus", "paid"] },
                  { $ifNull: ["$totalMinor", 0] },
                  0,
                ],
              },
            },
          },
        },
      ]).next(),
      orders.find({}).sort({ createdAt: -1 }).limit(2).toArray(),
    ]);
    const lowStockMedicines = medicineRecords.filter((medicine) =>
      Number.isFinite(medicine.currentStock) &&
      Number.isFinite(medicine.reorderLevel) &&
      medicine.currentStock <= medicine.reorderLevel).length;
    const expiringMedicines = medicineRecords.filter((medicine) =>
      isMedicineExpiringWithinDays(medicine, now)).length;
    return response.json({
      totalMedicines,
      staffMembers: staffList.filter((member) => member.active).length,
      todayOrders: salesSummary?.todayOrders || 0,
      todaySales: (salesSummary?.todaySalesMinor || 0) / 100,
      lowStockMedicines,
      expiringMedicines,
      recentOrders: recentOrders.map(toStaffOrderResponse),
    });
  } catch (error) {
    console.error("Admin dashboard overview request failed", error);
    return response.status(500).json({ message: "Unable to load the admin dashboard overview." });
  }
});

app.get("/api/admin/orders", authenticate, requireRoles("admin"), async (request, response) => {
  const limit = request.query.limit === undefined ? 50 : Number(request.query.limit);
  const paymentOnly = request.query.paymentOnly === "true";
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    return response.status(400).json({ message: "The order list limit must be between 1 and 100." });
  }
  try {
    const filter = paymentOnly ? {
      $or: [
        { paymentStatus: "due" },
        { paymentStatus: "pending", paymentMethod: { $ne: "bkash" } },
        { paymentStatus: "pending_verification" },
      ],
    } : {};
    const records = await orders.find(filter).sort({ createdAt: -1 }).limit(limit).toArray();
    return response.json({ orders: records.map(toStaffOrderResponse) });
  } catch (error) {
    console.error("Admin order list request failed", error);
    return response.status(500).json({ message: "Unable to load customer orders." });
  }
});

app.get("/api/admin/reports", authenticate, requireRoles("admin"), async (request, response) => {
  const days = request.query.days === undefined ? 7 : Number(request.query.days);
  const timezoneOffsetMinutes = request.query.timezoneOffsetMinutes === undefined
    ? 0
    : Number(request.query.timezoneOffsetMinutes);
  const now = new Date();
  const todayStart = getLocalDayStart(now, timezoneOffsetMinutes);
  if (!todayStart || !Number.isSafeInteger(days) || days < 1 || days > 31) {
    return response.status(400).json({ message: "The report period or timezone offset is invalid." });
  }
  const start = new Date(todayStart.getTime() - (days - 1) * 86_400_000);
  try {
    const dailyTotals = await orders.aggregate([
      { $match: { createdAt: { $gte: start } } },
      {
        $group: {
          _id: {
            $dateToString: {
              format: "%Y-%m-%d",
              date: "$createdAt",
              timezone: getTimezoneLabel(timezoneOffsetMinutes),
            },
          },
          orders: { $sum: 1 },
          paidOrders: {
            $sum: { $cond: [{ $eq: ["$paymentStatus", "paid"] }, 1, 0] },
          },
          salesMinor: {
            $sum: {
              $cond: [
                { $eq: ["$paymentStatus", "paid"] },
                { $ifNull: ["$totalMinor", 0] },
                0,
              ],
            },
          },
        },
      },
      { $sort: { _id: 1 } },
    ]).toArray();
    const byDate = new Map(dailyTotals.map((day) => [day._id, day]));
    const daysResult = Array.from({ length: days }, (_, index) => {
      const date = new Date(start.getTime() + index * 86_400_000);
      const dateKey = getLocalDateKey(date, timezoneOffsetMinutes);
      const day = byDate.get(dateKey);
      return {
        date: dateKey,
        orders: day?.orders || 0,
        paidOrders: day?.paidOrders || 0,
        sales: (day?.salesMinor || 0) / 100,
      };
    });
    return response.json({
      days,
      totalOrders: daysResult.reduce((total, day) => total + day.orders, 0),
      paidOrders: daysResult.reduce((total, day) => total + day.paidOrders, 0),
      totalSales: daysResult.reduce((total, day) => total + day.sales, 0),
      dailyTotals: daysResult,
    });
  } catch (error) {
    console.error("Admin report request failed", error);
    return response.status(500).json({ message: "Unable to load this report." });
  }
});

app.get("/api/admin/medicines", authenticate, requireRoles("admin"), async (_request, response) => {
  try {
    const records = await medicines.find({}).sort({ name: 1 }).toArray();
    return response.json({ medicines: records.map(toAdminMedicineResponse) });
  } catch (error) {
    console.error("Admin medicine list request failed", error);
    return response.status(500).json({ message: "Unable to load medicines." });
  }
});

app.post("/api/admin/medicines", authenticate, requireRoles("admin"), async (request, response) => {
  const medicine = normalizeAdminMedicine(request.body, { includeStock: true });
  if (!medicine) {
    return response.status(400).json({ message: "Enter a valid medicine name, price, stock, reorder level, and expiry date." });
  }
  try {
    const now = new Date();
    const record = {
      ...medicine,
      isActive: true,
      createdAt: now,
      updatedAt: now,
      createdBy: request.authUser.uid,
    };
    const result = await medicines.insertOne(record);
    return response.status(201).json({ medicine: toAdminMedicineResponse({ ...record, _id: result.insertedId }) });
  } catch (error) {
    console.error("Admin medicine creation failed", error);
    return response.status(500).json({ message: "Unable to create this medicine." });
  }
});

app.patch("/api/admin/medicines/:medicineId", authenticate, requireRoles("admin"), async (request, response) => {
  if (!ObjectId.isValid(request.params.medicineId)) {
    return response.status(400).json({ message: "Provide a valid medicine." });
  }
  const medicine = normalizeAdminMedicine(request.body);
  if (!medicine) {
    return response.status(400).json({ message: "Enter a valid medicine name, price, reorder level, and expiry date." });
  }
  try {
    const medicineId = new ObjectId(request.params.medicineId);
    const result = await medicines.updateOne(
      { _id: medicineId },
      { $set: { ...medicine, updatedAt: new Date(), updatedBy: request.authUser.uid } },
    );
    if (result.matchedCount !== 1) return response.status(404).json({ message: "Medicine not found." });
    const updatedMedicine = await medicines.findOne({ _id: medicineId });
    return response.json({ medicine: toAdminMedicineResponse(updatedMedicine) });
  } catch (error) {
    console.error("Admin medicine update failed", error);
    return response.status(500).json({ message: "Unable to update this medicine." });
  }
});

app.patch("/api/admin/medicines/:medicineId/active", authenticate, requireRoles("admin"), async (request, response) => {
  const { active } = request.body || {};
  if (!ObjectId.isValid(request.params.medicineId) || typeof active !== "boolean") {
    return response.status(400).json({ message: "Provide a valid medicine and active status." });
  }
  try {
    const medicineId = new ObjectId(request.params.medicineId);
    const result = await medicines.updateOne(
      { _id: medicineId },
      { $set: { isActive: active, updatedAt: new Date(), updatedBy: request.authUser.uid } },
    );
    if (result.matchedCount !== 1) return response.status(404).json({ message: "Medicine not found." });
    const medicine = await medicines.findOne({ _id: medicineId });
    return response.json({ medicine: toAdminMedicineResponse(medicine) });
  } catch (error) {
    console.error("Admin medicine status update failed", error);
    return response.status(500).json({ message: "Unable to update medicine availability." });
  }
});

app.get("/api/admin/staff", authenticate, requireRoles("admin"), async (_request, response) => {
  try {
    return response.json({ staffMembers: await listAdminStaffMembers() });
  } catch (error) {
    console.error("Admin staff list request failed", error);
    return response.status(500).json({ message: "Unable to load staff members." });
  }
});

app.post("/api/admin/staff", authenticate, requireRoles("admin"), async (request, response) => {
  const email = typeof request.body?.email === "string" ? normalizeEmail(request.body.email) : "";
  const name = typeof request.body?.name === "string" ? request.body.name.trim() : "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 || name.length > 100) {
    return response.status(400).json({ message: "Enter a valid staff email and a name under 100 characters." });
  }
  if (adminEmails.has(email)) {
    return response.status(409).json({ message: "An administrator cannot be assigned as staff." });
  }
  try {
    const now = new Date();
    await staffMembers.updateOne(
      { email },
      {
        $set: {
          email,
          name,
          active: true,
          source: "managed",
          updatedAt: now,
          updatedBy: request.authUser.uid,
        },
        $setOnInsert: { createdAt: now },
      },
      { upsert: true },
    );
    const staffMember = (await listAdminStaffMembers()).find((member) => member.email === email);
    return response.status(201).json({ staffMember });
  } catch (error) {
    console.error("Admin staff assignment failed", error);
    return response.status(500).json({ message: "Unable to assign this staff member." });
  }
});

app.patch("/api/admin/staff/:email/active", authenticate, requireRoles("admin"), async (request, response) => {
  const email = typeof request.params.email === "string" ? normalizeEmail(request.params.email) : "";
  const { active } = request.body || {};
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || typeof active !== "boolean") {
    return response.status(400).json({ message: "Provide a valid staff email and active status." });
  }
  if (adminEmails.has(email)) {
    return response.status(409).json({ message: "An administrator cannot be changed through staff management." });
  }
  try {
    const existing = await staffMembers.findOne({ email });
    if (!existing && !staffEmails.has(email)) {
      return response.status(404).json({ message: "Staff member not found." });
    }
    const now = new Date();
    await staffMembers.updateOne(
      { email },
      {
        $set: {
          email,
          active,
          source: "managed",
          updatedAt: now,
          updatedBy: request.authUser.uid,
        },
        $setOnInsert: { createdAt: now, name: "" },
      },
      { upsert: true },
    );
    const staffMember = (await listAdminStaffMembers()).find((member) => member.email === email);
    return response.json({ staffMember });
  } catch (error) {
    console.error("Admin staff status update failed", error);
    return response.status(500).json({ message: "Unable to update staff access." });
  }
});

app.get("/api/admin/coupons", authenticate, requireRoles("admin"), async (_request, response) => {
  try {
    const records = await coupons.find({}).sort({ createdAt: -1 }).toArray();
    return response.json({ coupons: records.map(toCouponResponse) });
  } catch (error) {
    console.error("Admin coupon list request failed", error);
    return response.status(500).json({ message: "Unable to load coupons." });
  }
});

app.post("/api/admin/coupons", authenticate, requireRoles("admin"), async (request, response) => {
  const definition = normalizeCouponDefinition(request.body || {});
  if (!definition) {
    return response.status(400).json({
      message: "Enter a valid coupon code and a percentage from 1–100 or fixed amount greater than ৳0.",
    });
  }
  const now = new Date();
  const coupon = {
    ...definition,
    active: true,
    createdBy: request.authUser.uid,
    createdAt: now,
    updatedAt: now,
  };
  try {
    const result = await coupons.insertOne(coupon);
    return response.status(201).json({
      coupon: toCouponResponse({ ...coupon, _id: result.insertedId }),
    });
  } catch (error) {
    if (error?.code === 11000) {
      return response.status(409).json({ message: "A coupon with this code already exists." });
    }
    console.error("Admin coupon creation failed", error);
    return response.status(500).json({ message: "Unable to create coupon." });
  }
});

app.patch("/api/admin/coupons/:couponId/active", authenticate, requireRoles("admin"), async (request, response) => {
  if (!ObjectId.isValid(request.params.couponId) || typeof request.body?.active !== "boolean") {
    return response.status(400).json({ message: "Provide a valid coupon and active status." });
  }
  try {
    const couponId = new ObjectId(request.params.couponId);
    const result = await coupons.updateOne(
      { _id: couponId },
      { $set: { active: request.body.active, updatedAt: new Date() } },
    );
    if (result.matchedCount !== 1) {
      return response.status(404).json({ message: "Coupon not found." });
    }
    const coupon = await coupons.findOne({ _id: couponId });
    return response.json({ coupon: toCouponResponse(coupon) });
  } catch (error) {
    console.error("Admin coupon status update failed", error);
    return response.status(500).json({ message: "Unable to update coupon status." });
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
    bkash: Boolean(bkashReceiverNumber),
    stripe: isStripeConfigured(),
    stripeCurrency: "bdt",
    stripeUsdFallback: isStripeConfigured() && isUsdFallbackConfigured(),
  });
});

app.post("/api/checkout/coupons/validate", authenticate, requireRoles("customer"), async (request, response) => {
  const code = normalizeCouponCode(request.body?.code);
  const subtotalMinor = request.body?.subtotalMinor;
  if (!code || !Number.isSafeInteger(subtotalMinor) || subtotalMinor < 1) {
    return response.status(400).json({ message: "Enter a coupon code and add items to your cart first." });
  }
  try {
    const coupon = await coupons.findOne({ code, active: true });
    if (!coupon) {
      return response.status(400).json({ message: "This coupon code is invalid or inactive." });
    }
    const discounts = calculateBestCartDiscounts(subtotalMinor, coupon);
    if (!discounts) {
      throw new Error(`Coupon ${coupon._id} has an invalid discount configuration.`);
    }
    return response.json({
      code: coupon.code,
      discountType: coupon.discountType,
      value: coupon.discountType === "percentage"
        ? coupon.discountPercent
        : coupon.discountAmountMinor / 100,
      ...discounts,
    });
  } catch (error) {
    console.error("Customer coupon validation failed", error);
    return response.status(500).json({ message: "Unable to validate this coupon right now." });
  }
});

app.post("/api/checkout/orders", authenticate, requireRoles("customer"), async (request, response) => {
  try {
    const { items, paymentMethod, customer, idempotencyKey, couponCode } = request.body || {};
    const hasCouponCode = typeof couponCode === "string" && couponCode.trim().length > 0;
    const normalizedCouponCode = hasCouponCode ? normalizeCouponCode(couponCode) : null;
    if (
      (couponCode !== undefined && couponCode !== null && typeof couponCode !== "string") ||
      (hasCouponCode && !normalizedCouponCode)
    ) {
      return response.status(400).json({ message: "The coupon code is invalid." });
    }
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
      couponCode: normalizedCouponCode,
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
      if (["cancelled", "failed", "rejected"].includes(existingOrder.paymentStatus)) {
        return response.status(409).json({ message: "This checkout was cancelled or expired. Start a new checkout." });
      }
      return response.status(200).json({
        orderId: existingOrder._id.toString(),
        checkoutUrl: existingOrder.checkoutUrl || undefined,
        bkashInstructions: existingOrder.paymentMethod === "bkash"
          ? toBkashPaymentInstructions(existingOrder)
          : undefined,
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
    const coupon = normalizedCouponCode
      ? await coupons.findOne({ code: normalizedCouponCode, active: true })
      : null;
    if (normalizedCouponCode && !coupon) {
      return response.status(400).json({ message: "This coupon code is invalid or inactive." });
    }
    const discounts = calculateBestCartDiscounts(subtotalMinor, coupon);
    if (!discounts) {
      return response.status(400).json({ message: "The order discount is invalid." });
    }
    const {
      automaticDiscountMinor,
      couponDiscountMinor,
      discountMinor,
      discountSource,
      totalMinor,
    } = discounts;
    if (totalMinor === 0 && paymentMethod !== "cash") {
      return response.status(400).json({
        message: "This coupon covers the full order. Select cash on delivery to place it without online payment.",
      });
    }
    if (paymentMethod === "bkash" && !bkashReceiverNumber) {
      return response.status(503).json({ message: "Manual bKash payments are not configured. Set BKASH_RECEIVER_NUMBER on the server." });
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
      automaticDiscountMinor,
      couponCode: normalizedCouponCode,
      couponDiscountMinor,
      discountSource,
      totalMinor,
      currency: "BDT",
      paymentMethod,
      ...(paymentMethod === "bkash" ? { bkashReceiverNumber } : {}),
      paymentStatus: paymentMethod === "cash" ? (totalMinor === 0 ? "paid" : "due") : "pending",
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
            bkashInstructions: duplicateOrder.paymentMethod === "bkash"
              ? toBkashPaymentInstructions(duplicateOrder)
              : undefined,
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
        return response.status(201).json({
          orderId: orderId.toString(),
          bkashInstructions: toBkashPaymentInstructions(order),
        });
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

app.post("/api/checkout/orders/:orderId/bkash/request-otp", authenticate, requireRoles("customer"), async (request, response) => {
  const { senderNumber, transactionId } = request.body || {};
  const normalizedSenderNumber = typeof senderNumber === "string"
    ? senderNumber.replace(/[ -]/g, "")
    : "";
  const normalizedTransactionId = typeof transactionId === "string"
    ? transactionId.trim().toUpperCase()
    : "";
  if (
    !ObjectId.isValid(request.params.orderId) ||
    !/^\+?[0-9]{8,15}$/.test(normalizedSenderNumber) ||
    !/^[A-Z0-9]{6,32}$/.test(normalizedTransactionId)
  ) {
    return response.status(400).json({ message: "Enter a valid sender number and transaction ID." });
  }
  if (!/^\S+@\S+\.\S+$/.test(request.authUser.email)) {
    return response.status(400).json({ message: "Your account needs a valid email address to verify this payment." });
  }

  try {
    const orderId = new ObjectId(request.params.orderId);
    const order = await orders.findOne({
      _id: orderId,
      customerUid: request.authUser.uid,
      paymentMethod: "bkash",
      paymentStatus: "pending",
      stockReservationStatus: "reserved",
    });
    if (!order) {
      return response.status(404).json({ message: "This bKash order is not awaiting payment details." });
    }

    const duplicateTransaction = await orders.findOne({
      bkashTransactionId: normalizedTransactionId,
      _id: { $ne: orderId },
    });
    if (duplicateTransaction) {
      return response.status(409).json({ message: "This transaction ID has already been submitted for another order." });
    }

    const now = new Date();
    const recentVerification = await bkashPaymentVerifications.findOne({
      customerUid: request.authUser.uid,
      createdAt: { $gt: new Date(now.getTime() - 60_000) },
    });
    if (recentVerification) {
      return response.status(429).json({ message: "Wait a minute before requesting another verification code." });
    }

    const code = randomInt(0, 1_000_000).toString().padStart(6, "0");
    const challenge = {
      orderId,
      customerUid: request.authUser.uid,
      email: request.authUser.email.toLowerCase(),
      senderNumber: normalizedSenderNumber,
      transactionId: normalizedTransactionId,
      codeHash: hashCode(code),
      attempts: 0,
      expiresAt: new Date(now.getTime() + otpLifetimeMs),
      createdAt: now,
    };
    await bkashPaymentVerifications.replaceOne(
      { orderId, customerUid: request.authUser.uid },
      challenge,
      { upsert: true },
    );
    try {
      await createMailer().sendMail({
        from: process.env.SMTP_FROM,
        to: challenge.email,
        subject: "Verify your PharmaCare bKash payment",
        text: `Your 6-digit code to submit the bKash payment for order ${orderId.toString()} is ${code}. It expires in 10 minutes. PharmaCare staff will manually verify your payment after submission.`,
        html: `<div style="font-family:Arial,sans-serif;color:#33232b;max-width:520px;margin:auto"><div style="background:#e2136e;padding:18px;color:#fff;font-size:22px;font-weight:700">bKash payment verification</div><div style="padding:20px"><p>Use this code to submit your payment details for PharmaCare order ${orderId.toString()}:</p><p style="font-size:30px;font-weight:700;letter-spacing:8px;color:#e2136e">${code}</p><p>This code expires in 10 minutes. Staff will manually verify the transaction after submission.</p></div></div>`,
      });
    } catch (mailError) {
      await bkashPaymentVerifications.deleteOne({
        orderId,
        customerUid: request.authUser.uid,
        createdAt: now,
      });
      throw mailError;
    }

    return response.json({ message: "A 6-digit verification code was sent to your registered email." });
  } catch (error) {
    console.error("bKash payment verification code request failed", error);
    const configurationError = error.message?.startsWith("Email delivery is not configured");
    return response.status(configurationError ? 503 : 500).json({
      message: configurationError
        ? error.message
        : "Unable to send a payment verification code right now.",
    });
  }
});

app.post("/api/checkout/orders/:orderId/bkash/submit", authenticate, requireRoles("customer"), async (request, response) => {
  const code = typeof request.body?.code === "string" ? request.body.code : "";
  if (!ObjectId.isValid(request.params.orderId) || !/^\d{6}$/.test(code)) {
    return response.status(400).json({ message: "Enter the 6-digit verification code." });
  }

  try {
    const orderId = new ObjectId(request.params.orderId);
    const alreadySubmittedOrder = await orders.findOne({
      _id: orderId,
      customerUid: request.authUser.uid,
      paymentMethod: "bkash",
      paymentStatus: "pending_verification",
    });
    if (alreadySubmittedOrder) {
      return response.json({ orderId: orderId.toString(), paymentStatus: "pending_verification" });
    }
    const challenge = await bkashPaymentVerifications.findOne({
      orderId,
      customerUid: request.authUser.uid,
    });
    if (!challenge || challenge.expiresAt <= new Date()) {
      if (challenge) await bkashPaymentVerifications.deleteOne({ _id: challenge._id });
      return response.status(400).json({ message: "That code has expired. Request a new one." });
    }
    if (challenge.attempts >= maxOtpAttempts) {
      await bkashPaymentVerifications.deleteOne({ _id: challenge._id });
      return response.status(429).json({ message: "Too many incorrect attempts. Request a new code." });
    }

    const storedCodeHash = toBuffer(challenge.codeHash);
    const submittedCodeHash = hashCode(code);
    if (
      storedCodeHash.length !== submittedCodeHash.length ||
      !timingSafeEqual(storedCodeHash, submittedCodeHash)
    ) {
      const attempts = challenge.attempts + 1;
      await bkashPaymentVerifications.updateOne(
        { _id: challenge._id, attempts: challenge.attempts },
        { $set: { attempts } },
      );
      return response.status(attempts >= maxOtpAttempts ? 429 : 400).json({
        message: attempts >= maxOtpAttempts
          ? "Too many incorrect attempts. Request a new code."
          : "The verification code is incorrect.",
      });
    }

    const order = await orders.findOne({
      _id: orderId,
      customerUid: request.authUser.uid,
      paymentMethod: "bkash",
      paymentStatus: "pending",
      stockReservationStatus: "reserved",
    });
    if (!order) {
      await bkashPaymentVerifications.deleteOne({ _id: challenge._id });
      return response.status(409).json({ message: "This order is no longer awaiting bKash payment details." });
    }

    const result = await orders.updateOne(
      {
        _id: orderId,
        customerUid: request.authUser.uid,
        paymentMethod: "bkash",
        paymentStatus: "pending",
        stockReservationStatus: "reserved",
      },
      {
        $set: {
          paymentStatus: "pending_verification",
          bkashSenderNumber: challenge.senderNumber,
          bkashTransactionId: challenge.transactionId,
          bkashSubmittedAmountMinor: order.totalMinor,
          bkashSubmittedAt: new Date(),
        },
      },
    );
    if (result.modifiedCount !== 1) {
      return response.status(409).json({ message: "This payment changed. Refresh your order and try again." });
    }
    await bkashPaymentVerifications.deleteOne({ _id: challenge._id });
    return response.json({ orderId: orderId.toString(), paymentStatus: "pending_verification" });
  } catch (error) {
    if (error.code === 11000) {
      return response.status(409).json({ message: "This transaction ID has already been submitted for another order." });
    }
    console.error("bKash payment submission failed", error);
    return response.status(500).json({ message: "Unable to submit your payment details." });
  }
});

const toCustomerOrderResponse = (order) => ({
  id: order._id.toString(),
  status: order.status,
  fulfillmentStatus: order.fulfillmentStatus || "pending",
  paymentMethod: order.paymentMethod,
  paymentStatus: order.paymentStatus,
  subtotal: (order.subtotalMinor ?? order.totalMinor) / 100,
  discount: (order.discountMinor ?? 0) / 100,
  couponCode: order.couponCode || undefined,
  discountSource: order.discountSource || undefined,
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
});

app.get("/api/checkout/orders", authenticate, requireRoles("customer"), async (request, response) => {
  const page = typeof request.query.page === "string" ? Number(request.query.page) : 0;
  const pageSize = 50;
  if (!Number.isSafeInteger(page) || page < 0 || page > Math.floor(Number.MAX_SAFE_INTEGER / pageSize)) {
    return response.status(400).json({ message: "The order history page is invalid." });
  }
  try {
    const customerOrders = await orders.find({ customerUid: request.authUser.uid })
      .sort({ createdAt: -1 })
      .skip(page * pageSize)
      .limit(pageSize)
      .toArray();
    return response.json({
      orders: customerOrders.map(toCustomerOrderResponse),
      hasMore: customerOrders.length === pageSize,
    });
  } catch (error) {
    console.error("Customer order history lookup failed", error);
    return response.status(500).json({ message: "Unable to load your order history." });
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
        ...toCustomerOrderResponse(order),
        customer: order.customer
          ? {
              name: order.customer.name,
              phone: order.customer.phone,
              address: order.customer.address,
            }
          : undefined,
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
    const role = await roleForEmail(verification.email);
    await firebaseAuth.setCustomUserClaims(user.uid, {
      ...(user.customClaims || {}),
      emailOtpVerified: true,
      role,
    });
    await syncUserProfile(userProfiles, {
      uid: user.uid,
      email: verification.email,
      name: user.displayName || verification.name,
      role,
      allowEmailMatch: true,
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
      await bkashPaymentVerifications.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
      await bkashPaymentVerifications.createIndex({ orderId: 1, customerUid: 1 }, { unique: true });
      await bkashPaymentVerifications.createIndex({ customerUid: 1, createdAt: -1 });
      await coupons.createIndex({ code: 1 }, { unique: true });
      await staffMembers.createIndex({ email: 1 }, { unique: true });
      await orders.createIndex({ createdAt: -1 });
      await orders.createIndex({ customerUid: 1, createdAt: -1 });
      await orders.createIndex(
        { bkashTransactionId: 1 },
        { unique: true, partialFilterExpression: { bkashTransactionId: { $type: "string" } } },
      );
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
