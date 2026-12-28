import mongoose from "mongoose";
import type { Response } from "express";
import type { ClientSession, PipelineStage } from "mongoose";

import type { AuthRequest } from "../middleware/auth.middleware";
import VendorEarning from "../models/VendorEarning";
import VendorSettlement, { MAX_SETTLEMENT_EARNINGS } from "../models/VendorSettlement";
import Vendor from "../models/Vendor";

const statuses = ["prepared", "transfer_in_progress", "paid", "cancelled"] as const;
type SettlementStatus = (typeof statuses)[number];
type Totals = { count: number; amountPaise: number };

class ReconciliationError extends Error {}
const inconsistent = (): never => {
  throw new ReconciliationError("Settlement records require administrative reconciliation.");
};

const safe = (value: number): number => {
  if (!Number.isSafeInteger(value) || value < 0) return inconsistent();
  return value;
};

// These expressions guard against nonnumeric, fractional and oversized amounts.
const paise = (field: string, minimum = 0) => ({
  $cond: [
    { $in: [{ $type: field }, ["int", "long", "double"]] },
    { $and: [
      { $gte: [field, minimum] },
      { $lte: [field, Number.MAX_SAFE_INTEGER] },
      { $eq: [field, { $trunc: field }] },
    ] },
    false,
  ],
});

const date = (field: string, now: Date) => ({
  $and: [{ $eq: [{ $type: field }, "date"] }, { $lte: [field, now] }],
});
const id = (field: string) => ({ $eq: [{ $type: field }, "objectId"] });
const sum = (a: number, b: number) => safe(a + b);
const empty = (): Totals => ({ count: 0, amountPaise: 0 });

const readSettlementAnalytics = async (session: ClientSession) => {
  const now = new Date();

  // Start with the earnings ledger. Check both the settlement pointer AND
  // the active item claim; paid batches retain claims and cancelled ones release them.
  const earningPipeline: PipelineStage[] = [
    { $match: { $or: [{ status: "eligible" }, { settlement: { $ne: null } }] } },
    {
      $lookup: {
        from: VendorSettlement.collection.name,
        localField: "_id",
        foreignField: "items.earning",
        let: { earningId: "$_id" },
        pipeline: [
          { $match: { active: true } },
          { $project: {
            vendor: 1, currency: 1, calculationVersion: 1, status: 1,
            items: { $filter: {
              input: { $cond: [{ $isArray: "$items" }, "$items", []] },
              as: "item",
              cond: { $eq: ["$$item.earning", "$$earningId"] },
            } },
          } },
          { $limit: 2 },
        ],
        as: "claims",
      },
    },
    {
      $lookup: {
        from: Vendor.collection.name,
        localField: "vendor",
        foreignField: "_id",
        pipeline: [{ $project: { _id: 1 } }, { $limit: 1 }],
        as: "matchedVendor",
      },
    },
    { $set: {
      claimCount: { $size: "$claims" },
      claim: { $arrayElemAt: ["$claims", 0] },
      pointer: { $ifNull: ["$settlement", null] },
    } },
    { $set: {
      claimItemCount: { $size: { $ifNull: ["$claim.items", []] } },
      claimItem: { $arrayElemAt: ["$claim.items", 0] },
    } },
    { $set: {
      bucket: { $switch: {
        branches: [
          // A malformed earning never becomes an available amount.
          { case: { $not: [{ $and: [
            { $eq: ["$status", "eligible"] },
            { $eq: ["$currency", "INR"] },
            { $eq: ["$calculationVersion", 1] },
            id("$vendor"), id("$order"), id("$fulfillment"),
            { $eq: [{ $size: "$matchedVendor" }, 1] },
            date("$eligibleAt", now),
            paise("$vendorAmountPaise"), paise("$grossAmountPaise"), paise("$commissionAmountPaise"),
          ] }] }, then: "invalid" },
          { case: { $and: [
            { $eq: ["$claimCount", 0] },
            { $eq: ["$pointer", null] },
          ] }, then: { $cond: [{ $gt: ["$vendorAmountPaise", 0] }, "available", "zero"] } },
          { case: { $and: [
            { $eq: ["$claimCount", 1] },
            { $eq: ["$claimItemCount", 1] },
            { $eq: ["$pointer", "$claim._id"] },
            { $eq: ["$vendor", "$claim.vendor"] },
            { $eq: ["$claim.currency", "INR"] },
            { $eq: ["$claim.calculationVersion", 1] },
            { $in: ["$claim.status", ["prepared", "transfer_in_progress", "paid"]] },
            { $gt: ["$vendorAmountPaise", 0] },
            { $eq: ["$claimItem.order", "$order"] },
            { $eq: ["$claimItem.fulfillment", "$fulfillment"] },
            { $eq: ["$claimItem.vendorAmountPaise", "$vendorAmountPaise"] },
            { $eq: ["$claimItem.grossAmountPaise", "$grossAmountPaise"] },
            { $eq: ["$claimItem.commissionAmountPaise", "$commissionAmountPaise"] },
            { $eq: ["$claimItem.eligibleAt", "$eligibleAt"] },
            id("$claimItem.payment"),
          ] }, then: "$claim.status" },
        ],
        default: "invalid",
      } },
    } },
    { $set: {
      bucket: { $cond: [
        { $eq: ["$bucket", "invalid"] }, "invalid",
        { $cond: [
          { $eq: [{ $subtract: ["$grossAmountPaise", "$commissionAmountPaise"] }, "$vendorAmountPaise"] },
          "$bucket", "invalid",
        ] },
      ] },
    } },
    { $group: {
      _id: "$bucket",
      count: { $sum: 1 },
      amountPaise: { $sum: { $cond: [{ $eq: ["$bucket", "invalid"] }, 0, "$vendorAmountPaise"] } },
    } },
  ];

  const earningRows = await VendorEarning.aggregate<Totals & { _id: string }>(earningPipeline)
    .session(session).option({ maxTimeMS: 20000 });

  // Independently reconcile the batch headers and their item counts. This
  // detects orphaned active items even if their ledger records are missing.
  const batchPipeline: PipelineStage[] = [
    { $set: { safeItems: { $cond: [{ $isArray: "$items" }, "$items", []] } } },
    { $set: {
      itemCount: { $size: "$safeItems" },
      itemTotal: { $sum: "$safeItems.vendorAmountPaise" },
      itemGross: { $sum: "$safeItems.grossAmountPaise" },
      itemCommission: { $sum: "$safeItems.commissionAmountPaise" },
      distinctEarnings: { $size: { $setUnion: ["$safeItems.earning", []] } },
    } },
    { $set: {
      valid: { $and: [
        { $in: ["$status", statuses] },
        { $eq: ["$active", { $ne: ["$status", "cancelled"] }] },
        { $eq: ["$currency", "INR"] },
        { $eq: ["$calculationVersion", 1] },
        id("$vendor"),
        paise("$vendorAmountPaise", 1),
        paise("$grossAmountPaise", 1),
        paise("$commissionAmountPaise"),
        { $gt: ["$itemCount", 0] },
        { $lte: ["$itemCount", MAX_SETTLEMENT_EARNINGS] },
        { $eq: ["$distinctEarnings", "$itemCount"] },
        { $eq: ["$itemTotal", "$vendorAmountPaise"] },
        { $eq: ["$itemGross", "$grossAmountPaise"] },
        { $eq: ["$itemCommission", "$commissionAmountPaise"] },
        { $allElementsTrue: [{ $map: {
          input: "$safeItems", as: "item",
          in: { $and: [
            id("$$item.earning"), id("$$item.order"), id("$$item.fulfillment"), id("$$item.payment"),
            paise("$$item.vendorAmountPaise", 1), paise("$$item.grossAmountPaise", 1), paise("$$item.commissionAmountPaise"),
          ] },
        } }] },
        date("$preparedAt", now),
        { $cond: [
          { $eq: ["$status", "paid"] },
          { $and: [
            paise("$paidAmountPaise", 1),
            { $eq: ["$paidAmountPaise", "$vendorAmountPaise"] },
            date("$paidAt", now),
            date("$recordedPaidAt", now),
            { $eq: [{ $type: "$transferReference" }, "string"] },
            { $ne: ["$transferReference", ""] },
          ] },
          { $eq: [{ $ifNull: ["$paidAmountPaise", null] }, null] },
        ] },
      ] },
    } },
    { $group: {
      _id: { $cond: ["$valid", "$status", "invalid"] },
      count: { $sum: 1 },
      amountPaise: { $sum: { $cond: ["$valid", "$vendorAmountPaise", 0] } },
      itemCount: { $sum: "$itemCount" },
    } },
  ];

  const batches = await VendorSettlement.aggregate<Totals & { _id: string; itemCount: number }>(batchPipeline)
    .session(session).option({ maxTimeMS: 20000 });

  const ledger: Record<"available" | "zero" | "prepared" | "transfer_in_progress" | "paid", Totals> = {
    available: empty(), zero: empty(), prepared: empty(), transfer_in_progress: empty(), paid: empty(),
  };
  for (const row of earningRows) {
    if (!Object.prototype.hasOwnProperty.call(ledger, row._id)) return inconsistent();
    ledger[row._id as keyof typeof ledger] = { count: safe(row.count), amountPaise: safe(row.amountPaise) };
  }

  const byStatus: Record<SettlementStatus, Totals> = {
    prepared: empty(), transfer_in_progress: empty(), paid: empty(), cancelled: empty(),
  };
  for (const row of batches) {
    if (!statuses.includes(row._id as SettlementStatus)) return inconsistent();
    const status = row._id as SettlementStatus;
    byStatus[status] = { count: safe(row.count), amountPaise: safe(row.amountPaise) };
    if (status !== "cancelled" &&
        (safe(row.itemCount) !== ledger[status].count || row.amountPaise !== ledger[status].amountPaise)) {
      return inconsistent();
    }
  }
  // Also reject any ledger claims lacking a corresponding batch group.
  for (const status of ["prepared", "transfer_in_progress", "paid"] as const) {
    if (byStatus[status].amountPaise !== ledger[status].amountPaise) return inconsistent();
  }

  const availablePaise = ledger.available.amountPaise;
  const preparedPaise = ledger.prepared.amountPaise;
  const transferInProgressPaise = ledger.transfer_in_progress.amountPaise;
  const paidPaise = ledger.paid.amountPaise;
  const outstandingPaise = sum(availablePaise, sum(preparedPaise, transferInProgressPaise));
  const totalEligiblePaise = sum(outstandingPaise, paidPaise);

  return {
    generatedAt: now.toISOString(),
    currency: "INR" as const,
    settlementsEnabled: process.env.VENDOR_SETTLEMENTS_ENABLED === "true",
    availablePaise,
    availableEarningCount: ledger.available.count,
    preparedPaise,
    transferInProgressPaise,
    paidPaise,
    outstandingPaise,
    totalEligiblePaise,
    totalSettlementCount: statuses.reduce((total, status) => sum(total, byStatus[status].count), 0),
    byStatus,
  };
};

// GET /api/admin/dashboard/settlement-analytics
// Read-only snapshot. This never reserves earnings or sends a payout.
export const getAdminSettlementAnalytics = async (req: AuthRequest, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  if (!req.userId) return res.status(401).json({ success: false, message: "Authentication required." });
  if (req.role !== "admin") return res.status(403).json({ success: false, message: "Administrator access required." });
  if (Object.keys(req.query).length > 0) {
    return res.status(400).json({ success: false, message: "Unexpected request parameters." });
  }

  try {
    const session = await mongoose.startSession();
    try {
      const analytics = await session.withTransaction(
        () => readSettlementAnalytics(session),
        { readConcern: { level: "snapshot" }, readPreference: "primary" }
      );
      return res.status(200).json({ success: true, analytics });
    } finally {
      await session.endSession();
    }
  } catch (error) {
    if (error instanceof ReconciliationError) {
      return res.status(409).json({
        success: false,
        code: "SETTLEMENT_RECONCILIATION_REQUIRED",
        message: error.message,
      });
    }
    console.error("Settlement analytics error:", error instanceof Error ? error.name : "Unknown error");
    return res.status(500).json({ success: false, message: "Unable to retrieve settlement analytics." });
  }
};
