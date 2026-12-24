import { Response } from "express";
import mongoose from "mongoose";
import { z } from "zod";

import Order from "../models/Order";
import OrderFulfillment from "../models/OrderFulfillment";
import FulfillmentPayment from "../models/FulfillmentPayment";

import {
  reconcileVendorEarningsForOrder,
} from "../utils/vendorEarningReconciliation";

import type {
  AuthRequest,
} from "../middleware/auth.middleware";

import {
  reconcileCodOrderPaymentStatus,
  CodPaymentReconciliationError,
} from "../utils/codPaymentReconciliation";

import {
  validateFulfillmentAllocation,
  OrderCancellationError,
} from "../utils/orderCancellation";

const objectIdPattern =
  /^[a-fA-F0-9]{24}$/;

// Payment confirmation validation.

const confirmationSchema = z.object({
  version: z
    .number()
    .int()
    .nonnegative()
    .max(Number.MAX_SAFE_INTEGER - 1),

  receivedAmountPaise: z
    .number()
    .int()
    .positive()
    .max(Number.MAX_SAFE_INTEGER),

  remittanceReference: z
    .string()
    .trim()
    .min(1)
    .max(150),

  remittanceLineReference: z
    .string()
    .trim()
    .min(1)
    .max(150),

  receivedAt: z.iso.datetime({
    offset: true,
  }),

  notes: z
    .string()
    .trim()
    .max(1000)
    .optional(),
}).strict();

// Structured payment confirmation errors.

class PaymentConfirmationError extends Error {
  constructor(
    public statusCode: number,

    public code: string,

    message: string
  ) {
    super(message);

    this.name =
      "PaymentConfirmationError";
  }
}

// Convert monetary values to paise.

const toPaise = (
  value: number
): number => {
  const scaled = value * 100;

  const rounded = Math.round(scaled);

  if (
    !Number.isFinite(value) ||

    value < 0 ||

    !Number.isSafeInteger(rounded) ||

    Math.abs(scaled - rounded) >= 1e-8
  ) {
    throw new PaymentConfirmationError(
      409,

      "INVALID_ORDER_AMOUNT",

      "Order amounts require reconciliation."
    );
  }

  return rounded;
};

// Confirm that mandatory unique indexes exist.

const verifyPaymentIndexes = async () => {
  try {
    const indexes =
      await FulfillmentPayment.collection.indexes();

    const fulfillmentIndexExists =
      indexes.some(
        (index) =>
          index.unique === true &&

          Object.keys(index.key).length === 1 &&

          index.key.fulfillment === 1 &&

          !index.sparse &&

          !index.partialFilterExpression
      );

    const remittanceIndexExists =
      indexes.some(
        (index) =>
          index.unique === true &&

          Object.keys(index.key).length === 3 &&

          index.key.courierName === 1 &&

          index.key.remittanceReference === 1 &&

          index.key.remittanceLineReference === 1 &&

          !index.sparse &&

          !index.partialFilterExpression
      );

    if (
      !fulfillmentIndexExists ||
      !remittanceIndexExists
    ) {
      throw new Error(
        "Required payment indexes are missing."
      );
    }

  } catch {
    throw new PaymentConfirmationError(
      503,

      "PAYMENT_STORAGE_NOT_READY",

      "Payment confirmation storage is not ready."
    );
  }
};

// POST /api/admin/orders/:orderId/fulfillments/:fulfillmentId/payment-confirmation

export const confirmFulfillmentPayment =
  async (
    req: AuthRequest,

    res: Response
  ) => {

    try {
      // Verify administrative access.

      if (!req.userId) {
        return res.status(401).json({
          success: false,

          message: "Authentication required.",
        });
      }

      if (req.role !== "admin") {
        return res.status(403).json({
          success: false,

          message:
            "Administrator access required.",
        });
      }

      // Feature flag protection.

      if (
        process.env.COD_PAYMENT_CONFIRMATION_ENABLED !==
        "true"
      ) {
        return res.status(503).json({
          success: false,

          code:
            "PAYMENT_CONFIRMATION_DISABLED",

          message:
            "Payment confirmation is currently disabled.",
        });
      }

      const adminId = req.userId;

      const {
        orderId,
        fulfillmentId,
      } = req.params;

      // Validate identifiers.

      if (
        typeof orderId !== "string" ||

        !objectIdPattern.test(orderId) ||

        typeof fulfillmentId !== "string" ||

        !objectIdPattern.test(fulfillmentId)
      ) {
        return res.status(400).json({
          success: false,

          message:
            "Invalid order or fulfillment identifier.",
        });
      }

      // Validate payment confirmation request.

      const validation =
        confirmationSchema.safeParse(
          req.body
        );

      if (!validation.success) {
        return res.status(400).json({
          success: false,

          code:
            "INVALID_PAYMENT_CONFIRMATION",

          message:
            "Invalid payment confirmation details.",

          errors:
            validation.error.flatten().fieldErrors,
        });
      }

      const payload = validation.data;

      const receivedAt = new Date(
        payload.receivedAt
      );

      if (
        !Number.isFinite(
          receivedAt.getTime()
        ) ||

        receivedAt.getTime() > Date.now()
      ) {
        return res.status(400).json({
          success: false,

          message:
            "Payment receipt date cannot be in the future.",
        });
      }

      // Ensure duplicate prevention indexes
      // are active before accepting confirmations.

      await verifyPaymentIndexes();

      const session =
        await mongoose.startSession();

      try {
        const payment =
          await session.withTransaction(
            async () => {

              // Retrieve parent order.

              const order =
                await Order.findById(
                  orderId
                ).session(session);

              if (!order) {
                throw new PaymentConfirmationError(
                  404,

                  "ORDER_NOT_FOUND",

                  "Order not found."
                );
              }

              // Only modern COD orders.

              if (
                order.fulfillmentVersion !== 1 ||

                order.paymentMethod !== "cod" ||

                ![
                  "pending",
                  "cod_pending",
                ].includes(order.paymentStatus) ||

                [
                  "cancelled",
                  "returned",
                  "refunded",
                ].includes(order.orderStatus)
              ) {
                throw new PaymentConfirmationError(
                  409,

                  "ORDER_NOT_ELIGIBLE",

                  "This order is not eligible for payment confirmation."
                );
              }

              // No shipping or discount allocation yet.

              if (
                order.shippingCost !== 0 ||

                order.discount !== 0 ||

                toPaise(order.subtotal) !==
                  toPaise(order.totalAmount)
              ) {
                throw new PaymentConfirmationError(
                  409,

                  "RECONCILIATION_REQUIRED",

                  "This order requires additional amount reconciliation."
                );
              }

              // Retrieve and validate all fulfillments.

              const fulfillments =
                await OrderFulfillment.find({
                  order: order._id,
                }).session(session);

              validateFulfillmentAllocation(
                order,

                fulfillments
              );

              // Identify selected fulfillment.

              const fulfillment =
                fulfillments.find(
                  (item) =>
                    String(item._id) ===
                      fulfillmentId.toLowerCase()
                );

              if (!fulfillment) {
                throw new PaymentConfirmationError(
                  404,

                  "FULFILLMENT_NOT_FOUND",

                  "Fulfillment not found."
                );
              }

              // Check for existing payment receipt.

              const existingPayment =
                await FulfillmentPayment.findOne({
                  fulfillment:
                    fulfillment._id,
                }).session(session);

              if (existingPayment) {
                throw new PaymentConfirmationError(
                  409,

                  "PAYMENT_ALREADY_CONFIRMED",

                  "Payment has already been confirmed."
                );
              }

              // Confirm delivery eligibility.

              if (
                fulfillment.status !== "delivered" ||

                !fulfillment.deliveredAt ||

                !fulfillment.courierName
              ) {
                throw new PaymentConfirmationError(
                  409,

                  "FULFILLMENT_NOT_DELIVERED",

                  "Only delivered fulfillments with courier information can be confirmed."
                );
              }

              // Check document version.

              if (
                fulfillment.__v !==
                  payload.version
              ) {
                throw new PaymentConfirmationError(
                  409,

                  "FULFILLMENT_VERSION_CONFLICT",

                  "Fulfillment has changed. Refresh and try again."
                );
              }

              // Obtain expected amount from
              // the original order snapshot.

              const expectedAmountPaise =
                toPaise(fulfillment.subtotal);

              if (
                expectedAmountPaise <= 0 ||

                expectedAmountPaise !==
                  payload.receivedAmountPaise
              ) {
                throw new PaymentConfirmationError(
                  409,

                  "PAYMENT_AMOUNT_MISMATCH",

                  "Received payment must match the fulfillment subtotal."
                );
              }

              // Validate seller identity.

              const expectedSellerKey =
                fulfillment.ownershipType ===
                "vendor"
                  ? `vendor:${String(
                      fulfillment.vendor
                    )}`
                  : "platform";

              if (
                fulfillment.sellerKey !==
                  expectedSellerKey ||

                (
                  fulfillment.ownershipType ===
                    "vendor" &&
                  !fulfillment.vendor
                ) ||

                (
                  fulfillment.ownershipType ===
                    "platform" &&
                  fulfillment.vendor != null
                )
              ) {
                throw new PaymentConfirmationError(
                  409,

                  "INVALID_FULFILLMENT_OWNERSHIP",

                  "Fulfillment ownership is inconsistent."
                );
              }

              // Atomically lock the selected
              // fulfillment revision.

              const fulfillmentUpdate =
                await OrderFulfillment.updateOne(
                  {
                    _id: fulfillment._id,

                    order: order._id,

                    status: "delivered",

                    __v: payload.version,
                  },

                  {
                    $inc: {
                      __v: 1,
                    },
                  },

                  {
                    session,
                  }
                );

              if (
                fulfillmentUpdate.matchedCount !== 1
              ) {
                throw new PaymentConfirmationError(
                  409,

                  "FULFILLMENT_VERSION_CONFLICT",

                  "Fulfillment has changed."
                );
              }

              // Coordinate with concurrent
              // parent-order cancellation operations.

              const parentUpdate =
                await Order.updateOne(
                  {
                    _id: order._id,

                    orderStatus:
                      order.orderStatus,

                    paymentStatus:
                      order.paymentStatus,

                    paymentMethod: "cod",
                  },

                  {
                    $inc: {
                      __v: 1,
                    },
                  },

                  {
                    session,
                  }
                );

              if (
                parentUpdate.matchedCount !== 1
              ) {
                throw new PaymentConfirmationError(
                  409,

                  "ORDER_VERSION_CONFLICT",

                  "Order has changed."
                );
              }

              // Create immutable payment receipt.

              const [createdPayment] =
                await FulfillmentPayment.create(
                  [
                    {
                      order: order._id,

                      fulfillment:
                        fulfillment._id,

                      ownershipType:
                        fulfillment.ownershipType,

                      vendor:
                        fulfillment.vendor ?? null,

                      currency: "INR",

                      paymentMethod: "cod",

                      confirmationMethod:
                        "manual_courier_reconciliation",

                      expectedAmountPaise,

                      receivedAmountPaise:
                        payload.receivedAmountPaise,

                      courierName:
                        fulfillment.courierName.trim(),

                      remittanceReference:
                        payload.remittanceReference,

                      remittanceLineReference:
                        payload.remittanceLineReference,

                      receivedAt,

                      confirmedAt: new Date(),

                      confirmedBy: adminId,

                      notes: payload.notes,
                    },
                  ],

                  {
                    session,
                  }
                );

              // Reconcile the parent payment status
              // inside the same transaction.
              // Reconcile parent order payment status.

              await reconcileCodOrderPaymentStatus(
                order._id,
                session
              );

              // Reconcile vendor earnings eligibility.

              await reconcileVendorEarningsForOrder(
                order._id,
                session
              );

return createdPayment;
            }
          );

        
        return res.status(201).json({
          success: true,

          message:
            "Fulfillment payment confirmed successfully.",

          payment: {
            id: String(payment._id),

            orderId: String(payment.order),

            fulfillmentId:
              String(payment.fulfillment),

            receivedAmountPaise:
              payment.receivedAmountPaise,

            receivedAt:
              payment.receivedAt,

            confirmedAt:
              payment.confirmedAt,
          },
        });

      } finally {
        await session.endSession();
      }

    } catch (error) {

      if (
        error instanceof
        PaymentConfirmationError
      ) {
        return res.status(
          error.statusCode
        ).json({
          success: false,

          code: error.code,

          message: error.message,
        });
      }

      if (
        error instanceof
        OrderCancellationError
      ) {
        return res.status(409).json({
          success: false,

          code:
            "FULFILLMENT_ALLOCATION_INCONSISTENT",

          message:
            "Order allocation requires reconciliation.",
        });
      }

      if (
        error instanceof CodPaymentReconciliationError
      ) {
        return res.status(409).json({
          success: false,

          code: "PAYMENT_RECONCILIATION_REQUIRED",

          message: error.message,
        });
      }

      // Handle duplicate receipt references.

      if (
        error instanceof Error &&

        "code" in error &&

        error.code === 11000
      ) {
        return res.status(409).json({
          success: false,

          code:
            "DUPLICATE_PAYMENT_CONFIRMATION",

          message:
            "This fulfillment or remittance entry has already been recorded.",
        });
      }

      console.error(
        "Fulfillment payment confirmation error:",

        error
      );

      return res.status(500).json({
        success: false,

        message:
          "Unable to confirm fulfillment payment.",
      });
    }
  };