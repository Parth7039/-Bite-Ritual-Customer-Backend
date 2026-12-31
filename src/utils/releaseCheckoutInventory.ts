import mongoose from "mongoose";

import OnlineCheckout, {
  type IOnlineCheckout,
} from "../models/OnlineCheckout";

import Product from "../models/Product";

// Restore an expired checkout reservation.
//
// Gateway-backed checkouts must first be
// verified as currently unpaid by the caller.

export const releaseCheckoutInventory = async (
  originalCheckout: IOnlineCheckout
): Promise<void> => {
  const expectedStatus = originalCheckout.status;

  const expectedGatewayOrderId =
    originalCheckout.gatewayOrderId ?? null;

  if (
    !(
      (
        expectedStatus === "reserved" &&
        expectedGatewayOrderId === null
      ) ||
      (
        expectedStatus === "awaiting_payment" &&
        expectedGatewayOrderId !== null
      )
    )
  ) {
    throw new Error(
      "Checkout is not eligible for inventory release."
    );
  }

  const session = await mongoose.startSession();

  try {
    await session.withTransaction(
      async () => {
        // Recheck the reservation within the transaction.

        const checkout = await OnlineCheckout.findOne({
          _id: originalCheckout._id,

          status: expectedStatus,

          inventoryStatus: "held",

          gatewayOrderId: expectedGatewayOrderId,

          capturedPaymentId: null,

          capturedAt: null,

          order: null,

          expiresAt: {
            $lte: new Date(),
          },
        }).session(session);

        // Another worker may have processed it.

        if (!checkout) {
          return;
        }

        const processedProducts = new Set<string>();

        // Restore each product reservation.

        for (const item of checkout.items) {
          const productId = item.productId.toLowerCase();

          if (
            !mongoose.isValidObjectId(productId) ||

            processedProducts.has(productId) ||

            !Number.isSafeInteger(item.quantity) ||

            item.quantity < 1
          ) {
            throw new Error(
              "INVALID_INVENTORY_RESERVATION"
            );
          }

          processedProducts.add(productId);

          const product = await Product.findById(
            productId
          )
            .select("_id stock")
            .session(session);

          if (
            !product ||

            !Number.isSafeInteger(product.stock) ||

            product.stock < 0 ||

            !Number.isSafeInteger(
              product.stock + item.quantity
            )
          ) {
            throw new Error(
              "PRODUCT_INVENTORY_REQUIRES_RECONCILIATION"
            );
          }

          const result = await Product.updateOne(
            {
              _id: product._id,

              stock: product.stock,
            },

            {
              $inc: {
                stock: item.quantity,

                __v: 1,
              },
            },

            {
              session,

              runValidators: true,
            }
          );

          if (result.matchedCount !== 1) {
            throw new Error(
              "INVENTORY_RESTORE_FAILED"
            );
          }
        }

        // Mark the reservation as released.

        checkout.status = "released";

        checkout.inventoryStatus = "released";

        checkout.recoveryNextAttemptAt = undefined;

        checkout.recoveryError = undefined;

        await checkout.save({ session });
      },

      {
        readConcern: {
          level: "snapshot",
        },

        writeConcern: {
          w: "majority",
        },
      }
    );
  } finally {
    await session.endSession();
  }
};