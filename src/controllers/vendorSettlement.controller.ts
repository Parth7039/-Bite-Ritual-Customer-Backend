import type { Response } from "express";
import { Types } from "mongoose";
import { z } from "zod";

import VendorSettlement, {
  vendorSettlementStatuses,
  MAX_SETTLEMENT_EARNINGS,
} from "../models/VendorSettlement";
import VendorEarning from "../models/VendorEarning";
import type { VendorRequest } from "../middleware/vendor.middleware";

const objectId = /^[a-fA-F0-9]{24}$/;
const querySchema = z.object({
  page: z.coerce.number().int().min(1).max(1000).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  status: z.enum(["all", ...vendorSettlementStatuses] as const).default("all"),
}).strict();

type VendorHandler = (req: VendorRequest, res: Response, vendorId: Types.ObjectId) => Promise<Response>;

const vendorEndpoint = (handler: VendorHandler) =>
  async (req: VendorRequest, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      if (!req.userId) {
        return res.status(401).json({ success: false, code: "AUTHENTICATION_REQUIRED", message: "Authentication required." });
      }
      if (req.role !== "vendor") {
        return res.status(403).json({ success: false, code: "VENDOR_ACCESS_REQUIRED", message: "Vendor access required." });
      }
      const vendorId = String(req.vendorContext?.vendorId ?? "");
      if (!objectId.test(vendorId)) {
        return res.status(500).json({ success: false, code: "VENDOR_CONTEXT_MISSING", message: "Unable to verify vendor ownership." });
      }
      // Never accept a vendor ID supplied by the client.
      return await handler(req, res, new Types.ObjectId(vendorId));
    } catch (error: unknown) {
      console.error("Vendor settlement retrieval failed:", error instanceof Error ? error.name : "Unknown error");
      return res.status(500).json({
        success: false, code: "VENDOR_SETTLEMENT_FETCH_FAILED",
        message: "Unable to retrieve settlement information.",
      });
    }
  };

const inconsistent = (res: Response) => res.status(409).json({
  success: false, code: "SETTLEMENT_RECONCILIATION_REQUIRED",
  message: "This settlement requires administrative reconciliation.",
});

const validPaise = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

// GET /api/vendor/earnings/settlements
export const getVendorSettlements = vendorEndpoint(async (req, res, vendorId) => {
  const validation = querySchema.safeParse(req.query);
  if (!validation.success) {
    return res.status(400).json({
      success: false, code: "INVALID_SETTLEMENT_FILTERS",
      message: "Invalid settlement filters.",
      errors: validation.error.flatten().fieldErrors,
    });
  }
  const { page, limit, status } = validation.data;
  const [result] = await VendorSettlement.aggregate<{
    count: { total: number }[];
    settlements: Record<string, unknown>[];
  }>([
    { $match: { vendor: vendorId, ...(status === "all" ? {} : { status }) } },
    { $sort: { createdAt: -1, _id: -1 } },
    { $facet: {
      count: [{ $count: "total" }],
      settlements: [
        { $skip: (page - 1) * limit }, { $limit: limit },
        { $project: {
          _id: 0, id: { $toString: "$_id" },
          settlementNumber: 1, status: 1, currency: 1,
          grossAmountPaise: 1, commissionAmountPaise: 1, vendorAmountPaise: 1,
          itemCount: { $size: "$items" }, preparedAt: 1,
          transferStartedAt: { $ifNull: ["$transferStartedAt", null] },
          paidAt: { $ifNull: ["$paidAt", null] },
          cancelledAt: { $ifNull: ["$cancelledAt", null] },
          createdAt: 1,
        } },
      ],
    } },
  ]);
  const totalItems = result?.count[0]?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(totalItems / limit));
  return res.status(200).json({
    success: true,
    currency: "INR",
    settlements: result?.settlements ?? [],
    pagination: {
      currentPage: page, limit, totalItems, totalPages,
      hasNextPage: page < totalPages, hasPreviousPage: page > 1,
    },
    filters: { status },
  });
});

// GET /api/vendor/earnings/settlements/:settlementId
export const getVendorSettlementById = vendorEndpoint(async (req, res, vendorId) => {
  const id = req.params.settlementId;
  if (typeof id !== "string" || !objectId.test(id)) {
    return res.status(400).json({
      success: false, code: "INVALID_SETTLEMENT_ID", message: "Invalid settlement identifier.",
    });
  }

  const settlement = await VendorSettlement.findOne({ _id: id, vendor: vendorId })
    .select("_id vendor settlementNumber status active currency calculationVersion items grossAmountPaise commissionAmountPaise vendorAmountPaise preparedAt transferStartedAt paidAt paidAmountPaise cancelledAt createdAt")
    .lean();

  // A foreign settlement is indistinguishable from a nonexistent one.
  if (!settlement) {
    return res.status(404).json({
      success: false, code: "SETTLEMENT_NOT_FOUND", message: "Settlement not found.",
    });
  }
  if (
    settlement.currency !== "INR" || settlement.calculationVersion !== 1 ||
    !vendorSettlementStatuses.includes(settlement.status) ||
    settlement.active !== (settlement.status !== "cancelled") ||
    !Array.isArray(settlement.items) || settlement.items.length === 0 ||
    settlement.items.length > MAX_SETTLEMENT_EARNINGS ||
    (settlement.status === "paid" && (
      !settlement.paidAt || settlement.paidAmountPaise !== settlement.vendorAmountPaise
    ))
  ) return inconsistent(res);

  // Before exposing item identifiers, verify their ownership through the
  // vendor-scoped ledger. Cancelled history may have been reserved again.
  const earningIds = settlement.items.map((item) => item.earning);
  if (new Set(earningIds.map(String)).size !== earningIds.length) return inconsistent(res);

  const earnings = await VendorEarning.find({ _id: { $in: earningIds }, vendor: vendorId })
    .select("_id order fulfillment status settlement currency eligibleAt grossAmountPaise commissionAmountPaise vendorAmountPaise")
    .lean();
  const earningMap = new Map(earnings.map((earning) => [String(earning._id), earning]));
  let gross = 0, commission = 0, vendorAmount = 0;
  for (const item of settlement.items) {
    const earning = earningMap.get(String(item.earning));
    if (
      !earning || earning.currency !== "INR" ||
      String(earning.order) !== String(item.order) ||
      String(earning.fulfillment) !== String(item.fulfillment) ||
      earning.eligibleAt?.getTime() !== item.eligibleAt?.getTime() ||
      !item.eligibleAt ||
      !validPaise(item.grossAmountPaise) || !validPaise(item.commissionAmountPaise) ||
      !validPaise(item.vendorAmountPaise) ||
      item.grossAmountPaise - item.commissionAmountPaise !== item.vendorAmountPaise ||
      earning.grossAmountPaise !== item.grossAmountPaise ||
      earning.commissionAmountPaise !== item.commissionAmountPaise ||
      earning.vendorAmountPaise !== item.vendorAmountPaise ||
      (settlement.active && (
        earning.status !== "eligible" || String(earning.settlement) !== String(settlement._id)
      ))
    ) return inconsistent(res);
    gross += item.grossAmountPaise;
    commission += item.commissionAmountPaise;
    vendorAmount += item.vendorAmountPaise;
    if (![gross, commission, vendorAmount].every(validPaise)) return inconsistent(res);
  }
  if (gross !== settlement.grossAmountPaise || commission !== settlement.commissionAmountPaise ||
      vendorAmount !== settlement.vendorAmountPaise) return inconsistent(res);

  // Explicit projection: no administrator identities, internal notes,
  // bank references, payment record IDs, customer details or other sellers.
  return res.status(200).json({
    success: true,
    settlement: {
      id: String(settlement._id),
      settlementNumber: settlement.settlementNumber,
      status: settlement.status,
      currency: settlement.currency,
      grossAmountPaise: gross,
      commissionAmountPaise: commission,
      vendorAmountPaise: vendorAmount,
      itemCount: settlement.items.length,
      preparedAt: settlement.preparedAt,
      transferStartedAt: settlement.transferStartedAt ?? null,
      paidAt: settlement.paidAt ?? null,
      cancelledAt: settlement.cancelledAt ?? null,
      createdAt: settlement.createdAt,
      items: settlement.items.map((item) => ({
        earningId: String(item.earning),
        fulfillmentId: String(item.fulfillment),
        eligibleAt: item.eligibleAt,
        grossAmountPaise: item.grossAmountPaise,
        commissionAmountPaise: item.commissionAmountPaise,
        vendorAmountPaise: item.vendorAmountPaise,
      })),
    },
  });
});
