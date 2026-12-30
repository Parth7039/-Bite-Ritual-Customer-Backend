import type { Response } from "express";
import mongoose from "mongoose";
import { createHash } from "crypto";

import type {
  AuthRequest,
} from "../middleware/auth.middleware";

import OnlineCheckout, {
  type IOnlineCheckout,
} from "../models/OnlineCheckout";

import {
  getRazorpayClient,
  isRazorpayEnabled,
} from "../config/razorpay";

import {
  parseRazorpayVerificationPayload,
  verifyRazorpaySignature,
  fetchVerifiedRazorpayPayment,
  RazorpayVerificationError,
} from "../utils/razorpayVerification";

import {
  finalizeOnlineCheckout,
} from "../utils/finalizeOnlineCheckout";

import {
  CheckoutInputError,
  normalizeCheckout,
  reserveCheckoutInventory,
  isVendorCheckoutEnabled,
} from "../utils/checkoutInventory";

import {
  verifyVendorEarningStorage,
} from "../utils/createVendorEarnings";

const RESERVATION_DURATION_MS = 15 * 60 * 1000;

let storageReady: Promise<void> | undefined;

const ensureCheckoutStorage = () => {
  if (!storageReady) {
    storageReady = OnlineCheckout.createIndexes()
      .then(() => undefined)
      .catch((error) => {
        storageReady = undefined;
        throw error;
      });
  }

  return storageReady;
};

// Return only customer-facing checkout information.

const sendCheckoutResponse = (
  res: Response,
  checkout: IOnlineCheckout
) => {
  res.setHeader("Cache-Control", "no-store");

  if (checkout.status === "completed") {
    return res.status(200).json({
      success: true,
      status: "completed",
      orderId: String(checkout.order),
    });
  }

  if (
    checkout.status === "released" ||
    checkout.expiresAt.getTime() <= Date.now()
  ) {
    return res.status(409).json({
      success: false,
      code: "CHECKOUT_EXPIRED",
      message: "Your checkout reservation has expired.",
    });
  }

  if (checkout.status === "awaiting_payment") {
    return res.status(200).json({
      success: true,

      checkout: {
        id: String(checkout._id),

        status: checkout.status,

        razorpayOrderId: checkout.gatewayOrderId,

        keyId: process.env.RAZORPAY_KEY_ID,

        amountPaise: checkout.amountPaise,

        currency: checkout.currency,

        expiresAt: checkout.expiresAt,
      },
    });
  }

  if (checkout.status === "requires_reconciliation") {
    return res.status(503).json({
      success: false,
      code: "CHECKOUT_RECONCILIATION_REQUIRED",
      message:
        "Your checkout requires verification. Please do not start another payment.",
    });
  }

  return res.status(202).json({
    success: true,
    status: checkout.status,
    checkoutId: String(checkout._id),
    message: "Your payment session is being prepared.",
  });
};

// POST /api/online-checkouts

export const createOnlineCheckout = async (
  req: AuthRequest,
  res: Response
) => {
  if (!req.userId || req.role !== "customer") {
    return res.status(403).json({
      success: false,
      message: "Customer access required.",
    });
  }

  if (!isRazorpayEnabled()) {
    return res.status(503).json({
      success: false,
      message: "Online payments are currently unavailable.",
    });
  }

  const userId = req.userId;

  try {
    const razorpay = getRazorpayClient();

    const input = normalizeCheckout(req.body);

    const idempotencyKey = req.body?.idempotencyKey;

    if (
      typeof idempotencyKey !== "string" ||
      !/^[a-zA-Z0-9_-]{16,100}$/.test(idempotencyKey)
    ) {
      throw new CheckoutInputError(
        "Invalid checkout idempotency key."
      );
    }

    const requestHash = createHash("sha256")
      .update(JSON.stringify(input))
      .digest("hex");

    await ensureCheckoutStorage();

    if (isVendorCheckoutEnabled()) {
      await verifyVendorEarningStorage();
    }

    const session = await mongoose.startSession();

    let checkout: IOnlineCheckout | null = null;

    try {
      checkout = await session.withTransaction(
        async () => {
          const existing = await OnlineCheckout.findOne({
            user: userId,
            idempotencyKey,
          }).session(session);

          if (existing) return existing;

          const reserved =
            await reserveCheckoutInventory(
              userId,
              input,
              session
            );

          const checkoutId =
            new mongoose.Types.ObjectId();

          const [created] = await OnlineCheckout.create(
            [
              {
                _id: checkoutId,

                user: userId,

                idempotencyKey,
                requestHash,

                receipt: `BR-${checkoutId.toString()}`,

                items: reserved.items,

                shippingAddress: reserved.shippingAddress,

                currency: "INR",

                subtotalPaise: reserved.subtotalPaise,

                amountPaise: reserved.subtotalPaise,

                status: "reserved",

                inventoryStatus: "held",

                expiresAt: new Date(
                  Date.now() + RESERVATION_DURATION_MS
                ),
              },
            ],
            { session }
          );

          if (!created) {
            throw new Error("CHECKOUT_CREATION_FAILED");
          }

          return created;
        }
      );
    } catch (error: unknown) {
      const duplicateKey =
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === 11000;

      if (!duplicateKey) throw error;

      checkout = await OnlineCheckout.findOne({
        user: userId,
        idempotencyKey,
      });

      if (!checkout) {
        return res.status(409).json({
          success: false,
          code: "CHECKOUT_ALREADY_ACTIVE",
          message:
            "You already have an active checkout reservation.",
        });
      }
    } finally {
      await session.endSession();
    }

    if (!checkout) {
      throw new Error("CHECKOUT_CREATION_FAILED");
    }

    if (checkout.requestHash !== requestHash) {
      return res.status(409).json({
        success: false,
        code: "IDEMPOTENCY_CONFLICT",
        message:
          "This checkout key was used with different cart information.",
      });
    }

    if (
      checkout.status !== "reserved" ||
      checkout.expiresAt.getTime() <= Date.now()
    ) {
      return sendCheckoutResponse(res, checkout);
    }

    // Atomically claim gateway order creation.

    const claimed = await OnlineCheckout.findOneAndUpdate(
      {
        _id: checkout._id,

        user: userId,

        status: "reserved",

        inventoryStatus: "held",

        expiresAt: { $gt: new Date() },
      },
      {
        $set: {
          status: "creating_gateway_order",
        },
      },
      {
        new: true,
        runValidators: true,
      }
    );

    if (!claimed) {
      const latest = await OnlineCheckout.findById(
        checkout._id
      );

      if (!latest) {
        throw new Error("CHECKOUT_NOT_FOUND");
      }

      return sendCheckoutResponse(res, latest);
    }

    // Call Razorpay OUTSIDE the database transaction.

    try {
      const gatewayOrder = await razorpay.orders.create({
        amount: claimed.amountPaise,
        currency: "INR",
        receipt: claimed.receipt,
        partial_payment: false,
      });

      if (
        !gatewayOrder.id ||
        Number(gatewayOrder.amount) !==
          claimed.amountPaise ||
        gatewayOrder.currency !== "INR" ||
        gatewayOrder.receipt !== claimed.receipt
      ) {
        throw new Error("GATEWAY_ORDER_MISMATCH");
      }

      const updated = await OnlineCheckout.findOneAndUpdate(
        {
          _id: claimed._id,

          status: "creating_gateway_order",

          inventoryStatus: "held",
        },
        {
          $set: {
            gatewayOrderId: gatewayOrder.id,

            status: "awaiting_payment",
          },
        },
        {
          new: true,
          runValidators: true,
        }
      );

      if (!updated) {
        throw new Error("CHECKOUT_UPDATE_FAILED");
      }

      return sendCheckoutResponse(res, updated);

    } catch {
      // A failed API request does not always prove
      // that Razorpay did not create the order.

      await OnlineCheckout.updateOne(
        {
          _id: claimed._id,

          status: "creating_gateway_order",
        },
        {
          $set: {
            status: "requires_reconciliation",
          },
        }
      );

      console.error("Razorpay order requires reconciliation", {
        checkoutId: String(claimed._id),
      });

      return res.status(503).json({
        success: false,

        code: "CHECKOUT_RECONCILIATION_REQUIRED",

        message:
          "Unable to confirm payment session creation. Please do not retry with another checkout key.",
      });
    }
  } catch (error: unknown) {
    if (error instanceof CheckoutInputError) {
      return res.status(400).json({
        success: false,
        message: error.message,
      });
    }

    const message =
      error instanceof Error ? error.message : "";

    if (
      message === "USER_NOT_FOUND" ||
      message === "ADDRESS_NOT_FOUND"
    ) {
      return res.status(404).json({
        success: false,
        message: "Customer or address not found.",
      });
    }

    if (
      message.startsWith("PRODUCT_UNAVAILABLE:") ||
      message === "PRODUCT_PRICE_CHANGED"
    ) {
      return res.status(409).json({
        success: false,
        code: "CART_CHANGED",
        message:
          "Your cart has changed. Please refresh it.",
      });
    }

    if (message === "ORDER_TOTAL_INVALID") {
      return res.status(400).json({
        success: false,
        message: "Invalid checkout amount.",
      });
    }

    console.error("Online checkout creation failed");

    return res.status(500).json({
      success: false,
      message: "Unable to prepare online checkout.",
    });
  }
};

// POST /api/online-checkouts/:checkoutId/verify

export const verifyOnlineCheckoutPayment = async (
  req: AuthRequest,
  res: Response
) => {
  res.setHeader("Cache-Control", "no-store");

  if (!req.userId || req.role !== "customer") {
    return res.status(403).json({
      success: false,
      message: "Customer access required.",
    });
  }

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

    // Customers can verify only their own checkouts.

    const checkout = await OnlineCheckout.findOne({
      _id: checkoutId,
      user: req.userId,
    });

    if (!checkout) {
      return res.status(404).json({
        success: false,
        message: "Checkout not found.",
      });
    }

    const payload =
      parseRazorpayVerificationPayload(req.body);

    verifyRazorpaySignature(checkout, payload);

    // Handle repeated verification requests.

    if (checkout.status === "completed") {
      if (
        checkout.capturedPaymentId !==
          payload.razorpay_payment_id ||
        !checkout.order ||
        checkout.inventoryStatus !== "consumed"
      ) {
        throw new RazorpayVerificationError(
          409,
          "PAYMENT_REFERENCE_MISMATCH",
          "Payment reference does not match."
        );
      }

      return res.status(200).json({
        success: true,

        status: "completed",

        message: "Your order is already confirmed.",

        orderId: String(checkout.order),
      });
    }

    // Independently verify gateway payment details.

    const payment =
      await fetchVerifiedRazorpayPayment(
        checkout,
        payload.razorpay_payment_id
      );

    // Finalize the order transactionally.

    const result = await finalizeOnlineCheckout(
      checkout,
      payment
    );

    if (result.status === "requires_reconciliation") {
      return res.status(409).json({
        success: false,

        code: "PAYMENT_RECONCILIATION_REQUIRED",

        paymentReceived: true,

        message:
          "Your payment was received, but your checkout requires administrative assistance. Please do not pay again.",
      });
    }

    return res.status(200).json({
      success: true,

      status: "completed",

      message:
        "Payment verified and order placed successfully.",

      orderId: result.orderId,
    });

  } catch (error: unknown) {
    if (error instanceof RazorpayVerificationError) {
      return res.status(error.statusCode).json({
        success: false,
        code: error.code,
        message: error.message,
      });
    }

    console.error(
      "Online checkout verification failed"
    );

    return res.status(500).json({
      success: false,

      message:
        "Unable to finalize your payment. Please retry verification instead of making another payment.",
    });
  }
};