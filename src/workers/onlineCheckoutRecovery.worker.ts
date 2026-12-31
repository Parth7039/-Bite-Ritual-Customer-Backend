import OnlineCheckout, {
  type IOnlineCheckout,
} from "../models/OnlineCheckout";

import {
  getRazorpayClient,
} from "../config/razorpay";

import {
  releaseCheckoutInventory,
} from "../utils/releaseCheckoutInventory";

import {
  fetchVerifiedRazorpayPayment,
} from "../utils/razorpayVerification";

import {
  finalizeOnlineCheckout,
} from "../utils/finalizeOnlineCheckout";

import {
  recoverMissingGatewayOrder,
} from "../utils/razorpayOrderRecovery";

const POLL_INTERVAL_MS = 30_000;

const RETRY_INTERVAL_MS = 5 * 60_000;

const BATCH_SIZE = 10;

// Locate and temporarily claim an expired reservation.

const claimExpiredCheckout = async () => {
  const now = new Date();

  return OnlineCheckout.findOneAndUpdate(
    {
      inventoryStatus: "held",

      expiresAt: {
        $lte: now,
      },

      $and: [
        {
          $or: [
            {
              status: {
                $in: [
                  "reserved",
                  "creating_gateway_order",
                  "awaiting_payment",
                ],
              },
            },

            {
              status: "requires_reconciliation",

              gatewayOrderId: null,

              capturedPaymentId: null,

              capturedAt: null,

              order: null,

              recoveryError: {
                $in: [
                  null,
                  "GATEWAY_ORDER_CREATION_UNCERTAIN",
                  "GATEWAY_ORDER_REFERENCE_MISSING",
                  "GATEWAY_ORDER_NOT_FOUND",
                  "CHECKOUT_RECOVERY_FAILED",
                ],
              },
            },
          ],
        },

        {
          $or: [
            {
              recoveryNextAttemptAt: {
                $exists: false,
              },
            },

            {
              recoveryNextAttemptAt: {
                $lte: now,
              },
            },
          ],
        },
      ],
    },

    {
      $set: {
        recoveryNextAttemptAt: new Date(
          now.getTime() + RETRY_INTERVAL_MS
        ),
      },
    },

    {
      new: true,

      sort: {
        expiresAt: 1,
      },
    }
  );
};

// Preserve uncertain reservations for review.

const markRequiresReconciliation = async (
  checkout: IOnlineCheckout,

  reason: string
): Promise<void> => {
  await OnlineCheckout.updateOne(
    {
      _id: checkout._id,

      status: checkout.status,

      inventoryStatus: "held",

      gatewayOrderId:
        checkout.gatewayOrderId ?? null,

      capturedPaymentId:
        checkout.capturedPaymentId ?? null,

      order: checkout.order ?? null,
    },

    {
      $set: {
        status: "requires_reconciliation",

        recoveryError: reason,
      },

      $unset: {
        recoveryNextAttemptAt: 1,
      },
    },

    {
      runValidators: true,
    }
  );
};

// Recover an individual expired reservation.

const recoverCheckout = async (
  checkout: IOnlineCheckout
): Promise<void> => {
  // No gateway order creation was attempted.

  if (checkout.status === "reserved") {
    if (
      checkout.gatewayOrderId ||

      checkout.capturedPaymentId ||

      checkout.capturedAt ||

      checkout.order
    ) {
      await markRequiresReconciliation(
        checkout,
        "INVALID_RESERVED_CHECKOUT"
      );

      return;
    }

    await releaseCheckoutInventory(checkout);

    return;
  }

  // Gateway creation may have succeeded remotely
  // before the backend stored the gateway reference.

  if (
  checkout.status === "creating_gateway_order" ||

  checkout.status === "requires_reconciliation"
) {
  const recoveredCheckout =
    await recoverMissingGatewayOrder(
      checkout
    );

  if (!recoveredCheckout) {
    await OnlineCheckout.updateOne(
      {
        _id: checkout._id,

        status: checkout.status,

        inventoryStatus: "held",

        gatewayOrderId: null,

        capturedPaymentId: null,

        capturedAt: null,

        order: null,
      },

      {
        $set: {
          status: "requires_reconciliation",

          recoveryError:
            "GATEWAY_ORDER_NOT_FOUND",
        },
      },

      {
        runValidators: true,
      }
    );

    return;
  }

  checkout = recoveredCheckout;
}
  if (
    checkout.status !== "awaiting_payment"
  ) {
    return;
  }

  const gatewayOrderId =
    checkout.gatewayOrderId;

  if (!gatewayOrderId) {
    await markRequiresReconciliation(
      checkout,
      "GATEWAY_ORDER_REFERENCE_MISSING"
    );

    return;
  }

  const razorpay = getRazorpayClient();

  // Retrieve the authoritative Razorpay order.

  const gatewayOrder =
    await razorpay.orders.fetch(
      gatewayOrderId
    );

  if (
    gatewayOrder.id !== gatewayOrderId ||

    gatewayOrder.receipt !== checkout.receipt ||

    gatewayOrder.amount !== checkout.amountPaise ||

    gatewayOrder.currency !== "INR"
  ) {
    await markRequiresReconciliation(
      checkout,
      "GATEWAY_ORDER_DETAILS_MISMATCH"
    );

    return;
  }

  // Retrieve payment attempts associated
  // with this exact Razorpay order.

  const payments =
    await razorpay.orders.fetchPayments(
      gatewayOrderId
    );

  if (!Array.isArray(payments.items)) {
    throw new Error(
      "INVALID_GATEWAY_PAYMENT_COLLECTION"
    );
  }

  if (
    payments.items.some(
      (payment) =>
        payment.order_id !== gatewayOrderId
    )
  ) {
    await markRequiresReconciliation(
      checkout,
      "GATEWAY_PAYMENT_ASSOCIATION_MISMATCH"
    );

    return;
  }

  const capturedPayments =
    payments.items.filter(
      (payment) =>
        payment.status === "captured"
    );

  // More than one captured payment requires review.

  if (capturedPayments.length > 1) {
    await markRequiresReconciliation(
      checkout,
      "MULTIPLE_CAPTURED_PAYMENTS"
    );

    return;
  }

  // Recover a successfully captured payment.

  if (capturedPayments.length === 1) {
    const verifiedPayment =
      await fetchVerifiedRazorpayPayment(
        checkout,

        capturedPayments[0].id
      );

    await finalizeOnlineCheckout(
      checkout,

      verifiedPayment
    );

    return;
  }

  // Do not release inventory for an active
  // or authorized payment attempt.

  const hasActivePayment =
    payments.items.some(
      (payment) =>
        payment.status === "authorized" ||
        payment.status === "created"
    );

  if (hasActivePayment) {
    return;
  }

  // Previously recorded payments or refunds
  // must not be treated as unpaid reservations.

  if (
    checkout.capturedPaymentId ||

    checkout.capturedAt ||

    checkout.order ||

    gatewayOrder.status === "paid" ||

    payments.items.some(
      (payment) =>
        payment.status === "refunded"
    )
  ) {
    await markRequiresReconciliation(
      checkout,
      "PAYMENT_HISTORY_REQUIRES_REVIEW"
    );

    return;
  }

  // Only empty or entirely failed payment
  // collections are eligible for release.

  const allAttemptsFailed =
    payments.items.every(
      (payment) =>
        payment.status === "failed"
    );

  const unpaid =
    (
      gatewayOrder.status === "created" ||
      gatewayOrder.status === "attempted"
    ) &&

    gatewayOrder.amount_paid === 0 &&

    gatewayOrder.amount_due ===
      checkout.amountPaise &&

    gatewayOrder.attempts ===
      payments.items.length &&

    allAttemptsFailed;

  if (!unpaid) {
    await markRequiresReconciliation(
      checkout,
      "PAYMENT_STATE_UNCERTAIN"
    );

    return;
  }

  // Restore the expired reservation.

  await releaseCheckoutInventory(checkout);
};

// Process a batch of expired reservations.

const processExpiredCheckouts =
  async (): Promise<void> => {
    for (
      let index = 0;
      index < BATCH_SIZE;
      index++
    ) {
      const checkout =
        await claimExpiredCheckout();

      if (!checkout) {
        break;
      }

      try {
        await recoverCheckout(checkout);
      } catch (error) {
        console.error(
          "Online checkout recovery failed:",
          {
            checkoutId: String(checkout._id),

            errorName:
              error instanceof Error
                ? error.name
                : "UnknownError",
          }
        );

        // Keep stock reserved when verification
        // or inventory restoration fails.

        await OnlineCheckout.updateOne(
          {
            _id: checkout._id,

            status: checkout.status,

            inventoryStatus: "held",
          },

          {
            $set: {
              recoveryError:
                "CHECKOUT_RECOVERY_FAILED",
            },
          }
        );
      }
    }
  };

// Start the recovery worker.

export const startOnlineCheckoutRecoveryWorker =
  () => {
    let stopped = false;

    let running: Promise<void> | undefined;

    const tick = () => {
      if (stopped || running) {
        return;
      }

      running = processExpiredCheckouts()
        .catch((error) => {
          console.error(
            "Checkout recovery worker failed:",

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

    tick();

    console.log(
      "Online checkout recovery worker started"
    );

    return async (): Promise<void> => {
      stopped = true;

      clearInterval(timer);

      await running;

      console.log(
        "Online checkout recovery worker stopped"
      );
    };
  };