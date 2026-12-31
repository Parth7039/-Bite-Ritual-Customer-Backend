
import RazorpayWebhookEvent, {
  type IRazorpayWebhookEvent,
} from "../models/RazorpayWebhookEvent";

import {
  ensureRazorpayWebhookStorage,
} from "../controllers/razorpayWebhook.controller";

import {
  fetchVerifiedRazorpayPayment,
} from "../utils/razorpayVerification";

import {
  finalizeOnlineCheckout,
} from "../utils/finalizeOnlineCheckout";

import {
  resolveCheckoutForGatewayOrder,
} from "../utils/razorpayOrderRecovery";

// Worker configuration.

const POLL_INTERVAL_MS = 15_000;

const PROCESSING_LEASE_MS = 2 * 60_000;

const MAX_ATTEMPTS = 12;

const BATCH_SIZE = 10;

// Calculate retry delay.

const getRetryDelay = (
  attempts: number
): number => {
  return Math.min(
    60 * 60_000,
    15_000 * 2 ** Math.min(
      Math.max(attempts - 1, 0),
      8
    )
  );
};

// Atomically claim a pending webhook event.

const claimNextWebhook = async () => {
  const now = new Date();

  return RazorpayWebhookEvent.findOneAndUpdate(
    {
      status: "pending",

      $or: [
        {
          nextAttemptAt: {
            $lte: now,
          },
        },
        {
          nextAttemptAt: {
            $exists: false,
          },
        },
      ],
    },
    {
      $inc: {
        attempts: 1,
      },

      $set: {
        nextAttemptAt: new Date(
          now.getTime() + PROCESSING_LEASE_MS
        ),
      },
    },
    {
      new: true,

      sort: {
        createdAt: 1,
      },

      writeConcern: {
        w: "majority",
      },
    }
  );
};

// Prevent stale workers from overwriting
// the outcome of a newer processing attempt.

const getClaimFilter = (
  event: IRazorpayWebhookEvent
) => ({
  _id: event._id,

  status: "pending" as const,

  attempts: event.attempts,
});

// Mark a webhook as successfully processed.

const markProcessed = async (
  event: IRazorpayWebhookEvent
): Promise<void> => {
  await RazorpayWebhookEvent.updateOne(
    getClaimFilter(event),

    {
      $set: {
        status: "processed",

        processedAt: new Date(),
      },

      $unset: {
        nextAttemptAt: 1,

        lastError: 1,
      },
    },

    {
      runValidators: true,

      writeConcern: {
        w: "majority",
      },
    }
  );
};

// Flag an event for administrative review.

const markRequiresReconciliation = async (
  event: IRazorpayWebhookEvent,

  reason: string
): Promise<void> => {
  await RazorpayWebhookEvent.updateOne(
    getClaimFilter(event),

    {
      $set: {
        status: "requires_reconciliation",

        lastError: reason,
      },

      $unset: {
        nextAttemptAt: 1,
      },
    },

    {
      runValidators: true,

      writeConcern: {
        w: "majority",
      },
    }
  );
};

// Schedule another processing attempt.

const scheduleRetry = async (
  event: IRazorpayWebhookEvent,

  reason: string
): Promise<void> => {
  if (event.attempts >= MAX_ATTEMPTS) {
    await markRequiresReconciliation(
      event,
      reason
    );

    return;
  }

  await RazorpayWebhookEvent.updateOne(
    getClaimFilter(event),

    {
      $set: {
        nextAttemptAt: new Date(
          Date.now() +
            getRetryDelay(event.attempts)
        ),

        lastError: reason,
      },
    },

    {
      runValidators: true,

      writeConcern: {
        w: "majority",
      },
    }
  );
};

// Process an individual captured payment.

const processWebhookEvent = async (
  event: IRazorpayWebhookEvent
): Promise<void> => {
  try {
    if (!event.gatewayOrderId) {
      await markRequiresReconciliation(
        event,
        "GATEWAY_ORDER_REFERENCE_MISSING"
      );

      return;
    }

    // Find the corresponding checkout.

    const checkout =
  await resolveCheckoutForGatewayOrder(
    event.gatewayOrderId
  );

    if (!checkout) {
      await scheduleRetry(
        event,
        "ONLINE_CHECKOUT_NOT_FOUND"
      );

      return;
    }

    // The customer's browser may have already
    // completed payment verification.

    if (checkout.status === "completed") {
      if (
        checkout.capturedPaymentId ===
          event.gatewayPaymentId &&

        checkout.inventoryStatus === "consumed" &&

        checkout.order
      ) {
        await markProcessed(event);

        return;
      }

      await markRequiresReconciliation(
        event,
        "COMPLETED_CHECKOUT_PAYMENT_MISMATCH"
      );

      return;
    }

    // Never replace a different recorded payment.

    if (
      checkout.capturedPaymentId &&
      checkout.capturedPaymentId !==
        event.gatewayPaymentId
    ) {
      await markRequiresReconciliation(
        event,
        "CAPTURED_PAYMENT_REFERENCE_MISMATCH"
      );

      return;
    }

    // Independently verify the payment
    // using Razorpay's authenticated API.

    const payment =
      await fetchVerifiedRazorpayPayment(
        checkout,
        event.gatewayPaymentId
      );

    // Reuse transactional order finalization.

    const result = await finalizeOnlineCheckout(
      checkout,
      payment
    );

    if (result.status === "completed") {
      await markProcessed(event);

      return;
    }

    // Captured payments that cannot safely create
    // an order require reconciliation.

    await markRequiresReconciliation(
      event,
      "CHECKOUT_REQUIRES_RECONCILIATION"
    );
  } catch (error) {
    console.error(
      "Razorpay webhook processing failed:",
      {
        eventId: event.eventId,

        attempts: event.attempts,

        errorName:
          error instanceof Error
            ? error.name
            : "UnknownError",
      }
    );

    await scheduleRetry(
      event,
      "PAYMENT_PROCESSING_FAILED"
    );
  }
};

// Process a batch of pending events.

const processPendingWebhooks =
  async (): Promise<void> => {
    await ensureRazorpayWebhookStorage();

    for (let index = 0; index < BATCH_SIZE; index++) {
      const event = await claimNextWebhook();

      if (!event) {
        break;
      }

      await processWebhookEvent(event);
    }
  };

// Start the background worker.

export const startRazorpayWebhookWorker = () => {
  let stopped = false;

  let running: Promise<void> | undefined;

  const tick = () => {
    if (stopped || running) {
      return;
    }

    running = processPendingWebhooks()
      .catch((error) => {
        console.error(
          "Razorpay webhook worker failed:",
          error instanceof Error
            ? error.name
            : "UnknownError"
        );
      })
      .finally(() => {
        running = undefined;
      });
  };

  const timer = setInterval(
    tick,
    POLL_INTERVAL_MS
  );

  // Process existing pending events immediately.

  tick();

  console.log(
    "Razorpay webhook worker started"
  );

  // Graceful shutdown function.

  return async (): Promise<void> => {
    stopped = true;

    clearInterval(timer);

    await running;

    console.log(
      "Razorpay webhook worker stopped"
    );
  };
};