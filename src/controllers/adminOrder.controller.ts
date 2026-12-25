
import { Response } from "express";

import { Types } from "mongoose";

import type {
  PipelineStage,
} from "mongoose";

import { z } from "zod";

import Order from "../models/Order";

import OrderFulfillment, {
  fulfillmentStatuses,
} from "../models/OrderFulfillment";

import FulfillmentPayment from "../models/FulfillmentPayment";
import VendorEarning from "../models/VendorEarning";

import {
  validateFulfillmentAllocation,
  OrderCancellationError,
} from "../utils/orderCancellation";

import Vendor from "../models/Vendor";

import User from "../models/User";

import type {
  AuthRequest,
} from "../middleware/auth.middleware";

// Supported customer order statuses.

const orderStatuses = [
  "placed",
  "payment_confirmed",
  "processing",
  "packed",
  "shipped",
  "out_for_delivery",
  "delivered",
  "cancelled",
  "delivery_failed",
  "returned",
  "refunded",
] as const;

// Supported payment statuses.

const paymentStatuses = [
  "pending",
  "paid",
  "failed",
  "cod_pending",
  "refunded",
] as const;

const objectIdPattern = /^[a-fA-F0-9]{24}$/;

// Convert stored rupee amounts into integer paise.
const paymentAmountPaise = (value: unknown): number | null => {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }

  const scaled = value * 100;
  const rounded = Math.round(scaled);

  return Number.isSafeInteger(rounded) &&
    Math.abs(scaled - rounded) < 1e-8
    ? rounded
    : null;
};

// Validate order listing filters.

const adminOrderQuerySchema = z.object({
  page: z.coerce
    .number()
    .int()
    .min(1)
    .max(10000)
    .default(1),

  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(100)
    .default(20),

  search: z
    .string()
    .trim()
    .max(100)
    .optional(),

  orderStatus: z
    .enum(orderStatuses)
    .optional(),

  fulfillmentStatus: z
    .enum(fulfillmentStatuses)
    .optional(),

  paymentStatus: z
    .enum(paymentStatuses)
    .optional(),

  vendorId: z
    .string()
    .regex(objectIdPattern)
    .optional(),
});

// Escape regular expression characters.

const escapeRegex = (value: string) =>
  value.replace(
    /[.*+?^${}()|[\]\\]/g,
    "\\$&"
  );

// Shared aggregation result types.

interface StatusCount {
  _id: string;

  count: number;
}

interface AdminOrderAggregation {
  orders: Record<string, unknown>[];

  orderStatusCounts: StatusCount[];

  fulfillmentStatusCounts: StatusCount[];
}

// =========================================
// GET /api/admin/orders
// =========================================

export const getAdminOrders = async (
  req: AuthRequest,

  res: Response
) => {
  try {
    const validation =
      adminOrderQuerySchema.safeParse(
        req.query
      );

    if (!validation.success) {
      return res.status(400).json({
        success: false,

        message: "Invalid order filters.",

        errors:
          validation.error.flatten().fieldErrors,
      });
    }

    const {
      page,
      limit,
      search,
      orderStatus,
      fulfillmentStatus,
      paymentStatus,
      vendorId,
    } = validation.data;

    const skip = (page - 1) * limit;

    // Parent order filters.

    const parentFilter:
      Record<string, unknown> = {};

    if (orderStatus) {
      parentFilter.orderStatus =
        orderStatus;
    }

    if (paymentStatus) {
      parentFilter.paymentStatus =
        paymentStatus;
    }

    const pipeline: PipelineStage[] = [
      {
        $match: parentFilter,
      },

      // Retrieve associated seller fulfillments.

      {
        $lookup: {
          from:
            OrderFulfillment.collection.name,

          localField: "_id",

          foreignField: "order",

          pipeline: [
            {
              $project: {
                _id: 1,

                fulfillmentNumber: 1,

                ownershipType: 1,

                vendor: 1,

                subtotal: 1,

                status: 1,
              },
            },
          ],

          as: "fulfillments",
        },
      },
    ];

    // Fulfillment-level filters.

    const fulfillmentFilter:
      Record<string, unknown> = {};

    if (fulfillmentStatus) {
      fulfillmentFilter.status =
        fulfillmentStatus;
    }

    if (vendorId) {
      fulfillmentFilter.ownershipType =
        "vendor";

      fulfillmentFilter.vendor =
        new Types.ObjectId(vendorId);
    }

    // Both fulfillment conditions must
    // match the same seller fulfillment.

    if (
      Object.keys(fulfillmentFilter).length > 0
    ) {
      pipeline.push({
        $match: {
          fulfillments: {
            $elemMatch: fulfillmentFilter,
          },
        },
      });
    }

    // Search customer order numbers
    // and seller fulfillment numbers.

    if (search) {
      const searchRegex = new RegExp(
        escapeRegex(search),
        "i"
      );

      pipeline.push({
        $match: {
          $or: [
            {
              orderNumber: searchRegex,
            },

            {
              "fulfillments.fulfillmentNumber":
                searchRegex,
            },
          ],
        },
      });
    }

    // Return paginated order records and
    // statistics for the matching orders.

    pipeline.push({
      $facet: {
        orders: [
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

          {
            $project: {
              _id: 1,

              orderNumber: 1,

              fulfillmentVersion: 1,

              orderStatus: 1,

              paymentMethod: 1,

              paymentStatus: 1,

              subtotal: 1,

              totalAmount: 1,

              shippingCost: 1,

              discount: 1,

              cancelledSubtotal: {
                $ifNull: [
                  "$cancelledSubtotal",

                  {
                    $cond: [
                      {
                        $eq: [
                          "$orderStatus",
                          "cancelled",
                        ],
                      },

                      "$subtotal",

                      0,
                    ],
                  },
                ],
              },

              remainingAmount: {
                $ifNull: [
                  "$remainingAmount",

                  {
                    $cond: [
                      {
                        $eq: [
                          "$orderStatus",
                          "cancelled",
                        ],
                      },

                      0,

                      "$totalAmount",
                    ],
                  },
                ],
              },

              itemCount: {
                $size: {
                  $ifNull: ["$items", []],
                },
              },

              fulfillmentCount: {
                $size: "$fulfillments",
              },

              fulfillments: 1,

              createdAt: 1,

              updatedAt: 1,
            },
          },
        ],

        orderStatusCounts: [
          {
            $group: {
              _id: "$orderStatus",

              count: {
                $sum: 1,
              },
            },
          },
        ],

        fulfillmentStatusCounts: [
          {
            $unwind: "$fulfillments",
          },

          {
            $group: {
              _id:
                "$fulfillments.status",

              count: {
                $sum: 1,
              },
            },
          },
        ],
      },
    });

    const results =
      await Order.aggregate<AdminOrderAggregation>(
        pipeline
      );

    const result = results[0] ?? {
      orders: [],

      orderStatusCounts: [],

      fulfillmentStatusCounts: [],
    };

    // Calculate pagination information.

    const totalItems =
      result.orderStatusCounts.reduce(
        (total, entry) =>
          total + entry.count,
        0
      );

    const totalPages = Math.max(
      1,
      Math.ceil(totalItems / limit)
    );

    // Build order statistics.

    const orderStatusCounts =
      Object.fromEntries(
        orderStatuses.map(
          (status) => [status, 0]
        )
      ) as Record<
        (typeof orderStatuses)[number],
        number
      >;

    for (const entry of result.orderStatusCounts) {
      if (
        orderStatuses.includes(
          entry._id as
            (typeof orderStatuses)[number]
        )
      ) {
        orderStatusCounts[
          entry._id as
            (typeof orderStatuses)[number]
        ] = entry.count;
      }
    }

    // Build fulfillment statistics.

    const fulfillmentStatusCounts =
      Object.fromEntries(
        fulfillmentStatuses.map(
          (status) => [status, 0]
        )
      ) as Record<
        (typeof fulfillmentStatuses)[number],
        number
      >;

    for (
      const entry of
      result.fulfillmentStatusCounts
    ) {
      if (
        fulfillmentStatuses.includes(
          entry._id as
            (typeof fulfillmentStatuses)[number]
        )
      ) {
        fulfillmentStatusCounts[
          entry._id as
            (typeof fulfillmentStatuses)[number]
        ] = entry.count;
      }
    }

    const totalFulfillments =
      result.fulfillmentStatusCounts.reduce(
        (total, entry) =>
          total + entry.count,
        0
      );

    return res.status(200).json({
      success: true,

      message:
        "Orders retrieved successfully.",

      orders: result.orders,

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

      statistics: {
        totalOrders: totalItems,

        totalFulfillments,

        orderStatusCounts,

        fulfillmentStatusCounts,
      },

      filters: {
        search: search ?? "",

        orderStatus:
          orderStatus ?? null,

        fulfillmentStatus:
          fulfillmentStatus ?? null,

        paymentStatus:
          paymentStatus ?? null,

        vendorId:
          vendorId ?? null,
      },
    });

  } catch (error) {
    console.error(
      "Get admin orders error:",
      error
    );

    return res.status(500).json({
      success: false,

      message:
        "Unable to retrieve orders.",
    });
  }
};

// =========================================
// GET /api/admin/orders/:orderId
// =========================================

export const getAdminOrderById = async (
  req: AuthRequest,

  res: Response
) => {
  try {
    const orderId =
      req.params.orderId;

    if (
      typeof orderId !== "string" ||
      !objectIdPattern.test(orderId)
    ) {
      return res.status(400).json({
        success: false,

        message: "Invalid order identifier.",
      });
    }

    // Retrieve parent order.

    const order = await Order.findById(
      orderId
    ).lean();

    if (!order) {
      return res.status(404).json({
        success: false,

        message: "Order not found.",
      });
    }

    // Retrieve associated customer account.

    const customer = await User.findById(
      order.user
    )
      .select("_id name email")
      .lean();

    // Retrieve seller fulfillment records.

    const fulfillments =
      await OrderFulfillment.find({
        order: order._id,
      })
        .sort({
          createdAt: 1,
          _id: 1,
        })
        .lean();

    // Retrieve associated vendor profiles.

    const vendorIds: Types.ObjectId[] = [];

    for (const fulfillment of fulfillments) {
      if (fulfillment.vendor) {
        vendorIds.push(
          fulfillment.vendor
        );
      }
    }

    const vendors = await Vendor.find({
      _id: {
        $in: vendorIds,
      },
    })
      .select("_id businessName status")
      .lean();

    const vendorMap = new Map<
      string,
      {
        id: string;
        businessName: string;
        status: string;
      }
    >();

    for (const vendor of vendors) {
      vendorMap.set(
        String(vendor._id),

        {
          id: String(vendor._id),

          businessName:
            vendor.businessName,

          status: vendor.status,
        }
      );
    }

    // Determine unallocated items.

    const allocationCounts =
      new Map<string, number>();

    let hasOwnershipMismatch = false;

    const itemMap = new Map(
      order.items.map(
        (item) => [
          item.productId,
          item,
        ]
      )
    );

    for (const fulfillment of fulfillments) {
      for (
        const productId of
        fulfillment.productIds
      ) {
        allocationCounts.set(
          productId,

          (
            allocationCounts.get(
              productId
            ) ?? 0
          ) + 1
        );

        const item = itemMap.get(
          productId
        );

        if (
          !item ||
          item.ownershipType !==
            fulfillment.ownershipType ||
          String(item.vendor ?? "") !==
            String(fulfillment.vendor ?? "")
        ) {
          hasOwnershipMismatch = true;
        }
      }
    }

    const unallocatedItems =
      order.items.filter(
        (item) =>
          !allocationCounts.has(
            item.productId
          )
      );

    const hasDuplicateAllocation =
      Array.from(
        allocationCounts.values()
      ).some((count) => count > 1);

    const isLegacyOrder =
      order.fulfillmentVersion !== 1 &&
      fulfillments.length === 0;

    const allocationStatus =
      isLegacyOrder
        ? "legacy"
        : (
            unallocatedItems.length > 0 ||
            hasDuplicateAllocation ||
            hasOwnershipMismatch ||
            fulfillments.length === 0 ||
            itemMap.size !== order.items.length
          )
          ? "inconsistent"
          : "complete";

    // Read existing COD receipts even when new confirmations are disabled.
    const paymentConfirmationEnabled =
      process.env.COD_PAYMENT_CONFIRMATION_ENABLED === "true";

    const fulfillmentIds = fulfillments.map((fulfillment) => fulfillment._id);

    const paymentReceipts = fulfillmentIds.length
      ? await FulfillmentPayment.find({
          $or: [
            { order: order._id },
            { fulfillment: { $in: fulfillmentIds } },
          ],
        })
          .select(
            "_id order fulfillment vendor ownershipType currency paymentMethod " +
            "expectedAmountPaise receivedAmountPaise courierName " +
            "remittanceReference remittanceLineReference receivedAt confirmedAt notes"
          )
          .lean()
      : [];

    const vendorEarnings = paymentConfirmationEnabled && fulfillmentIds.length
      ? await VendorEarning.find({
          fulfillment: { $in: fulfillmentIds },
        })
          .select("order fulfillment vendor calculationVersion currency status grossAmountPaise")
          .lean()
      : [];

    // Reuse the mutation endpoint's allocation validation.
    // This is a read-only preview; the POST endpoint validates again.
    let hasValidPaymentAllocation = false;

    if (order.fulfillmentVersion === 1 && allocationStatus === "complete") {
      try {
        validateFulfillmentAllocation(
          Order.hydrate(order),
          fulfillments.map((fulfillment) => OrderFulfillment.hydrate(fulfillment))
        );
        hasValidPaymentAllocation = true;
      } catch (error) {
        if (!(error instanceof OrderCancellationError)) {
          throw error;
        }
      }
    }

    const subtotalPaise = paymentAmountPaise(order.subtotal);
    const hasSupportedOrderAmounts =
      order.shippingCost === 0 &&
      order.discount === 0 &&
      subtotalPaise !== null &&
      subtotalPaise === paymentAmountPaise(order.totalAmount);

    const fulfillmentIdSet = new Set(fulfillmentIds.map(String));
    const hasOrphanReceipt = paymentReceipts.some(
      (payment) =>
        String(payment.order) !== String(order._id) ||
        !fulfillmentIdSet.has(String(payment.fulfillment))
    );

    // Prepare fulfillment response.

    const sellerFulfillments =
      fulfillments.map(
        (fulfillment) => {
          const vendor =
            fulfillment.vendor
              ? vendorMap.get(
                  String(
                    fulfillment.vendor
                  )
                ) ?? null
              : null;

          const productIds = new Set(
            fulfillment.productIds
          );

          const items = order.items
            .filter(
              (item) =>
                productIds.has(
                  item.productId
                )
            )
            .map((item) => ({
              productId:
                item.productId,

              name: item.name,

              slug: item.slug,

              image:
                item.image ?? null,

              quantity:
                item.quantity,

              unitPrice:
                item.unitPrice,

              totalPrice:
                item.totalPrice,

              commissionRate:
                item.commissionRate ?? null,
            }));

          // Prepare read-only COD confirmation state for this seller.
          const fulfillmentId = String(fulfillment._id);
          const expectedAmountPaise = paymentAmountPaise(fulfillment.subtotal);

          const matchingPayments = paymentReceipts.filter(
            (payment) => String(payment.fulfillment) === fulfillmentId
          );
          const existingPayment = matchingPayments[0];

          const validReceipt =
            matchingPayments.length === 1 &&
            existingPayment !== undefined &&
            String(existingPayment.order) === String(order._id) &&
            existingPayment.ownershipType === fulfillment.ownershipType &&
            String(existingPayment.vendor ?? "") === String(fulfillment.vendor ?? "") &&
            existingPayment.currency === "INR" &&
            existingPayment.paymentMethod === "cod" &&
            expectedAmountPaise !== null &&
            expectedAmountPaise > 0 &&
            existingPayment.expectedAmountPaise === expectedAmountPaise &&
            existingPayment.receivedAmountPaise === expectedAmountPaise;

          const receipt = validReceipt && existingPayment
            ? {
                id: String(existingPayment._id),
                currency: existingPayment.currency,
                expectedAmountPaise: existingPayment.expectedAmountPaise,
                receivedAmountPaise: existingPayment.receivedAmountPaise,
                courierName: existingPayment.courierName,
                remittanceReference: existingPayment.remittanceReference,
                remittanceLineReference: existingPayment.remittanceLineReference,
                receivedAt: existingPayment.receivedAt,
                confirmedAt: existingPayment.confirmedAt,
                notes: existingPayment.notes ?? null,
              }
            : null;

          const hasValidOwnership =
            fulfillment.ownershipType === "vendor"
              ? Boolean(fulfillment.vendor) &&
                fulfillment.sellerKey === `vendor:${String(fulfillment.vendor)}`
              : fulfillment.ownershipType === "platform" &&
                fulfillment.vendor == null &&
                fulfillment.sellerKey === "platform";

          const matchingEarnings = vendorEarnings.filter(
            (earning) => String(earning.fulfillment) === fulfillmentId
          );
          const earning = matchingEarnings[0];

          const hasValidVendorEarning =
            fulfillment.ownershipType !== "vendor" ||
            (
              matchingEarnings.length === 1 &&
              earning !== undefined &&
              String(earning.order) === String(order._id) &&
              String(earning.vendor) === String(fulfillment.vendor) &&
              earning.currency === "INR" &&
              earning.calculationVersion === 1 &&
              earning.status === "pending_collection" &&
              earning.grossAmountPaise === expectedAmountPaise
            );

          let reason: string | null = null;

          if (matchingPayments.length > 0) {
            reason = receipt
              ? "Payment already confirmed."
              : "Payment records require administrative reconciliation.";
          } else if (!paymentConfirmationEnabled) {
            reason = "COD payment confirmation is currently disabled.";
          } else if (
            order.fulfillmentVersion !== 1 ||
            order.paymentMethod !== "cod" ||
            !["pending", "cod_pending"].includes(order.paymentStatus) ||
            ["cancelled", "returned", "refunded"].includes(order.orderStatus)
          ) {
            reason = "This order is not eligible for payment confirmation.";
          } else if (
            !hasValidPaymentAllocation ||
            !hasSupportedOrderAmounts ||
            !hasValidOwnership ||
            hasOrphanReceipt
          ) {
            reason = "This order requires administrative reconciliation.";
          } else if (
            fulfillment.status !== "delivered" ||
            !fulfillment.deliveredAt ||
            !fulfillment.courierName?.trim()
          ) {
            reason = "Delivery and courier information are required.";
          } else if (expectedAmountPaise === null || expectedAmountPaise <= 0) {
            reason = "The fulfillment amount is invalid.";
          } else if (
            !Number.isSafeInteger(fulfillment.__v) ||
            fulfillment.__v < 0 ||
            fulfillment.__v >= Number.MAX_SAFE_INTEGER
          ) {
            reason = "The fulfillment version is invalid.";
          } else if (!hasValidVendorEarning) {
            reason = "Vendor earnings require administrative reconciliation.";
          }

          return {
            id: String(
              fulfillment._id
            ),

            paymentConfirmation: {
              enabled: paymentConfirmationEnabled,
              canConfirm: reason === null,
              expectedAmountPaise,
              reason,
              receipt,
            },

            fulfillmentNumber:
              fulfillment.fulfillmentNumber,

            sellerKey:
              fulfillment.sellerKey,

            sellerName:
              fulfillment.ownershipType ===
              "platform"
                ? "Bite Ritual"
                : vendor?.businessName ??
                  "Unknown vendor",

            ownershipType:
              fulfillment.ownershipType,

            vendor,

            status:
              fulfillment.status,

            subtotal:
              fulfillment.subtotal,

            items,

            courierName:
              fulfillment.courierName ??
              null,

            trackingNumber:
              fulfillment.trackingNumber ??
              null,

            trackingUrl:
              fulfillment.trackingUrl ??
              null,

            shippedAt:
              fulfillment.shippedAt ??
              null,

            deliveredAt:
              fulfillment.deliveredAt ??
              null,

            cancelledAt:
              fulfillment.cancelledAt ??
              null,

            cancellationReason:
              fulfillment.cancellationReason ??
              null,

            trackingHistory:
              fulfillment.trackingHistory,

            createdAt:
              fulfillment.createdAt,

            updatedAt:
              fulfillment.updatedAt,

            version:
              fulfillment.__v,
          };
        }
      );

    // Preserve original amounts while
    // returning cancellation adjustments.

    const cancelledSubtotal =
      order.cancelledSubtotal ??
      (
        order.orderStatus === "cancelled"
          ? order.subtotal
          : 0
      );

    const remainingAmount =
      order.remainingAmount ??
      (
        order.orderStatus === "cancelled"
          ? 0
          : order.totalAmount
      );

    return res.status(200).json({
      success: true,

      message:
        "Order retrieved successfully.",

      order: {
        id: String(order._id),

        orderNumber:
          order.orderNumber,

        fulfillmentVersion:
          order.fulfillmentVersion ??
          null,

        allocationStatus,

        customer: customer
          ? {
              id: String(customer._id),

              name: customer.name,

              email: customer.email,
            }
          : null,

        shippingAddress:
          order.shippingAddress,

        items:
          order.items,

        subtotal:
          order.subtotal,

        shippingCost:
          order.shippingCost,

        discount:
          order.discount,

        totalAmount:
          order.totalAmount,

        cancelledSubtotal,

        remainingAmount,

        paymentMethod:
          order.paymentMethod,

        paymentStatus:
          order.paymentStatus,

        orderStatus:
          order.orderStatus,

        trackingHistory:
          order.trackingHistory,

        // Historical order shipment details.

        courierName:
          order.courierName ?? null,

        trackingNumber:
          order.trackingNumber ?? null,

        trackingUrl:
          order.trackingUrl ?? null,

        fulfillments:
          sellerFulfillments,

        unallocatedItems,

        createdAt:
          order.createdAt,

        updatedAt:
          order.updatedAt,
      },
    });

  } catch (error) {
    console.error(
      "Get admin order details error:",
      error
    );

    return res.status(500).json({
      success: false,

      message:
        "Unable to retrieve order details.",
    });
  }
};
