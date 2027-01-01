import { Response } from "express";
import mongoose from "mongoose";
import { z } from "zod";

import type { QueryFilter } from "mongoose";

import Order from "../models/Order";

import {
  OnlineFulfillmentPaymentError,
  validateOnlineFulfillmentPayment,
} from "../utils/validateOnlineFulfillmentPayment";

import OrderFulfillment, {
  type IOrderFulfillment,
  type FulfillmentStatus,
} from "../models/OrderFulfillment";

import type {
  VendorRequest,
} from "../middleware/vendor.middleware";

class FulfillmentParentUnavailableError extends Error {}

type FulfillmentManager = "admin" | "vendor";

const objectIdPattern = /^[a-fA-F0-9]{24}$/;

// Document version validation.

const versionSchema = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER - 1);

// Tracking URL validation.

const trackingUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine(
    (value) => {
      try {
        const url = new URL(value);

        return (
          url.protocol === "https:" &&
          Boolean(url.hostname) &&
          !url.username &&
          !url.password
        );
      } catch {
        return false;
      }
    },
    {
      message: "Enter a valid HTTPS tracking URL.",
    }
  );

// Standard status updates.

const standardStatusSchema = z.object({
  status: z.enum([
    "processing",
    "packed",
    "out_for_delivery",
    "delivered",
    "delivery_failed",
  ]),

  version: versionSchema,
}).strict();

// Shipment details.

const shipmentStatusSchema = z.object({
  status: z.literal("shipped"),

  version: versionSchema,

  courierName: z
    .string()
    .trim()
    .min(2)
    .max(80),

  trackingNumber: z
    .string()
    .trim()
    .min(1)
    .max(100),

  trackingUrl: trackingUrlSchema.optional(),
}).strict();

const updateOrderStatusSchema = z.union([
  standardStatusSchema,
  shipmentStatusSchema,
]);

type StatusUpdate = z.infer<
  typeof updateOrderStatusSchema
>;

type UpdatedStatus = StatusUpdate["status"];

// Allowed fulfillment transitions.

const previousStatuses: Record<
  UpdatedStatus,
  FulfillmentStatus[]
> = {
  processing: ["placed"],

  packed: ["processing"],

  shipped: ["packed"],

  out_for_delivery: [
    "shipped",
    "delivery_failed",
  ],

  delivered: [
    "shipped",
    "out_for_delivery",
  ],

  delivery_failed: [
    "shipped",
    "out_for_delivery",
  ],
};

// Generate customer-facing tracking messages.

const getStatusDescriptions = (
  manager: FulfillmentManager
): Record<UpdatedStatus, string> => {
  const seller =
    manager === "admin"
      ? "Bite Ritual"
      : "The vendor";

  return {
    processing:
      `${seller} has started processing your shipment.`,

    packed:
      "Your products have been packed and are ready for shipment.",

    shipped:
      `${seller} has marked your shipment as shipped.`,

    out_for_delivery:
      "Your shipment has been reported as out for delivery.",

    delivered:
      `${seller} has reported your shipment as delivered.`,

    delivery_failed:
      `${seller} has reported an unsuccessful delivery attempt.`,
  };
};

const successMessages: Record<
  UpdatedStatus,
  string
> = {
  processing:
    "Order processing started successfully.",

  packed:
    "Order marked as packed successfully.",

  shipped:
    "Shipment details saved successfully.",

  out_for_delivery:
    "Order marked as out for delivery.",

  delivered:
    "Order marked as delivered.",

  delivery_failed:
    "Delivery failure recorded successfully.",
};

// Create a role-specific fulfillment handler.
//
// The manager role is determined by the server,
// never by the client's request body.

export const createFulfillmentStatusHandler = (
  manager: FulfillmentManager
) => {
  return async (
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

      if (req.role !== manager) {
        return res.status(403).json({
          success: false,

          code:
            manager === "admin"
              ? "ADMIN_ACCESS_REQUIRED"
              : "VENDOR_ACCESS_REQUIRED",

          message: "Access denied.",
        });
      }

      // Validate fulfillment identifier.

      const fulfillmentId =
        req.params.fulfillmentId;

      if (
        typeof fulfillmentId !== "string" ||
        !objectIdPattern.test(fulfillmentId)
      ) {
        return res.status(400).json({
          success: false,

          code: "INVALID_FULFILLMENT_ID",

          message: "Invalid fulfillment identifier.",
        });
      }

      // Validate request body.

      const validation =
        updateOrderStatusSchema.safeParse(
          req.body
        );

      if (!validation.success) {
        return res.status(400).json({
          success: false,

          code: "INVALID_STATUS_REQUEST",

          message:
            "Invalid order status or shipment details.",

          errors:
            validation.error.flatten().fieldErrors,
        });
      }

      const payload = validation.data;

      const { status, version } = payload;

      // Build role-specific ownership filter.

      const ownershipFilter:
        QueryFilter<IOrderFulfillment> = {
          _id: fulfillmentId,
        };

      // Vendor can only update owned fulfillments.

      if (manager === "vendor") {
        const context = req.vendorContext;

        if (!context) {
          return res.status(500).json({
            success: false,

            code: "VENDOR_CONTEXT_MISSING",

            message:
              "Unable to verify vendor ownership.",
          });
        }

        ownershipFilter.ownershipType =
          "vendor";

        ownershipFilter.vendor =
          context.vendorId;
      }

      // Admin can only update platform fulfillments.

      if (manager === "admin") {
        const orderId = req.params.orderId;

        if (
          typeof orderId !== "string" ||
          !objectIdPattern.test(orderId)
        ) {
          return res.status(400).json({
            success: false,

            code: "INVALID_ORDER_ID",

            message: "Invalid order identifier.",
          });
        }

        // Verify that the parent is a modern order.

        const parentOrder = await Order.exists({
          _id: orderId,

          fulfillmentVersion: 1,

          orderStatus: {
            $nin: [
              "cancelled",
              "refunded",
              "returned",
            ],
          },
        });

        if (!parentOrder) {
          return res.status(404).json({
            success: false,

            code: "ORDER_NOT_AVAILABLE",

            message:
              "Order is unavailable for fulfillment management.",
          });
        }

        ownershipFilter.order = orderId;

        ownershipFilter.ownershipType =
          "platform";

        ownershipFilter.vendor = null;

        ownershipFilter.sellerKey =
          "platform";
      }

      const now = new Date();

      // Generate shipment-specific fields.

      const shipmentFields =
        payload.status === "shipped"
          ? {
              courierName:
                payload.courierName,

              trackingNumber:
                payload.trackingNumber,

              ...(payload.trackingUrl
                ? {
                    trackingUrl:
                      payload.trackingUrl,
                  }
                : {}),

              shippedAt: now,
            }
          : {};

      // Record delivery timestamp.

      const deliveryFields =
        status === "delivered"
          ? {
              deliveredAt: now,
            }
          : {};

      const statusDescriptions =
        getStatusDescriptions(manager);

      // Atomically verify ownership,
      // previous status and document version.

      const updatedOrder = await (async () => {
        const session = await mongoose.startSession();

        try {
          return await session.withTransaction(async () => {
            // Check ownership and original state before reading payment evidence.
            const existing = await OrderFulfillment.findOne({
              ...ownershipFilter,
              status: { $in: previousStatuses[status] },
              __v: version,
            }).select("order").session(session);

            if (!existing) return null;

            const parent = await Order.findById(existing.order).session(session);

            if (!parent) {
              throw new FulfillmentParentUnavailableError();
            }

            if (parent.paymentMethod === "razorpay") {
              await validateOnlineFulfillmentPayment(parent, session);
            }

            // Existing COD status transitions remain unchanged.
            return await OrderFulfillment.findOneAndUpdate(
                {
                  ...ownershipFilter,

                  status: {
                    $in: previousStatuses[status],
                  },

                  __v: version,
                },

                {
                  $set: {
                    status,

                    ...shipmentFields,

                    ...deliveryFields,
                  },

                  ...(payload.status === "shipped" &&
                  !payload.trackingUrl
                    ? {
                        $unset: {
                          trackingUrl: 1,
                        },
                      }
                    : {}),

                  $push: {
                    trackingHistory: {
                      status,

                      description:
                        statusDescriptions[status],

                      timestamp: now,
                    },
                  },

                  $inc: {
                    __v: 1,
                  },
                },

                {
                  new: true,

                  runValidators: true,
                  session,
                }
              )
                .select("_id status __v updatedAt")
                .lean();
          }, {
            readConcern: { level: "snapshot" },
            writeConcern: { w: "majority" },
          });
        } finally {
          await session.endSession();
        }
      })();

      // Handle conflicts or unavailable fulfillments.

      if (!updatedOrder) {
        const existingOrder =
          await OrderFulfillment.findOne(
            ownershipFilter
          )
            .select("_id status __v")
            .lean();

        if (!existingOrder) {
          return res.status(404).json({
            success: false,

            code: "ORDER_NOT_FOUND",

            message: "Fulfillment not found.",
          });
        }

        if (existingOrder.__v !== version) {
          return res.status(409).json({
            success: false,

            code: "ORDER_VERSION_CONFLICT",

            message:
              "This order has changed. Refresh and try again.",
          });
        }

        return res.status(409).json({
          success: false,

          code: "INVALID_ORDER_TRANSITION",

          message:
            "This status update is not allowed for the current order status.",
        });
      }

      return res.status(200).json({
        success: true,

        message: successMessages[status],

        order: {
          id: String(updatedOrder._id),

          status: updatedOrder.status,

          version: updatedOrder.__v,

          updatedAt: updatedOrder.updatedAt,
        },
      });

    } catch (error) {
      if (error instanceof FulfillmentParentUnavailableError) {
        return res.status(409).json({
          success: false,
          code: "ORDER_NOT_AVAILABLE",
          message: "The parent order is unavailable for fulfillment management.",
        });
      }

      if (error instanceof OnlineFulfillmentPaymentError) {
        return res.status(409).json({
          success: false,
          code: "ONLINE_FULFILLMENT_RECONCILIATION_REQUIRED",
          message: error.message,
        });
      }

      console.error(
        `${manager} fulfillment status error:`,
        error
      );

      return res.status(500).json({
        success: false,

        code: "ORDER_STATUS_UPDATE_FAILED",

        message:
          "Unable to update the fulfillment status.",
      });
    }
  };
};
