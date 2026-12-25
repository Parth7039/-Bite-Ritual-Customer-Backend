import type {
  ClientSession,
  Types,
} from "mongoose";

import Order from "../models/Order";
import OrderFulfillment from "../models/OrderFulfillment";
import VendorEarning from "../models/VendorEarning";
import FulfillmentPayment from "../models/FulfillmentPayment";
import VendorSettlement from "../models/VendorSettlement";

import {
  calculateVendorFulfillmentEarnings,
} from "./vendorEarnings";

import {
  CodPaymentReconciliationError,
} from "./codPaymentReconciliation";

const inconsistentEarning = () =>
  new CodPaymentReconciliationError();

// Reconcile earnings using fulfillment
// and confirmed payment records.

export const reconcileVendorEarningsForOrder = async (
  orderId: Types.ObjectId | string,
  session: ClientSession
): Promise<void> => {
  if (!session.inTransaction()) {
    throw new Error(
      "Vendor earnings reconciliation requires an active transaction."
    );
  }

  // Retrieve parent order.

  const order = await Order.findById(
    orderId
  ).session(session);

  if (!order) {
    throw inconsistentEarning();
  }

  // Legacy and non-COD orders remain unaffected.

  if (
    order.fulfillmentVersion !== 1 ||
    order.paymentMethod !== "cod"
  ) {
    return;
  }

  // Retrieve vendor fulfillments only.

  const fulfillments = await OrderFulfillment.find({
    order: order._id,
    ownershipType: "vendor",
  }).session(session);

  if (fulfillments.length === 0) {
    if (
      order.items.some(
        (item) => item.ownershipType === "vendor"
      )
    ) {
      throw inconsistentEarning();
    }

    return;
  }

  const fulfillmentIds = fulfillments.map(
    (fulfillment) => fulfillment._id
  );

  // Retrieve existing vendor earnings.

  const earnings = await VendorEarning.find({
    $or: [
      { order: order._id },
      {
        fulfillment: {
          $in: fulfillmentIds,
        },
      },
    ],
  }).session(session);

  // Retrieve confirmed payments.

  const payments = await FulfillmentPayment.find({
    fulfillment: {
      $in: fulfillmentIds,
    },
  }).session(session);

  const fulfillmentIdSet = new Set(
    fulfillmentIds.map((id) => String(id))
  );

  const earningMap = new Map<
    string,
    (typeof earnings)[number]
  >();

  const paymentMap = new Map<
    string,
    (typeof payments)[number]
  >();

  // Validate earnings allocation.

  for (const earning of earnings) {
    const id = String(earning.fulfillment);

    if (
      !fulfillmentIdSet.has(id) ||
      String(earning.order) !== String(order._id) ||
      earningMap.has(id)
    ) {
      throw inconsistentEarning();
    }

    earningMap.set(id, earning);
  }

  // Validate payment allocation.

  for (const payment of payments) {
    const id = String(payment.fulfillment);

    if (
      !fulfillmentIdSet.has(id) ||
      String(payment.order) !== String(order._id) ||
      paymentMap.has(id)
    ) {
      throw inconsistentEarning();
    }

    paymentMap.set(id, payment);
  }

  // Reconcile each vendor independently.

  for (const fulfillment of fulfillments) {
    const fulfillmentId = String(fulfillment._id);

    const earning =
      earningMap.get(fulfillmentId);

    const payment =
      paymentMap.get(fulfillmentId);

    // Older orders may not have an earnings record.
    // Never confirm a vendor payment without its ledger.

    if (!earning) {
      if (payment) {
        throw inconsistentEarning();
      }

      continue;
    }

    // Verify seller ownership.

    if (
      !fulfillment.vendor ||
      String(earning.vendor) !==
        String(fulfillment.vendor) ||
      earning.currency !== "INR" ||
      earning.calculationVersion !== 1
    ) {
      throw inconsistentEarning();
    }

    // Recalculate the original purchase snapshot.

    const calculated = (() => {
      try {
        return calculateVendorFulfillmentEarnings(
          order,
          fulfillment
        );
      } catch {
        throw inconsistentEarning();
      }
    })();

    // Verify stored financial totals.

    if (
      earning.grossAmountPaise !==
        calculated.grossAmountPaise ||
      earning.commissionAmountPaise !==
        calculated.commissionAmountPaise ||
      earning.vendorAmountPaise !==
        calculated.vendorAmountPaise ||
      earning.items.length !== calculated.items.length
    ) {
      throw inconsistentEarning();
    }

    // Verify individual product earnings.

    const storedProductIds = new Set<string>();

    for (const item of earning.items) {
      const expected = calculated.items.find(
        (entry) =>
          entry.productId === item.productId
      );

      if (
        storedProductIds.has(item.productId) ||
        !expected ||
        item.name !== expected.name ||
        item.quantity !== expected.quantity ||
        item.commissionRate !==
          expected.commissionRate ||
        item.grossAmountPaise !==
          expected.grossAmountPaise ||
        item.commissionAmountPaise !==
          expected.commissionAmountPaise ||
        item.vendorAmountPaise !==
          expected.vendorAmountPaise
      ) {
        throw inconsistentEarning();
      }

      storedProductIds.add(item.productId);
    }

    // Returned products require a separate
    // refund and financial adjustment workflow.

    if (fulfillment.status === "returned") {
      throw inconsistentEarning();
    }

    // Protect reserved and paid vendor earnings.

const activeSettlements = await VendorSettlement.find({
  "items.earning": earning._id,
  active: true,
})
  .limit(2)
  .session(session);

if (earning.settlement || activeSettlements.length > 0) {
  const settlement = activeSettlements[0];

  if (
    activeSettlements.length !== 1 ||
    !settlement ||
    !earning.settlement ||
    String(settlement._id) !== String(earning.settlement) ||
    String(settlement.vendor) !== String(earning.vendor) ||
    settlement.currency !== "INR" ||
    settlement.calculationVersion !== 1 ||
    !["prepared", "transfer_in_progress", "paid"].includes(
      settlement.status
    ) ||
    earning.status !== "eligible" ||
    !earning.eligibleAt ||
    fulfillment.status !== "delivered" ||
    !payment
  ) {
    throw inconsistentEarning();
  }

  const matchingItems = settlement.items.filter(
    (item) => String(item.earning) === String(earning._id)
  );

  const settlementItem = matchingItems[0];

  if (
    matchingItems.length !== 1 ||
    !settlementItem ||
    String(settlementItem.order) !== String(order._id) ||
    String(settlementItem.fulfillment) !==
      String(fulfillment._id) ||
    String(settlementItem.payment) !== String(payment._id) ||
    settlementItem.grossAmountPaise !==
      earning.grossAmountPaise ||
    settlementItem.commissionAmountPaise !==
      earning.commissionAmountPaise ||
    settlementItem.vendorAmountPaise !==
      earning.vendorAmountPaise ||
    settlementItem.eligibleAt?.getTime() !==
      earning.eligibleAt.getTime()
  ) {
    throw inconsistentEarning();
  }
}

    // Cancelled fulfillment: void pending earnings.

    if (fulfillment.status === "cancelled") {
      if (
        payment ||
        !fulfillment.cancelledAt ||
        earning.status === "eligible"
      ) {
        throw inconsistentEarning();
      }

      // Already voided: do not repeat the update.

      if (earning.status === "voided") {
        if (
          !earning.voidedAt ||
          !earning.voidReason
        ) {
          throw inconsistentEarning();
        }

        continue;
      }

      if (
        earning.status !== "pending_collection"
      ) {
        throw inconsistentEarning();
      }

      earning.status = "voided";

      earning.voidedAt = new Date();

      earning.voidReason =
        "Associated fulfillment was cancelled.";

      await earning.save({ session });

      continue;
    }

    // No payment: earnings must remain pending.

    if (!payment) {
      if (
        earning.status !== "pending_collection"
      ) {
        throw inconsistentEarning();
      }

      continue;
    }

    // Verify confirmed payment and delivery.

    if (
      fulfillment.status !== "delivered" ||
      !fulfillment.deliveredAt ||
      payment.ownershipType !== "vendor" ||
      String(payment.vendor) !==
        String(fulfillment.vendor) ||
      payment.currency !== "INR" ||
      payment.paymentMethod !== "cod" ||
      payment.expectedAmountPaise !==
        earning.grossAmountPaise ||
      payment.receivedAmountPaise !==
        earning.grossAmountPaise ||
      !payment.confirmedAt
    ) {
      throw inconsistentEarning();
    }

    // Already eligible: do not repeat the update.

    if (earning.status === "eligible") {
      if (!earning.eligibleAt) {
        throw inconsistentEarning();
      }

      continue;
    }

    if (
      earning.status !== "pending_collection"
    ) {
      throw inconsistentEarning();
    }

    // Confirm eligibility for future settlement.

    earning.status = "eligible";

    earning.eligibleAt = new Date();

    await earning.save({ session });
  }
};