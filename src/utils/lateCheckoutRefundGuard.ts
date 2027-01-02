import type { ClientSession } from "mongoose";
import type { IOnlineCheckout } from "../models/OnlineCheckout";
import type { IOnlineRefund } from "../models/OnlineRefund";

import OnlineCheckout from "../models/OnlineCheckout";
import OnlineCollection from "../models/OnlineCollection";
import Order from "../models/Order";

export class LateCheckoutRefundGuardError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "LateCheckoutRefundGuardError";
  }
}

const conflict = (code: string, message: string): never => {
  throw new LateCheckoutRefundGuardError(409, code, message);
};

// Keep this rollout mutually exclusive with online earnings/payout writes.
// This is not a general-purpose completed-order refund workflow.
export const isLateCheckoutRefundWorkflowCompatible = (): boolean =>
  process.env.ONLINE_VENDOR_EARNINGS_ELIGIBILITY_ENABLED !== "true" &&
  process.env.ONLINE_VENDOR_SETTLEMENTS_ENABLED !== "true";

export const requireLateCheckoutRefundWorkflow = (): void => {
  if (!isLateCheckoutRefundWorkflowCompatible()) {
    throw new LateCheckoutRefundGuardError(
      503,
      "REFUND_WORKFLOW_DISABLED",
      "Late-payment refund mutations are disabled while online vendor earnings or settlements are enabled."
    );
  }
};

export const matchesLateCheckoutRefund = (
  checkout: IOnlineCheckout,
  refund: IOnlineRefund
): boolean =>
  String(refund.checkout) === String(checkout._id) &&
  String(refund.user) === String(checkout.user) &&
  refund.gatewayOrderId === checkout.gatewayOrderId &&
  refund.gatewayPaymentId === checkout.capturedPaymentId &&
  refund.amountPaise === checkout.amountPaise &&
  refund.currency === "INR" &&
  refund.reason === "late_capture_after_release" &&
  refund.receipt === `BR-RF-${String(checkout._id)}` &&
  refund.idempotencyKey === refund.receipt;

// Revalidate and touch the shared checkout in the calling transaction.
// A competing checkout writer cannot commit against the same stale snapshot.
// No gateway calls should occur in this transaction.
export const lockLateCheckoutForRefund = async (
  checkout: IOnlineCheckout,
  session: ClientSession,
  refund?: IOnlineRefund
): Promise<void> => {
  if (!session.inTransaction()) {
    throw new Error("Late checkout refund protection requires an active transaction.");
  }
  requireLateCheckoutRefundWorkflow();

  const gatewayOrderId = checkout.gatewayOrderId;
  const gatewayPaymentId = checkout.capturedPaymentId;
  const capturedAt = checkout.capturedAt;

  if (
    checkout.status !== "requires_reconciliation" ||
    checkout.inventoryStatus !== "released" ||
    checkout.recoveryError !== "PAYMENT_CAPTURED_AFTER_INVENTORY_RELEASE" ||
    checkout.order != null ||
    typeof gatewayOrderId !== "string" ||
    !/^order_[A-Za-z0-9]{1,100}$/.test(gatewayOrderId) ||
    typeof gatewayPaymentId !== "string" ||
    !/^pay_[A-Za-z0-9]{1,100}$/.test(gatewayPaymentId) ||
    !(capturedAt instanceof Date) ||
    !Number.isFinite(capturedAt.getTime()) ||
    capturedAt.getTime() > Date.now() ||
    !checkout.user ||
    checkout.currency !== "INR" ||
    !Number.isSafeInteger(checkout.amountPaise) ||
    checkout.amountPaise <= 0 ||
    checkout.receipt !== `BR-${String(checkout._id)}`
  ) return conflict(
    "LATE_REFUND_CHECKOUT_NOT_ELIGIBLE",
    "Checkout is not eligible for a late-payment refund."
  );

  if (refund && !matchesLateCheckoutRefund(checkout, refund)) {
    return conflict("REFUND_CHECKOUT_MISMATCH", "Refund and checkout records do not reconcile.");
  }

  // A completed order must use a separate refund and financial adjustment
  // workflow. A confirmed collection anywhere under these references is
  // likewise incompatible with this late-capture-only refund.
  if (await Order.exists({
    orderNumber: `BR-ON-${String(checkout._id)}`,
  }).session(session)) {
    return conflict("REFUND_ORDER_CONFLICT", "An associated customer order exists.");
  }
  if (await OnlineCollection.exists({
    $or: [
      { checkout: checkout._id },
      { gatewayOrderId },
      { gatewayPaymentId },
    ],
  }).session(session)) {
    return conflict(
      "REFUND_COLLECTION_CONFLICT",
      "A confirmed online collection exists. Administrative reconciliation is required."
    );
  }

  const lock = await OnlineCheckout.updateOne(
    {
      _id: checkout._id,
      user: checkout.user,
      status: "requires_reconciliation",
      inventoryStatus: "released",
      recoveryError: "PAYMENT_CAPTURED_AFTER_INVENTORY_RELEASE",
      order: null,
      gatewayOrderId,
      capturedPaymentId: gatewayPaymentId,
      capturedAt,
      currency: "INR",
      amountPaise: checkout.amountPaise,
      receipt: checkout.receipt,
    },
    { $inc: { __v: 1 } },
    { session, runValidators: true }
  );
  if (lock.matchedCount !== 1) {
    return conflict("REFUND_CHECKOUT_CHANGED", "Checkout changed. Refresh and review the refund.");
  }
};
