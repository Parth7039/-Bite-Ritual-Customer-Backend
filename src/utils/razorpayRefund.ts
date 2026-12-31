import type {
  IOnlineRefund,
} from "../models/OnlineRefund";

export interface GatewayRefundResult {
  gatewayRefundId: string;

  gatewayStatus:
    | "pending"
    | "processed"
    | "failed";
}

// Submit a normal refund using
// the permanent idempotency key.

export const submitRefundToRazorpay = async (
  refund: IOnlineRefund
): Promise<GatewayRefundResult> => {
  if (
    process.env.RAZORPAY_REFUND_SUBMISSION_ENABLED !==
    "true"
  ) {
    throw new Error(
      "REFUND_SUBMISSION_DISABLED"
    );
  }

  const keyId = process.env.RAZORPAY_KEY_ID;

  const keySecret =
    process.env.RAZORPAY_KEY_SECRET;

  // Restrict refund submission to test mode.

  if (
    !keyId ||

    !keyId.startsWith("rzp_test_") ||

    !keySecret
  ) {
    throw new Error(
      "INVALID_RAZORPAY_TEST_CONFIGURATION"
    );
  }

  if (
    refund.status !== "submitting" ||

    refund.gatewayRefundId ||

    !Number.isSafeInteger(
      refund.amountPaise
    ) ||

    refund.amountPaise <= 0 ||

    refund.currency !== "INR" ||

    !/^pay_[a-zA-Z0-9]{1,100}$/.test(
      refund.gatewayPaymentId
    ) ||

    !/^[a-zA-Z0-9_-]{10,100}$/.test(
      refund.idempotencyKey
    )
  ) {
    throw new Error(
      "INVALID_REFUND_REQUEST"
    );
  }

  const authorization = Buffer.from(
    `${keyId}:${keySecret}`
  ).toString("base64");

  // The same refund must always use
  // an identical request body.

  const payload = {
    amount: refund.amountPaise,

    speed: "normal",

    receipt: refund.receipt,

    notes: {
      reason: refund.reason,

      checkoutId: String(
        refund.checkout
      ),
    },
  };

  const response = await fetch(
    `https://api.razorpay.com/v1/payments/${encodeURIComponent(
      refund.gatewayPaymentId
    )}/refund`,

    {
      method: "POST",

      headers: {
        Authorization:
          `Basic ${authorization}`,

        "Content-Type":
          "application/json",

        "X-Refund-Idempotency":
          refund.idempotencyKey,
      },

      body: JSON.stringify(payload),

      signal: AbortSignal.timeout(15000),

      redirect: "error",
    }
  );

  // Do not assume that a failed HTTP response
  // means a refund was never created.

  if (!response.ok) {
    throw new Error(
      "GATEWAY_REFUND_RESPONSE_UNCERTAIN"
    );
  }

  const raw: unknown =
    await response.json();

  if (
    typeof raw !== "object" ||

    raw === null ||

    Array.isArray(raw)
  ) {
    throw new Error(
      "INVALID_GATEWAY_REFUND_RESPONSE"
    );
  }

  const result =
    raw as Record<string, unknown>;

  const refundId = result.id;

  const status = result.status;

  // Verify returned refund information.

  if (
    typeof refundId !== "string" ||

    !/^rfnd_[a-zA-Z0-9]{1,100}$/.test(
      refundId
    ) ||

    result.entity !== "refund" ||

    result.payment_id !==
      refund.gatewayPaymentId ||

    result.amount !==
      refund.amountPaise ||

    result.currency !== "INR" ||

    result.receipt !== refund.receipt ||

    (
      status !== "pending" &&

      status !== "processed" &&

      status !== "failed"
    )
  ) {
    throw new Error(
      "GATEWAY_REFUND_DETAILS_MISMATCH"
    );
  }

  return {
    gatewayRefundId: refundId,

    gatewayStatus: status,
  };
};