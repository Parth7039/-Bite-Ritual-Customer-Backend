import type { ClientSession, Types } from "mongoose";

import Order from "../models/Order";
import OrderFulfillment from "../models/OrderFulfillment";
import FulfillmentPayment from "../models/FulfillmentPayment";

export class CodPaymentReconciliationError extends Error {
  constructor() {
    super("Order payment records require administrative reconciliation.");
    this.name = "CodPaymentReconciliationError";
  }
}

const inconsistentPayment = () =>
  new CodPaymentReconciliationError();

// Convert rupees into integer paise.
const toPaise = (value: unknown): number => {
  if (typeof value !== "number") {
    throw inconsistentPayment();
  }

  const scaled = value * 100;
  const rounded = Math.round(scaled);

  if (
    !Number.isFinite(value) ||
    value < 0 ||
    !Number.isSafeInteger(rounded) ||
    Math.abs(scaled - rounded) >= 1e-8
  ) {
    throw inconsistentPayment();
  }

  return rounded;
};

export const reconcileCodOrderPaymentStatus = async (
  orderId: Types.ObjectId | string,
  session: ClientSession
) => {
  if (!session.inTransaction()) {
    throw new Error(
      "Payment reconciliation requires an active transaction."
    );
  }

  // Retrieve the parent order.
  const order = await Order.findById(orderId)
    .session(session);

  if (!order) {
    throw inconsistentPayment();
  }

  // Legacy and non-COD orders remain unaffected.
  if (
    order.fulfillmentVersion !== 1 ||
    order.paymentMethod !== "cod"
  ) {
    return;
  }

  // Retrieve confirmed payment records.
  const payments = await FulfillmentPayment.find({
    order: order._id,
  }).session(session);

  // No confirmed payments yet.
  if (payments.length === 0) {
    if (order.paymentStatus === "paid") {
      throw inconsistentPayment();
    }

    return;
  }

  // Only supported payment states.
  if (
    !["pending", "cod_pending", "paid"].includes(
      order.paymentStatus
    )
  ) {
    throw inconsistentPayment();
  }

  // Returns and refunds require separate accounting.
  if (
    ["cancelled", "returned", "refunded"].includes(
      order.orderStatus
    )
  ) {
    throw inconsistentPayment();
  }

  // Shipping charges and discounts will be
  // supported in a separate accounting phase.
  if (
    order.shippingCost !== 0 ||
    order.discount !== 0 ||
    toPaise(order.totalAmount) !==
      toPaise(order.subtotal)
  ) {
    throw inconsistentPayment();
  }

  const fulfillments = await OrderFulfillment.find({
    order: order._id,
  }).session(session);

  if (fulfillments.length === 0) {
    throw inconsistentPayment();
  }

  const fulfillmentMap = new Map(
    fulfillments.map((fulfillment) => [
      String(fulfillment._id),
      fulfillment,
    ])
  );

  const confirmedIds = new Set<string>();

  let confirmedAmountPaise = 0;
  let cancelledSubtotalPaise = 0;
  let activeSubtotalPaise = 0;
  let activeFulfillmentCount = 0;

  // Calculate the currently payable amount.
  for (const fulfillment of fulfillments) {
    const amount = toPaise(fulfillment.subtotal);

    if (fulfillment.status === "returned") {
      throw inconsistentPayment();
    }

    if (fulfillment.status === "cancelled") {
      cancelledSubtotalPaise += amount;
    } else {
      activeSubtotalPaise += amount;
      activeFulfillmentCount += 1;
    }
  }

  // Validate order accounting totals.
  if (
    !Number.isSafeInteger(cancelledSubtotalPaise) ||
    !Number.isSafeInteger(activeSubtotalPaise) ||
    !Number.isSafeInteger(
      cancelledSubtotalPaise + activeSubtotalPaise
    ) ||
    cancelledSubtotalPaise + activeSubtotalPaise !==
      toPaise(order.subtotal) ||
    cancelledSubtotalPaise !==
      toPaise(order.cancelledSubtotal) ||
    activeSubtotalPaise !==
      toPaise(order.remainingAmount)
  ) {
    throw inconsistentPayment();
  }

  // Validate every confirmed payment.
  for (const payment of payments) {
    const fulfillmentId = String(payment.fulfillment);

    const fulfillment =
      fulfillmentMap.get(fulfillmentId);

    if (
      !fulfillment ||
      confirmedIds.has(fulfillmentId) ||
      fulfillment.status !== "delivered" ||
      !fulfillment.deliveredAt
    ) {
      throw inconsistentPayment();
    }

    // Verify payment ownership and currency.
    if (
      payment.ownershipType !==
        fulfillment.ownershipType ||
      String(payment.vendor ?? "") !==
        String(fulfillment.vendor ?? "") ||
      payment.currency !== "INR" ||
      payment.paymentMethod !== "cod"
    ) {
      throw inconsistentPayment();
    }

    const expectedAmountPaise =
      toPaise(fulfillment.subtotal);

    if (
      expectedAmountPaise <= 0 ||
      payment.expectedAmountPaise !==
        expectedAmountPaise ||
      payment.receivedAmountPaise !==
        expectedAmountPaise
    ) {
      throw inconsistentPayment();
    }

    confirmedIds.add(fulfillmentId);

    confirmedAmountPaise +=
      payment.receivedAmountPaise;

    if (!Number.isSafeInteger(confirmedAmountPaise)) {
      throw inconsistentPayment();
    }
  }

  if (confirmedAmountPaise > activeSubtotalPaise) {
    throw inconsistentPayment();
  }

  // Every remaining fulfillment must be confirmed.
  const fullyPaid =
    activeFulfillmentCount > 0 &&
    confirmedIds.size === activeFulfillmentCount &&
    confirmedAmountPaise === activeSubtotalPaise;

  // Do not silently reverse confirmed payments.
  if (
    order.paymentStatus === "paid" &&
    !fullyPaid
  ) {
    throw inconsistentPayment();
  }

  const nextPaymentStatus =
    fullyPaid ? "paid" : "cod_pending";

  // Avoid unnecessary database writes.
  if (order.paymentStatus === nextPaymentStatus) {
    return;
  }

  const result = await Order.updateOne(
    {
      _id: order._id,
      paymentMethod: "cod",
      fulfillmentVersion: 1,
      paymentStatus: order.paymentStatus,
    },
    {
      $set: {
        paymentStatus: nextPaymentStatus,
      },

      $inc: {
        __v: 1,
      },
    },
    {
      session,
      runValidators: true,
    }
  );

  if (result.matchedCount !== 1) {
    throw inconsistentPayment();
  }
};