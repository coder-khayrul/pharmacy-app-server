const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const RATE_SCALE = 100_000_000n;

export const toMinorUnitsBDT = (value) => {
  const text = typeof value === "number" && Number.isFinite(value)
    ? String(value)
    : typeof value === "string"
      ? value.trim()
      : "";
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(text);
  if (!match) return null;

  const minor = BigInt(match[1]) * 100n + BigInt((match[2] || "").padEnd(2, "0") || "0");
  return minor > 0n && minor <= MAX_SAFE_BIGINT ? Number(minor) : null;
};

export const toSafeMinorUnitsTotal = (items) => {
  let total = 0n;
  for (const item of items) {
    if (!Number.isSafeInteger(item.unitPriceMinor) || item.unitPriceMinor <= 0 ||
      !Number.isSafeInteger(item.quantity) || item.quantity < 1) {
      return null;
    }
    total += BigInt(item.unitPriceMinor) * BigInt(item.quantity);
    if (total > MAX_SAFE_BIGINT) return null;
  }
  return total > 0n ? Number(total) : null;
};

export const calculateCartDiscountMinor = (subtotalMinor) => {
  if (!Number.isSafeInteger(subtotalMinor) || subtotalMinor < 0) return null;
  if (subtotalMinor < 10000) return 0;
  return Number((BigInt(subtotalMinor) * 20n + 50n) / 100n);
};

export const convertBdtMinorToUsdCents = (bdtMinor, rateValue) => {
  if (!Number.isSafeInteger(bdtMinor) || bdtMinor <= 0) return null;
  const rateText = typeof rateValue === "string" ? rateValue.trim() : String(rateValue ?? "");
  const match = /^(\d+)(?:\.(\d{1,8}))?$/.exec(rateText);
  if (!match) return null;

  const rateScaled = BigInt(match[1]) * RATE_SCALE +
    BigInt((match[2] || "").padEnd(8, "0") || "0");
  if (rateScaled <= 0n) return null;

  const cents = (BigInt(bdtMinor) * rateScaled + RATE_SCALE / 2n) / RATE_SCALE;
  return cents > 0n && cents <= MAX_SAFE_BIGINT ? Number(cents) : null;
};

export const isValidBdtUsdRate = (rateValue) => {
  const rateText = typeof rateValue === "string" ? rateValue.trim() : String(rateValue ?? "");
  const match = /^(\d+)(?:\.(\d{1,8}))?$/.exec(rateText);
  if (!match) return false;
  return BigInt(match[1]) * RATE_SCALE +
    BigInt((match[2] || "").padEnd(8, "0") || "0") > 0n;
};

export const isStripeBdtUnsupportedError = (error) => {
  if (error?.code === "currency_not_supported") return true;
  if (error?.type !== "StripeInvalidRequestError") return false;
  const message = error.message || "";
  return /(?:currency.{0,100}(?:not supported|unsupported|not valid|invalid|cannot|can't)|(?:not supported|unsupported|not valid|invalid).{0,100}currency)/i
    .test(message) ||
    /(?:(?:cannot|can't) accept payments in this currency|account.{0,100}(?:does not support|doesn't support|cannot accept).{0,50}currency)/i
      .test(message);
};

export const isVerifiedStripePayment = (session, order) =>
  Boolean(
    order &&
    session?.id === order.stripeSessionId &&
    session.payment_status === "paid" &&
    session.currency === order.stripeCurrency &&
    session.amount_total === order.stripeAmountMinor,
  );
