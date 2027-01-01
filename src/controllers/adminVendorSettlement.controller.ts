import type { Request, Response } from "express";
import { Types } from "mongoose";
import { z } from "zod";

import VendorSettlement, {
  MAX_SETTLEMENT_EARNINGS,
  vendorSettlementStatuses,
} from "../models/VendorSettlement";
import VendorEarning from "../models/VendorEarning";
import Vendor from "../models/Vendor";
import Order from "../models/Order";

import {
  VendorSettlementError,
  prepareVendorSettlement,
  startVendorSettlementTransfer,
  confirmVendorSettlementPaid,
  cancelVendorSettlement,
} from "../utils/vendorSettlementOperations";

// All amounts are integer paise. Never trust amounts or admin IDs
// supplied by the client when preparing a settlement.

const idSchema = z.string().regex(/^[a-fA-F0-9]{24}$/);
const revisionSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER - 1);
const noteSchema = z.string().trim().max(1000).optional();

const paginationFields = {
  page: z.coerce.number().int().min(1).max(1000).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
};

const listSchema = z.object({
  ...paginationFields,
  vendorId: idSchema.optional(),
  status: z.enum(["all", ...vendorSettlementStatuses] as const).default("all"),
}).strict();

const candidateSchema = z.object({
  ...paginationFields,
  vendorId: idSchema,
}).strict();

const prepareSchema = z.object({
  vendorId: idSchema,
  earningIds: z.array(idSchema).min(1).max(MAX_SETTLEMENT_EARNINGS)
    .refine((ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length, {
      message: "Duplicate earnings selected.",
    }),
  note: noteSchema,
}).strict();

const startSchema = z.object({
  revision: revisionSchema,
}).strict();

const paidSchema = z.object({
  revision: revisionSchema,
  paidAmountPaise: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  transferReference: z.string().trim().min(3).max(150)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{2,149}$/),
  paidAt: z.iso.datetime({ offset: true }),
  transferVerified: z.literal(true),
  note: noteSchema,
}).strict();

const cancelSchema = z.object({
  revision: revisionSchema,
  reason: z.string().trim().min(10).max(1000),
  noTransferInitiated: z.literal(true),
}).strict();

const invalidRequest = (res: Response, error: z.ZodError) =>
  res.status(400).json({
    success: false,
    code: "INVALID_SETTLEMENT_REQUEST",
    message: "Invalid settlement request.",
    errors: error.flatten().fieldErrors,
  });

const invalidId = (res: Response) =>
  res.status(400).json({
    success: false,
    code: "INVALID_SETTLEMENT_ID",
    message: "Invalid settlement identifier.",
  });

const featureEnabled = () => process.env.VENDOR_SETTLEMENTS_ENABLED === "true";

const pagination = (page: number, limit: number, totalItems: number) => {
  const totalPages = Math.max(1, Math.ceil(totalItems / limit));
  return {
    currentPage: page,
    limit,
    totalItems,
    totalPages,
    hasNextPage: page < totalPages,
    hasPreviousPage: page > 1,
  };
};

// Every endpoint verifies the authenticated administrator again.
// Role and userId originate only from the existing protect middleware.

type AdminEndpoint = (
  req: Request,
  res: Response,
  adminId: string
) => Promise<Response>;

const adminEndpoint = (handler: AdminEndpoint, mutation = false) =>
  async (req: Request, res: Response) => {
    try {
      const auth = req as Request & { userId?: unknown; role?: unknown };

      const admin = idSchema.safeParse(auth.userId);

      if (!admin.success) {
        return res.status(401).json({
          success: false,
          code: "AUTHENTICATION_REQUIRED",
          message: "Authentication required.",
        });
      }

      if (auth.role !== "admin") {
        return res.status(403).json({
          success: false,
          code: "ADMIN_ACCESS_REQUIRED",
          message: "Administrator access required.",
        });
      }

      // History and candidate reads remain available while writes are disabled.
      if (mutation && !featureEnabled()) {
        return res.status(503).json({
          success: false,
          code: "VENDOR_SETTLEMENTS_DISABLED",
          message: "Vendor settlement operations are currently disabled.",
        });
      }

      return await handler(req, res, admin.data);
    } catch (error: unknown) {
      if (error instanceof VendorSettlementError) {
        return res.status(error.statusCode).json({
          success: false,
          code: error.code,
          message: error.message,
        });
      }

      // No request bodies, bank references or credentials in application logs.
      console.error("Admin settlement request failed:", error instanceof Error ? error.name : "Unknown error");
      return res.status(500).json({
        success: false,
        code: "SETTLEMENT_REQUEST_FAILED",
        message: "Unable to complete the settlement request.",
      });
    }
  };

// GET /api/admin/vendor-settlements
// Paginated settlement history. Large item snapshots are returned only by detail.
export const getAdminVendorSettlements = adminEndpoint(async (req, res) => {
  const validation = listSchema.safeParse(req.query);
  if (!validation.success) return invalidRequest(res, validation.error);

  const { page, limit, status, vendorId } = validation.data;
  const filter = {
    ...(vendorId ? { vendor: new Types.ObjectId(vendorId) } : {}),
    ...(status === "all" ? {} : { status }),
  };

  const [result] = await VendorSettlement.aggregate<{
    count: { total: number }[];
    settlements: Record<string, unknown>[];
  }>([
    { $match: filter },
    { $sort: { createdAt: -1, _id: -1 } },
    {
      $facet: {
        count: [{ $count: "total" }],
        settlements: [
          { $skip: (page - 1) * limit },
          { $limit: limit },
          {
            $project: {
              _id: 1,
              vendor: 1,
              settlementNumber: 1,
              currency: 1,
              grossAmountPaise: 1,
              commissionAmountPaise: 1,
              vendorAmountPaise: 1,
              status: 1,
              revision: 1,
              active: 1,
              itemCount: { $size: "$items" },
              preparedAt: 1,
              transferStartedAt: 1,
              paidAt: 1,
              paidAmountPaise: 1,
              cancelledAt: 1,
              createdAt: 1,
              updatedAt: 1,
            },
          },
        ],
      },
    },
  ]);

  return res.status(200).json({
    success: true,
    settlementsEnabled: featureEnabled(),
    settlements: result?.settlements ?? [],
    pagination: pagination(page, limit, result?.count[0]?.total ?? 0),
    filters: { vendorId: vendorId ?? null, status },
  });
});

// GET /api/admin/vendor-settlements/available-earnings?vendorId=...
// Candidate ledger entries, not a promise that they can be paid.
// The prepare operation revalidates source order, COD receipt, ownership,
// snapshots and uniqueness inside the reservation transaction.
export const getAvailableVendorEarnings = adminEndpoint(async (req, res) => {
  const validation = candidateSchema.safeParse(req.query);
  if (!validation.success) return invalidRequest(res, validation.error);

  const { vendorId, page, limit } = validation.data;
  const vendorObjectId = new Types.ObjectId(vendorId);

  const vendor = await Vendor.findById(vendorObjectId).select("_id businessName status").lean();
  if (!vendor) {
    return res.status(404).json({
      success: false,
      code: "VENDOR_NOT_FOUND",
      message: "Vendor not found.",
    });
  }

  const [result] = await VendorEarning.aggregate<{
    totals: { count: number; vendorAmountPaise: number }[];
    earnings: Record<string, unknown>[];
  }>([
    {
      $match: {
        vendor: vendorObjectId,
        status: "eligible",
        settlement: null,
        currency: "INR",
        calculationVersion: 1,
        eligibleAt: { $type: "date" },
        vendorAmountPaise: { $gt: 0, $lte: Number.MAX_SAFE_INTEGER },
      },
    },
    // The current settlement item schema and operations require
    // a COD fulfillment payment receipt. Do not list online earnings
    // as payable until their separate collection evidence is supported.
    {
      $lookup: {
        from: Order.collection.name,
        localField: "order",
        foreignField: "_id",
        pipeline: [
          {
            $match: {
              fulfillmentVersion: 1,
              paymentMethod: "cod",
            },
          },
          { $project: { _id: 1 } },
          { $limit: 1 },
        ],
        as: "codSourceOrder",
      },
    },
    { $match: { "codSourceOrder.0": { $exists: true } } },

    // Also exclude active claims even when an earning's pointer is missing.
    {
      $lookup: {
        from: VendorSettlement.collection.name,
        localField: "_id",
        foreignField: "items.earning",
        pipeline: [
          { $match: { active: true } },
          { $project: { _id: 1 } },
          { $limit: 1 },
        ],
        as: "activeClaims",
      },
    },
    { $match: { "activeClaims.0": { $exists: false } } },
    { $sort: { eligibleAt: 1, _id: 1 } },
    {
      $facet: {
        totals: [{
          $group: {
            _id: null,
            count: { $sum: 1 },
            vendorAmountPaise: { $sum: "$vendorAmountPaise" },
          },
        }],
        earnings: [
          { $skip: (page - 1) * limit },
          { $limit: limit },
          {
            $project: {
              _id: 1,
              order: 1,
              fulfillment: 1,
              currency: 1,
              grossAmountPaise: 1,
              commissionAmountPaise: 1,
              vendorAmountPaise: 1,
              eligibleAt: 1,
              createdAt: 1,
            },
          },
        ],
      },
    },
  ]);

  const total = result?.totals[0];
  const totalAmount = total?.vendorAmountPaise ?? 0;
  const totalItems = total?.count ?? 0;
  if (!Number.isSafeInteger(totalAmount) || totalAmount < 0 ||
      !Number.isSafeInteger(totalItems) || totalItems < 0) {
    throw new VendorSettlementError(409, "SETTLEMENT_RECONCILIATION_REQUIRED",
      "Available earnings totals require administrative reconciliation.");
  }

  return res.status(200).json({
    success: true,
    settlementsEnabled: featureEnabled(),
    vendor,
    currency: "INR",
    availableEarningsPaise: totalAmount,
    maxEarningsPerSettlement: MAX_SETTLEMENT_EARNINGS,
    earnings: result?.earnings ?? [],
    pagination: pagination(page, limit, totalItems),
  });
});

// GET /api/admin/vendor-settlements/:settlementId
export const getAdminVendorSettlementById = adminEndpoint(async (req, res) => {
  const id = idSchema.safeParse(req.params.settlementId);
  if (!id.success) return invalidId(res);

  const settlement = await VendorSettlement.findById(id.data).lean();
  if (!settlement) {
    return res.status(404).json({
      success: false,
      code: "SETTLEMENT_NOT_FOUND",
      message: "Settlement not found.",
    });
  }

  return res.status(200).json({
    success: true,
    settlementsEnabled: featureEnabled(),
    settlement,
  });
});

// POST /api/admin/vendor-settlements
export const createAdminVendorSettlement = adminEndpoint(async (req, res, adminId) => {
  const validation = prepareSchema.safeParse(req.body);
  if (!validation.success) return invalidRequest(res, validation.error);

  const settlement = await prepareVendorSettlement({
    ...validation.data,
    adminId,
  });

  return res.status(201).json({
    success: true,
    message: "Settlement prepared. Earnings are now reserved.",
    settlement,
  });
}, true);

// POST /api/admin/vendor-settlements/:settlementId/start-transfer
// Records intent ONLY. Does not contact any bank or payment provider.
export const startAdminVendorSettlementTransfer = adminEndpoint(async (req, res, adminId) => {
  const id = idSchema.safeParse(req.params.settlementId);
  if (!id.success) return invalidId(res);
  const validation = startSchema.safeParse(req.body);
  if (!validation.success) return invalidRequest(res, validation.error);

  const settlement = await startVendorSettlementTransfer({
    settlementId: id.data,
    revision: validation.data.revision,
    adminId,
  });

  return res.status(200).json({
    success: true,
    message: "Transfer intent recorded. No bank transfer has been initiated by this system.",
    settlement,
  });
}, true);

// POST /api/admin/vendor-settlements/:settlementId/confirm-paid
// Only record independently verified completed bank transfers.
export const confirmAdminVendorSettlementPaid = adminEndpoint(async (req, res, adminId) => {
  const id = idSchema.safeParse(req.params.settlementId);
  if (!id.success) return invalidId(res);
  const validation = paidSchema.safeParse(req.body);
  if (!validation.success) return invalidRequest(res, validation.error);

  const { revision, paidAmountPaise, transferReference, paidAt, note } = validation.data;
  const settlement = await confirmVendorSettlementPaid({
    settlementId: id.data,
    adminId,
    revision,
    paidAmountPaise,
    transferReference,
    paidAt,
    note,
  });

  return res.status(200).json({
    success: true,
    message: "Verified external transfer recorded as paid.",
    settlement,
  });
}, true);

// POST /api/admin/vendor-settlements/:settlementId/cancel
// Only prepared batches can be released by the normal cancellation flow.
export const cancelAdminVendorSettlement = adminEndpoint(async (req, res, adminId) => {
  const id = idSchema.safeParse(req.params.settlementId);
  if (!id.success) return invalidId(res);
  const validation = cancelSchema.safeParse(req.body);
  if (!validation.success) return invalidRequest(res, validation.error);

  const settlement = await cancelVendorSettlement({
    settlementId: id.data,
    adminId,
    ...validation.data,
  });

  return res.status(200).json({
    success: true,
    message: "Settlement cancelled. Reserved earnings released.",
    settlement,
  });
}, true);
