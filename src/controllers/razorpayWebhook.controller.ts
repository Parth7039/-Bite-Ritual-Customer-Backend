import type { Request, Response } from "express";

import RazorpayWebhookEvent from
  "../models/RazorpayWebhookEvent";

import {
  verifyRazorpayWebhookSignature,
} from "../utils/razorpayWebhookVerification";

let storagePromise: Promise<void> | undefined;

export const ensureRazorpayWebhookStorage =
  async (): Promise<void> => {
    if (!storagePromise) {
      storagePromise = (async () => {
        await RazorpayWebhookEvent.createIndexes();
      })().catch((error) => {
        storagePromise = undefined;
        throw error;
      });
    }

    return storagePromise;
  };

const asObject = (
  value: unknown
): Record<string, unknown> | null => {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value)
  ) {
    return null;
  }

  return value as Record<string, unknown>;
};

export const receiveRazorpayWebhook = async (
  req: Request,
  res: Response
) => {
  try {
    if (!Buffer.isBuffer(req.body)) {
      return res.status(400).json({
        success: false,
        message: "Raw webhook body is required.",
      });
    }

    const signature = req.get(
      "X-Razorpay-Signature"
    );

    if (
      !signature ||
      !verifyRazorpayWebhookSignature(
        req.body,
        signature
      )
    ) {
      return res.status(401).json({
        success: false,
        message: "Invalid webhook signature.",
      });
    }

    const eventId = req.get(
      "X-Razorpay-Event-Id"
    )?.trim();

    if (!eventId || eventId.length > 200) {
      return res.status(400).json({
        success: false,
        message: "Invalid webhook event identifier.",
      });
    }

    let parsed: unknown;

    try {
      parsed = JSON.parse(
        req.body.toString("utf8")
      );
    } catch {
      return res.status(400).json({
        success: false,
        message: "Invalid webhook payload.",
      });
    }

    const event = asObject(parsed);

    if (!event || typeof event.event !== "string") {
      return res.status(400).json({
        success: false,
        message: "Invalid webhook event.",
      });
    }

    // Only captured payments are supported
    // during this implementation phase.

    if (event.event !== "payment.captured") {
      return res.status(200).json({
        success: true,
        ignored: true,
      });
    }

    const payload = asObject(event.payload);

    const payment = asObject(payload?.payment);

    const entity = asObject(payment?.entity);

    const paymentId = entity?.id;

    const orderId = entity?.order_id;

    if (
      typeof paymentId !== "string" ||
      !/^pay_[a-zA-Z0-9]{1,100}$/.test(paymentId) ||
      (
        orderId !== null &&
        (
          typeof orderId !== "string" ||
          !/^order_[a-zA-Z0-9]{1,100}$/.test(orderId)
        )
      ) ||
      entity?.status !== "captured"
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid captured payment payload.",
      });
    }

    await ensureRazorpayWebhookStorage();

    // Persist the event before acknowledging it.
    // Do not reset the status of an existing event.

    const now = new Date();

    await RazorpayWebhookEvent.updateOne(
      {
        gatewayPaymentId: paymentId,
        gatewayOrderId: orderId,
      },
      {
        $setOnInsert: {
          eventId,

          eventType: "payment.captured",

          gatewayPaymentId: paymentId,

          gatewayOrderId: orderId,

          status: orderId
            ? "pending"
            : "requires_reconciliation",

          attempts: 0,

          createdAt: now,

          updatedAt: now,
        },
      },
      {
        upsert: true,

        runValidators: true,

        timestamps: false,

        writeConcern: {
          w: "majority",
        },
      }
    );

    return res.status(200).json({
      success: true,
      received: true,
    });
  } catch (error) {
    console.error(
      "Razorpay webhook reception failed:",
      error instanceof Error
        ? error.name
        : "Unknown error"
    );

    return res.status(503).json({
      success: false,
      message: "Unable to store webhook event.",
    });
  }
};