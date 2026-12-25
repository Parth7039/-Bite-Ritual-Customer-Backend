import type { Response } from "express";
import { Types } from "mongoose";
import type { PipelineStage } from "mongoose";
import { z } from "zod";

import FulfillmentPayment from "../models/FulfillmentPayment";
import Order from "../models/Order";
import OrderFulfillment from "../models/OrderFulfillment";
import Vendor from "../models/Vendor";
import VendorEarning from "../models/VendorEarning";

import type { AuthRequest } from "../middleware/auth.middleware";

const objectIdPattern = /^[a-fA-F0-9]{24}$/;
const dayMilliseconds = 24 * 60 * 60 * 1000;

// Dates are inclusive calendar dates in India (IST).
const calendarDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(
  (value) => {
    const date = new Date(value + "T00:00:00.000Z");
    return Number.isFinite(date.getTime()) &&
      date.toISOString().slice(0, 10) === value;
  },
  { message: "Enter a valid calendar date (YYYY-MM-DD)." }
);

const paymentQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(10000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(100).default(""),
  ownershipType: z.enum(["platform", "vendor"]).optional(),
  vendorId: z.string().regex(objectIdPattern).optional(),
  courierName: z.string().trim().min(1).max(100).optional(),
  from: calendarDateSchema.optional(),
  to: calendarDateSchema.optional(),
}).strict();

const escapeRegex = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const startOfIstDay = (value: string): Date =>
  new Date(value + "T00:00:00.000+05:30");

// MongoDB aggregation expression for validating stored money in paise.
// Invalid historical data must not be silently reported as valid earnings.
const validPaise = (field: string) => ({
  $and: [
    { $isNumber: field },
    { $gte: [field, 0] },
    { $lte: [field, Number.MAX_SAFE_INTEGER] },
    {
      $eq: [
        field,
        {
          $trunc: [
            { $convert: { input: field, to: "double", onError: null, onNull: null } },
            0,
          ],
        },
      ],
    },
  ],
});

const emptySummary = {
  totalPayments: 0,
  totalReceivedPaise: 0,
  platformPaymentCount: 0,
  platformReceivedPaise: 0,
  vendorPaymentCount: 0,
  vendorReceivedPaise: 0,
  reconciledVendorPaymentCount: 0,
  reconciledCommissionPaise: 0,
  eligibleVendorEarningsPaise: 0,
  reconciliationRequiredCount: 0,
  unreconciledVendorReceivedPaise: 0,
  invalidReceiptCount: 0,
};

type PaymentSummary = typeof emptySummary;

interface PaymentRow {
  id: string;
  orderId: string;
  orderNumber: string | null;
  fulfillmentId: string;
  fulfillmentNumber: string | null;
  ownershipType: "platform" | "vendor";
  vendorId: string | null;
  sellerName: string;
  currency: "INR";
  expectedAmountPaise: number;
  receivedAmountPaise: number;
  courierName: string;
  remittanceReference: string;
  remittanceLineReference: string;
  receivedAt: Date;
  confirmedAt: Date;
  confirmedBy: string;
  notes: string | null;
  reconciliationStatus: "not_applicable" | "reconciled" | "requires_review";
  commissionAmountPaise: number | null;
  vendorAmountPaise: number | null;
}

interface PaymentFacet {
  payments: PaymentRow[];
  summary: PaymentSummary[];
}

// GET /api/admin/payments
// Read-only confirmed COD collections. No payouts or payment mutations.
export const getAdminPayments = async (
  req: AuthRequest,
  res: Response
) => {
  try {
    if (!req.userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
    }

    if (req.role !== "admin") {
      return res.status(403).json({
        success: false,
        message: "Administrator access required.",
      });
    }

    const validation = paymentQuerySchema.safeParse(req.query);

    if (!validation.success) {
      return res.status(400).json({
        success: false,
        code: "INVALID_PAYMENT_FILTERS",
        message: "Invalid payment filters.",
        errors: validation.error.flatten().fieldErrors,
      });
    }

    const { page, limit, search, ownershipType, vendorId, courierName, from, to } =
      validation.data;

    if ((from && to && from > to) || (ownershipType === "platform" && vendorId)) {
      return res.status(400).json({
        success: false,
        code: "INVALID_PAYMENT_FILTERS",
        message: "Invalid date range or seller filter.",
      });
    }

    const match: Record<string, unknown> = {
      currency: "INR",
      paymentMethod: "cod",
      confirmationMethod: "manual_courier_reconciliation",
    };

    if (ownershipType) match.ownershipType = ownershipType;

    if (vendorId) {
      match.ownershipType = "vendor";
      // Mongoose does not cast aggregation pipeline values.
      match.vendor = new Types.ObjectId(vendorId);
    }

    if (courierName) match.courierName = courierName.toLowerCase();

    if (from || to) {
      const confirmedAt: Record<string, Date> = {};
      if (from) confirmedAt.$gte = startOfIstDay(from);
      if (to) {
        confirmedAt.$lt = new Date(startOfIstDay(to).getTime() + dayMilliseconds);
      }
      match.confirmedAt = confirmedAt;
    }

    // Join only the information needed for administrative display.
    const pipeline: PipelineStage[] = [
      { $match: match },
      {
        $lookup: {
          from: Order.collection.name,
          localField: "order",
          foreignField: "_id",
          pipeline: [{ $project: { _id: 1, orderNumber: 1 } }],
          as: "orderRecords",
        },
      },
      {
        $lookup: {
          from: OrderFulfillment.collection.name,
          localField: "fulfillment",
          foreignField: "_id",
          pipeline: [{ $project: { _id: 1, fulfillmentNumber: 1, order: 1, ownershipType: 1, vendor: 1 } }],
          as: "fulfillmentRecords",
        },
      },
      {
        $lookup: {
          from: Vendor.collection.name,
          localField: "vendor",
          foreignField: "_id",
          pipeline: [{ $project: { _id: 1, businessName: 1 } }],
          as: "vendorRecords",
        },
      },
      {
        $set: {
          orderRecord: { $arrayElemAt: ["$orderRecords", 0] },
          fulfillmentRecord: { $arrayElemAt: ["$fulfillmentRecords", 0] },
          vendorRecord: { $arrayElemAt: ["$vendorRecords", 0] },
        },
      },
    ];

    if (search) {
      const regex = { $regex: escapeRegex(search), $options: "i" };

      pipeline.push({
        $match: {
          $or: [
            { remittanceReference: regex },
            { remittanceLineReference: regex },
            { courierName: regex },
            { "orderRecord.orderNumber": regex },
            { "fulfillmentRecord.fulfillmentNumber": regex },
            { "vendorRecord.businessName": regex },
          ],
        },
      });
    }

    pipeline.push(
      {
        $lookup: {
          from: VendorEarning.collection.name,
          localField: "fulfillment",
          foreignField: "fulfillment",
          pipeline: [
            {
              $project: {
                _id: 1,
                order: 1,
                vendor: 1,
                calculationVersion: 1,
                currency: 1,
                status: 1,
                grossAmountPaise: 1,
                commissionAmountPaise: 1,
                vendorAmountPaise: 1,
              },
            },
            { $limit: 2 },
          ],
          as: "earningRecords",
        },
      },
      {
        $set: {
          earning: {
            $cond: [
              { $eq: [{ $size: "$earningRecords" }, 1] },
              { $arrayElemAt: ["$earningRecords", 0] },
              null,
            ],
          },
          validReceipt: {
            $and: [
              validPaise("$receivedAmountPaise"),
              validPaise("$expectedAmountPaise"),
              { $gt: ["$receivedAmountPaise", 0] },
              { $eq: ["$receivedAmountPaise", "$expectedAmountPaise"] },
              {
                $or: [
                  { $and: [
                    { $eq: ["$ownershipType", "platform"] },
                    { $eq: [{ $ifNull: ["$vendor", null] }, null] },
                  ] },
                  { $and: [
                    { $eq: ["$ownershipType", "vendor"] },
                    { $ne: [{ $ifNull: ["$vendor", null] }, null] },
                  ] },
                ],
              },
            ],
          },
        },
      },
      {
        $set: {
          reconciledVendor: {
            $and: [
              "$validReceipt",
              { $eq: ["$ownershipType", "vendor"] },
              { $eq: ["$orderRecord._id", "$order"] },
              { $eq: ["$fulfillmentRecord.order", "$order"] },
              { $eq: ["$fulfillmentRecord.ownershipType", "vendor"] },
              { $eq: ["$fulfillmentRecord.vendor", "$vendor"] },
              { $ne: ["$earning", null] },
              { $eq: ["$earning.order", "$order"] },
              { $eq: ["$earning.vendor", "$vendor"] },
              { $eq: ["$earning.currency", "INR"] },
              { $eq: ["$earning.calculationVersion", 1] },
              { $eq: ["$earning.status", "eligible"] },
              validPaise("$earning.grossAmountPaise"),
              validPaise("$earning.commissionAmountPaise"),
              validPaise("$earning.vendorAmountPaise"),
              { $eq: ["$earning.grossAmountPaise", "$receivedAmountPaise"] },
              {
                $eq: [
                  { $sum: ["$earning.commissionAmountPaise", "$earning.vendorAmountPaise"] },
                  "$receivedAmountPaise",
                ],
              },
            ],
          },
        },
      },
      {
        $facet: {
          payments: [
            { $sort: { confirmedAt: -1, _id: -1 } },
            { $skip: (page - 1) * limit },
            { $limit: limit },
            {
              $project: {
                _id: 0,
                id: { $toString: "$_id" },
                orderId: { $toString: "$order" },
                orderNumber: { $ifNull: ["$orderRecord.orderNumber", null] },
                fulfillmentId: { $toString: "$fulfillment" },
                fulfillmentNumber: { $ifNull: ["$fulfillmentRecord.fulfillmentNumber", null] },
                ownershipType: 1,
                vendorId: { $toString: "$vendor" },
                sellerName: {
                  $cond: [
                    { $eq: ["$ownershipType", "platform"] },
                    "Bite Ritual",
                    { $ifNull: ["$vendorRecord.businessName", "Unknown vendor"] },
                  ],
                },
                currency: 1,
                expectedAmountPaise: 1,
                receivedAmountPaise: 1,
                courierName: 1,
                remittanceReference: 1,
                remittanceLineReference: 1,
                receivedAt: 1,
                confirmedAt: 1,
                confirmedBy: { $toString: "$confirmedBy" },
                notes: { $ifNull: ["$notes", null] },
                reconciliationStatus: {
                  $cond: [
                    { $eq: ["$ownershipType", "platform"] },
                    "not_applicable",
                    { $cond: ["$reconciledVendor", "reconciled", "requires_review"] },
                  ],
                },
                commissionAmountPaise: { $cond: ["$reconciledVendor", "$earning.commissionAmountPaise", null] },
                vendorAmountPaise: { $cond: ["$reconciledVendor", "$earning.vendorAmountPaise", null] },
              },
            },
          ],
          summary: [
            {
              $group: {
                _id: null,
                totalPayments: { $sum: 1 },
                totalReceivedPaise: { $sum: "$receivedAmountPaise" },
                platformPaymentCount: { $sum: { $cond: [{ $eq: ["$ownershipType", "platform"] }, 1, 0] } },
                platformReceivedPaise: { $sum: { $cond: [{ $eq: ["$ownershipType", "platform"] }, "$receivedAmountPaise", 0] } },
                vendorPaymentCount: { $sum: { $cond: [{ $eq: ["$ownershipType", "vendor"] }, 1, 0] } },
                vendorReceivedPaise: { $sum: { $cond: [{ $eq: ["$ownershipType", "vendor"] }, "$receivedAmountPaise", 0] } },
                reconciledVendorPaymentCount: { $sum: { $cond: ["$reconciledVendor", 1, 0] } },
                reconciledCommissionPaise: { $sum: { $cond: ["$reconciledVendor", "$earning.commissionAmountPaise", 0] } },
                eligibleVendorEarningsPaise: { $sum: { $cond: ["$reconciledVendor", "$earning.vendorAmountPaise", 0] } },
                reconciliationRequiredCount: {
                  $sum: { $cond: [
                    { $and: [{ $eq: ["$ownershipType", "vendor"] }, { $not: ["$reconciledVendor"] }] },
                    1, 0,
                  ] },
                },
                unreconciledVendorReceivedPaise: {
                  $sum: { $cond: [
                    { $and: [{ $eq: ["$ownershipType", "vendor"] }, { $not: ["$reconciledVendor"] }] },
                    "$receivedAmountPaise", 0,
                  ] },
                },
                invalidReceiptCount: { $sum: { $cond: ["$validReceipt", 0, 1] } },
              },
            },
            { $project: { _id: 0 } },
          ],
        },
      }
    );

    const [result] = await FulfillmentPayment.aggregate<PaymentFacet>(pipeline)
      .option({ maxTimeMS: 15000 });

    const payments = result?.payments ?? [];
    const totals = result?.summary[0] ?? emptySummary;

    // Reject invalid financial amounts or overflow rather than silently rounding.
    const totalsAreSafe = Object.values(totals).every(
      (value) => Number.isSafeInteger(value) && value >= 0
    );

    if (
      !totalsAreSafe ||
      totals.invalidReceiptCount > 0 ||
      totals.totalReceivedPaise !== totals.platformReceivedPaise + totals.vendorReceivedPaise ||
      totals.vendorReceivedPaise !==
        totals.reconciledCommissionPaise +
        totals.eligibleVendorEarningsPaise +
        totals.unreconciledVendorReceivedPaise
    ) {
      return res.status(409).json({
        success: false,
        code: "PAYMENT_RECONCILIATION_REQUIRED",
        message: "Payment totals require administrative reconciliation.",
      });
    }

    const { invalidReceiptCount: _invalidReceiptCount, ...statistics } = totals;
    const totalPages = Math.ceil(totals.totalPayments / limit);

    return res.status(200).json({
      success: true,
      message: "Confirmed payments retrieved successfully.",
      currency: "INR",
      confirmationEnabled: process.env.COD_PAYMENT_CONFIRMATION_ENABLED === "true",
      payments,
      statistics,
      pagination: {
        currentPage: page,
        limit,
        totalItems: totals.totalPayments,
        totalPages,
        hasNextPage: page < totalPages,
        hasPreviousPage: page > 1,
      },
      filters: {
        search,
        ownershipType: ownershipType ?? null,
        vendorId: vendorId ?? null,
        courierName: courierName?.toLowerCase() ?? null,
        from: from ?? null,
        to: to ?? null,
      },
    });
  } catch (error) {
    console.error("Get admin payments error:", error);

    return res.status(500).json({
      success: false,
      code: "ADMIN_PAYMENTS_FAILED",
      message: "Unable to retrieve confirmed payments.",
    });
  }
};
