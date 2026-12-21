import { Response } from "express";
import { z } from "zod";

import OrderFulfillment from "../models/OrderFulfillment";

import type {
  VendorRequest,
} from "../middleware/vendor.middleware";

const objectIdPattern = /^[a-fA-F0-9]{24}$/;

// Only these two status updates are currently supported.

const updateOrderStatusSchema = z
  .object({
    status: z.enum([
      "processing",
      "packed",
    ]),

    version: z.number()
      .int()
      .nonnegative()
      .max(Number.MAX_SAFE_INTEGER - 1),
  })
  .strict();

// Define the required previous status.

const previousStatus = {
  processing: "placed",
  packed: "processing",
} as const;

// Generate server-controlled tracking descriptions.

const statusDescriptions = {
  processing:
    "The vendor has started processing your order.",

  packed:
    "Your order has been packed and is ready for shipment.",
} as const;

// PATCH /api/vendor/orders/:fulfillmentId/status

export const updateVendorOrderStatus = async (
  req: VendorRequest,
  res: Response
) => {
  try {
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

    const fulfillmentId = req.params.fulfillmentId;

    // Validate the fulfillment identifier.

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

    // Validate the request body.

    const validation =
      updateOrderStatusSchema.safeParse(
        req.body
      );

    if (!validation.success) {
      return res.status(400).json({
        success: false,

        code: "INVALID_STATUS_REQUEST",

        message: "Invalid order status update.",

        errors:
          validation.error.flatten().fieldErrors,
      });
    }

    const { status, version } =
      validation.data;

    const vendorId = context.vendorId;

    // Restrict the operation to this vendor.

    const ownershipFilter = {
      _id: fulfillmentId,

      ownershipType: "vendor" as const,

      vendor: vendorId,
    };

    const requiredStatus =
      previousStatus[status];

    const now = new Date();

    // Atomically update the status, tracking history
    // and document version.

    const updatedOrder =
      await OrderFulfillment.findOneAndUpdate(
        {
          ...ownershipFilter,

          status: requiredStatus,

          __v: version,
        },

        {
          $set: {
            status,
          },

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
        .select("_id status __v updatedAt")
        .lean();

    // No document matched the atomic update.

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

      message:
        status === "processing"
          ? "Order processing started successfully."
          : "Order marked as packed successfully.",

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