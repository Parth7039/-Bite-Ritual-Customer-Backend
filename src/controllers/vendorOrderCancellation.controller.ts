import { Response } from "express";

import mongoose from "mongoose";

import { z } from "zod";

import Order from "../models/Order";

import OrderFulfillment from "../models/OrderFulfillment";

import type {
  VendorRequest,
} from "../middleware/vendor.middleware";

import {
  cancelOrderAllocation,
  OrderCancellationError,
} from "../utils/orderCancellation";

// Validate cancellation request.

const cancellationSchema = z.object({
  version: z
    .number()
    .int()
    .nonnegative()
    .max(Number.MAX_SAFE_INTEGER - 1),

  reason: z
    .string()
    .trim()
    .min(10)
    .max(500),
}).strict();

// PATCH /api/vendor/orders/:fulfillmentId/cancel

export const cancelVendorOrder = async (
  req: VendorRequest,
  res: Response
) => {
  if (!req.userId) {
    return res.status(401).json({
      success: false,

      message: "Authentication required.",
    });
  }

  if (req.role !== "vendor") {
    return res.status(403).json({
      success: false,

      message: "Vendor access required.",
    });
  }

  const context = req.vendorContext;

  if (!context) {
    return res.status(500).json({
      success: false,

      message:
        "Unable to verify vendor ownership.",
    });
  }

  const fulfillmentId =
    req.params.fulfillmentId;

  if (
    typeof fulfillmentId !== "string" ||
    !/^[a-fA-F0-9]{24}$/.test(
      fulfillmentId
    )
  ) {
    return res.status(400).json({
      success: false,

      code: "INVALID_FULFILLMENT_ID",

      message: "Invalid order identifier.",
    });
  }

  const validation =
    cancellationSchema.safeParse(
      req.body
    );

  if (!validation.success) {
    return res.status(400).json({
      success: false,

      code: "INVALID_CANCELLATION_REQUEST",

      message:
        "Provide a valid cancellation reason.",

      errors:
        validation.error.flatten().fieldErrors,
    });
  }

  const {
    version,
    reason,
  } = validation.data;

  const vendorId =
    String(context.vendorId);

  const session =
    await mongoose.startSession();

  try {
    await session.withTransaction(
      async () => {
        // Verify fulfillment ownership.

        const fulfillment =
          await OrderFulfillment.findOne({
            _id: fulfillmentId,

            ownershipType: "vendor",

            vendor: vendorId,
          }).session(session);

        if (!fulfillment) {
          throw new OrderCancellationError(
            404,
            "ORDER_NOT_FOUND",
            "Order not found."
          );
        }

        // Retrieve associated parent order.

        const order = await Order.findById(
          fulfillment.order
        ).session(session);

        if (!order) {
          throw new OrderCancellationError(
            409,
            "ORDER_FULFILLMENT_INCONSISTENT",
            "The associated customer order could not be verified."
          );
        }

        // Cancel this vendor's fulfillment only.

        await cancelOrderAllocation(
          order,

          session,

          {
            fulfillmentId: String(
              fulfillment._id
            ),

            vendorId,

            version,

            reason,
          }
        );
      }
    );

    return res.status(200).json({
      success: true,

      message:
        "Order cancelled and inventory restored successfully.",

      order: {
        id: fulfillmentId,

        status: "cancelled",
      },
    });

  } catch (error: unknown) {
    if (
      error instanceof OrderCancellationError
    ) {
      return res.status(
        error.statusCode
      ).json({
        success: false,

        code: error.code,

        message: error.message,
      });
    }

    console.error(
      "Vendor order cancellation error:",
      error
    );

    return res.status(500).json({
      success: false,

      code: "ORDER_CANCELLATION_FAILED",

      message:
        "Unable to cancel the order. Please try again.",
    });

  } finally {
    await session.endSession();
  }
};