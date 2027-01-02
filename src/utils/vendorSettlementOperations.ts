import mongoose, { Types } from "mongoose";
import type { ClientSession } from "mongoose";
import { z } from "zod";

import VendorSettlement, {
  MAX_SETTLEMENT_EARNINGS,
  getVendorSettlementPaymentSource,
  type IVendorSettlement,
  type IVendorSettlementItem,
  type VendorSettlementStatus,
} from "../models/VendorSettlement";
import VendorEarning from "../models/VendorEarning";
import type { IVendorEarning } from "../models/VendorEarning";
import Vendor from "../models/Vendor";
import Order from "../models/Order";
import OrderFulfillment from "../models/OrderFulfillment";
import FulfillmentPayment from "../models/FulfillmentPayment";
import {
  validateFulfillmentAllocation,
  OrderCancellationError,
} from "./orderCancellation";

export class VendorSettlementError extends Error {
  constructor(
    public statusCode: number,
    public code: string,
    message: string
  ) {
    super(message);
    this.name = "VendorSettlementError";
  }
}

const fail = (code: string, message: string, status = 409): never => {
  throw new VendorSettlementError(status, code, message);
};

const inconsistent = (): never =>
  fail("SETTLEMENT_RECONCILIATION_REQUIRED", "Selected earnings require administrative reconciliation.");

const objectId = (value: string): Types.ObjectId => {
  if (typeof value !== "string" || !/^[a-fA-F0-9]{24}$/.test(value)) {
    fail("INVALID_SETTLEMENT_REQUEST", "Invalid settlement identifier.", 400);
  }
  return new Types.ObjectId(value);
};

const validPaise = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const toPaise = (value: number): number => {
  const scaled = value * 100;
  const rounded = Math.round(scaled);
  if (typeof value !== "number" || !validPaise(rounded) ||
      !Number.isFinite(value) || value < 0 || Math.abs(scaled - rounded) >= 1e-8) {
    return inconsistent();
  }
  return rounded;
};

const checkedNote = (value?: string): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length > 1000) {
    return fail("INVALID_SETTLEMENT_REQUEST", "Notes cannot exceed 1,000 characters.", 400);
  }
  return value.trim() || undefined;
};

const validTime = (value: unknown): value is Date =>
  value instanceof Date && Number.isFinite(value.getTime());

const sameId = (a: unknown, b: unknown): boolean =>
  a != null && b != null && String(a) === String(b);

const assertRevision = (value: number): void => {
  if (!Number.isSafeInteger(value) || value < 0 || value >= Number.MAX_SAFE_INTEGER) {
    fail("INVALID_SETTLEMENT_REQUEST", "Invalid settlement revision.", 400);
  }
};

// Fail closed unless mandatory duplicate-prevention indexes are ready.
// No operation creates or initiates a bank transfer.
export const verifyVendorSettlementIndexes = async (): Promise<void> => {
  const indexes = await VendorSettlement.collection.indexes();
  const expected = [
    { field: "items.earning", partial: { active: true } },
    { field: "items.fulfillment", partial: { active: true } },
    { field: "items.payment", partial: { active: true } },
    { field: "transferReference", partial: { status: "paid" } },
  ];

  for (const { field, partial } of expected) {
    const exists = indexes.some((index) => {
      const filter = index.partialFilterExpression;
      return (
        index.unique === true &&
        index.key[field] === 1 &&
        Object.keys(index.key).length === 1 &&
        !index.sparse &&
        Boolean(filter) &&
        Object.keys(filter ?? {}).length === 1 &&
        Object.entries(partial).every(([key, value]) => filter?.[key] === value)
      );
    });

    if (!exists) {
      fail("SETTLEMENT_INDEX_NOT_READY", "Settlement safety indexes are not ready.", 503);
    }
  }

  // The ledger relies on the existing unique fulfillment indexes too.
  for (const model of [VendorEarning, FulfillmentPayment]) {
    const existing = await model.collection.indexes();
    if (!existing.some((index) =>
      index.unique === true && index.key.fulfillment === 1 &&
      Object.keys(index.key).length === 1 && !index.sparse && !index.partialFilterExpression
    )) {
      fail("SETTLEMENT_INDEX_NOT_READY", "Payment or earnings safety indexes are not ready.", 503);
    }
  }
};

const transaction = async <T>(work: (session: ClientSession) => Promise<T>): Promise<T> => {
  if (process.env.VENDOR_SETTLEMENTS_ENABLED !== "true") {
    fail("VENDOR_SETTLEMENTS_DISABLED", "Vendor settlement operations are disabled.", 503);
  }

  await verifyVendorSettlementIndexes();

  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(
      async () => work(session),
      {
        readConcern: { level: "snapshot" },
        writeConcern: { w: "majority" },
      }
    );
  } catch (error: unknown) {
    if (
      typeof error === "object" && error !== null &&
      "code" in error && error.code === 11000
    ) {
      return fail("SETTLEMENT_DUPLICATE", "An earning or transfer reference has already been allocated.");
    }
    throw error;
  } finally {
    await session.endSession();
  }
};

const validateDocument = async (document: { validate: () => Promise<void> }) => {
  try {
    await document.validate();
  } catch (error) {
    if (error instanceof mongoose.Error.ValidationError) return inconsistent();
    throw error;
  }
};

// Verify each immutable earning against its actual COD receipt and delivery.
// Other sellers' unconfirmed fulfillments do not block a confirmed seller.
const validateEarning = async (
  earning: IVendorEarning,
  vendorId: Types.ObjectId,
  session: ClientSession
): Promise<IVendorSettlementItem> => {
  await validateDocument(earning);

  if (
    !sameId(earning.vendor, vendorId) ||
    earning.status !== "eligible" ||
    earning.currency !== "INR" ||
    earning.calculationVersion !== 1 ||
    !validPaise(earning.vendorAmountPaise) ||
    earning.vendorAmountPaise <= 0 ||
    !validPaise(earning.grossAmountPaise) ||
    !validPaise(earning.commissionAmountPaise) ||
    earning.grossAmountPaise - earning.commissionAmountPaise !== earning.vendorAmountPaise ||
    !validTime(earning.eligibleAt) ||
    earning.eligibleAt.getTime() > Date.now()
  ) return inconsistent();

  const eligibleAt = earning.eligibleAt;

  const order = await Order.findById(earning.order).session(session);
  if (
    !order ||
    order.fulfillmentVersion !== 1 ||
    order.paymentMethod !== "cod" ||
    !["cod_pending", "paid"].includes(order.paymentStatus) ||
    ["cancelled", "returned", "refunded"].includes(order.orderStatus) ||
    order.shippingCost !== 0 ||
    order.discount !== 0 ||
    toPaise(order.totalAmount) !== toPaise(order.subtotal)
  ) return inconsistent();

  const fulfillments = await OrderFulfillment.find({ order: order._id }).session(session);
  try {
    validateFulfillmentAllocation(order, fulfillments);
  } catch (error) {
    if (error instanceof OrderCancellationError) return inconsistent();
    throw error;
  }

  const fulfillment = fulfillments.find((entry) => sameId(entry._id, earning.fulfillment));
  if (
    !fulfillment ||
    fulfillment.status !== "delivered" ||
    fulfillment.ownershipType !== "vendor" ||
    !sameId(fulfillment.vendor, vendorId) ||
    fulfillment.sellerKey !== `vendor:${String(vendorId)}` ||
    !validTime(fulfillment.deliveredAt) ||
    toPaise(fulfillment.subtotal) !== earning.grossAmountPaise
  ) return inconsistent();

  // Verify the earning against the original immutable order item allocation.
  const sourceItems = order.items.filter((item) => fulfillment.productIds.includes(item.productId));
  if (sourceItems.length !== earning.items.length) return inconsistent();

  for (const item of earning.items) {
    const source = sourceItems.find((entry) => entry.productId === item.productId);
    if (
      !source ||
      source.name !== item.name ||
      source.quantity !== item.quantity ||
      source.commissionRate !== item.commissionRate ||
      toPaise(source.totalPrice) !== item.grossAmountPaise
    ) return inconsistent();
  }

  const receipts = await FulfillmentPayment.find({ fulfillment: earning.fulfillment })
    .limit(2).session(session);

  const receipt = receipts[0];
  if (
    receipts.length !== 1 || !receipt ||
    !sameId(receipt.order, earning.order) ||
    !sameId(receipt.vendor, vendorId) ||
    receipt.ownershipType !== "vendor" ||
    receipt.paymentMethod !== "cod" ||
    receipt.confirmationMethod !== "manual_courier_reconciliation" ||
    receipt.currency !== "INR" ||
    receipt.expectedAmountPaise !== earning.grossAmountPaise ||
    receipt.receivedAmountPaise !== earning.grossAmountPaise ||
    !validTime(receipt.confirmedAt) ||
    eligibleAt.getTime() < receipt.confirmedAt.getTime()
  ) return inconsistent();

  await validateDocument(receipt);

  return {
    earning: earning._id,
    order: earning.order,
    fulfillment: earning.fulfillment,
    paymentSource: "cod",
    payment: receipt._id,
    grossAmountPaise: earning.grossAmountPaise,
    commissionAmountPaise: earning.commissionAmountPaise,
    vendorAmountPaise: earning.vendorAmountPaise,
    eligibleAt,
  };
};

const sumAmounts = (items: IVendorSettlementItem[]) => {
  const totals = items.reduce(
    (sum, item) => ({
      grossAmountPaise: sum.grossAmountPaise + item.grossAmountPaise,
      commissionAmountPaise: sum.commissionAmountPaise + item.commissionAmountPaise,
      vendorAmountPaise: sum.vendorAmountPaise + item.vendorAmountPaise,
    }),
    { grossAmountPaise: 0, commissionAmountPaise: 0, vendorAmountPaise: 0 }
  );

  if (
    !Object.values(totals).every(validPaise) ||
    totals.vendorAmountPaise <= 0 ||
    totals.grossAmountPaise - totals.commissionAmountPaise !== totals.vendorAmountPaise
  ) return inconsistent();

  return totals;
};

const findForTransition = async (
  id: string,
  revision: number,
  status: VendorSettlementStatus,
  session: ClientSession
): Promise<IVendorSettlement> => {
  assertRevision(revision);
  const settlement = await VendorSettlement.findById(objectId(id)).session(session);

  if (!settlement) return fail("SETTLEMENT_NOT_FOUND", "Settlement not found.", 404);
  if (settlement.revision !== revision || settlement.status !== status || !settlement.active) {
    return fail("SETTLEMENT_STATE_CONFLICT", "Settlement state changed. Refresh and try again.");
  }

  await validateDocument(settlement);

  // Interim guard: the current settlement operation validates only COD
  // receipts. Never start, confirm or cancel an online-source batch
  // through this legacy handler, even if a feature flag was enabled.
  if (settlement.items.some(
    (item) => getVendorSettlementPaymentSource(item) !== "cod"
  )) {
    return fail(
      "ONLINE_SETTLEMENT_OPERATIONS_NOT_READY",
      "Online vendor settlement operations are not yet enabled.",
      503
    );
  }

  return settlement;
};

// Re-check the live earnings and immutable snapshots, then take write locks
// on the existing earnings records in the same transaction.
const verifyReservedEarnings = async (
  settlement: IVendorSettlement,
  session: ClientSession
) => {
  for (const item of settlement.items) {
    const earning = await VendorEarning.findOne({
      _id: item.earning,
      vendor: settlement.vendor,
      settlement: settlement._id,
      status: "eligible",
    }).session(session);

    if (!earning) return inconsistent();

    const current = await validateEarning(earning, settlement.vendor, session);

    if (
      !sameId(current.order, item.order) ||
      !sameId(current.fulfillment, item.fulfillment) ||
      getVendorSettlementPaymentSource(current) !==
        getVendorSettlementPaymentSource(item) ||
      !sameId(current.payment, item.payment) ||
      current.grossAmountPaise !== item.grossAmountPaise ||
      current.commissionAmountPaise !== item.commissionAmountPaise ||
      current.vendorAmountPaise !== item.vendorAmountPaise ||
      current.eligibleAt.getTime() !== item.eligibleAt.getTime()
    ) return inconsistent();

    const locked = await VendorEarning.updateOne(
      { _id: item.earning, vendor: settlement.vendor, settlement: settlement._id, status: "eligible" },
      { $inc: { __v: 1 } },
      { session, runValidators: true }
    );

    if (locked.matchedCount !== 1) return inconsistent();
  }
};

export interface PrepareVendorSettlementInput {
  vendorId: string;
  earningIds: string[];
  adminId: string;
  note?: string;
}

export const prepareVendorSettlement = async (input: PrepareVendorSettlementInput) => {
  const vendorId = objectId(input.vendorId);
  const adminId = objectId(input.adminId);
  const note = checkedNote(input.note);

  if (!Array.isArray(input.earningIds) || input.earningIds.length < 1 ||
      input.earningIds.length > MAX_SETTLEMENT_EARNINGS) {
    return fail("INVALID_SETTLEMENT_REQUEST", "Select between 1 and 100 earnings records.", 400);
  }

  const earningIds = input.earningIds.map(objectId);
  if (new Set(earningIds.map(String)).size !== earningIds.length) {
    return fail("INVALID_SETTLEMENT_REQUEST", "Duplicate earnings selected.", 400);
  }

  return transaction(async (session) => {
    // Existing earnings can still be owed to a suspended vendor. No payout
    // destination or bank details are fetched or modified by this utility.
    const vendor = await Vendor.exists({ _id: vendorId }).session(session);
    if (!vendor) return fail("VENDOR_NOT_FOUND", "Vendor not found.", 404);

    const settlementId = new Types.ObjectId();
    const items: IVendorSettlementItem[] = [];

    for (const id of earningIds) {
      const earning = await VendorEarning.findOne({
        _id: id,
        vendor: vendorId,
        status: "eligible",
        settlement: null, // also matches pre-existing records with no settlement field
      }).session(session);

      if (!earning) {
        return fail("EARNING_NOT_AVAILABLE", "An earning is already allocated or not eligible.");
      }

      items.push(await validateEarning(earning, vendorId, session));

      const claimed = await VendorEarning.updateOne(
        { _id: id, vendor: vendorId, status: "eligible", settlement: null },
        { $set: { settlement: settlementId }, $inc: { __v: 1 } },
        { session, runValidators: true }
      );

      if (claimed.matchedCount !== 1) {
        return fail("EARNING_NOT_AVAILABLE", "An earning is no longer available.");
      }
    }

    const [settlement] = await VendorSettlement.create(
      [{
        _id: settlementId,
        settlementNumber: `SET-${settlementId.toHexString().toUpperCase()}`,
        vendor: vendorId,
        currency: "INR",
        calculationVersion: 1,
        items,
        ...sumAmounts(items),
        status: "prepared",
        active: true,
        revision: 0,
        preparedBy: adminId,
        preparedAt: new Date(),
        ...(note ? { preparationNote: note } : {}),
      }],
      { session }
    );

    if (!settlement) return inconsistent();
    return settlement.toObject();
  });
};

export interface VendorSettlementTransitionInput {
  settlementId: string;
  revision: number;
  adminId: string;
}

// This only records an administrative intent. It never initiates a transfer.
// Once started, a batch cannot be cancelled by the normal cancellation flow.
export const startVendorSettlementTransfer = async (input: VendorSettlementTransitionInput) => {
  const adminId = objectId(input.adminId);

  return transaction(async (session) => {
    const settlement = await findForTransition(input.settlementId, input.revision, "prepared", session);
    await verifyReservedEarnings(settlement, session);

    settlement.status = "transfer_in_progress";
    settlement.transferStartedBy = adminId;
    settlement.transferStartedAt = new Date();
    settlement.revision += 1;
    await settlement.save({ session });
    return settlement.toObject();
  });
};

export interface ConfirmVendorSettlementInput extends VendorSettlementTransitionInput {
  paidAmountPaise: number;
  transferReference: string;
  paidAt: string;
  note?: string;
}

// Record a completed external transfer only after independent verification.
export const confirmVendorSettlementPaid = async (input: ConfirmVendorSettlementInput) => {
  const adminId = objectId(input.adminId);
  const note = checkedNote(input.note);
  const reference = typeof input.transferReference === "string"
    ? input.transferReference.trim().toUpperCase()
    : "";

  if (!/^[A-Z0-9][A-Z0-9._/-]{2,149}$/.test(reference)) {
    return fail("INVALID_SETTLEMENT_REQUEST", "Enter a valid bank transfer reference.", 400);
  }

  if (!validPaise(input.paidAmountPaise) || input.paidAmountPaise <= 0) {
    return fail("INVALID_SETTLEMENT_REQUEST", "Enter a positive integer amount in paise.", 400);
  }

  // API callers must supply an ISO timestamp with a timezone.
  if (!z.iso.datetime({ offset: true }).safeParse(input.paidAt).success) {
    return fail("INVALID_SETTLEMENT_REQUEST", "Enter an ISO payment timestamp with timezone.", 400);
  }

  const paidAt = new Date(input.paidAt);
  if (!validTime(paidAt) || paidAt.getTime() > Date.now()) {
    return fail("INVALID_SETTLEMENT_REQUEST", "Payment date cannot be in the future.", 400);
  }

  return transaction(async (session) => {
    const settlement = await findForTransition(
      input.settlementId, input.revision, "transfer_in_progress", session
    );

    if (input.paidAmountPaise !== settlement.vendorAmountPaise) {
      return fail("SETTLEMENT_AMOUNT_MISMATCH", "Actual transfer must match the settlement amount.");
    }

    if (!validTime(settlement.transferStartedAt) ||
        paidAt.getTime() < settlement.transferStartedAt.getTime()) {
      return fail("SETTLEMENT_DATE_MISMATCH", "Transfer date cannot precede the recorded transfer start.");
    }

    await verifyReservedEarnings(settlement, session);

    settlement.status = "paid";
    settlement.transferReference = reference;
    settlement.paidAmountPaise = input.paidAmountPaise;
    settlement.paidAt = paidAt;
    settlement.recordedPaidBy = adminId;
    settlement.recordedPaidAt = new Date();
    if (note) settlement.paymentNote = note;
    settlement.revision += 1;

    // Earning reservations stay permanently attached to the paid settlement.
    await settlement.save({ session });
    return settlement.toObject();
  });
};

export interface CancelVendorSettlementInput extends VendorSettlementTransitionInput {
  reason: string;
  noTransferInitiated: boolean;
}

export const cancelVendorSettlement = async (input: CancelVendorSettlementInput) => {
  const adminId = objectId(input.adminId);
  const reason = checkedNote(input.reason);

  if (input.noTransferInitiated !== true || !reason || reason.length < 10) {
    return fail(
      "INVALID_SETTLEMENT_REQUEST",
      "Confirm no transfer was initiated and provide a cancellation reason of at least 10 characters.",
      400
    );
  }

  return transaction(async (session) => {
    const settlement = await findForTransition(input.settlementId, input.revision, "prepared", session);

    // Release only reservations still belonging to this prepared batch.
    for (const item of settlement.items) {
      const released = await VendorEarning.updateOne(
        { _id: item.earning, vendor: settlement.vendor, settlement: settlement._id, status: "eligible" },
        { $unset: { settlement: 1 }, $inc: { __v: 1 } },
        { session, runValidators: true }
      );
      if (released.matchedCount !== 1) return inconsistent();
    }

    settlement.status = "cancelled";
    settlement.active = false;
    settlement.cancelledBy = adminId;
    settlement.cancelledAt = new Date();
    settlement.cancellationReason = reason;
    settlement.revision += 1;
    await settlement.save({ session });
    return settlement.toObject();
  });
};
