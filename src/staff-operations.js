const dayMs = 24 * 60 * 60 * 1000;
const expiryFields = [
  "expiryDate",
  "expiry_date",
  "expirationDate",
  "expiration_date",
  "expiresAt",
  "expiry",
];

export const getLocalDayStart = (date, timezoneOffsetMinutes) => {
  if (!(date instanceof Date) || !Number.isFinite(date.getTime()) ||
    !Number.isInteger(timezoneOffsetMinutes) || Math.abs(timezoneOffsetMinutes) > 840) {
    return null;
  }
  const localTime = date.getTime() - timezoneOffsetMinutes * 60_000;
  return new Date(Math.floor(localTime / dayMs) * dayMs + timezoneOffsetMinutes * 60_000);
};

export const getMedicineExpiryDate = (medicine) => {
  for (const field of expiryFields) {
    const value = medicine?.[field];
    if (value === undefined || value === null || value === "") continue;
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isFinite(date.getTime())) return date;
  }
  return null;
};

export const isMedicineExpiringWithinDays = (medicine, now, days = 30) => {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime()) ||
    !Number.isSafeInteger(days) || days < 0) return false;
  const expiryDate = getMedicineExpiryDate(medicine);
  return Boolean(
    expiryDate &&
    expiryDate.getTime() >= now.getTime() &&
    expiryDate.getTime() <= now.getTime() + days * dayMs,
  );
};

export const getNextFulfillmentStatus = (fulfillmentStatus, paymentStatus) => {
  if (!["due", "paid"].includes(paymentStatus)) return null;
  const nextStatus = {
    pending: "processing",
    not_started: "processing",
    processing: "ready",
    ready: "completed",
  }[fulfillmentStatus];
  return nextStatus || null;
};
