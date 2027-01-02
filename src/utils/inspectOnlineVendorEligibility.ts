import type { ClientSession, Types } from "mongoose";

import Order from "../models/Order";
import OnlineCheckout from "../models/OnlineCheckout";
import OnlineCollection from "../models/OnlineCollection";
import OnlineCollectionBatch from "../models/OnlineCollectionBatch";
import OnlineFulfillmentCollection from "../models/OnlineFulfillmentCollection";
import OrderFulfillment from "../models/OrderFulfillment";
import VendorEarning from "../models/VendorEarning";

import { validateOnlineFulfillmentPayment } from "./validateOnlineFulfillmentPayment";

export class OnlineVendorEligibilityError extends Error {
  constructor() {
    super("Online vendor funding requires administrative reconciliation.");
    this.name = "OnlineVendorEligibilityError";
  }
}

const inconsistent = (): never => { throw new OnlineVendorEligibilityError(); };

const paise = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const validTime = (value: unknown): value is Date =>
  value instanceof Date && Number.isFinite(value.getTime()) &&
  value.getTime() <= Date.now();

const sameId = (a: unknown, b: unknown): boolean =>
  a != null && b != null && String(a) === String(b);

export interface OnlineVendorFundingCandidate {
  earningId: string;
  fulfillmentId: string;
  vendorId: string;
  grossAmountPaise: number;
  commissionAmountPaise: number;
  vendorAmountPaise: number;
  deliveredAt: Date;
}

export type OnlineVendorEligibilityInspection =
  | { status: "awaiting_collection"; orderId: string }
  | {
      status: "ready_for_review";
      orderId: string;
      collectionId: string;
      batchId: string;
      checkoutId: string;
      netCreditPaise: number;
      totalVendorLiabilityPaise: number;
      candidates: OnlineVendorFundingCandidate[];
      undeliveredFulfillmentIds: string[];
    };

// Internal, READ-ONLY preflight for the first eligibility review of an order.
// Reuses the pending-only validator. It does NOT authorize a payout, confirm
// fresh gateway evidence or change earnings. A future write workflow must
// recheck external refunds/disputes and synchronize with refund operations.
export const inspectOnlineVendorEligibility = async (
  orderId: Types.ObjectId | string,
  session: ClientSession
): Promise<OnlineVendorEligibilityInspection> => {
  if (!session.inTransaction()) {
    throw new Error("Online earning inspection requires an active transaction.");
  }

  const order = await Order.findById(orderId).session(session);
  if (!order) return inconsistent();

  // Validates modern prepaid, paid, non-returned orders; immutable purchase
  // snapshots; pending earnings; complete seller allocation; no known local
  // refund, COD receipt or active vendor settlement.
  await validateOnlineFulfillmentPayment(order, session);

  const checkouts = await OnlineCheckout.find({ order: order._id })
    .limit(2).session(session);
  const checkout = checkouts[0];
  if (checkouts.length !== 1 || !checkout) return inconsistent();

  const collections = await OnlineCollection.find({
    $or: [
      { order: order._id },
      { checkout: checkout._id },
      { gatewayPaymentId: checkout.capturedPaymentId },
      { gatewayOrderId: checkout.gatewayOrderId },
    ],
  }).limit(2).session(session);

  // The first review must not have existing per-fulfillment funding claims.
  // In a later step the validator must support already-eligible siblings.
  if (await OnlineFulfillmentCollection.exists({
    $or: [{ order: order._id }, { onlineCollection: { $in: collections.map((c) => c._id) } }],
  }).session(session)) return inconsistent();

  if (collections.length === 0) {
    return { status: "awaiting_collection", orderId: String(order._id) };
  }

  const collection = collections[0];
  if (collections.length !== 1 || !collection ||
      collection.mode !== "live" || collection.currency !== "INR" ||
      !sameId(collection.order, order._id) ||
      !sameId(collection.checkout, checkout._id) ||
      collection.gatewayOrderId !== checkout.gatewayOrderId ||
      collection.gatewayPaymentId !== checkout.capturedPaymentId ||
      collection.grossAmountPaise !== checkout.amountPaise ||
      !paise(collection.grossAmountPaise) || collection.grossAmountPaise <= 0 ||
      !paise(collection.netCreditPaise) || collection.netCreditPaise <= 0 ||
      !paise(collection.deductionsPaise) ||
      collection.grossAmountPaise - collection.netCreditPaise !== collection.deductionsPaise ||
      !validTime(collection.confirmedAt)) return inconsistent();

  const batch = await OnlineCollectionBatch.findById(collection.batch).session(session);
  if (!batch || batch.mode !== "live" || batch.currency !== "INR" ||
      batch.bankConfirmationMethod !== "manual_bank_statement_reconciliation" ||
      !batch.confirmedBy || !collection.confirmedBy ||
      !validTime(batch.confirmedAt) ||
      batch.confirmedAt.getTime() > collection.confirmedAt.getTime() ||
      !paise(batch.bankCreditAmountPaise) || batch.bankCreditAmountPaise <= 0 ||
      batch.gatewayAmountPaise !== batch.bankCreditAmountPaise ||
      !paise(batch.allocatedAmountPaise) ||
      batch.allocatedAmountPaise > batch.bankCreditAmountPaise ||
      collection.netCreditPaise > batch.allocatedAmountPaise) return inconsistent();

  try {
    await batch.validate();
    await collection.validate();
  } catch {
    return inconsistent();
  }

  // Check the bank-credit allocation ledger against its persisted counter.
  const aggregate = await OnlineCollection.aggregate<{ total: number; invalid: number }>([
    { $match: { batch: batch._id } },
    { $group: {
      _id: "$batch",
      total: { $sum: "$netCreditPaise" },
      invalid: { $sum: { $cond: [{
        $and: [
          { $isNumber: "$netCreditPaise" },
          { $gt: ["$netCreditPaise", 0] },
          { $eq: ["$mode", "live"] },
          { $eq: ["$currency", "INR"] },
        ],
      }, 0, 1] } },
    } },
  ]).session(session);

  const allocationTotal = aggregate[0];
  if (aggregate.length !== 1 || !allocationTotal || allocationTotal.invalid !== 0 ||
      !paise(allocationTotal.total) ||
      allocationTotal.total !== batch.allocatedAmountPaise) return inconsistent();

  const fulfillments = await OrderFulfillment.find({ order: order._id, ownershipType: "vendor" }).session(session);
  const earnings = await VendorEarning.find({ order: order._id }).session(session);
  const earningsByFulfillment = new Map(earnings.map((entry) => [String(entry.fulfillment), entry]));

  if (earnings.length !== fulfillments.length ||
      earningsByFulfillment.size !== earnings.length) return inconsistent();

  // Detect mislinked funding claims even if their stored order is incorrect.
  if (fulfillments.length > 0 && await OnlineFulfillmentCollection.exists({
    $or: [
      { fulfillment: { $in: fulfillments.map((f) => f._id) } },
      { earning: { $in: earnings.map((e) => e._id) } },
    ],
  }).session(session)) return inconsistent();

  let totalVendorLiabilityPaise = 0;
  const candidates: OnlineVendorFundingCandidate[] = [];
  const undeliveredFulfillmentIds: string[] = [];

  for (const fulfillment of fulfillments) {
    const earning = earningsByFulfillment.get(String(fulfillment._id));
    if (!earning || !sameId(earning.vendor, fulfillment.vendor) ||
        !sameId(earning.order, order._id) ||
        earning.status !== "pending_collection" || earning.settlement ||
        !paise(earning.grossAmountPaise) ||
        !paise(earning.commissionAmountPaise) ||
        !paise(earning.vendorAmountPaise) ||
        earning.grossAmountPaise - earning.commissionAmountPaise !== earning.vendorAmountPaise) {
      return inconsistent();
    }

    // Reserve coverage for ALL vendor liabilities, including undelivered
    // siblings. Never split the whole-order gross/net credit per vendor.
    totalVendorLiabilityPaise += earning.vendorAmountPaise;
    if (!Number.isSafeInteger(totalVendorLiabilityPaise)) return inconsistent();

    if (fulfillment.status !== "delivered") {
      undeliveredFulfillmentIds.push(String(fulfillment._id));
      continue;
    }
    if (!validTime(fulfillment.deliveredAt)) return inconsistent();
    if (earning.vendorAmountPaise === 0) continue; // Nothing to pay.

    candidates.push({
      earningId: String(earning._id),
      fulfillmentId: String(fulfillment._id),
      vendorId: String(earning.vendor),
      grossAmountPaise: earning.grossAmountPaise,
      commissionAmountPaise: earning.commissionAmountPaise,
      vendorAmountPaise: earning.vendorAmountPaise,
      deliveredAt: fulfillment.deliveredAt,
    });
  }

  if (totalVendorLiabilityPaise > collection.netCreditPaise) return inconsistent();

  return {
    status: "ready_for_review",
    orderId: String(order._id),
    collectionId: String(collection._id),
    batchId: String(batch._id),
    checkoutId: String(checkout._id),
    netCreditPaise: collection.netCreditPaise,
    totalVendorLiabilityPaise,
    candidates,
    undeliveredFulfillmentIds,
  };
};
