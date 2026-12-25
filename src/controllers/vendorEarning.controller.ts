import { Response } from "express";

import { Types } from "mongoose";
import type { PipelineStage } from "mongoose";

import { z } from "zod";

import VendorEarning, {
  vendorEarningStatuses,
  type VendorEarningStatus,
  type IVendorEarning,
} from "../models/VendorEarning";

import OrderFulfillment from "../models/OrderFulfillment";
import VendorSettlement from "../models/VendorSettlement";

import type {
  VendorRequest,
} from "../middleware/vendor.middleware";

// Validate earnings filters.

const earningsQuerySchema = z.object({
  page: z.coerce
    .number()
    .int()
    .min(1)
    .max(1000)
    .default(1),

  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(50)
    .default(10),

  status: z.enum([
    "all",
    ...vendorEarningStatuses,
  ] as const).default("all"),
}).strict();

// Settlement classification is separate from earnings lifecycle.
const settlementStatuses = [
  "not_eligible",
  "available",
  "reserved",
  "paid",
  "no_payment_due",
  "requires_review",
] as const;

type SettlementStatus = (typeof settlementStatuses)[number];

interface SettlementTotals {
  count: number;
  vendorAmountPaise: number;
}

// Use the same calculation for list, totals and detail.
// Read active claims by earning ID even if its pointer is missing.
const settlementStages = (): PipelineStage[] => [
  {
    $lookup: {
      from: VendorSettlement.collection.name,
      localField: "_id",
      foreignField: "items.earning",
      let: { earningId: "$_id" },
      pipeline: [
        { $match: { active: true } },
        {
          $project: {
            vendor: 1,
            currency: 1,
            calculationVersion: 1,
            status: 1,
            items: {
              $filter: {
                input: "$items",
                as: "item",
                cond: { $eq: ["$$item.earning", "$$earningId"] },
              },
            },
          },
        },
        { $limit: 2 },
      ],
      as: "_settlementClaims",
    },
  },
  {
    $set: {
      _claim: { $arrayElemAt: ["$_settlementClaims", 0] },
    },
  },
  {
    $set: {
      _claimItem: { $arrayElemAt: ["$_claim.items", 0] },
      _hasReservation: {
        $or: [
          { $ne: [{ $ifNull: ["$settlement", null] }, null] },
          { $gt: [{ $size: "$_settlementClaims" }, 0] },
        ],
      },
    },
  },
  {
    $set: {
      settlementStatus: {
        $switch: {
          branches: [
            {
              case: {
                $and: [
                  { $ne: ["$status", "eligible"] },
                  "$_hasReservation",
                ],
              },
              then: "requires_review",
            },
            {
              case: { $ne: ["$status", "eligible"] },
              then: "not_eligible",
            },
            {
              case: {
                $or: [
                  { $ne: [{ $type: "$eligibleAt" }, "date"] },
                  { $ne: ["$currency", "INR"] },
                  { $ne: ["$calculationVersion", 1] },
                  { $not: [{ $isNumber: "$vendorAmountPaise" }] },
                  { $lt: ["$vendorAmountPaise", 0] },
                ],
              },
              then: "requires_review",
            },
            {
              case: {
                $and: [
                  "$_hasReservation",
                  { $eq: [{ $size: "$_settlementClaims" }, 1] },
                  { $eq: ["$settlement", "$_claim._id"] },
                  { $eq: ["$vendor", "$_claim.vendor"] },
                  { $eq: ["$_claim.currency", "INR"] },
                  { $eq: ["$_claim.calculationVersion", 1] },
                  { $eq: [{ $size: { $ifNull: ["$_claim.items", []] } }, 1] },
                  { $eq: ["$_claimItem.order", "$order"] },
                  { $eq: ["$_claimItem.fulfillment", "$fulfillment"] },
                  { $eq: ["$_claimItem.grossAmountPaise", "$grossAmountPaise"] },
                  { $eq: ["$_claimItem.commissionAmountPaise", "$commissionAmountPaise"] },
                  { $eq: ["$_claimItem.vendorAmountPaise", "$vendorAmountPaise"] },
                  { $eq: ["$_claimItem.eligibleAt", "$eligibleAt"] },
                  { $eq: [{ $type: "$_claimItem.payment" }, "objectId"] },
                  { $gt: ["$vendorAmountPaise", 0] },
                  { $in: ["$_claim.status", ["prepared", "transfer_in_progress", "paid"]] },
                ],
              },
              then: {
                $cond: [
                  { $eq: ["$_claim.status", "paid"] },
                  "paid",
                  "reserved",
                ],
              },
            },
            {
              case: "$_hasReservation",
              then: "requires_review",
            },
            {
              case: { $eq: ["$vendorAmountPaise", 0] },
              then: "no_payment_due",
            },
          ],
          default: "available",
        },
      },
    },
  },
  { $unset: ["_settlementClaims", "_claim", "_claimItem", "_hasReservation"] },
];

// Financial summary structure.

interface EarningsTotals {
  count: number;

  grossAmountPaise: number;

  commissionAmountPaise: number;

  vendorAmountPaise: number;
}

interface EarningsStatusSummary
  extends EarningsTotals {
  _id: VendorEarningStatus;
}

type EarningsRecord = Pick<
  IVendorEarning,
  | "_id"
  | "order"
  | "fulfillment"
  | "currency"
  | "grossAmountPaise"
  | "commissionAmountPaise"
  | "vendorAmountPaise"
  | "status"
  | "eligibleAt"
  | "voidedAt"
  | "voidReason"
  | "createdAt"
  | "updatedAt"
> & {
  fulfillmentNumber: string | null;
  settlementStatus: SettlementStatus;
};

interface EarningsAggregation {
  summary: EarningsStatusSummary[];

  settlementSummary: (SettlementTotals & { _id: SettlementStatus })[];

  earnings: EarningsRecord[];
}

const emptyTotals = (): EarningsTotals => ({
  count: 0,

  grossAmountPaise: 0,

  commissionAmountPaise: 0,

  vendorAmountPaise: 0,
});

// Ensure financial calculations remain safe integers.

const safeAmount = (value: number): number => {
  if (
    !Number.isSafeInteger(value) ||
    value < 0
  ) {
    throw new Error(
      "Earnings totals require reconciliation."
    );
  }

  return value;
};

// GET /api/vendor/earnings

export const getVendorEarnings = async (
  req: VendorRequest,
  res: Response
) => {
  try {
    // Verify vendor authentication.

    if (!req.userId) {
      return res.status(401).json({
        success: false,

        code: "AUTHENTICATION_REQUIRED",

        message: "Authentication required.",
      });
    }

    if (req.role !== "vendor") {
      return res.status(403).json({
        success: false,

        code: "VENDOR_ACCESS_REQUIRED",

        message: "Vendor access required.",
      });
    }

    const context = req.vendorContext;

    if (!context) {
      return res.status(500).json({
        success: false,

        code: "VENDOR_CONTEXT_MISSING",

        message:
          "Unable to verify vendor ownership.",
      });
    }

    // Validate query filters.

    const validation =
      earningsQuerySchema.safeParse(
        req.query
      );

    if (!validation.success) {
      return res.status(400).json({
        success: false,

        code: "INVALID_EARNINGS_FILTERS",

        message: "Invalid earnings filters.",

        errors:
          validation.error.flatten().fieldErrors,
      });
    }

    const {
      page,
      limit,
      status,
    } = validation.data;

    const vendorId = new Types.ObjectId(
      String(context.vendorId)
    );

    const skip = (page - 1) * limit;

    // Retrieve earnings scoped exclusively
    // to the authenticated vendor.

    const [result] =
      await VendorEarning.aggregate<EarningsAggregation>([
        {
          $match: {
            vendor: vendorId,
          },
        },

        ...settlementStages(),

        {
          $facet: {
            // Independent of the current page or status filter.
            settlementSummary: [
              {
                $group: {
                  _id: "$settlementStatus",
                  count: { $sum: 1 },
                  vendorAmountPaise: { $sum: "$vendorAmountPaise" },
                },
              },
            ],
            // Overall financial summary,
            // independent of the listing filter.

            summary: [
              {
                $group: {
                  _id: "$status",

                  count: {
                    $sum: 1,
                  },

                  grossAmountPaise: {
                    $sum: "$grossAmountPaise",
                  },

                  commissionAmountPaise: {
                    $sum: "$commissionAmountPaise",
                  },

                  vendorAmountPaise: {
                    $sum: "$vendorAmountPaise",
                  },
                },
              },
            ],

            // Paginated earnings records.

            earnings: [
              {
                $match:
                  status === "all"
                    ? {}
                    : { status },
              },

              {
                $sort: {
                  createdAt: -1,
                  _id: -1,
                },
              },

              {
                $skip: skip,
              },

              {
                $limit: limit,
              },

              // Retrieve seller fulfillment number.

              {
                $lookup: {
                  from:
                    OrderFulfillment.collection.name,

                  let: {
                    fulfillmentId: "$fulfillment",

                    vendorId: "$vendor",

                    orderId: "$order",
                  },

                  pipeline: [
                    {
                      $match: {
                        $expr: {
                          $and: [
                            {
                              $eq: [
                                "$_id",
                                "$$fulfillmentId",
                              ],
                            },

                            {
                              $eq: [
                                "$vendor",
                                "$$vendorId",
                              ],
                            },

                            {
                              $eq: [
                                "$order",
                                "$$orderId",
                              ],
                            },

                            {
                              $eq: [
                                "$ownershipType",
                                "vendor",
                              ],
                            },
                          ],
                        },
                      },
                    },

                    {
                      $project: {
                        _id: 0,

                        fulfillmentNumber: 1,
                      },
                    },
                  ],

                  as: "fulfillmentInformation",
                },
              },

              {
                $project: {
                  _id: 1,

                  order: 1,

                  fulfillment: 1,

                  fulfillmentNumber: {
                    $ifNull: [
                      {
                        $arrayElemAt: [
                          "$fulfillmentInformation.fulfillmentNumber",
                          0,
                        ],
                      },
                      null,
                    ],
                  },

                  currency: 1,

                  grossAmountPaise: 1,

                  commissionAmountPaise: 1,

                  vendorAmountPaise: 1,

                  status: 1,
                  settlementStatus: 1,
                  eligibleAt: 1,

                  voidedAt: 1,

                  voidReason: 1,

                  createdAt: 1,

                  updatedAt: 1,
                },
              },
            ],
          },
        },
      ]);

    // Initialize all supported status totals.

    const byStatus: Record<
      VendorEarningStatus,
      EarningsTotals
    > = {
      pending_collection: emptyTotals(),

      eligible: emptyTotals(),

      voided: emptyTotals(),
    };

    for (const row of result?.summary ?? []) {
      if (
        !vendorEarningStatuses.includes(row._id)
      ) {
        throw new Error(
          "Invalid earnings status."
        );
      }

      byStatus[row._id] = {
        count: safeAmount(row.count),

        grossAmountPaise:
          safeAmount(row.grossAmountPaise),

        commissionAmountPaise:
          safeAmount(row.commissionAmountPaise),

        vendorAmountPaise:
          safeAmount(row.vendorAmountPaise),
      };
    }

    const pending =
      byStatus.pending_collection;

    const eligible =
      byStatus.eligible;

    const voided =
      byStatus.voided;

    const bySettlementStatus: Record<SettlementStatus, SettlementTotals> = {
      not_eligible: { count: 0, vendorAmountPaise: 0 },
      available: { count: 0, vendorAmountPaise: 0 },
      reserved: { count: 0, vendorAmountPaise: 0 },
      paid: { count: 0, vendorAmountPaise: 0 },
      no_payment_due: { count: 0, vendorAmountPaise: 0 },
      requires_review: { count: 0, vendorAmountPaise: 0 },
    };

    for (const row of result?.settlementSummary ?? []) {
      if (!settlementStatuses.includes(row._id)) {
        throw new Error("Invalid settlement classification.");
      }

      bySettlementStatus[row._id] = {
        count: safeAmount(row.count),
        vendorAmountPaise: safeAmount(row.vendorAmountPaise),
      };
    }

    // Exclude cancelled earnings from
    // active financial totals.

    const summary = {
      totalSalesPaise: safeAmount(
        pending.grossAmountPaise +
        eligible.grossAmountPaise
      ),

      totalCommissionPaise: safeAmount(
        pending.commissionAmountPaise +
        eligible.commissionAmountPaise
      ),

      totalVendorEarningsPaise: safeAmount(
        pending.vendorAmountPaise +
        eligible.vendorAmountPaise
      ),

      pendingCollectionPaise:
        pending.vendorAmountPaise,

      eligibleEarningsPaise:
        eligible.vendorAmountPaise,

      voidedEarningsPaise:
        voided.vendorAmountPaise,

      totalEarningRecords: safeAmount(
        pending.count +
        eligible.count +
        voided.count
      ),

      // Historical eligible total remains backward compatible.
      // Available is the unreserved ledger balance, not a transfer authorization.
      availableEarningsPaise: bySettlementStatus.available.vendorAmountPaise,
      reservedEarningsPaise: bySettlementStatus.reserved.vendorAmountPaise,
      paidEarningsPaise: bySettlementStatus.paid.vendorAmountPaise,
      reconciliationRequiredPaise: bySettlementStatus.requires_review.vendorAmountPaise,
      bySettlementStatus,
      byStatus,
    };

    // Generate pagination information.

    const totalItems =
      status === "all"
        ? summary.totalEarningRecords
        : byStatus[status].count;

    const totalPages = Math.max(
      1,
      Math.ceil(totalItems / limit)
    );

    return res.status(200).json({
      success: true,

      message:
        "Vendor earnings retrieved successfully.",

      currency: "INR",

      summary,

      earnings: (result?.earnings ?? []).map(
        (earning) => ({
          id: String(earning._id),

          orderId: String(earning.order),

          fulfillmentId:
            String(earning.fulfillment),

          fulfillmentNumber:
            earning.fulfillmentNumber,

          currency: earning.currency,

          grossAmountPaise:
            earning.grossAmountPaise,

          commissionAmountPaise:
            earning.commissionAmountPaise,

          vendorAmountPaise:
            earning.vendorAmountPaise,

          status: earning.status,
          settlementStatus: earning.settlementStatus,

          eligibleAt:
            earning.eligibleAt ?? null,

          voidedAt:
            earning.voidedAt ?? null,

          voidReason:
            earning.voidReason ?? null,

          createdAt: earning.createdAt,

          updatedAt: earning.updatedAt,
        })
      ),

      pagination: {
        currentPage: page,

        limit,

        totalItems,

        totalPages,

        hasNextPage:
          page < totalPages,

        hasPreviousPage:
          page > 1,
      },

      filters: {
        status,
      },
    });

  } catch (error: unknown) {
    console.error(
      "Get vendor earnings error:",
      error
    );

    return res.status(500).json({
      success: false,

      code: "VENDOR_EARNINGS_FETCH_FAILED",

      message:
        "Unable to retrieve vendor earnings.",
    });
  }
};

// GET /api/vendor/earnings/:earningId
// Retrieve an individual vendor earnings record.

export const getVendorEarningById = async (
  req: VendorRequest,
  res: Response
) => {
  try {
    // Verify authentication.

    if (!req.userId) {
      return res.status(401).json({
        success: false,

        code: "AUTHENTICATION_REQUIRED",

        message: "Authentication required.",
      });
    }

    if (req.role !== "vendor") {
      return res.status(403).json({
        success: false,

        code: "VENDOR_ACCESS_REQUIRED",

        message: "Vendor access required.",
      });
    }

    const context = req.vendorContext;

    if (!context) {
      return res.status(500).json({
        success: false,

        code: "VENDOR_CONTEXT_MISSING",

        message: "Unable to verify vendor ownership.",
      });
    }

    // Validate earnings identifier.

    const earningId = req.params.earningId;

    if (
      typeof earningId !== "string" ||
      !/^[a-fA-F0-9]{24}$/.test(earningId)
    ) {
      return res.status(400).json({
        success: false,

        code: "INVALID_EARNING_ID",

        message: "Invalid earnings identifier.",
      });
    }

    const vendorId = new Types.ObjectId(
      String(context.vendorId)
    );

    // Retrieve only an earning owned by
    // the authenticated vendor.

    const [earning] = await VendorEarning.aggregate<
      IVendorEarning & { settlementStatus: SettlementStatus }
    >([
      {
        $match: {
          _id: new Types.ObjectId(earningId),
          vendor: vendorId,
        },
      },
      ...settlementStages(),
      {
        $project: {
          _id: 1,
          order: 1,
          fulfillment: 1,
          vendor: 1,
          calculationVersion: 1,
          currency: 1,
          grossAmountPaise: 1,
          commissionAmountPaise: 1,
          vendorAmountPaise: 1,
          items: 1,
          status: 1,
          settlementStatus: 1,
          eligibleAt: 1,
          voidedAt: 1,
          voidReason: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      },
    ]);

    if (!earning) {
      return res.status(404).json({
        success: false,

        code: "EARNING_NOT_FOUND",

        message: "Earnings record not found.",
      });
    }

    // Retrieve associated fulfillment.

    const fulfillment =
      await OrderFulfillment.findOne({
        _id: earning.fulfillment,

        order: earning.order,

        ownershipType: "vendor",

        vendor: vendorId,
      })
        .select(
          "_id fulfillmentNumber status " +
          "deliveredAt cancelledAt"
        )
        .lean();

    if (!fulfillment) {
      return res.status(409).json({
        success: false,

        code: "EARNING_ALLOCATION_INCONSISTENT",

        message:
          "This earnings record requires administrative reconciliation.",
      });
    }

    // Return vendor-facing financial information.

    return res.status(200).json({
      success: true,

      message:
        "Vendor earnings details retrieved successfully.",

      earning: {
        id: String(earning._id),

        orderId: String(earning.order),

        fulfillmentId:
          String(earning.fulfillment),

        fulfillmentNumber:
          fulfillment.fulfillmentNumber,

        fulfillmentStatus:
          fulfillment.status,

        calculationVersion:
          earning.calculationVersion,

        currency: earning.currency,

        grossAmountPaise:
          earning.grossAmountPaise,

        commissionAmountPaise:
          earning.commissionAmountPaise,

        vendorAmountPaise:
          earning.vendorAmountPaise,

        status: earning.status,
        settlementStatus: earning.settlementStatus,

        // Original product-level commission snapshots.

        items: earning.items.map((item) => ({
          productId: item.productId,

          name: item.name,

          quantity: item.quantity,

          commissionRate: item.commissionRate,

          grossAmountPaise:
            item.grossAmountPaise,

          commissionAmountPaise:
            item.commissionAmountPaise,

          vendorAmountPaise:
            item.vendorAmountPaise,
        })),

        deliveredAt:
          fulfillment.deliveredAt ?? null,

        cancelledAt:
          fulfillment.cancelledAt ?? null,

        eligibleAt:
          earning.eligibleAt ?? null,

        voidedAt:
          earning.voidedAt ?? null,

        voidReason:
          earning.voidReason ?? null,

        createdAt: earning.createdAt,

        updatedAt: earning.updatedAt,
      },
    });

  } catch (error: unknown) {
    console.error(
      "Get vendor earning details error:",
      error
    );

    return res.status(500).json({
      success: false,

      code: "VENDOR_EARNING_FETCH_FAILED",

      message:
        "Unable to retrieve earnings details.",
    });
  }
};