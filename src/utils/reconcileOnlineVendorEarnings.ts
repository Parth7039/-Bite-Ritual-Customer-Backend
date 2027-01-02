import mongoose, { Types } from "mongoose";
import type { ClientSession } from "mongoose";

import User from "../models/User";
import Order from "../models/Order";
import OrderFulfillment from "../models/OrderFulfillment";
import OnlineCheckout from "../models/OnlineCheckout";
import OnlineCollection from "../models/OnlineCollection";
import OnlineCollectionBatch from "../models/OnlineCollectionBatch";
import OnlineFulfillmentCollection from "../models/OnlineFulfillmentCollection";
import VendorEarning from "../models/VendorEarning";

import { verifyOnlineFulfillmentCollectionStorage } from "./verifyOnlineFulfillmentCollectionStorage";
import { inspectOnlineVendorEligibility } from "./inspectOnlineVendorEligibility";
import type { OnlineVendorFundingCandidate } from "./inspectOnlineVendorEligibility";
import { fetchVerifiedRazorpayCollection } from "./razorpaySettlementVerification";
import type { VerifiedRazorpayCollectionEvidence } from "./razorpaySettlementVerification";

export class OnlineEarningsReconciliationError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "OnlineEarningsReconciliationError";
  }
}

const conflict = (
  code = "ONLINE_EARNINGS_RECONCILIATION_REQUIRED",
  message = "Online vendor earnings require administrative reconciliation."
): never => {
  throw new OnlineEarningsReconciliationError(409, code, message);
};

const invalid = (): never => {
  throw new OnlineEarningsReconciliationError(
    400, "INVALID_ONLINE_EARNINGS_REVIEW", "Invalid online earnings review details."
  );
};

const requireEnabled = () => {
  // Do not enable before refund preparation/submission and settlement
  // transitions have coordinated guards and production integration tests.
  if (
    process.env.ONLINE_VENDOR_EARNINGS_ELIGIBILITY_ENABLED !== "true" ||
    process.env.ONLINE_COLLECTION_CONFIRMATION_ENABLED !== "true" ||
    process.env.RAZORPAY_SETTLEMENT_VERIFICATION_ENABLED !== "true" ||
    process.env.RAZORPAY_LIVE_SETTLEMENT_VERIFICATION_ENABLED !== "true" ||
    !/^rzp_live_[A-Za-z0-9]+$/.test(process.env.RAZORPAY_KEY_ID ?? "") ||
    !process.env.RAZORPAY_KEY_SECRET ||
    process.env.RAZORPAY_REFUND_SUBMISSION_ENABLED === "true" ||
    process.env.ONLINE_VENDOR_SETTLEMENTS_ENABLED === "true"
  ) throw new OnlineEarningsReconciliationError(
    503, "ONLINE_EARNINGS_ELIGIBILITY_DISABLED",
    "Online earning eligibility is disabled or incompatible with the current rollout settings."
  );
};

const objectId = (value: unknown): Types.ObjectId => {
  if (typeof value !== "string" || !/^[a-fA-F0-9]{24}$/.test(value)) return invalid();
  return new Types.ObjectId(value);
};

const validTime = (date: unknown): date is Date =>
  date instanceof Date && Number.isFinite(date.getTime()) && date.getTime() <= Date.now();

const sameTime = (a: unknown, b: unknown): boolean =>
  validTime(a) && validTime(b) && a.getTime() === b.getTime();

const sameId = (a: unknown, b: unknown): boolean =>
  a != null && b != null && String(a) === String(b);

const safePaise = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const reportDateValue = (value: unknown): string => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return invalid();
  const date = new Date(value + "T00:00:00.000Z");
  const todayIST = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value ||
      value < "2000-01-01" || value > todayIST) return invalid();
  return value;
};

// Must be supplied by a protected administrator controller, never req.body.
const requireAdmin = async (id: Types.ObjectId, session?: ClientSession) => {
  const query = User.findOne({ _id: id, role: "admin", isActive: true }).select("_id");
  if (session) query.session(session);
  if (!await query) throw new OnlineEarningsReconciliationError(
    403, "ADMIN_ACCESS_REQUIRED", "Administrator access is required."
  );
};

const assertFresh = (evidence: VerifiedRazorpayCollectionEvidence) => {
  if (
    evidence.mode !== "live" || evidence.currency !== "INR" ||
    evidence.settlement.mode !== "live" || evidence.settlement.currency !== "INR" ||
    !validTime(evidence.gatewayVerifiedAt) ||
    !validTime(evidence.settlement.gatewayVerifiedAt) ||
    Date.now() - evidence.gatewayVerifiedAt.getTime() > 120_000 ||
    Date.now() - evidence.settlement.gatewayVerifiedAt.getTime() > 120_000
  ) return conflict("ONLINE_EARNINGS_EVIDENCE_STALE", "Fresh live gateway evidence is required.");
};

export interface ReconcileOnlineVendorEarningsInput {
  orderId: string;
  reportDate: string;
  // Admin must actually inspect the gateway's refund and dispute records.
  // This is an attestation, NOT an automated guarantee of no future claims.
  manualRefundDisputeReviewConfirmed: true;
}

export interface ReconcileOnlineVendorEarningsResult {
  orderId: string;
  onlineCollectionId: string;
  eligibleCount: number;
  eligibleVendorAmountPaise: number;
  eligibleAt: Date;
  funding: Array<{ earningId: string; fundingId: string; fulfillmentId: string }>;
}

// Internal only. No route is registered at this stage. This first version
// releases all positive vendor earnings together after the entire modern
// prepaid order is delivered. A pending-only fulfillment validator currently
// prevents safe independent sibling release.
export const reconcileOnlineVendorEarnings = async (
  authenticatedAdminId: string,
  input: ReconcileOnlineVendorEarningsInput
): Promise<ReconcileOnlineVendorEarningsResult> => {
  requireEnabled();
  const adminId = objectId(authenticatedAdminId);
  if (!input || input.manualRefundDisputeReviewConfirmed !== true) return invalid();
  const orderId = objectId(input.orderId);
  const reportDate = reportDateValue(input.reportDate);

  await requireAdmin(adminId);
  try {
    await verifyOnlineFulfillmentCollectionStorage();
  } catch {
    throw new OnlineEarningsReconciliationError(
      503, "ONLINE_EARNINGS_STORAGE_NOT_READY", "Online earning funding storage is not ready."
    );
  }

  // Read only before gateway verification. Do not make network calls inside
  // MongoDB transactions. Everything used for writes is re-read below.
  const initialOrder = await Order.findById(orderId);
  if (!initialOrder) throw new OnlineEarningsReconciliationError(
    404, "ONLINE_ORDER_NOT_FOUND", "Order not found."
  );
  if (initialOrder.fulfillmentVersion !== 1 || initialOrder.paymentMethod !== "razorpay" ||
      initialOrder.paymentStatus !== "paid" || initialOrder.orderStatus !== "delivered") {
    return conflict("ONLINE_ORDER_NOT_FULLY_DELIVERED", "The complete prepaid order must be delivered.");
  }

  if (await OnlineFulfillmentCollection.exists({ order: orderId })) {
    return conflict("ONLINE_EARNINGS_ALREADY_REVIEWED", "Funding evidence already exists. Review the ledger before retrying.");
  }

  const existing = await OnlineCollection.find({ order: orderId }).limit(2);
  const initialCollection = existing[0];
  if (existing.length !== 1 || !initialCollection) {
    return conflict("ONLINE_COLLECTION_NOT_CONFIRMED", "A confirmed online collection is required.");
  }
  const initialCheckout = await OnlineCheckout.findById(initialCollection.checkout);
  const initialBatch = await OnlineCollectionBatch.findById(initialCollection.batch);
  if (!initialCheckout || !initialBatch) return conflict();

  const evidence = await fetchVerifiedRazorpayCollection(
    initialCheckout, initialBatch.gatewaySettlementId, reportDate
  );
  assertFresh(evidence);

  const session = await mongoose.startSession();
  try {
    const result = await session.withTransaction(
      async (): Promise<ReconcileOnlineVendorEarningsResult> => {
        requireEnabled();
        await requireAdmin(adminId, session);
        assertFresh(evidence);

        // Includes the original purchase snapshot, local refund ledger,
        // no COD receipts, complete seller allocation, pending earnings,
        // live bank collection and full vendor-liability coverage checks.
        if (await OnlineFulfillmentCollection.exists({ order: orderId }).session(session)) {
          return conflict("ONLINE_EARNINGS_ALREADY_REVIEWED", "Funding evidence already exists. Review the ledger before retrying.");
        }
        const inspection = await inspectOnlineVendorEligibility(orderId, session);
        if (inspection.status !== "ready_for_review" ||
            inspection.undeliveredFulfillmentIds.length !== 0) {
          return conflict("ONLINE_EARNINGS_NOT_READY", "Confirmed collection and full delivery are required.");
        }

        if (inspection.candidates.length === 0) {
          return conflict("NO_PAYABLE_VENDOR_EARNINGS", "No positive vendor earnings are available for review.");
        }

        const order = await Order.findById(orderId).session(session);
        const batch = await OnlineCollectionBatch.findById(inspection.batchId).session(session);
        const collection = await OnlineCollection.findById(inspection.collectionId).session(session);
        const checkout = await OnlineCheckout.findById(inspection.checkoutId).session(session);

        if (!order || !batch || !collection || !checkout ||
            order.fulfillmentVersion !== 1 || order.paymentMethod !== "razorpay" ||
            order.paymentStatus !== "paid" || order.orderStatus !== "delivered" ||
            !sameId(collection._id, initialCollection._id) ||
            !sameId(collection.batch, batch._id) ||
            !sameId(collection.order, order._id) ||
            !sameId(collection.checkout, checkout._id) ||
            !sameId(evidence.orderId, order._id) ||
            !sameId(evidence.checkoutId, checkout._id) ||
            evidence.gatewayOrderId !== checkout.gatewayOrderId ||
            evidence.gatewayPaymentId !== checkout.capturedPaymentId ||
            evidence.gatewayOrderId !== collection.gatewayOrderId ||
            evidence.gatewayPaymentId !== collection.gatewayPaymentId ||
            evidence.grossAmountPaise !== collection.grossAmountPaise ||
            evidence.netCreditPaise !== collection.netCreditPaise ||
            evidence.deductionsPaise !== collection.deductionsPaise ||
            evidence.settlement.gatewaySettlementId !== batch.gatewaySettlementId ||
            evidence.settlement.utr !== batch.utr ||
            evidence.settlement.gatewayAmountPaise !== batch.bankCreditAmountPaise ||
            !sameTime(evidence.settlement.gatewayCreatedAt, batch.gatewayCreatedAt) ||
            !sameTime(evidence.providerSettledAt, collection.providerSettledAt) ||
            !validTime(collection.confirmedAt) ||
            evidence.gatewayVerifiedAt.getTime() < collection.confirmedAt.getTime()) return conflict();

        // The whole order must be delivered, including platform fulfillments.
        const fulfillments = await OrderFulfillment.find({ order: order._id }).session(session);
        if (!fulfillments.length || fulfillments.some(
          (entry) => entry.status !== "delivered" || !validTime(entry.deliveredAt)
        )) return conflict("ONLINE_ORDER_NOT_FULLY_DELIVERED", "The complete prepaid order must be delivered.");

        // Touch shared records within the transaction to conflict with
        // concurrent writers of these records. The refund workflow still
        // needs an explicit matching lock/review before live activation.
        const orderLock = await Order.updateOne(
          { _id: order._id, fulfillmentVersion: 1, paymentMethod: "razorpay", paymentStatus: "paid", orderStatus: "delivered" },
          { $inc: { __v: 1 } }, { session, runValidators: true }
        );
        if (orderLock.matchedCount !== 1) return conflict();

        const checkoutLock = await OnlineCheckout.updateOne(
          { _id: checkout._id, order: order._id, status: "completed",
            inventoryStatus: "consumed", capturedPaymentId: evidence.gatewayPaymentId,
            gatewayOrderId: evidence.gatewayOrderId },
          { $inc: { __v: 1 } }, { session, runValidators: true }
        );
        if (checkoutLock.matchedCount !== 1) return conflict();

        // No partial release: every positive vendor liability must be covered
        // by exactly one candidate from the immutable order snapshot.
        const uniqueEarnings = new Set<string>();
        const uniqueFulfillments = new Set<string>();
        let total = 0;
        for (const candidate of inspection.candidates) {
          if (uniqueEarnings.has(candidate.earningId) ||
              uniqueFulfillments.has(candidate.fulfillmentId) ||
              !safePaise(candidate.vendorAmountPaise) || candidate.vendorAmountPaise <= 0) {
            return conflict();
          }
          uniqueEarnings.add(candidate.earningId);
          uniqueFulfillments.add(candidate.fulfillmentId);
          total += candidate.vendorAmountPaise;
          if (!Number.isSafeInteger(total)) return conflict();
        }

        if (total !== inspection.totalVendorLiabilityPaise ||
            total > evidence.netCreditPaise) return conflict("ONLINE_VENDOR_LIABILITY_MISMATCH");

        const eligibleAt = new Date();
        const funding: ReconcileOnlineVendorEarningsResult["funding"] = [];

        for (const candidate of inspection.candidates) {
          assertFresh(evidence);
          const entry = await createFundingAndMarkEligible(
            candidate, order._id, collection._id, collection.confirmedAt,
            evidence.gatewayVerifiedAt, eligibleAt, adminId, reportDate, session
          );
          funding.push(entry);
        }

        return {
          orderId: String(order._id),
          onlineCollectionId: String(collection._id),
          eligibleCount: funding.length,
          eligibleVendorAmountPaise: total,
          eligibleAt,
          funding,
        };
      },
      { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } }
    );

    if (!result) throw new Error("ONLINE_EARNINGS_ELIGIBILITY_TRANSACTION_FAILED");
    return result;
  } catch (error: unknown) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === 11000) {
      return conflict("ONLINE_EARNINGS_DUPLICATE_CLAIM", "An earning funding reference already exists. Review the ledger before retrying.");
    }
    throw error;
  } finally {
    await session.endSession();
  }
};

// Every evidence creation and earning transition uses the same session.
// A failed validation, duplicate claim or conflict rolls back the entire order.
const createFundingAndMarkEligible = async (
  candidate: OnlineVendorFundingCandidate,
  orderId: Types.ObjectId,
  onlineCollectionId: Types.ObjectId,
  collectionConfirmedAt: Date,
  gatewayVerifiedAt: Date,
  eligibleAt: Date,
  adminId: Types.ObjectId,
  reportDate: string,
  session: ClientSession
): Promise<ReconcileOnlineVendorEarningsResult["funding"][number]> => {
  const earning = await VendorEarning.findOne({
    _id: candidate.earningId, order: orderId,
    fulfillment: candidate.fulfillmentId, vendor: candidate.vendorId,
    status: "pending_collection", settlement: null,
  }).session(session);

  if (!earning || earning.eligibleAt || earning.voidedAt ||
      earning.currency !== "INR" || earning.calculationVersion !== 1 ||
      earning.grossAmountPaise !== candidate.grossAmountPaise ||
      earning.commissionAmountPaise !== candidate.commissionAmountPaise ||
      earning.vendorAmountPaise !== candidate.vendorAmountPaise) return conflict();

  const funding = new OnlineFulfillmentCollection({
    onlineCollection: onlineCollectionId,
    order: orderId,
    fulfillment: earning.fulfillment,
    vendor: earning.vendor,
    earning: earning._id,
    mode: "live",
    currency: "INR",
    calculationVersion: 1,
    grossAmountPaise: earning.grossAmountPaise,
    commissionAmountPaise: earning.commissionAmountPaise,
    vendorAmountPaise: earning.vendorAmountPaise,
    deliveredAt: candidate.deliveredAt,
    collectionConfirmedAt,
    gatewayVerifiedAt,
    eligibleAt,
    confirmedBy: adminId,
    manualRefundDisputeReviewConfirmed: true,
    reportDate,
  });

  await funding.save({ session });
  earning.status = "eligible";
  earning.eligibleAt = eligibleAt;
  await earning.save({ session });

  return {
    earningId: String(earning._id),
    fundingId: String(funding._id),
    fulfillmentId: String(earning.fulfillment),
  };
};
