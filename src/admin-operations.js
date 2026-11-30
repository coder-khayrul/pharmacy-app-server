import { toMinorUnitsBDT } from "./checkout-money.js";

export const resolveRoleForEmail = (email, { adminEmails, staffEmails, staffMember }) => {
  if (adminEmails.has(email)) return "admin";
  if (staffMember) return staffMember.active === true ? "staff" : "customer";
  return staffEmails.has(email) ? "staff" : "customer";
};

export const getTimezoneLabel = (timezoneOffsetMinutes) => {
  const localOffsetMinutes = -timezoneOffsetMinutes;
  const sign = localOffsetMinutes >= 0 ? "+" : "-";
  const absoluteOffset = Math.abs(localOffsetMinutes);
  const hours = String(Math.floor(absoluteOffset / 60)).padStart(2, "0");
  const minutes = String(absoluteOffset % 60).padStart(2, "0");
  return `${sign}${hours}:${minutes}`;
};

export const getLocalDateKey = (date, timezoneOffsetMinutes) =>
  new Date(date.getTime() - timezoneOffsetMinutes * 60_000).toISOString().slice(0, 10);

export const normalizeAdminMedicine = (body, { includeStock = false } = {}) => {
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  const priceMinor = toMinorUnitsBDT(body?.price);
  const reorderLevel = body?.reorderLevel;
  const currentStock = body?.currentStock;
  const expiryInput = body?.expiryDate;
  let expiryDate = null;
  if (expiryInput !== undefined && expiryInput !== null && expiryInput !== "") {
    if (typeof expiryInput !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(expiryInput)) return null;
    expiryDate = new Date(`${expiryInput}T00:00:00.000Z`);
    if (!Number.isFinite(expiryDate.getTime()) || expiryDate.toISOString().slice(0, 10) !== expiryInput) return null;
  }
  if (
    name.length < 2 ||
    name.length > 150 ||
    priceMinor === null ||
    priceMinor < 1 ||
    !Number.isSafeInteger(reorderLevel) ||
    reorderLevel < 0 ||
    reorderLevel > 1_000_000_000 ||
    (includeStock && (
      !Number.isSafeInteger(currentStock) ||
      currentStock < 0 ||
      currentStock > 1_000_000_000
    ))
  ) return null;
  return {
    name,
    price: priceMinor / 100,
    reorderLevel,
    ...(includeStock ? { currentStock } : {}),
    expiryDate,
  };
};
