import mongoose from "mongoose";

import OnlineCheckout, {
  type IOnlineCheckout,
} from "../models/OnlineCheckout";

import Order from "../models/Order";
import OrderFulfillment from "../models/OrderFulfillment";

import { toOrderItems } from "./checkoutInventory";

import {
  createOrderFulfillments,
} from "./orderFulfillment";

import {
  createVendorEarnings,
  verifyVendorEarningStorage,
} from "./createVendorEarnings";

import {
  RazorpayVerificationError,
  type VerifiedRazorpayPayment,
} from "./razorpayVerification";

export type OnlineFinalizationResult =
  | {
      status: "completed";
      orderId: string;
    }
  | {
      status: "requires_reconciliation";
      checkoutId: string;
    };

const reconciliationError = () =>
  new RazorpayVerificationError(
    409,
    "ONLINE_PAYMENT_RECONCILIATION_REQUIRED",
    "This payment requires administrative reconciliation."
  );

// Finalize a server-verified captured payment.

export const finalizeOnlineCheckout = async (
  originalCheckout: IOnlineCheckout,
  payment: VerifiedRazorpayPayment
): Promise<OnlineFinalizationResult> => {
  // Initialize storage before the transaction.

  await Order.init();

  await OrderFulfillment.init();

  if (
    originalCheckout.items.some(
      (item) => item.ownershipType === "vendor"
    )
  ) {
    await verifyVendorEarningStorage();
  }

  const session = await mongoose.startSession();

  try {
    const result = await session.withTransaction(
      async (): Promise<OnlineFinalizationResult> => {
        // Retrieve the most recent checkout state.

        const checkout = await OnlineCheckout.findOne({
          _id: originalCheckout._id,
          user: originalCheckout.user,
        }).session(session);

        if (!checkout) {
          throw new RazorpayVerificationError(
            404,
            "CHECKOUT_NOT_FOUND",
            "Checkout session not found."
          );
        }

        // Verify payment against the stored snapshot.

        if (
          checkout.gatewayOrderId !==
            payment.gatewayOrderId ||
          checkout.amountPaise !==
            payment.amountPaise ||
          checkout.currency !== payment.currency ||
          payment.currency !== "INR"
        ) {
          throw reconciliationError();
        }

        // Prevent duplicate order creation.

        if (checkout.status === "completed") {
          if (
            checkout.capturedPaymentId !==
              payment.paymentId ||
            !checkout.order ||
            checkout.inventoryStatus !== "consumed"
          ) {
            throw reconciliationError();
          }

          return {
            status: "completed",
            orderId: String(checkout.order),
          };
        }

        // Prevent replacement of recorded payment evidence.

        if (
          checkout.capturedPaymentId &&
          checkout.capturedPaymentId !== payment.paymentId
        ) {
          throw reconciliationError();
        }

        // Handle payments captured after stock release.

        if (
          checkout.inventoryStatus === "released" &&
          !checkout.order
        ) {
          checkout.status = "requires_reconciliation";

          checkout.capturedPaymentId =
            payment.paymentId;

          checkout.capturedAt =
            checkout.capturedAt || payment.verifiedAt;

          // Preserve the reason for administrative refund review.
          // Released inventory must not be consumed or restored again.

          checkout.recoveryError =
            "PAYMENT_CAPTURED_AFTER_INVENTORY_RELEASE";

          checkout.recoveryNextAttemptAt = undefined;

          await checkout.save({ session });

          return {
            status: "requires_reconciliation",
            checkoutId: String(checkout._id),
          };
        }

        // Only held inventory can be consumed.

        if (
          checkout.inventoryStatus !== "held" ||
          checkout.order ||
          ![
            "awaiting_payment",
            "requires_reconciliation",
          ].includes(checkout.status)
        ) {
          throw reconciliationError();
        }

        // Validate the original checkout snapshot.

        await checkout.validate();

        const orderItems = toOrderItems(
          checkout.items
        );

        const subtotal =
          checkout.subtotalPaise / 100;

        const totalAmount =
          checkout.amountPaise / 100;

        const address = checkout.shippingAddress;

        // Deterministic order number for online checkout.

        const orderNumber =
          `BR-ON-${String(checkout._id)}`;

        // Create the confirmed customer order.

        const [order] = await Order.create(
          [
            {
              orderNumber,

              fulfillmentVersion: 1,

              user: checkout.user,

              items: orderItems,

              shippingAddress: {
                fullName: address.fullName,
                phone: address.phone,
                addressLine1: address.addressLine1,
                addressLine2: address.addressLine2,
                city: address.city,
                state: address.state,
                postalCode: address.postalCode,
                country: address.country,
              },

              subtotal,

              shippingCost: 0,

              discount: 0,

              totalAmount,

              cancelledSubtotal: 0,

              remainingAmount: totalAmount,

              paymentMethod: "razorpay",

              paymentStatus: "paid",

              orderStatus: "placed",

              trackingHistory: [
                {
                  status: "payment_confirmed",

                  description:
                    "Your online payment has been confirmed.",

                  timestamp: payment.verifiedAt,
                },
                {
                  status: "placed",

                  description:
                    "Your order has been placed successfully.",

                  timestamp: new Date(),
                },
              ],
            },
          ],
          { session }
        );

        if (!order) {
          throw new Error(
            "ONLINE_ORDER_CREATION_FAILED"
          );
        }

        // Generate separate seller fulfillments.

        await createOrderFulfillments(
          order._id,
          order.orderNumber,
          orderItems,
          session
        );

        // Consume the original inventory reservation.

        checkout.status = "completed";

        checkout.inventoryStatus = "consumed";

        checkout.capturedPaymentId =
          payment.paymentId;

        checkout.capturedAt =
          checkout.capturedAt || payment.verifiedAt;

        checkout.order = order._id;

        // Clear obsolete recovery metadata after successful finalization.

        checkout.recoveryError = undefined;

        checkout.recoveryNextAttemptAt = undefined;

        await checkout.save({ session });

        // Generate earnings from verified order snapshots.

        await createVendorEarnings(order, session);

        return {
          status: "completed",
          orderId: String(order._id),
        };
      }
    );

    if (!result) {
      throw new Error(
        "ONLINE_CHECKOUT_FINALIZATION_FAILED"
      );
    }

    return result;
  } finally {
    await session.endSession();
  }
};
