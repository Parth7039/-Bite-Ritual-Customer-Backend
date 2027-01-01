import OnlineRefund, {
  type IOnlineRefund,
} from "../models/OnlineRefund";

import OnlineCheckout from "../models/OnlineCheckout";

import Order from "../models/Order";

import {
  getRazorpayClient,
} from "../config/razorpay";

import {
  ensureOnlineRefundStorage,
} from "../controllers/adminOnlineRefund.controller";

import {
  fetchVerifiedGatewayRefund,
} from "../utils/razorpayRefundVerification";

const POLL_INTERVAL_MS = 60_000;

const RETRY_INTERVAL_MS = 15 * 60_000;

const CLAIM_INTERVAL_MS = 5 * 60_000;

const SUBMISSION_TIMEOUT_MS = 2 * 60_000;

const BATCH_SIZE = 10;

// Atomically claim a refund for verification.

const claimRefund = async () => {
  const now = new Date();

  return OnlineRefund.findOneAndUpdate(
    {
      $and: [
        {
          $or: [
            {
              status: {
                $in: [
                  "pending",
                  "requires_reconciliation",
                ],
              },
            },

            {
              status: "submitting",

              submittedAt: {
                $lte: new Date(
                  now.getTime() -
                    SUBMISSION_TIMEOUT_MS
                ),
              },
            },
          ],
        },

        {
          $or: [
            {
              verificationNextAttemptAt: {
                $exists: false,
              },
            },

            {
              verificationNextAttemptAt: {
                $lte: now,
              },
            },
          ],
        },
      ],
    },

    {
      $inc: {
        verificationAttempts: 1,
      },

      $set: {
        verificationNextAttemptAt: new Date(
          now.getTime() +
            CLAIM_INTERVAL_MS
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

// Prevent stale verification attempts
// from overwriting newer results.

const getClaimFilter = (
  refund: IOnlineRefund
) => ({
  _id: refund._id,

  status: refund.status,

  verificationAttempts:
    refund.verificationAttempts,

  gatewayRefundId:
    refund.gatewayRefundId ?? null,
});

// Flag an unresolved refund for review.

const markRequiresReconciliation =
  async (
    refund: IOnlineRefund,

    reason: string
  ): Promise<void> => {
    await OnlineRefund.updateOne(
      getClaimFilter(refund),

      {
        $set: {
          status:
            "requires_reconciliation",

          verificationError: reason,

          verificationNextAttemptAt:
            new Date(
              Date.now() +
                RETRY_INTERVAL_MS
            ),
        },
      },

      {
        runValidators: true,
      }
    );
  };

// Verify an individual refund.

const reconcileRefund = async (
  refund: IOnlineRefund
): Promise<void> => {
  // Verify the associated checkout.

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
    await markRequiresReconciliation(
      refund,

      "REFUND_CHECKOUT_DETAILS_MISMATCH"
    );

    return;
  }

  // Ensure no customer order was created.

  const existingOrder =
    await Order.exists({
      orderNumber:
        `BR-ON-${String(checkout._id)}`,
    });

  if (existingOrder) {
    await markRequiresReconciliation(
      refund,

      "REFUND_ORDER_CONFLICT"
    );

    return;
  }

  const gatewayRefund =
    await fetchVerifiedGatewayRefund(
      refund
    );

  // Never submit a replacement refund when
  // the original refund cannot be located.

  if (!gatewayRefund) {
    await markRequiresReconciliation(
      refund,

      "GATEWAY_REFUND_NOT_FOUND"
    );

    return;
  }

  // Verify the original payment.

  const razorpay = getRazorpayClient();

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

    (
      payment.status !== "captured" &&

      payment.status !== "refunded"
    )
  ) {
    await markRequiresReconciliation(
      refund,

      "REFUND_PAYMENT_DETAILS_MISMATCH"
    );

    return;
  }

  // Gateway refund is still pending.

  if (gatewayRefund.status === "pending") {
    await OnlineRefund.updateOne(
      getClaimFilter(refund),

      {
        $set: {
          gatewayRefundId:
            gatewayRefund.gatewayRefundId,

          gatewayStatus: "pending",

          status: "pending",

          verifiedAt: new Date(),

          verificationNextAttemptAt:
            new Date(
              Date.now() +
                RETRY_INTERVAL_MS
            ),
        },

        $unset: {
          verificationError: 1,

          failureReason: 1,
        },
      },

      {
        runValidators: true,
      }
    );

    return;
  }

  // Gateway reported a failed refund.

  if (gatewayRefund.status === "failed") {
    await OnlineRefund.updateOne(
      getClaimFilter(refund),

      {
        $set: {
          gatewayRefundId:
            gatewayRefund.gatewayRefundId,

          gatewayStatus: "failed",

          status: "failed",

          verifiedAt: new Date(),

          failureReason:
            "GATEWAY_REFUND_FAILED",
        },

        $unset: {
          verificationNextAttemptAt: 1,

          verificationError: 1,
        },
      },

      {
        runValidators: true,
      }
    );

    return;
  }

  // Confirm that the entire payment
  // has been refunded.

  if (
    payment.status !== "refunded" ||

    payment.amount_refunded !==
      refund.amountPaise
  ) {
    await markRequiresReconciliation(
      refund,

      "FULL_REFUND_NOT_CONFIRMED"
    );

    return;
  }

  const now = new Date();

  // Mark the local refund as processed.

  await OnlineRefund.updateOne(
    getClaimFilter(refund),

    {
      $set: {
        gatewayRefundId:
          gatewayRefund.gatewayRefundId,

        gatewayStatus: "processed",

        status: "processed",

        processedAt: now,

        verifiedAt: now,
      },

      $unset: {
        verificationNextAttemptAt: 1,

        verificationError: 1,

        failureReason: 1,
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

// Process pending and unresolved refunds.

const processRefunds = async (): Promise<void> => {
  // Reconciliation remains active even when
  // submission itself is disabled.

  if (
    !process.env.RAZORPAY_KEY_ID?.startsWith(
      "rzp_test_"
    ) ||

    !process.env.RAZORPAY_KEY_SECRET
  ) {
    return;
  }

  await ensureOnlineRefundStorage();

  for (
    let index = 0;
    index < BATCH_SIZE;
    index++
  ) {
    const refund = await claimRefund();

    if (!refund) {
      break;
    }

    try {
      await reconcileRefund(refund);
    } catch (error) {
      console.error(
        "Online refund verification failed:",

        {
          refundId: String(refund._id),

          errorName:
            error instanceof Error
              ? error.name
              : "UnknownError",
        }
      );

      await markRequiresReconciliation(
        refund,

        "REFUND_VERIFICATION_FAILED"
      );
    }
  }
};

// Start the refund verification worker.

export const startOnlineRefundRecoveryWorker =
  () => {
    let stopped = false;

    let running: Promise<void> | undefined;

    const tick = () => {
      if (stopped || running) {
        return;
      }

      running = processRefunds()
        .catch((error) => {
          console.error(
            "Online refund recovery worker failed:",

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
      "Online refund recovery worker started"
    );

    return async (): Promise<void> => {
      stopped = true;

      clearInterval(timer);

      await running;

      console.log(
        "Online refund recovery worker stopped"
      );
    };
  };