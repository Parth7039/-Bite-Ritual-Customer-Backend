import { Response } from "express";
import { z } from "zod";

import OrderFulfillment from "../models/OrderFulfillment";

import type {
  FulfillmentStatus,
} from "../models/OrderFulfillment";

import type {
  VendorRequest,
} from "../middleware/vendor.middleware";

const objectIdPattern = /^[a-fA-F0-9]{24}$/;

// Document version validation.

const versionSchema = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER - 1);

// Validate external tracking URLs.

const trackingUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine((value) => {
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
  }, {
    message: "Enter a valid HTTPS tracking URL.",
  });

// Regular status update request.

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

// Shipment request.
// Courier and tracking number are mandatory.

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

// Allowed previous statuses.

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

// Server-controlled tracking messages.

const statusDescriptions: Record<
  UpdatedStatus,
  string
> = {
  processing:
    "The vendor has started processing your order.",

  packed:
    "Your order has been packed and is ready for shipment.",

  shipped:
    "The vendor has marked your order as shipped.",

  out_for_delivery:
    "Your order has been reported as out for delivery.",

  delivered:
    "The vendor has reported your order as delivered.",

  delivery_failed:
    "The vendor has reported an unsuccessful delivery attempt.",
};

// Successful operation messages.

const successMessages: Record<
  UpdatedStatus,
  string
> = {
  processing:
    "Order processing started successfully.",

  packed:
    "Order marked as packed successfully.",

  shipped:
    "Shipment details saved and order marked as shipped.",

  out_for_delivery:
    "Order marked as out for delivery.",

  delivered:
    "Order marked as delivered.",

  delivery_failed:
    "Delivery failure recorded successfully.",
};

// PATCH /api/vendor/orders/:fulfillmentId/status

export const updateVendorOrderStatus = async (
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

    const fulfillmentId =
      req.params.fulfillmentId;

    // Validate order identifier.

    if (
      typeof fulfillmentId !== "string" ||
      !objectIdPattern.test(fulfillmentId)
    ) {
      return res.status(400).json({
        success: false,
        code: "INVALID_FULFILLMENT_ID",
        message: "Invalid order identifier.",
      });
    }

    // Validate request data.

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

    const vendorId = context.vendorId;

    const now = new Date();

    // Restrict access to the owning vendor.

    const ownershipFilter = {
      _id: fulfillmentId,

      ownershipType: "vendor" as const,

      vendor: vendorId,
    };

    // Generate shipment-specific fields.

    const shipmentFields =
      payload.status === "shipped"
        ? {
            courierName: payload.courierName,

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

    // Atomically update fulfillment.

    const updatedOrder =
      await OrderFulfillment.findOneAndUpdate(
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
        }
      )
        .select(
          "_id status __v updatedAt"
        )
        .lean();

    // Handle missing orders,
    // invalid states and version conflicts.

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

          message: "Order not found.",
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
    console.error(
      "Update vendor order status error:",
      error
    );

    return res.status(500).json({
      success: false,

      code: "ORDER_STATUS_UPDATE_FAILED",

      message:
        "Unable to update the order status.",
    });
  }
};