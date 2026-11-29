export const verifyStripeWebhookEvent = (stripe, payload, signature, secret) =>
  stripe.webhooks.constructEvent(payload, signature, secret);

export const processStripeWebhookEventOnce = async (collection, event, processEvent) => {
  const existing = await collection.findOne({ _id: event.id });
  if (existing) return false;

  await processEvent();
  try {
    await collection.insertOne({
      _id: event.id,
      type: event.type,
      processedAt: new Date(),
    });
  } catch (error) {
    if (error.code !== 11000) throw error;
    return false;
  }
  return true;
};
