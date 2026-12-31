import type { Response } from "express";

import mongoose from "mongoose";

import type {
  AuthRequest,
} from "../middleware/auth.middleware";

import OnlineCheckout from "../models/OnlineCheckout";

import OnlineRefund, {
  type IOnlineRefund,
} from "../models/OnlineRefund";

import Order from "../models/Order";

let storagePromise: Promise<void> | undefined;

export const ensureOnlineRefundStorage =
  async (): Promise<void> => {
    if (!storagePromise) {
      storagePromise = (async () => {
        await OnlineRefund.createIndexes();
      })().catch((error) => {
        storagePromise = undefined;

        throw error;
      });
    }

    return storagePromise;
  };

// Format refund information for administrators.

const serializeRefund = (
  refund: IOnlineRefund
) => ({
  id: String(refund._id),

  checkoutId: String(refund.checkout),

  userId: String(refund.user),

  gatewayOrderId: refund.gatewayOrderId,

  gatewayPaymentId: refund.gatewayPaymentId,

  gatewayRefundId:
    refund.gatewayRefundId ?? null,

  amountPaise: refund.amountPaise,

  currency: refund.currency,

  reason: refund.reason,

  status: refund.status,

  requestedBy: String(refund.requestedBy),

  submittedAt:
    refund.submittedAt ?? null,

  processedAt:
    refund.processedAt ?? null,

  failureReason:
    refund.failureReason ?? null,

  createdAt: refund.createdAt,

  updatedAt: refund.updatedAt,
});

// Detect duplicate refund ledger entries.

const isDuplicateKeyError = (
  error: unknown
): boolean => {
  return (
    typeof error === "object" &&

    error !== null &&

    "code" in error &&

    error.code === 11000
  );
};

// Prepare a full refund for a late captured payment.

export const prepareLateCheckoutRefund =
  async (
    req: AuthRequest,

    res: Response
  ) => {
    try {
      const { checkoutId } = req.params;

      if (
        typeof checkoutId !== "string" ||

        !/^[a-fA-F0-9]{24}$/.test(checkoutId)
      ) {
        return res.status(400).json({
          success: false,

          message: "Invalid checkout ID.",
        });
      }

      if (
        !req.userId ||

        !mongoose.isValidObjectId(
          req.userId
        ) ||

        req.role !== "admin"
      ) {
        return res.status(403).json({
          success: false,

          message:
            "Administrator access is required.",
        });
      }

      await ensureOnlineRefundStorage();

      // Return an existing refund without duplication.

      const existingRefund =
        await OnlineRefund.findOne({
          checkout: checkoutId,
        });

      if (existingRefund) {
        return res.status(200).json({
          success: true,

          message:
            "A refund record already exists.",

          refund:
            serializeRefund(existingRefund),
        });
      }

      const checkout =
        await OnlineCheckout.findById(
          checkoutId
        );

      if (!checkout) {
        return res.status(404).json({
          success: false,

          message:
            "Online checkout not found.",
        });
      }

      // Only late captured payments without
      // a corresponding order are eligible.

      if (
        checkout.status !==
          "requires_reconciliation" ||

        checkout.inventoryStatus !==
          "released" ||

        checkout.recoveryError !==
          "PAYMENT_CAPTURED_AFTER_INVENTORY_RELEASE" ||

        checkout.order ||

        !checkout.gatewayOrderId ||

        !checkout.capturedPaymentId ||

        !checkout.capturedAt ||

        checkout.currency !== "INR" ||

        !Number.isSafeInteger(
          checkout.amountPaise
        ) ||

        checkout.amountPaise <= 0
      ) {
        return res.status(409).json({
          success: false,

          message:
            "Checkout is not eligible for a late-payment refund.",
        });
      }

      // Verify that no customer order exists.

      const existingOrder =
        await Order.exists({
          orderNumber:
            `BR-ON-${String(checkout._id)}`,
        });

      if (existingOrder) {
        return res.status(409).json({
          success: false,

          message:
            "An associated order exists. Administrative reconciliation is required.",
        });
      }

      const reference =
        `BR-RF-${String(checkout._id)}`;

      let refund: IOnlineRefund;

      try {
        // Create a permanent refund request.

        refund = await OnlineRefund.create({
          checkout: checkout._id,

          user: checkout.user,

          gatewayOrderId:
            checkout.gatewayOrderId,

          gatewayPaymentId:
            checkout.capturedPaymentId,

          receipt: reference,

          idempotencyKey: reference,

          currency: "INR",

          amountPaise:
            checkout.amountPaise,

          reason:
            "late_capture_after_release",

          status: "prepared",

          requestedBy:
            new mongoose.Types.ObjectId(
              req.userId
            ),
        });
      } catch (error) {
        if (!isDuplicateKeyError(error)) {
          throw error;
        }

        // Another administrator may have
        // prepared the same refund concurrently.

        const duplicate =
          await OnlineRefund.findOne({
            checkout: checkout._id,
          });

        if (
          !duplicate ||

          duplicate.gatewayOrderId !==
            checkout.gatewayOrderId ||

          duplicate.gatewayPaymentId !==
            checkout.capturedPaymentId ||

          duplicate.amountPaise !==
            checkout.amountPaise ||

          String(duplicate.user) !==
            String(checkout.user)
        ) {
          return res.status(409).json({
            success: false,

            message:
              "Conflicting refund records require reconciliation.",
          });
        }

        return res.status(200).json({
          success: true,

          message:
            "A refund record already exists.",

          refund:
            serializeRefund(duplicate),
        });
      }

      return res.status(201).json({
        success: true,

        message:
          "Refund prepared successfully. No refund has been submitted to Razorpay.",

        refund: serializeRefund(refund),
      });
    } catch (error) {
      console.error(
        "Prepare late checkout refund failed:",

        error instanceof Error
          ? error.name
          : "UnknownError"
      );

      return res.status(500).json({
        success: false,

        message:
          "Unable to prepare refund.",
      });
    }
  };