import {
  createHmac,
  timingSafeEqual,
} from "crypto";

import {
  getRazorpayClient,
} from "../config/razorpay";

import type {
  IOnlineCheckout,
} from "../models/OnlineCheckout";

export class RazorpayVerificationError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string
  ) {
    super(message);

    this.name = "RazorpayVerificationError";
  }
}

export interface RazorpayVerificationPayload {
  razorpay_order_id: string;

  razorpay_payment_id: string;

  razorpay_signature: string;
}

export interface VerifiedRazorpayPayment {
  gatewayOrderId: string;

  paymentId: string;

  amountPaise: number;

  currency: "INR";

  verifiedAt: Date;
}

// Validate Razorpay identifiers.

const isValidPaymentId = (
  value: unknown
): value is string => {
  return (
    typeof value === "string" &&
    /^pay_[a-zA-Z0-9]{1,120}$/.test(value)
  );
};

const isValidOrderId = (
  value: unknown
): value is string => {
  return (
    typeof value === "string" &&
    /^order_[a-zA-Z0-9]{1,120}$/.test(value)
  );
};

// Validate verification request.

export const parseRazorpayVerificationPayload = (
  body: unknown
): RazorpayVerificationPayload => {
  if (!body || typeof body !== "object") {
    throw new RazorpayVerificationError(
      400,
      "INVALID_PAYMENT_REQUEST",
      "Invalid payment verification request."
    );
  }

  const payload =
    body as Partial<RazorpayVerificationPayload>;

  if (
    !isValidOrderId(payload.razorpay_order_id) ||
    !isValidPaymentId(payload.razorpay_payment_id) ||
    typeof payload.razorpay_signature !== "string" ||
    !/^[a-fA-F0-9]{64}$/.test(
      payload.razorpay_signature
    )
  ) {
    throw new RazorpayVerificationError(
      400,
      "INVALID_PAYMENT_DETAILS",
      "Invalid Razorpay payment details."
    );
  }

  return {
    razorpay_order_id: payload.razorpay_order_id,

    razorpay_payment_id: payload.razorpay_payment_id,

    razorpay_signature: payload.razorpay_signature,
  };
};

// Verify the signature using the stored order reference.

export const verifyRazorpaySignature = (
  checkout: IOnlineCheckout,
  payload: RazorpayVerificationPayload
): void => {
  const storedOrderId = checkout.gatewayOrderId;

  if (
    !isValidOrderId(storedOrderId) ||
    storedOrderId !== payload.razorpay_order_id
  ) {
    throw new RazorpayVerificationError(
      400,
      "PAYMENT_ORDER_MISMATCH",
      "Payment does not belong to this checkout."
    );
  }

  const secret = process.env.RAZORPAY_KEY_SECRET;

  if (!secret) {
    throw new RazorpayVerificationError(
      503,
      "PAYMENT_CONFIGURATION_ERROR",
      "Payment verification is unavailable."
    );
  }

  const expectedSignature = createHmac(
    "sha256",
    secret
  )
    .update(
      `${storedOrderId}|${payload.razorpay_payment_id}`
    )
    .digest();

  const receivedSignature = Buffer.from(
    payload.razorpay_signature,
    "hex"
  );

  if (
    expectedSignature.length !==
      receivedSignature.length ||
    !timingSafeEqual(
      expectedSignature,
      receivedSignature
    )
  ) {
    throw new RazorpayVerificationError(
      400,
      "INVALID_PAYMENT_SIGNATURE",
      "Payment signature verification failed."
    );
  }
};

// Safely normalize amounts returned by the gateway.

const readGatewayAmount = (
  value: unknown
): number => {
  const amount =
    typeof value === "number"
      ? value
      : typeof value === "string" &&
          /^\d+$/.test(value)
        ? Number(value)
        : NaN;

  if (
    !Number.isSafeInteger(amount) ||
    amount < 0
  ) {
    throw new RazorpayVerificationError(
      409,
      "INVALID_GATEWAY_AMOUNT",
      "Payment requires reconciliation."
    );
  }

  return amount;
};

// Independently verify captured payment with Razorpay.
//
// This function will also be reused by our
// upcoming webhook handler.

export const fetchVerifiedRazorpayPayment = async (
  checkout: IOnlineCheckout,
  paymentId: string
): Promise<VerifiedRazorpayPayment> => {
  const gatewayOrderId = checkout.gatewayOrderId;

  if (
    !isValidOrderId(gatewayOrderId) ||
    !isValidPaymentId(paymentId)
  ) {
    throw new RazorpayVerificationError(
      400,
      "INVALID_GATEWAY_REFERENCE",
      "Invalid payment reference."
    );
  }

  const razorpay = getRazorpayClient();

  const [payment, gatewayOrder] = await Promise.all([
    razorpay.payments.fetch(paymentId),

    razorpay.orders.fetch(gatewayOrderId),
  ]).catch(() => {
    throw new RazorpayVerificationError(
      503,
      "GATEWAY_VERIFICATION_UNAVAILABLE",
      "Unable to verify payment. Please retry verification."
    );
  });

  // Ensure the payment belongs to this exact order.

  if (
    payment.id !== paymentId ||
    payment.order_id !== gatewayOrderId ||
    gatewayOrder.id !== gatewayOrderId ||
    gatewayOrder.receipt !== checkout.receipt
  ) {
    throw new RazorpayVerificationError(
      409,
      "GATEWAY_ORDER_MISMATCH",
      "Payment requires reconciliation."
    );
  }

  // Verify currency and original checkout amount.

  if (
    payment.currency !== "INR" ||
    gatewayOrder.currency !== "INR" ||
    readGatewayAmount(payment.amount) !==
      checkout.amountPaise ||
    readGatewayAmount(gatewayOrder.amount) !==
      checkout.amountPaise
  ) {
    throw new RazorpayVerificationError(
      409,
      "PAYMENT_AMOUNT_MISMATCH",
      "Payment amount or currency does not match."
    );
  }

  // Reject refunded payments.

  if (
    readGatewayAmount(payment.amount_refunded) !== 0 ||
    payment.refund_status != null
  ) {
    throw new RazorpayVerificationError(
      409,
      "PAYMENT_ALREADY_REFUNDED",
      "This payment requires reconciliation."
    );
  }

  // Authorization alone is insufficient.

  if (
    payment.status !== "captured" ||
    payment.captured !== true ||
    gatewayOrder.status !== "paid"
  ) {
    throw new RazorpayVerificationError(
      409,
      "PAYMENT_NOT_CAPTURED",
      "Payment capture has not yet been confirmed."
    );
  }

  // Verify full payment.

  if (
    readGatewayAmount(gatewayOrder.amount_paid) !==
      checkout.amountPaise ||
    readGatewayAmount(gatewayOrder.amount_due) !== 0
  ) {
    throw new RazorpayVerificationError(
      409,
      "INCOMPLETE_PAYMENT",
      "The complete payment amount has not been confirmed."
    );
  }

  return {
    gatewayOrderId,

    paymentId,

    amountPaise: checkout.amountPaise,

    currency: "INR",

    verifiedAt: new Date(),
  };
};

// Complete verification of a customer's Checkout response.

export const verifyCustomerRazorpayPayment = async (
  checkout: IOnlineCheckout,
  body: unknown
): Promise<VerifiedRazorpayPayment> => {
  const payload =
    parseRazorpayVerificationPayload(body);

  verifyRazorpaySignature(checkout, payload);

  return fetchVerifiedRazorpayPayment(
    checkout,
    payload.razorpay_payment_id
  );
};