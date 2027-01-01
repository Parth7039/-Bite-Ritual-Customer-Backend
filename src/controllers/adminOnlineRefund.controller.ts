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

import {
  getRazorpayClient,
} from "../config/razorpay";

import {
  fetchVerifiedRazorpayPayment,
} from "../utils/razorpayVerification";

import {
  submitRefundToRazorpay,
} from "../utils/razorpayRefund";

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

  submittedBy: refund.submittedBy
  ? String(refund.submittedBy)
  : null,

  gatewayStatus:
    refund.gatewayStatus ?? null,

    verifiedAt:
      refund.verifiedAt ?? null,

    verificationAttempts:
      refund.verificationAttempts ?? 0,

    verificationNextAttemptAt:
      refund.verificationNextAttemptAt ?? null,

    verificationError:
      refund.verificationError ?? null,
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

  export const submitAdminOnlineRefund =
  async (
    req: AuthRequest,

    res: Response
  ) => {
    try {
      const { refundId } = req.params;

      if (
        typeof refundId !== "string" ||

        !/^[a-fA-F0-9]{24}$/.test(
          refundId
        )
      ) {
        return res.status(400).json({
          success: false,

          message: "Invalid refund ID.",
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

      if (
        process.env.RAZORPAY_REFUND_SUBMISSION_ENABLED !==
        "true"
      ) {
        return res.status(503).json({
          success: false,

          message:
            "Refund submission is currently disabled.",
        });
      }

      if (
        !process.env.RAZORPAY_KEY_ID?.startsWith(
          "rzp_test_"
        ) ||

        !process.env.RAZORPAY_KEY_SECRET
      ) {
        return res.status(503).json({
          success: false,

          message:
            "Refund submission requires Razorpay test credentials.",
        });
      }

      // Require explicit confirmation.

      if (req.body?.confirm !== true) {
        return res.status(400).json({
          success: false,

          message:
            "Explicit refund confirmation is required.",
        });
      }

      await ensureOnlineRefundStorage();

      const refund =
        await OnlineRefund.findById(
          refundId
        );

      if (!refund) {
        return res.status(404).json({
          success: false,

          message:
            "Refund record not found.",
        });
      }

      if (refund.status !== "prepared") {
        return res.status(409).json({
          success: false,

          message:
            "Refund has already been submitted or requires reconciliation.",

          refund:
            serializeRefund(refund),
        });
      }

      // Revalidate the original checkout.

      const checkout =
        await OnlineCheckout.findById(
          refund.checkout
        );

      if (
        !checkout ||

        checkout.status !==
          "requires_reconciliation" ||

        checkout.inventoryStatus !==
          "released" ||

        checkout.recoveryError !==
          "PAYMENT_CAPTURED_AFTER_INVENTORY_RELEASE" ||

        checkout.order ||

        !checkout.capturedAt ||

        checkout.gatewayOrderId !==
          refund.gatewayOrderId ||

        checkout.capturedPaymentId !==
          refund.gatewayPaymentId ||

        checkout.amountPaise !==
          refund.amountPaise ||

        checkout.currency !== "INR" ||

        String(checkout.user) !==
          String(refund.user)
      ) {
        return res.status(409).json({
          success: false,

          message:
            "Refund and checkout records do not reconcile.",
        });
      }

      const existingOrder =
        await Order.exists({
          orderNumber:
            `BR-ON-${String(checkout._id)}`,
        });

      if (existingOrder) {
        return res.status(409).json({
          success: false,

          message:
            "An associated customer order exists.",
        });
      }

      const razorpay = getRazorpayClient();

      // Check existing refunds directly
      // with Razorpay.

      const existingRefunds =
        await razorpay.payments.fetchMultipleRefund(
          refund.gatewayPaymentId,

          {
            count: 1,

            skip: 0,
          }
        );

      if (
        !Array.isArray(
          existingRefunds.items
        )
      ) {
        throw new Error(
          "INVALID_GATEWAY_REFUND_COLLECTION"
        );
      }

      if (
        existingRefunds.items.length > 0
      ) {
        await OnlineRefund.updateOne(
          {
            _id: refund._id,

            status: "prepared",
          },

          {
            $set: {
              status:
                "requires_reconciliation",

              failureReason:
                "EXISTING_GATEWAY_REFUND_FOUND",
            },
          }
        );

        return res.status(409).json({
          success: false,

          message:
            "An existing Razorpay refund requires reconciliation.",
        });
      }

      // Reverify the captured payment.

      await fetchVerifiedRazorpayPayment(
        checkout,

        refund.gatewayPaymentId
      );

      const payment =
        await razorpay.payments.fetch(
          refund.gatewayPaymentId
        );

      if (
        payment.id !==
          refund.gatewayPaymentId ||

        payment.order_id !==
          refund.gatewayOrderId ||

        payment.amount !==
          refund.amountPaise ||

        payment.currency !== "INR" ||

        payment.status !== "captured" ||

        payment.amount_refunded !== 0
      ) {
        return res.status(409).json({
          success: false,

          message:
            "Payment is not eligible for a full refund.",
        });
      }

      // Atomically claim the refund.
      // Only one request can submit it.

      const claimedRefund =
        await OnlineRefund.findOneAndUpdate(
          {
            _id: refund._id,

            status: "prepared",

            gatewayRefundId: null,

            submittedAt: null,
          },

          {
            $set: {
              status: "submitting",

              submittedAt: new Date(),

              submittedBy:
                new mongoose.Types.ObjectId(
                  req.userId
                ),
            },

            $unset: {
              failureReason: 1,
            },
          },

          {
            new: true,

            runValidators: true,

            writeConcern: {
              w: "majority",
            },
          }
        );

      if (!claimedRefund) {
        return res.status(409).json({
          success: false,

          message:
            "Another request has already claimed this refund.",
        });
      }

      try {
        const result =
          await submitRefundToRazorpay(
            claimedRefund
          );

        // Keep successful submissions pending
        // until independently verified.

        const updatedRefund =
          await OnlineRefund.findOneAndUpdate(
            {
              _id: claimedRefund._id,

              status: "submitting",

              gatewayRefundId: null,
            },

            {
              $set: {
                gatewayRefundId:
                  result.gatewayRefundId,

                gatewayStatus:
                  result.gatewayStatus,

                status:
                  result.gatewayStatus ===
                  "failed"
                    ? "failed"
                    : "pending",

                ...(result.gatewayStatus ===
                "failed"
                  ? {
                      failureReason:
                        "GATEWAY_REFUND_FAILED",
                    }
                  : {}),
              },
            },

            {
              new: true,

              runValidators: true,

              writeConcern: {
                w: "majority",
              },
            }
          );

        if (!updatedRefund) {
          throw new Error(
            "REFUND_RECORD_UPDATE_FAILED"
          );
        }

        if (
          updatedRefund.status === "failed"
        ) {
          return res.status(409).json({
            success: false,

            message:
              "Razorpay reported a failed refund.",

            refund:
              serializeRefund(updatedRefund),
          });
        }

        return res.status(202).json({
          success: true,

          message:
            "Refund submitted successfully. Awaiting independent confirmation.",

          refund:
            serializeRefund(updatedRefund),
        });
      } catch (error) {
        // Never reset an uncertain refund
        // back to prepared.

        await OnlineRefund.updateOne(
          {
            _id: claimedRefund._id,

            status: "submitting",
          },

          {
            $set: {
              status:
                "requires_reconciliation",

              failureReason:
                "REFUND_SUBMISSION_OUTCOME_UNCERTAIN",
            },
          }
        );

        console.error(
          "Refund submission requires reconciliation:",

          String(claimedRefund._id)
        );

        return res.status(503).json({
          success: false,

          message:
            "Refund outcome is uncertain. Do not submit another refund.",

          refundId:
            String(claimedRefund._id),
        });
      }
    } catch (error) {
      console.error(
        "Admin refund submission failed:",

        error instanceof Error
          ? error.name
          : "UnknownError"
      );

      return res.status(500).json({
        success: false,

        message:
          "Unable to process refund submission.",
      });
    }
  };

  // Supported refund listing filters.

const refundListingStatuses = [
  "prepared",
  "submitting",
  "pending",
  "processed",
  "failed",
  "requires_reconciliation",
] as const;

// Validate pagination parameters.

const parseRefundPagination = (
  pageValue: unknown,
  limitValue: unknown
) => {
  const parseNumber = (
    value: unknown,
    fallback: number,
    maximum: number
  ): number | null => {
    if (value === undefined) {
      return fallback;
    }

    if (
      typeof value !== "string" ||
      !/^[1-9]\d*$/.test(value)
    ) {
      return null;
    }

    const number = Number(value);

    if (
      !Number.isSafeInteger(number) ||
      number > maximum
    ) {
      return null;
    }

    return number;
  };

  const page = parseNumber(pageValue, 1, 10000);
  const limit = parseNumber(limitValue, 20, 50);

  if (page === null || limit === null) {
    return null;
  }

  return {
    page,
    limit,
    skip: (page - 1) * limit,
  };
};

// Refund submission availability.

const isRefundSubmissionAvailable = (): boolean => {
  return (
    process.env.RAZORPAY_REFUND_SUBMISSION_ENABLED ===
      "true" &&
    process.env.RAZORPAY_KEY_ID?.startsWith(
      "rzp_test_"
    ) === true &&
    Boolean(process.env.RAZORPAY_KEY_SECRET)
  );
};

// GET /api/admin/refunds
// Retrieve existing refund records.

export const getAdminOnlineRefunds = async (
  req: AuthRequest,
  res: Response
) => {
  try {
    const pagination = parseRefundPagination(
      req.query.page,
      req.query.limit
    );

    if (!pagination) {
      return res.status(400).json({
        success: false,
        message: "Invalid pagination parameters.",
      });
    }

    const statusValue = req.query.status;

    const status = refundListingStatuses.find(
      (entry) => entry === statusValue
    );

    if (
      statusValue !== undefined &&
      statusValue !== "all" &&
      !status
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid refund status.",
      });
    }

    const filter = status ? { status } : {};

    const [refunds, totalItems] = await Promise.all([
      OnlineRefund.find(filter)
        .sort({
          createdAt: -1,
          _id: -1,
        })
        .skip(pagination.skip)
        .limit(pagination.limit),

      OnlineRefund.countDocuments(filter),
    ]);

    const totalPages = Math.max(
      1,
      Math.ceil(totalItems / pagination.limit)
    );

    return res.status(200).json({
      success: true,

      message: "Refund records retrieved successfully.",

      submissionEnabled:
        isRefundSubmissionAvailable(),

      refunds: refunds.map((refund) =>
        serializeRefund(refund)
      ),

      pagination: {
        currentPage: pagination.page,
        limit: pagination.limit,
        totalItems,
        totalPages,

        hasNextPage:
          pagination.page < totalPages,

        hasPreviousPage:
          pagination.page > 1,
      },

      filters: {
        status: status ?? "all",
      },
    });
  } catch (error) {
    console.error(
      "Admin refund listing error:",
      error
    );

    return res.status(500).json({
      success: false,
      message: "Unable to retrieve refund records.",
    });
  }
};

// GET /api/admin/refunds/late-checkouts
// Retrieve captured payments requiring refund preparation.

export const getAdminLatePaymentCheckouts = async (
  req: AuthRequest,
  res: Response
) => {
  try {
    const pagination = parseRefundPagination(
      req.query.page,
      req.query.limit
    );

    if (!pagination) {
      return res.status(400).json({
        success: false,
        message: "Invalid pagination parameters.",
      });
    }

    const [result] = await OnlineCheckout.aggregate([
      {
        $match: {
          status: "requires_reconciliation",

          inventoryStatus: "released",

          recoveryError:
            "PAYMENT_CAPTURED_AFTER_INVENTORY_RELEASE",

          currency: "INR",

          order: null,

          gatewayOrderId: {
            $type: "string",
            $regex: /^order_[a-zA-Z0-9]+$/,
          },

          capturedPaymentId: {
            $type: "string",
            $regex: /^pay_[a-zA-Z0-9]+$/,
          },

          capturedAt: {
            $type: "date",
          },

          amountPaise: {
            $gt: 0,
            $lte: Number.MAX_SAFE_INTEGER,
          },
        },
      },

      // Exclude checkouts with existing refund records.

      {
        $lookup: {
          from: OnlineRefund.collection.name,

          localField: "_id",

          foreignField: "checkout",

          as: "existingRefunds",
        },
      },

      {
        $match: {
          "existingRefunds.0": {
            $exists: false,
          },
        },
      },

      {
        $facet: {
          checkouts: [
            {
              $sort: {
                capturedAt: -1,
                _id: -1,
              },
            },

            {
              $skip: pagination.skip,
            },

            {
              $limit: pagination.limit,
            },

            {
              $project: {
                _id: 0,

                checkoutId: {
                  $toString: "$_id",
                },

                gatewayOrderId: 1,

                gatewayPaymentId:
                  "$capturedPaymentId",

                amountPaise: 1,

                currency: 1,

                capturedAt: 1,

                createdAt: 1,
              },
            },
          ],

          metadata: [
            {
              $count: "totalItems",
            },
          ],
        },
      },
    ]);

    const checkouts = result?.checkouts ?? [];

    const totalItems =
      result?.metadata?.[0]?.totalItems ?? 0;

    const totalPages = Math.max(
      1,
      Math.ceil(totalItems / pagination.limit)
    );

    return res.status(200).json({
      success: true,

      message:
        "Late payment checkouts retrieved successfully.",

      checkouts,

      pagination: {
        currentPage: pagination.page,
        limit: pagination.limit,
        totalItems,
        totalPages,

        hasNextPage:
          pagination.page < totalPages,

        hasPreviousPage:
          pagination.page > 1,
      },
    });
  } catch (error) {
    console.error(
      "Late payment checkout listing error:",
      error
    );

    return res.status(500).json({
      success: false,

      message:
        "Unable to retrieve late payment checkouts.",
    });
  }
};