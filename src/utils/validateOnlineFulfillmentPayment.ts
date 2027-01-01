import type { ClientSession } from "mongoose";
import type { IOrder } from "../models/Order";
import OnlineCheckout from "../models/OnlineCheckout";
import OnlineRefund from "../models/OnlineRefund";
import OrderFulfillment from "../models/OrderFulfillment";
import VendorEarning from "../models/VendorEarning";
import VendorSettlement from "../models/VendorSettlement";
import FulfillmentPayment from "../models/FulfillmentPayment";
import { validateFulfillmentAllocation } from "./orderCancellation";
import { calculateVendorFulfillmentEarnings } from "./vendorEarnings";

export class OnlineFulfillmentPaymentError extends Error {
  constructor() {
    super("Online payment or earnings records require administrative reconciliation.");
    this.name = "OnlineFulfillmentPaymentError";
  }
}

const inconsistent = (): never => {
  throw new OnlineFulfillmentPaymentError();
};

const toPaise = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return inconsistent();
  }
  const scaled = value * 100;
  const rounded = Math.round(scaled);
  if (!Number.isSafeInteger(rounded) || Math.abs(scaled - rounded) >= 1e-8) {
    return inconsistent();
  }
  return rounded;
};

const sameOptionalId = (a: unknown, b: unknown): boolean =>
  String(a ?? "") === String(b ?? "");

const validDate = (value: unknown): value is Date =>
  value instanceof Date && Number.isFinite(value.getTime()) &&
  value.getTime() <= Date.now();

// Validate stored payment evidence before allowing prepaid fulfillment updates.
// This is NOT bank-settlement verification and never makes earnings eligible.
export const validateOnlineFulfillmentPayment = async (
  order: IOrder,
  session: ClientSession
): Promise<void> => {
  if (!session.inTransaction()) {
    throw new Error("Online fulfillment validation requires an active transaction.");
  }

  if (
    order.fulfillmentVersion !== 1 ||
    order.paymentMethod !== "razorpay" ||
    order.paymentStatus !== "paid" ||
    ["cancelled", "returned", "refunded"].includes(order.orderStatus) ||
    order.shippingCost !== 0 ||
    order.discount !== 0 ||
    order.cancelledSubtotal !== 0 ||
    toPaise(order.remainingAmount) !== toPaise(order.totalAmount)
  ) return inconsistent();

  const totalPaise = toPaise(order.totalAmount);
  if (totalPaise <= 0 || totalPaise !== toPaise(order.subtotal)) {
    return inconsistent();
  }

  const checkouts = await OnlineCheckout.find({
    order: order._id,
  }).limit(2).session(session);

  const checkout = checkouts[0];

  if (
    checkouts.length !== 1 || !checkout ||
    checkout.status !== "completed" ||
    checkout.inventoryStatus !== "consumed" ||
    !sameOptionalId(checkout.user, order.user) ||
    !sameOptionalId(checkout.order, order._id) ||
    checkout.currency !== "INR" ||
    checkout.amountPaise !== totalPaise ||
    checkout.subtotalPaise !== totalPaise ||
    checkout.receipt !== `BR-${String(checkout._id)}` ||
    order.orderNumber !== `BR-ON-${String(checkout._id)}` ||
    typeof checkout.gatewayOrderId !== "string" ||
    !/^order_[A-Za-z0-9]{1,100}$/.test(checkout.gatewayOrderId) ||
    typeof checkout.capturedPaymentId !== "string" ||
    !/^pay_[A-Za-z0-9]{1,100}$/.test(checkout.capturedPaymentId) ||
    !validDate(checkout.capturedAt)
  ) return inconsistent();

  try {
    await checkout.validate();
  } catch {
    return inconsistent();
  }

  // Verify all original merchandise snapshots, not current catalogue prices.
  const snapshotById = new Map(checkout.items.map((item) => [item.productId, item]));
  const orderProductIds = new Set<string>();

  if (
    snapshotById.size !== checkout.items.length ||
    order.items.length !== checkout.items.length ||
    order.items.length === 0
  ) return inconsistent();

  for (const item of order.items) {
    const snapshot = snapshotById.get(item.productId);

    if (
      orderProductIds.has(item.productId) || !snapshot ||
      snapshot.ownershipType !== item.ownershipType ||
      !sameOptionalId(snapshot.vendor, item.vendor) ||
      (snapshot.commissionRate ?? null) !== (item.commissionRate ?? null) ||
      snapshot.name !== item.name ||
      snapshot.slug !== item.slug ||
      snapshot.quantity !== item.quantity ||
      snapshot.unitPricePaise !== toPaise(item.unitPrice) ||
      snapshot.totalPricePaise !== toPaise(item.totalPrice)
    ) return inconsistent();

    orderProductIds.add(item.productId);
  }

  // Existing refund ledger entries are not compatible with fulfillment.
  // This is a local check; external refunds/disputes need separate monitoring.
  if (await OnlineRefund.exists({
    $or: [
      { checkout: checkout._id },
      { gatewayPaymentId: checkout.capturedPaymentId },
    ],
  }).session(session)) return inconsistent();

  // A prepaid order must never be represented as a COD receipt.
  if (await FulfillmentPayment.exists({ order: order._id }).session(session)) {
    return inconsistent();
  }

  const fulfillments = await OrderFulfillment.find({ order: order._id }).session(session);
  if (
    fulfillments.some((entry) => ["cancelled", "returned"].includes(entry.status))
  ) return inconsistent();

  try {
    validateFulfillmentAllocation(order, fulfillments);
  } catch {
    return inconsistent();
  }

  const vendorFulfillments = fulfillments.filter((entry) => entry.ownershipType === "vendor");
  const earnings = await VendorEarning.find({ order: order._id }).session(session);

  if (earnings.length !== vendorFulfillments.length) return inconsistent();

  const earningByFulfillment = new Map(earnings.map((entry) => [
    String(entry.fulfillment), entry,
  ]));

  if (earningByFulfillment.size !== earnings.length) return inconsistent();

  for (const fulfillment of vendorFulfillments) {
    const earning = earningByFulfillment.get(String(fulfillment._id));

    // In this phase only pending online earnings are supported.
    if (
      !earning || !fulfillment.vendor ||
      !sameOptionalId(earning.vendor, fulfillment.vendor) ||
      earning.currency !== "INR" ||
      earning.calculationVersion !== 1 ||
      earning.status !== "pending_collection" ||
      earning.settlement || earning.eligibleAt || earning.voidedAt
    ) return inconsistent();

    const calculated = (() => {
      try {
        return calculateVendorFulfillmentEarnings(order, fulfillment);
      } catch {
        return inconsistent();
      }
    })();

    if (
      earning.grossAmountPaise !== calculated.grossAmountPaise ||
      earning.commissionAmountPaise !== calculated.commissionAmountPaise ||
      earning.vendorAmountPaise !== calculated.vendorAmountPaise ||
      earning.items.length !== calculated.items.length
    ) return inconsistent();

    const seen = new Set<string>();
    for (const item of earning.items) {
      const expected = calculated.items.find((entry) => entry.productId === item.productId);
      if (
        seen.has(item.productId) || !expected ||
        expected.name !== item.name ||
        expected.quantity !== item.quantity ||
        expected.commissionRate !== item.commissionRate ||
        expected.grossAmountPaise !== item.grossAmountPaise ||
        expected.commissionAmountPaise !== item.commissionAmountPaise ||
        expected.vendorAmountPaise !== item.vendorAmountPaise
      ) return inconsistent();
      seen.add(item.productId);
    }
  }

  if (earnings.length > 0 && await VendorSettlement.exists({
    "items.earning": { $in: earnings.map((entry) => entry._id) },
    active: true,
  }).session(session)) return inconsistent();
};
