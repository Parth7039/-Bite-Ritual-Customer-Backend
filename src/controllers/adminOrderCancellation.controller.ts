import { Response } from "express";
import mongoose from "mongoose";
import { z } from "zod";

import Order from "../models/Order";

import OrderFulfillment from "../models/OrderFulfillment";

import type {
  AuthRequest,
} from "../middleware/auth.middleware";

import {
  cancelOrderAllocation,
  OrderCancellationError,
} from "../utils/orderCancellation";

const objectIdPattern = /^[a-fA-F0-9]{24}$/;

// Cancellation request validation.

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

// PATCH /api/admin/orders/:orderId/fulfillments/:fulfillmentId/cancel

export const cancelAdminFulfillment = async (
  req: AuthRequest,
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

    // Verify administrative permission.

    if (req.role !== "admin") {
      return res.status(403).json({
        success: false,

        code: "ADMIN_ACCESS_REQUIRED",

        message: "Administrator access required.",
      });
    }

    const {
      orderId,
      fulfillmentId,
    } = req.params;

    // Validate request identifiers.

    if (
      typeof orderId !== "string" ||
      !objectIdPattern.test(orderId) ||

      typeof fulfillmentId !== "string" ||
      !objectIdPattern.test(fulfillmentId)
    ) {
      return res.status(400).json({
        success: false,

        code: "INVALID_ORDER_IDENTIFIER",

        message:
          "Invalid order or fulfillment identifier.",
      });
    }

    // Validate cancellation details.

    const validation =
      cancellationSchema.safeParse(
        req.body
      );

    if (!validation.success) {
      return res.status(400).json({
        success: false,

        code: "INVALID_CANCELLATION_REQUEST",

        message:
          "Invalid cancellation details.",

        errors:
          validation.error.flatten().fieldErrors,
      });
    }

    const {
      version,
      reason,
    } = validation.data;

    // Start MongoDB transaction session.

    const session =
      await mongoose.startSession();

    try {
      const result =
        await session.withTransaction(
          async () => {
            // Verify that the fulfillment belongs
            // to the specified platform order.

            const fulfillment =
              await OrderFulfillment.findOne({
                _id: fulfillmentId,

                order: orderId,

                ownershipType: "platform",

                vendor: null,

                sellerKey: "platform",
              }).session(session);

            if (!fulfillment) {
              throw new OrderCancellationError(
                404,

                "ORDER_NOT_FOUND",

                "Platform fulfillment not found."
              );
            }

            // Retrieve the parent order.

            const order =
              await Order.findOne({
                _id: orderId,

                fulfillmentVersion: 1,
              }).session(session);

            if (!order) {
              throw new OrderCancellationError(
                404,

                "ORDER_NOT_FOUND",

                "Order not found."
              );
            }

            // Prevent stale cancellation requests.

            if (
              fulfillment.__v !== version
            ) {
              throw new OrderCancellationError(
                409,

                "ORDER_VERSION_CONFLICT",

                "This order has changed. Refresh and try again."
              );
            }

            // Execute the shared cancellation logic.
            //
            // This handles fulfillment cancellation,
            // stock restoration and amount updates.

            return cancelOrderAllocation(
              order,

              session,

              {
                ownershipType: "platform",

                fulfillmentId:
                  String(fulfillment._id),

                version,

                reason,
              }
            );
          }
        );

      return res.status(200).json({
        success: true,

        message:
          "Platform fulfillment cancelled successfully.",

        order: {
          id: fulfillmentId.toLowerCase(),

          status: "cancelled",
        },

        reconciliation: result,
      });

    } finally {
      await session.endSession();
    }

  } catch (error) {
    // Handle known cancellation errors.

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
      "Admin fulfillment cancellation error:",
      error
    );

    return res.status(500).json({
      success: false,

      code: "ORDER_CANCELLATION_FAILED",

      message:
        "Unable to cancel the fulfillment.",
    });
  }
};