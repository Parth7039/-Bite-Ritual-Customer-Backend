import type { IOnlineRefund } from "../models/OnlineRefund";
import { requireLateCheckoutRefundWorkflow } from "./lateCheckoutRefundGuard";

export interface GatewayRefundResult {
  gatewayRefundId: string;
  gatewayStatus: "pending" | "processed" | "failed";
}

// Existing normal TEST-MODE refund submission. Never use this helper for
// completed-order refunds or while online vendor funding/payouts are enabled.
export const submitRefundToRazorpay = async (
  refund: IOnlineRefund
): Promise<GatewayRefundResult> => {
  requireLateCheckoutRefundWorkflow();

  if (process.env.RAZORPAY_REFUND_SUBMISSION_ENABLED !== "true") {
    throw new Error("REFUND_SUBMISSION_DISABLED");
  }

  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;

  // No live refund submission is supported by this workflow.
  if (!keyId || !keyId.startsWith("rzp_test_") || !keySecret) {
    throw new Error("INVALID_RAZORPAY_TEST_CONFIGURATION");
  }

  if (
    refund.status !== "submitting" ||
    refund.gatewayRefundId ||
    !refund.submittedBy ||
    !(refund.submittedAt instanceof Date) ||
    !Number.isFinite(refund.submittedAt.getTime()) ||
    refund.submittedAt.getTime() > Date.now() ||
    !Number.isSafeInteger(refund.amountPaise) ||
    refund.amountPaise <= 0 ||
    refund.currency !== "INR" ||
    refund.reason !== "late_capture_after_release" ||
    !/^order_[a-zA-Z0-9]{1,100}$/.test(refund.gatewayOrderId) ||
    !/^pay_[a-zA-Z0-9]{1,100}$/.test(refund.gatewayPaymentId) ||
    !/^[a-fA-F0-9]{24}$/.test(String(refund.checkout)) ||
    refund.receipt !== `BR-RF-${String(refund.checkout)}` ||
    refund.idempotencyKey !== refund.receipt ||
    !/^[a-zA-Z0-9_-]{10,100}$/.test(refund.idempotencyKey)
  ) {
    throw new Error("INVALID_REFUND_REQUEST");
  }

  const authorization = Buffer.from(
    `${keyId}:${keySecret}`
  ).toString("base64");

  // Preserve the original request body and permanent idempotency key.
  const payload = {
    amount: refund.amountPaise,
    speed: "normal",
    receipt: refund.receipt,
    notes: {
      reason: refund.reason,
      checkoutId: String(refund.checkout),
    },
  };

  const response = await fetch(
    `https://api.razorpay.com/v1/payments/${encodeURIComponent(refund.gatewayPaymentId)}/refund`,
    {
      method: "POST",
      headers: {
        Authorization: `Basic ${authorization}`,
        "Content-Type": "application/json",
        "X-Refund-Idempotency": refund.idempotencyKey,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000),
      redirect: "error",
    }
  );

  // An HTTP failure can be ambiguous. Never automatically submit again.
  if (!response.ok) {
    throw new Error("GATEWAY_REFUND_RESPONSE_UNCERTAIN");
  }

  const raw: unknown = await response.json();

  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("INVALID_GATEWAY_REFUND_RESPONSE");
  }

  const result = raw as Record<string, unknown>;
  const refundId = result.id;
  const status = result.status;

  if (
    typeof refundId !== "string" ||
    !/^rfnd_[a-zA-Z0-9]{1,100}$/.test(refundId) ||
    result.entity !== "refund" ||
    result.payment_id !== refund.gatewayPaymentId ||
    result.amount !== refund.amountPaise ||
    result.currency !== "INR" ||
    result.receipt !== refund.receipt ||
    (status !== "pending" && status !== "processed" && status !== "failed")
  ) {
    throw new Error("GATEWAY_REFUND_DETAILS_MISMATCH");
  }

  return { gatewayRefundId: refundId, gatewayStatus: status };
};
