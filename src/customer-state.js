const isMedicineId = (value) => typeof value === "string" && /^[a-f\d]{24}$/i.test(value);

export const normalizeCustomerCart = (value) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entries = Object.entries(value);
  if (entries.length > 100) return null;

  const cart = {};
  for (const [medicineId, quantity] of entries) {
    if (!isMedicineId(medicineId) || !Number.isInteger(quantity) || quantity < 1 || quantity > 50) {
      return null;
    }
    cart[medicineId] = quantity;
  }
  return cart;
};

export const normalizeCustomerWishlist = (value) => {
  if (!Array.isArray(value) || value.length > 500 || !value.every(isMedicineId)) return null;
  return [...new Set(value)];
};
