import mongoose, { Types } from "mongoose";
import type { ClientSession } from "mongoose";

import User from "../models/User";
import Order from "../models/Order";
import OnlineCheckout from "../models/OnlineCheckout";
import OnlineCollectionBatch from "../models/OnlineCollectionBatch";
import OnlineCollection from "../models/OnlineCollection";
import VendorEarning from "../models/VendorEarning";

import { verifyOnlineCollectionStorage } from "./verifyOnlineCollectionStorage";
import { validateOnlineFulfillmentPayment } from "./validateOnlineFulfillmentPayment";
import {
  fetchVerifiedRazorpaySettlement,
  fetchVerifiedRazorpayCollection,
} from "./razorpaySettlementVerification";
import type {
  VerifiedRazorpaySettlementEvidence,
  VerifiedRazorpayCollectionEvidence,
} from "./razorpaySettlementVerification";

export class OnlineCollectionOperationError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "OnlineCollectionOperationError";
  }
}

const conflict = (code = "ONLINE_COLLECTION_RECONCILIATION_REQUIRED"): never => {
  throw new OnlineCollectionOperationError(
    409, code, "Collection records require administrative reconciliation."
  );
};

const invalidInput = (): never => {
  throw new OnlineCollectionOperationError(
    400, "INVALID_ONLINE_COLLECTION_INPUT", "Invalid collection confirmation details."
  );
};

const requireEnabled = () => {
  if (
    process.env.ONLINE_COLLECTION_CONFIRMATION_ENABLED !== "true" ||
    process.env.RAZORPAY_SETTLEMENT_VERIFICATION_ENABLED !== "true" ||
    process.env.RAZORPAY_LIVE_SETTLEMENT_VERIFICATION_ENABLED !== "true" ||
    !process.env.RAZORPAY_KEY_ID?.startsWith("rzp_live_") ||
    process.env.RAZORPAY_REFUND_SUBMISSION_ENABLED === "true"
  ) throw new OnlineCollectionOperationError(
    503, "ONLINE_COLLECTION_CONFIRMATION_DISABLED",
    "Live collection confirmation is disabled or incompatible with current payment settings."
  );
};

const requireObjectId = (value: unknown): Types.ObjectId => {
  if (typeof value !== "string" || !/^[a-fA-F0-9]{24}$/.test(value)) return invalidInput();
  return new Types.ObjectId(value);
};

const positivePaise = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const validPaise = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const validDate = (value: unknown): value is Date =>
  value instanceof Date && Number.isFinite(value.getTime()) && value.getTime() <= Date.now();

const sameId = (a: unknown, b: unknown) =>
  a != null && b != null && String(a) === String(b);

const sameDate = (a: unknown, b: unknown) =>
  validDate(a) && validDate(b) && a.getTime() === b.getTime();

const ensureFresh = (date: Date) => {
  if (!validDate(date) || Date.now() - date.getTime() > 120_000) {
    return conflict("GATEWAY_EVIDENCE_EXPIRED");
  }
};

// The controller must supply the authenticated req.userId, never a body field.
const requireAdmin = async (adminId: Types.ObjectId, session?: ClientSession) => {
  const query = User.findOne({ _id: adminId, role: "admin", isActive: true }).select("_id");
  if (session) query.session(session);
  if (!await query) throw new OnlineCollectionOperationError(
    403, "ADMIN_ACCESS_REQUIRED", "Administrator access is required."
  );
};

const verifyStorage = async () => {
  try {
    await verifyOnlineCollectionStorage();
  } catch {
    throw new OnlineCollectionOperationError(
      503, "ONLINE_COLLECTION_STORAGE_NOT_READY", "Collection storage is not ready."
    );
  }
};

// Gateway reads are performed before opening a transaction. Any database
// state used for writes must be revalidated within that transaction.
const transact = async <T>(work: (session: ClientSession) => Promise<T>): Promise<T> => {
  const session = await mongoose.startSession();
  try {
    const result = await session.withTransaction(
      async () => {
        requireEnabled();
        return work(session);
      },
      { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } }
    );
    if (result === undefined) throw new Error("ONLINE_COLLECTION_TRANSACTION_FAILED");
    return result;
  } catch (error) {
    // Unique indexes also protect concurrent requests. Retry by reading
    // existing records rather than attempting to bypass a unique index.
    if (typeof error === "object" && error !== null &&
        "code" in error && error.code === 11000) {
      return conflict("ONLINE_COLLECTION_DUPLICATE_OR_CONCURRENT_REQUEST");
    }
    throw error;
  } finally {
    await session.endSession();
  }
};

export interface ConfirmOnlineCollectionBatchInput {
  gatewaySettlementId: string;
  bankUtr: string;
  bankCreditAmountPaise: number;
  bankCreditedAt: Date;
  bankStatementConfirmed: true;
}

export interface ConfirmOnlineCollectionBatchResult {
  batchId: string;
  gatewaySettlementId: string;
  bankCreditAmountPaise: number;
  allocatedAmountPaise: number;
  alreadyConfirmed: boolean;
}

const ensureLiveSettlement = (evidence: VerifiedRazorpaySettlementEvidence) => {
  if (evidence.mode !== "live" || evidence.currency !== "INR" ||
      !positivePaise(evidence.gatewayAmountPaise)) {
    return conflict("LIVE_SETTLEMENT_EVIDENCE_REQUIRED");
  }
  ensureFresh(evidence.gatewayVerifiedAt);
};

// Confirm a bank credit only after an administrator actually checks the
// merchant bank statement. Razorpay's processed status alone is insufficient.
export const confirmOnlineCollectionBatch = async (
  authenticatedAdminId: string,
  input: ConfirmOnlineCollectionBatchInput
): Promise<ConfirmOnlineCollectionBatchResult> => {
  requireEnabled();
  const adminId = requireObjectId(authenticatedAdminId);
  if (!input || typeof input.gatewaySettlementId !== "string" ||
      !/^setl_[A-Za-z0-9]{1,100}$/.test(input.gatewaySettlementId) ||
      typeof input.bankUtr !== "string" ||
      !positivePaise(input.bankCreditAmountPaise) ||
      !validDate(input.bankCreditedAt) ||
      input.bankStatementConfirmed !== true) return invalidInput();

  // Snapshot caller input before awaiting asynchronous operations.
  const gatewaySettlementId = input.gatewaySettlementId;
  const bankUtr = input.bankUtr.trim().toUpperCase();
  const bankCreditAmountPaise = input.bankCreditAmountPaise;
  const bankCreditedAt = new Date(input.bankCreditedAt.getTime());
  if (!/^[A-Z0-9][A-Z0-9._/-]{2,149}$/.test(bankUtr)) return invalidInput();

  await requireAdmin(adminId);
  await verifyStorage();
  const evidence = await fetchVerifiedRazorpaySettlement(gatewaySettlementId);
  ensureLiveSettlement(evidence);

  if (evidence.gatewaySettlementId !== gatewaySettlementId ||
      evidence.utr !== bankUtr ||
      evidence.gatewayAmountPaise !== bankCreditAmountPaise ||
      !validDate(evidence.gatewayCreatedAt) ||
      bankCreditedAt.getTime() < evidence.gatewayCreatedAt.getTime()) {
    return conflict("BANK_CREDIT_SETTLEMENT_MISMATCH");
  }

  return transact(async (session) => {
    await requireAdmin(adminId, session);
    ensureLiveSettlement(evidence);

    const existing = await OnlineCollectionBatch.find({
      $or: [{ gatewaySettlementId }, { utr: bankUtr }],
    }).limit(2).session(session);

    if (existing.length > 0) {
      const batch = existing[0];
      if (existing.length !== 1 || !batch ||
          batch.mode !== "live" || batch.currency !== "INR" ||
          batch.gatewaySettlementId !== gatewaySettlementId ||
          batch.utr !== bankUtr ||
          batch.gatewayAmountPaise !== bankCreditAmountPaise ||
          batch.bankCreditAmountPaise !== bankCreditAmountPaise ||
          !sameDate(batch.gatewayCreatedAt, evidence.gatewayCreatedAt) ||
          !sameDate(batch.bankCreditedAt, bankCreditedAt) ||
          batch.bankConfirmationMethod !== "manual_bank_statement_reconciliation" ||
          !validPaise(batch.allocatedAmountPaise) ||
          batch.allocatedAmountPaise > batch.bankCreditAmountPaise) {
        return conflict("BANK_CREDIT_ALREADY_RECORDED_DIFFERENTLY");
      }
      await batch.validate();
      return { batchId: String(batch._id), gatewaySettlementId,
        bankCreditAmountPaise, allocatedAmountPaise: batch.allocatedAmountPaise,
        alreadyConfirmed: true };
    }

    const batch = new OnlineCollectionBatch({
      mode: "live",
      currency: "INR",
      gatewaySettlementId,
      utr: bankUtr,
      gatewayAmountPaise: evidence.gatewayAmountPaise,
      bankCreditAmountPaise,
      allocatedAmountPaise: 0,
      gatewayCreatedAt: evidence.gatewayCreatedAt,
      gatewayVerifiedAt: evidence.gatewayVerifiedAt,
      bankCreditedAt,
      confirmedAt: new Date(),
      confirmedBy: adminId,
      bankConfirmationMethod: "manual_bank_statement_reconciliation",
    });
    await batch.save({ session });

    return { batchId: String(batch._id), gatewaySettlementId,
      bankCreditAmountPaise, allocatedAmountPaise: 0, alreadyConfirmed: false };
  });
};

export interface AllocateOnlineCollectionInput {
  batchId: string;
  checkoutId: string;
  reportDate: string; // YYYY-MM-DD, as used by the provider reconciliation report
}

export interface AllocateOnlineCollectionResult {
  collectionId: string;
  batchId: string;
  orderId: string;
  grossAmountPaise: number;
  netCreditPaise: number;
  deductionsPaise: number;
  allocatedAmountPaise: number;
  remainingBatchAmountPaise: number;
  alreadyAllocated: boolean;
}

const assertCollectionEvidence = (evidence: VerifiedRazorpayCollectionEvidence) => {
  ensureLiveSettlement(evidence.settlement);
  ensureFresh(evidence.gatewayVerifiedAt);
  if (evidence.mode !== "live" || evidence.currency !== "INR" ||
      !positivePaise(evidence.grossAmountPaise) ||
      !positivePaise(evidence.netCreditPaise) ||
      !validPaise(evidence.deductionsPaise) ||
      evidence.grossAmountPaise - evidence.netCreditPaise !== evidence.deductionsPaise ||
      !validDate(evidence.providerSettledAt)) return conflict();
};

// Register one immutable whole-order collection against a confirmed bank
// credit. Never allocate the same net payment separately to each vendor.
// No payout and no change to VendorEarning.status occurs in this service.
export const allocateOnlineCollection = async (
  authenticatedAdminId: string,
  input: AllocateOnlineCollectionInput
): Promise<AllocateOnlineCollectionResult> => {
  requireEnabled();
  const adminId = requireObjectId(authenticatedAdminId);
  if (!input || typeof input.reportDate !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(input.reportDate)) return invalidInput();
  const batchId = requireObjectId(input.batchId);
  const checkoutId = requireObjectId(input.checkoutId);
  const reportDate = input.reportDate;

  await requireAdmin(adminId);
  await verifyStorage();

  const initialBatch = await OnlineCollectionBatch.findById(batchId);
  const initialCheckout = await OnlineCheckout.findById(checkoutId);
  if (!initialBatch || !initialCheckout) throw new OnlineCollectionOperationError(
    404, "BATCH_OR_CHECKOUT_NOT_FOUND", "Collection batch or checkout not found."
  );

  const evidence = await fetchVerifiedRazorpayCollection(
    initialCheckout, initialBatch.gatewaySettlementId, reportDate
  );
  assertCollectionEvidence(evidence);

  return transact(async (session) => {
    await requireAdmin(adminId, session);
    assertCollectionEvidence(evidence);

    const batch = await OnlineCollectionBatch.findById(batchId).session(session);
    const checkout = await OnlineCheckout.findById(checkoutId).session(session);
    if (!batch || !checkout || !checkout.order) return conflict();

    await batch.validate();
    if (batch.mode !== "live" || batch.currency !== "INR" ||
        batch.bankConfirmationMethod !== "manual_bank_statement_reconciliation" ||
        batch.gatewaySettlementId !== evidence.settlement.gatewaySettlementId ||
        batch.utr !== evidence.settlement.utr ||
        batch.gatewayAmountPaise !== evidence.settlement.gatewayAmountPaise ||
        batch.bankCreditAmountPaise !== evidence.settlement.gatewayAmountPaise ||
        !sameDate(batch.gatewayCreatedAt, evidence.settlement.gatewayCreatedAt) ||
        !sameId(checkout._id, evidence.checkoutId) ||
        !sameId(checkout.order, evidence.orderId) ||
        checkout.gatewayOrderId !== evidence.gatewayOrderId ||
        checkout.capturedPaymentId !== evidence.gatewayPaymentId ||
        checkout.amountPaise !== evidence.grossAmountPaise ||
        checkout.status !== "completed" || checkout.inventoryStatus !== "consumed") {
      return conflict();
    }

    const order = await Order.findById(checkout.order).session(session);
    if (!order) return conflict();

    // Existing validator checks immutable snapshots, seller allocations,
    // payment status, local refunds, COD receipts and pending vendor earnings.
    // This phase intentionally excludes orders already earning-eligible.
    await validateOnlineFulfillmentPayment(order, session);

    // Conservative coverage rule: the platform absorbs deductions only
    // insofar as the verified net credit can cover all original vendor dues.
    // Do not silently reduce vendor earnings to make allocations fit.
    const earnings = await VendorEarning.find({ order: order._id })
      .select("vendorAmountPaise").session(session);
    let vendorTotalPaise = 0;
    for (const earning of earnings) {
      if (!validPaise(earning.vendorAmountPaise)) return conflict();
      vendorTotalPaise += earning.vendorAmountPaise;
      if (!Number.isSafeInteger(vendorTotalPaise)) return conflict();
    }
    if (vendorTotalPaise > evidence.netCreditPaise) {
      return conflict("NET_COLLECTION_INSUFFICIENT_FOR_VENDOR_EARNINGS");
    }

    // Reconcile the batch counter against stored allocations before reuse.
    const totals = await OnlineCollection.aggregate<{ _id: Types.ObjectId; total: number }>([
      { $match: { batch: batch._id } },
      { $group: { _id: "$batch", total: { $sum: "$netCreditPaise" } } },
    ]).session(session);
    const allocated = totals[0]?.total ?? 0;
    if (!validPaise(allocated) || allocated !== batch.allocatedAmountPaise ||
        allocated > batch.bankCreditAmountPaise) return conflict();

    const existing = await OnlineCollection.find({
      $or: [
        { checkout: checkout._id },
        { order: order._id },
        { gatewayPaymentId: evidence.gatewayPaymentId },
        { gatewayOrderId: evidence.gatewayOrderId },
      ],
    }).limit(2).session(session);

    if (existing.length > 0) {
      const collection = existing[0];
      if (existing.length !== 1 || !collection ||
          !sameId(collection.batch, batch._id) ||
          !sameId(collection.checkout, checkout._id) ||
          !sameId(collection.order, order._id) ||
          collection.mode !== "live" || collection.currency !== "INR" ||
          collection.gatewayOrderId !== evidence.gatewayOrderId ||
          collection.gatewayPaymentId !== evidence.gatewayPaymentId ||
          collection.grossAmountPaise !== evidence.grossAmountPaise ||
          collection.netCreditPaise !== evidence.netCreditPaise ||
          collection.deductionsPaise !== evidence.deductionsPaise ||
          !sameDate(collection.providerSettledAt, evidence.providerSettledAt)) {
        return conflict("COLLECTION_ALREADY_ALLOCATED_DIFFERENTLY");
      }
      await collection.validate();
      return {
        collectionId: String(collection._id), batchId: String(batch._id),
        orderId: String(order._id), grossAmountPaise: collection.grossAmountPaise,
        netCreditPaise: collection.netCreditPaise, deductionsPaise: collection.deductionsPaise,
        allocatedAmountPaise: allocated,
        remainingBatchAmountPaise: batch.bankCreditAmountPaise - allocated,
        alreadyAllocated: true,
      };
    }

    const nextAllocated = allocated + evidence.netCreditPaise;
    if (!Number.isSafeInteger(nextAllocated) || nextAllocated > batch.bankCreditAmountPaise) {
      return conflict("SETTLEMENT_BATCH_ALLOCATION_EXCEEDED");
    }

    // The batch is a shared write target; concurrent transactions allocating
    // against the same credit cannot both spend the same remaining balance.
    // The model also enables optimistic concurrency on save().
    batch.allocatedAmountPaise = nextAllocated;
    await batch.save({ session });

    const collection = new OnlineCollection({
      batch: batch._id,
      checkout: checkout._id,
      order: order._id,
      mode: "live",
      currency: "INR",
      gatewayOrderId: evidence.gatewayOrderId,
      gatewayPaymentId: evidence.gatewayPaymentId,
      grossAmountPaise: evidence.grossAmountPaise,
      netCreditPaise: evidence.netCreditPaise,
      deductionsPaise: evidence.deductionsPaise,
      providerSettledAt: evidence.providerSettledAt,
      gatewayVerifiedAt: evidence.gatewayVerifiedAt,
      confirmedAt: new Date(),
      confirmedBy: adminId,
    });
    await collection.save({ session });

    return {
      collectionId: String(collection._id), batchId: String(batch._id),
      orderId: String(order._id), grossAmountPaise: evidence.grossAmountPaise,
      netCreditPaise: evidence.netCreditPaise, deductionsPaise: evidence.deductionsPaise,
      allocatedAmountPaise: nextAllocated,
      remainingBatchAmountPaise: batch.bankCreditAmountPaise - nextAllocated,
      alreadyAllocated: false,
    };
  });
};
