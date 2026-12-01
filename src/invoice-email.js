const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (character) => ({
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  "\"": "&quot;",
  "'": "&#39;",
})[character]);
const formatInvoiceAmount = (minorUnits) => `৳${(minorUnits / 100).toFixed(2)}`;

export const buildOrderInvoiceEmail = (order) => {
  if (typeof order.customerEmail !== "string" || !/^\S+@\S+\.\S+$/.test(order.customerEmail)) {
    throw new Error("The customer order does not have a valid email address.");
  }
  const orderId = order._id.toString();
  const orderNumber = `PC-${orderId.slice(-8).toUpperCase()}`;
  const subtotalMinor = order.subtotalMinor ?? order.totalMinor;
  const discountMinor = order.discountMinor ?? 0;
  const paymentMethod = order.paymentMethod === "cash"
    ? "Cash on delivery"
    : order.paymentMethod === "bkash"
      ? "bKash"
      : "Card";
  const itemRows = order.items.map((item) => {
    const lineTotalMinor = item.unitPriceMinor * item.quantity;
    return `<tr>
      <td style="padding:10px;border-bottom:1px solid #e8eee9">${escapeHtml(item.name)} × ${item.quantity}</td>
      <td style="padding:10px;border-bottom:1px solid #e8eee9;text-align:right">${formatInvoiceAmount(item.unitPriceMinor)}</td>
      <td style="padding:10px;border-bottom:1px solid #e8eee9;text-align:right">${formatInvoiceAmount(lineTotalMinor)}</td>
    </tr>`;
  }).join("");
  const textItems = order.items
    .map((item) => `- ${item.name} × ${item.quantity} @ ${formatInvoiceAmount(item.unitPriceMinor)} = ${formatInvoiceAmount(item.unitPriceMinor * item.quantity)}`)
    .join("\n");
  const text = [
    `PharmaCare invoice ${orderNumber}`,
    `Order ID: ${orderId}`,
    `Date: ${order.createdAt.toISOString()}`,
    "",
    "Items:",
    textItems,
    "",
    `Subtotal: ${formatInvoiceAmount(subtotalMinor)}`,
    `Discount: -${formatInvoiceAmount(discountMinor)}`,
    `Total: ${formatInvoiceAmount(order.totalMinor)}`,
    `Payment method: ${paymentMethod}`,
    `Payment status: ${order.paymentStatus}`,
    "",
    `Customer: ${order.customer?.name || "Customer"}`,
    `Phone: ${order.customer?.phone || ""}`,
    `Delivery address: ${order.customer?.address || ""}`,
  ].join("\n");
  const html = `<div style="font-family:Arial,sans-serif;color:#21352b;max-width:680px;margin:auto;border:1px solid #dfe9e2;border-radius:12px;overflow:hidden">
    <div style="padding:22px;background:#087f5b;color:#fff">
      <div style="font-size:21px;font-weight:700">PharmaCare</div>
      <div style="margin-top:5px">Order invoice ${orderNumber}</div>
    </div>
    <div style="padding:22px">
      <p>Hello ${escapeHtml(order.customer?.name || "Customer")},</p>
      <p>Your order has been confirmed by our pharmacy team. Here is your invoice.</p>
      <p><strong>Order ID:</strong> ${orderId}<br><strong>Date:</strong> ${escapeHtml(order.createdAt.toISOString())}</p>
      <table style="width:100%;border-collapse:collapse">
        <thead><tr><th style="padding:10px;text-align:left">Item</th><th style="padding:10px;text-align:right">Unit price</th><th style="padding:10px;text-align:right">Amount</th></tr></thead>
        <tbody>${itemRows}</tbody>
      </table>
      <table style="width:100%;margin-top:12px">
        <tr><td style="padding:5px">Subtotal</td><td style="padding:5px;text-align:right">${formatInvoiceAmount(subtotalMinor)}</td></tr>
        <tr><td style="padding:5px">Discount</td><td style="padding:5px;text-align:right">−${formatInvoiceAmount(discountMinor)}</td></tr>
        <tr><td style="padding:8px 5px;font-weight:700;border-top:1px solid #ccd9cf">Total</td><td style="padding:8px 5px;text-align:right;font-size:18px;font-weight:700;border-top:1px solid #ccd9cf">${formatInvoiceAmount(order.totalMinor)}</td></tr>
      </table>
      <p><strong>Payment:</strong> ${paymentMethod} (${escapeHtml(order.paymentStatus)})</p>
      <p><strong>Delivery to:</strong> ${escapeHtml(order.customer?.name || "Customer")}<br>${escapeHtml(order.customer?.phone || "")}<br>${escapeHtml(order.customer?.address || "")}</p>
      <p style="color:#627267;font-size:12px">Keep this email for your records. Thank you for choosing PharmaCare.</p>
    </div>
  </div>`;

  return {
    to: order.customerEmail,
    subject: `PharmaCare invoice for order ${orderNumber}`,
    text,
    html,
  };
};
