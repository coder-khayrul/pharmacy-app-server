import { calculateCartDiscountMinor, toMinorUnitsBDT } from "./checkout-money.js";

export const normalizeCouponCode = (value) => {
  if (typeof value !== "string") return null;
  const code = value.trim().toUpperCase();
  return /^[A-Z0-9][A-Z0-9_-]{2,19}$/.test(code) ? code : null;
};

export const normalizeCouponDefinition = ({ code, discountType, value } = {}) => {
  const normalizedCode = normalizeCouponCode(code);
  if (!normalizedCode) return null;

  const numericValue = typeof value === "string" && value.trim() !== ""
    ? Number(value)
    : value;
  if (discountType === "percentage") {
    if (!Number.isInteger(numericValue) || numericValue < 1 || numericValue > 100) return null;
    return {
      code: normalizedCode,
      discountType,
      discountPercent: numericValue,
    };
  }
  if (discountType === "fixed") {
    const discountAmountMinor = toMinorUnitsBDT(value);
    if (discountAmountMinor === null) return null;
    return {
      code: normalizedCode,
      discountType,
      discountAmountMinor,
    };
  }
  return null;
};

export const calculateCouponDiscountMinor = (subtotalMinor, coupon) => {
  if (!Number.isSafeInteger(subtotalMinor) || subtotalMinor < 0 || !coupon) return null;
  if (coupon.discountType === "percentage") {
    if (!Number.isInteger(coupon.discountPercent) ||
      coupon.discountPercent < 1 || coupon.discountPercent > 100) return null;
    return Number((BigInt(subtotalMinor) * BigInt(coupon.discountPercent) + 50n) / 100n);
  }
  if (coupon.discountType === "fixed") {
    if (!Number.isSafeInteger(coupon.discountAmountMinor) || coupon.discountAmountMinor < 1) return null;
    return Math.min(subtotalMinor, coupon.discountAmountMinor);
  }
  return null;
};

export const calculateBestCartDiscounts = (subtotalMinor, coupon = null) => {
  const automaticDiscountMinor = calculateCartDiscountMinor(subtotalMinor);
  if (automaticDiscountMinor === null) return null;
  const couponDiscountMinor = coupon
    ? calculateCouponDiscountMinor(subtotalMinor, coupon)
    : 0;
  if (couponDiscountMinor === null) return null;
  const discountSource = couponDiscountMinor > automaticDiscountMinor
    ? "coupon"
    : automaticDiscountMinor > 0
      ? "automatic"
      : "none";
  const discountMinor = Math.max(automaticDiscountMinor, couponDiscountMinor);
  return {
    automaticDiscountMinor,
    couponDiscountMinor,
    discountMinor,
    discountSource,
    totalMinor: subtotalMinor - discountMinor,
  };
};
