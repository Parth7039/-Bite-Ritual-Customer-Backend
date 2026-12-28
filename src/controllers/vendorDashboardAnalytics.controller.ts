import type { Response } from "express";
import { Types } from "mongoose";
import type { PipelineStage } from "mongoose";
import { z } from "zod";

import Product from "../models/Product";
import OrderFulfillment, { fulfillmentStatuses } from "../models/OrderFulfillment";
import VendorEarning from "../models/VendorEarning";
import type { VendorRequest } from "../middleware/vendor.middleware";

const querySchema = z.object({
  days: z.enum(["7", "30", "90"]).default("30"),
}).strict();

const TIME_ZONE = "Asia/Kolkata";
const IST_OFFSET_MS = 330 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const LOW_STOCK_THRESHOLD = 5;
const ALERT_LIMIT = 8;
const idPattern = /^[a-fA-F0-9]{24}$/;

class AnalyticsReconciliationError extends Error {}

const safe = (value: number): number => {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new AnalyticsReconciliationError("Dashboard records require reconciliation.");
  }
  return value;
};

const add = (a: number, b: number): number => safe(a + b);

// Guard numeric expressions before using $trunc. Invalid values are
// excluded from stock calculations and explicitly counted.
const nonnegativeInteger = (field: string) => ({
  $cond: [
    { $in: [{ $type: field }, ["int", "long", "double"]] },
    {
      $and: [
        { $gte: [field, 0] },
        { $lte: [field, Number.MAX_SAFE_INTEGER] },
        { $eq: [field, { $trunc: field }] },
      ],
    },
    false,
  ],
});

const indicator = (condition: Record<string, unknown>) => ({
  $sum: { $cond: [condition, 1, 0] },
});

type FulfillmentStatus = (typeof fulfillmentStatuses)[number];

interface InventoryAlert {
  id: string;
  name: string;
  stock: number;
  approvalStatus: string;
  isActive: boolean;
}

interface InventorySummary {
  totalProducts: number;
  archivedProducts: number;
  publishedProducts: number;
  draftProducts: number;
  pendingReviewProducts: number;
  approvedProducts: number;
  rejectedProducts: number;
  restrictedProducts: number;
  inStockProducts: number;
  lowStockProducts: number;
  outOfStockProducts: number;
  invalidStockProducts: number;
}

const emptyInventory = (): InventorySummary => ({
  totalProducts: 0,
  archivedProducts: 0,
  publishedProducts: 0,
  draftProducts: 0,
  pendingReviewProducts: 0,
  approvedProducts: 0,
  rejectedProducts: 0,
  restrictedProducts: 0,
  inStockProducts: 0,
  lowStockProducts: 0,
  outOfStockProducts: 0,
  invalidStockProducts: 0,
});

interface DailyPoint {
  date: string;
  fulfillmentsCreated: number;
  collectionEligibleGrossPaise: number;
  collectionEligibleCommissionPaise: number;
  collectionEligibleVendorPaise: number;
}

interface FulfillmentDailyRow {
  _id: string;
  count: number;
}

interface EarningsDailyRow {
  _id: string;
  grossAmountPaise: number;
  commissionAmountPaise: number;
  vendorAmountPaise: number;
  invalidCount: number;
}

// Align calendar days with Indian Standard Time. The selected period includes
// today, ending at the retrieval timestamp, not at the end of a future day.
const getPeriod = (days: number, now: Date) => {
  const shifted = new Date(now.getTime() + IST_OFFSET_MS);
  const midnightUtc = Date.UTC(
    shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()
  ) - IST_OFFSET_MS;
  const startAt = new Date(midnightUtc - (days - 1) * DAY_MS);
  const points: DailyPoint[] = Array.from({ length: days }, (_, index) => ({
    date: new Date(startAt.getTime() + IST_OFFSET_MS + index * DAY_MS)
      .toISOString().slice(0, 10),
    fulfillmentsCreated: 0,
    collectionEligibleGrossPaise: 0,
    collectionEligibleCommissionPaise: 0,
    collectionEligibleVendorPaise: 0,
  }));
  return { startAt, points };
};

const dateKey = (field: string) => ({
  $dateToString: { format: "%Y-%m-%d", date: field, timezone: TIME_ZONE },
});

// GET /api/vendor/earnings/dashboard-analytics?days=30
// Read-only. All primary collections are scoped to server-resolved ownership.
// Existing vendor earnings/settlement endpoints remain the source for balances.
export const getVendorDashboardAnalytics = async (req: VendorRequest, res: Response) => {
  res.setHeader("Cache-Control", "no-store");

  try {
    if (!req.userId) return res.status(401).json({
      success: false, code: "AUTHENTICATION_REQUIRED", message: "Authentication required.",
    });
    if (req.role !== "vendor") return res.status(403).json({
      success: false, code: "VENDOR_ACCESS_REQUIRED", message: "Vendor access required.",
    });

    const rawVendorId = String(req.vendorContext?.vendorId ?? "");
    if (!idPattern.test(rawVendorId)) return res.status(403).json({
      success: false, code: "VENDOR_CONTEXT_MISSING", message: "Unable to verify vendor ownership.",
    });

    const validation = querySchema.safeParse(req.query);
    if (!validation.success) return res.status(400).json({
      success: false, code: "INVALID_DASHBOARD_FILTERS",
      message: "Choose a period of 7, 30 or 90 days.",
    });

    const vendorId = new Types.ObjectId(rawVendorId);
    const days = Number(validation.data.days);
    const now = new Date();
    const { startAt, points } = getPeriod(days, now);
    const owned = { ownershipType: "vendor", vendor: vendorId };

    const inventoryPipeline: PipelineStage[] = [
      { $match: owned },
      { $set: { validStock: nonnegativeInteger("$stock") } },
      { $facet: {
        archived: [
          { $match: { isArchived: true } },
          { $count: "count" },
        ],
        summary: [
          { $match: { isArchived: false } },
          { $group: {
            _id: null,
            totalProducts: { $sum: 1 },
            // Listing publication state, not a guarantee of checkout eligibility.
            publishedProducts: indicator({ $and: [
              { $eq: ["$approvalStatus", "approved"] },
              { $eq: ["$isActive", true] },
              { $eq: ["$isAdminRestricted", false] },
            ] }),
            draftProducts: indicator({ $eq: ["$approvalStatus", "draft"] }),
            pendingReviewProducts: indicator({ $eq: ["$approvalStatus", "pending_review"] }),
            approvedProducts: indicator({ $eq: ["$approvalStatus", "approved"] }),
            rejectedProducts: indicator({ $eq: ["$approvalStatus", "rejected"] }),
            restrictedProducts: indicator({ $eq: ["$isAdminRestricted", true] }),
            inStockProducts: indicator({ $and: ["$validStock", { $gt: ["$stock", 0] }] }),
            lowStockProducts: indicator({ $and: [
              "$validStock", { $gte: ["$stock", 1] }, { $lte: ["$stock", LOW_STOCK_THRESHOLD] },
            ] }),
            outOfStockProducts: indicator({ $and: ["$validStock", { $eq: ["$stock", 0] }] }),
            invalidStockProducts: indicator({ $eq: ["$validStock", false] }),
          } },
          { $project: { _id: 0 } },
        ],
        alerts: [
          { $match: { isArchived: false, validStock: true, stock: { $lte: LOW_STOCK_THRESHOLD } } },
          { $sort: { stock: 1, _id: 1 } },
          { $limit: ALERT_LIMIT },
          { $project: {
            _id: 0, id: { $toString: "$_id" },
            name: 1, stock: 1, approvalStatus: 1, isActive: 1,
          } },
        ],
        unknownArchiveState: [
          { $match: { isArchived: { $nin: [true, false] } } },
          { $count: "count" },
        ],
      } },
    ];

    const fulfillmentPipeline: PipelineStage[] = [
      { $match: owned },
      { $facet: {
        statuses: [
          { $group: { _id: "$status", count: { $sum: 1 } } },
        ],
        trend: [
          { $match: { createdAt: { $type: "date", $gte: startAt, $lte: now } } },
          { $group: { _id: dateKey("$createdAt"), count: { $sum: 1 } } },
        ],
      } },
    ];

    // Use verified collection-eligible earnings snapshots, not current product
    // prices, gross parent orders, or paid settlement dates.
    const earningsPipeline: PipelineStage[] = [
      { $match: {
        vendor: vendorId,
        status: "eligible",
        eligibleAt: { $type: "date", $gte: startAt, $lte: now },
      } },
      { $set: {
        validAmounts: { $and: [
          { $eq: ["$currency", "INR"] },
          { $eq: ["$calculationVersion", 1] },
          nonnegativeInteger("$grossAmountPaise"),
          nonnegativeInteger("$commissionAmountPaise"),
          nonnegativeInteger("$vendorAmountPaise"),
        ] },
      } },
      { $set: {
        validAmounts: { $cond: [
          "$validAmounts",
          { $eq: [
            { $subtract: ["$grossAmountPaise", "$commissionAmountPaise"] },
            "$vendorAmountPaise",
          ] },
          false,
        ] },
      } },
      { $group: {
        _id: dateKey("$eligibleAt"),
        grossAmountPaise: { $sum: { $cond: ["$validAmounts", "$grossAmountPaise", 0] } },
        commissionAmountPaise: { $sum: { $cond: ["$validAmounts", "$commissionAmountPaise", 0] } },
        vendorAmountPaise: { $sum: { $cond: ["$validAmounts", "$vendorAmountPaise", 0] } },
        invalidCount: indicator({ $eq: ["$validAmounts", false] }),
      } },
    ];

    const [inventoryRows, fulfillmentRows, earningsRows] = await Promise.all([
      Product.aggregate<{
        archived: { count: number }[];
        summary: Omit<InventorySummary, "archivedProducts">[];
        alerts: InventoryAlert[];
        unknownArchiveState: { count: number }[];
      }>(inventoryPipeline).option({ maxTimeMS: 15000 }),
      OrderFulfillment.aggregate<{
        statuses: { _id: string | null; count: number }[];
        trend: FulfillmentDailyRow[];
      }>(fulfillmentPipeline).option({ maxTimeMS: 15000 }),
      VendorEarning.aggregate<EarningsDailyRow>(earningsPipeline).option({ maxTimeMS: 15000 }),
    ]);

    const inventoryResult = inventoryRows[0];
    const inventory: InventorySummary = {
      ...emptyInventory(),
      ...inventoryResult?.summary[0],
      archivedProducts: safe(inventoryResult?.archived[0]?.count ?? 0),
    };
    Object.values(inventory).forEach(safe);

    const statusCounts = Object.fromEntries(
      fulfillmentStatuses.map((status) => [status, 0])
    ) as Record<FulfillmentStatus, number>;

    let total = 0;
    let unknownStatusCount = 0;
    for (const row of fulfillmentRows[0]?.statuses ?? []) {
      const amount = safe(row.count);
      total = add(total, amount);
      if (row._id !== null && fulfillmentStatuses.includes(row._id as FulfillmentStatus)) {
        statusCounts[row._id as FulfillmentStatus] = amount;
      } else {
        unknownStatusCount = add(unknownStatusCount, amount);
      }
    }

    const byDate = new Map(points.map((point) => [point.date, point]));
    for (const row of fulfillmentRows[0]?.trend ?? []) {
      const point = byDate.get(row._id);
      if (point) point.fulfillmentsCreated = safe(row.count);
    }

    for (const row of earningsRows) {
      const gross = safe(row.grossAmountPaise);
      const commission = safe(row.commissionAmountPaise);
      const vendor = safe(row.vendorAmountPaise);
      if (safe(row.invalidCount) > 0 || gross - commission !== vendor) {
        throw new AnalyticsReconciliationError("Earnings trends require reconciliation.");
      }
      const point = byDate.get(row._id);
      if (point) {
        point.collectionEligibleGrossPaise = gross;
        point.collectionEligibleCommissionPaise = commission;
        point.collectionEligibleVendorPaise = vendor;
      }
    }

    // Verify sums across the full period before exposing numeric totals.
    const trendTotals = points.reduce((sum, point) => ({
      fulfillmentsCreated: add(sum.fulfillmentsCreated, point.fulfillmentsCreated),
      collectionEligibleGrossPaise: add(sum.collectionEligibleGrossPaise, point.collectionEligibleGrossPaise),
      collectionEligibleCommissionPaise: add(sum.collectionEligibleCommissionPaise, point.collectionEligibleCommissionPaise),
      collectionEligibleVendorPaise: add(sum.collectionEligibleVendorPaise, point.collectionEligibleVendorPaise),
    }), {
      fulfillmentsCreated: 0,
      collectionEligibleGrossPaise: 0,
      collectionEligibleCommissionPaise: 0,
      collectionEligibleVendorPaise: 0,
    });

    return res.status(200).json({
      success: true,
      message: "Vendor dashboard analytics retrieved.",
      analytics: {
        generatedAt: now.toISOString(),
        currency: "INR",
        inventory: {
          ...inventory,
          unknownArchiveStateCount: safe(inventoryResult?.unknownArchiveState[0]?.count ?? 0),
          lowStockThreshold: LOW_STOCK_THRESHOLD,
          alerts: inventoryResult?.alerts ?? [],
        },
        fulfillments: {
          total,
          statusCounts,
          unknownStatusCount,
          // Work requiring preparation, not every non-terminal shipment.
          awaitingPacking: add(statusCounts.placed, statusCounts.processing),
          readyToShip: statusCounts.packed,
        },
        trend: {
          days, timeZone: TIME_ZONE,
          startAt: startAt.toISOString(),
          endAt: now.toISOString(),
          totals: trendTotals,
          points,
        },
      },
    });
  } catch (error: unknown) {
    if (error instanceof AnalyticsReconciliationError) return res.status(409).json({
      success: false, code: "DASHBOARD_RECONCILIATION_REQUIRED", message: error.message,
    });
    console.error("Vendor dashboard analytics failed:", error instanceof Error ? error.name : "Unknown error");
    return res.status(500).json({
      success: false, code: "VENDOR_DASHBOARD_FETCH_FAILED", message: "Unable to retrieve vendor dashboard analytics.",
    });
  }
};
