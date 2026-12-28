import type { Response } from "express";
import type { Model } from "mongoose";
import { z } from "zod";

import type { AuthRequest } from "../middleware/auth.middleware";
import User from "../models/User";
import type { IUser } from "../models/User";
import Order from "../models/Order";
import OrderFulfillment from "../models/OrderFulfillment";
import FulfillmentPayment from "../models/FulfillmentPayment";
import VendorEarning from "../models/VendorEarning";

const CustomerModel = User as Model<IUser>;
const querySchema = z.object({
  days: z.enum(["7", "30", "90"]).default("30"),
}).strict();

const TIME_ZONE = "Asia/Kolkata";
const DAY_MS = 24 * 60 * 60 * 1000;
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;

const orderStatuses = [
  "placed", "payment_confirmed", "processing", "packed", "shipped",
  "out_for_delivery", "delivered", "cancelled", "delivery_failed",
  "returned", "refunded",
] as const;
const paymentStatuses = ["pending", "paid", "failed", "cod_pending", "refunded"] as const;
const fulfillmentStatuses = [
  "placed", "processing", "packed", "shipped", "out_for_delivery",
  "delivered", "cancelled", "delivery_failed", "returned",
] as const;

type CountRow = { _id: string | null; count: number };
type OrderStatusRow = {
  _id: { orderStatus: string | null; paymentStatus: string | null };
  count: number;
};
type DailyOrderRow = { _id: string; count: number };
type CollectionRow = { _id: string | null; count: number; amountPaise: number };
type EarningRow = {
  _id: string;
  count: number;
  grossAmountPaise: number;
  commissionAmountPaise: number;
  vendorAmountPaise: number;
};

const ensureAmount = (value: number) => {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("Analytics amount requires reconciliation.");
  }
  return value;
};

const summarizeStatuses = (rows: CountRow[], supported: readonly string[]) => {
  const counts: Record<string, number> = Object.fromEntries(
    supported.map((status) => [status, 0])
  );
  let total = 0;
  let unknown = 0;
  for (const row of rows) {
    total += row.count;
    if (row._id !== null && supported.includes(row._id)) {
      counts[row._id] += row.count;
    } else {
      unknown += row.count;
    }
  }
  return { total, unknown, counts };
};

const getDateWindow = (days: number, now: Date) => {
  const shifted = new Date(now.getTime() + IST_OFFSET_MS);
  const today = Date.UTC(
    shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()
  );
  const start = new Date(today - (days - 1) * DAY_MS - IST_OFFSET_MS);
  const labels = Array.from({ length: days }, (_, index) =>
    new Date(today - (days - 1 - index) * DAY_MS).toISOString().slice(0, 10)
  );
  return { start, labels };
};

const emptyEarning = () => ({
  count: 0,
  grossAmountPaise: 0,
  commissionAmountPaise: 0,
  vendorAmountPaise: 0,
});

// GET /api/admin/dashboard/analytics?days=30
// Read-only reporting. Current totals are all-time;
// only the daily trend is restricted by days.
export const getAdminDashboardAnalytics = async (
  req: AuthRequest,
  res: Response
) => {
  try {
    if (!req.userId) return res.status(401).json({
      success: false, message: "Authentication required.",
    });
    if (req.role !== "admin") return res.status(403).json({
      success: false, message: "Administrator access required.",
    });

    const validation = querySchema.safeParse(req.query);
    if (!validation.success) return res.status(400).json({
      success: false,
      message: "Invalid analytics range. Choose 7, 30 or 90 days.",
    });

    const days = Number(validation.data.days);
    const now = new Date();
    const { start, labels } = getDateWindow(days, now);

    const [
      customers,
      orders,
      fulfillments,
      collectionRows,
      earningRows,
      dailyOrders,
      dailyCollections,
    ] = await Promise.all([
      CustomerModel.aggregate<{ _id: null; total: number; active: number }>([
        { $match: { role: "customer" } },
        {
          $group: {
            _id: null,
            total: { $sum: 1 },
            active: { $sum: { $cond: [{ $eq: ["$isActive", true] }, 1, 0] } },
          },
        },
      ]),
      Order.aggregate<OrderStatusRow>([
        { $group: { _id: { orderStatus: "$orderStatus", paymentStatus: "$paymentStatus" }, count: { $sum: 1 } } },
      ]),
      OrderFulfillment.aggregate<CountRow>([
        { $group: { _id: "$status", count: { $sum: 1 } } },
      ]),
      // Only immutable COD payment confirmation records are counted.
      FulfillmentPayment.aggregate<CollectionRow>([
        { $match: { currency: "INR", paymentMethod: "cod" } },
        {
          $group: {
            _id: "$ownershipType",
            count: { $sum: 1 },
            amountPaise: { $sum: "$receivedAmountPaise" },
          },
        },
      ]),
      VendorEarning.aggregate<EarningRow>([
        { $match: { currency: "INR" } },
        {
          $group: {
            _id: "$status",
            count: { $sum: 1 },
            grossAmountPaise: { $sum: "$grossAmountPaise" },
            commissionAmountPaise: { $sum: "$commissionAmountPaise" },
            vendorAmountPaise: { $sum: "$vendorAmountPaise" },
          },
        },
      ]),
      Order.aggregate<DailyOrderRow>([
        { $match: { createdAt: { $gte: start, $lte: now } } },
        { $group: {
          _id: { $dateToString: { date: "$createdAt", format: "%Y-%m-%d", timezone: TIME_ZONE } },
          count: { $sum: 1 },
        } },
      ]),
      FulfillmentPayment.aggregate<CollectionRow>([
        {
          $match: {
            currency: "INR",
            paymentMethod: "cod",
            confirmedAt: { $gte: start, $lte: now },
          },
        },
        {
          $group: {
            _id: { $dateToString: { date: "$confirmedAt", format: "%Y-%m-%d", timezone: TIME_ZONE } },
            count: { $sum: 1 },
            amountPaise: { $sum: "$receivedAmountPaise" },
          },
        },
      ]),
    ]);

    const customerStats = customers[0] ?? { total: 0, active: 0 };
    const orderStats = summarizeStatuses(
      orders.map((row) => ({ _id: row._id.orderStatus ?? null, count: row.count })),
      orderStatuses
    );
    const paymentStats = summarizeStatuses(
      orders.map((row) => ({ _id: row._id.paymentStatus ?? null, count: row.count })),
      paymentStatuses
    );
    const fulfillmentStats = summarizeStatuses(fulfillments, fulfillmentStatuses);

    const collections = {
      totalConfirmedPaise: 0,
      confirmationCount: 0,
      platformConfirmedPaise: 0,
      vendorConfirmedPaise: 0,
      unknownOwnershipPaise: 0,
    };
    for (const row of collectionRows) {
      const amount = ensureAmount(row.amountPaise);
      collections.totalConfirmedPaise = ensureAmount(collections.totalConfirmedPaise + amount);
      collections.confirmationCount += row.count;
      if (row._id === "platform") collections.platformConfirmedPaise = amount;
      else if (row._id === "vendor") collections.vendorConfirmedPaise = amount;
      else collections.unknownOwnershipPaise = ensureAmount(collections.unknownOwnershipPaise + amount);
    }

    // Eligible is historical collection eligibility, not a free-to-pay balance.
    // Reserved and paid settlements are accounted for separately later.
    const byEarningStatus: Record<"pending_collection" | "eligible" | "voided", ReturnType<typeof emptyEarning>> = {
      pending_collection: emptyEarning(),
      eligible: emptyEarning(),
      voided: emptyEarning(),
    };
    let unknownEarningCount = 0;
    for (const row of earningRows) {
      if (row._id !== "pending_collection" && row._id !== "eligible" && row._id !== "voided") {
        unknownEarningCount += row.count;
        continue;
      }
      byEarningStatus[row._id] = {
        count: row.count,
        grossAmountPaise: ensureAmount(row.grossAmountPaise),
        commissionAmountPaise: ensureAmount(row.commissionAmountPaise),
        vendorAmountPaise: ensureAmount(row.vendorAmountPaise),
      };
    }

    const ordersByDate = new Map(dailyOrders.map((row) => [row._id, row.count]));
    const collectionsByDate = new Map(dailyCollections.map((row) => [
      row._id,
      { count: row.count, amountPaise: ensureAmount(row.amountPaise) },
    ]));

    return res.status(200).json({
      success: true,
      message: "Marketplace analytics retrieved successfully.",
      analytics: {
        generatedAt: now.toISOString(),
        currency: "INR",
        customers: {
          total: customerStats.total,
          active: customerStats.active,
          inactive: customerStats.total - customerStats.active,
        },
        orders: {
          total: orderStats.total,
          statusCounts: orderStats.counts,
          unknownStatusCount: orderStats.unknown,
          paymentStatusCounts: paymentStats.counts,
          unknownPaymentStatusCount: paymentStats.unknown,
        },
        fulfillments: {
          total: fulfillmentStats.total,
          statusCounts: fulfillmentStats.counts,
          unknownStatusCount: fulfillmentStats.unknown,
        },
        collections,
        earnings: { byStatus: byEarningStatus, unknownStatusCount: unknownEarningCount },
        trend: {
          days,
          timeZone: TIME_ZONE,
          startAt: start.toISOString(),
          endAt: now.toISOString(),
          points: labels.map((date) => ({
            date,
            ordersCreated: ordersByDate.get(date) ?? 0,
            paymentConfirmations: collectionsByDate.get(date)?.count ?? 0,
            confirmedCollectionPaise: collectionsByDate.get(date)?.amountPaise ?? 0,
          })),
        },
      },
    });
  } catch (error: unknown) {
    console.error("Dashboard analytics failed:", error instanceof Error ? error.name : "Unknown error");
    return res.status(500).json({
      success: false,
      message: "Unable to retrieve marketplace analytics.",
    });
  }
};
