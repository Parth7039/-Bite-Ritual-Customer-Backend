import {
  createHmac,
  timingSafeEqual,
} from "node:crypto";

export const verifyRazorpayWebhookSignature = (
  rawBody: Buffer,
  signature: string
): boolean => {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;

  if (!secret) {
    throw new Error(
      "RAZORPAY_WEBHOOK_SECRET is missing"
    );
  }

  if (
    !Buffer.isBuffer(rawBody) ||
    !/^[a-fA-F0-9]{64}$/.test(signature)
  ) {
    return false;
  }

  const expectedSignature = createHmac(
    "sha256",
    secret
  )
    .update(rawBody)
    .digest();

  const receivedSignature = Buffer.from(
    signature,
    "hex"
  );

  return timingSafeEqual(
    expectedSignature,
    receivedSignature
  );
};