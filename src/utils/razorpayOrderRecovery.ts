import OnlineCheckout, {
  type IOnlineCheckout,
} from "../models/OnlineCheckout";

import {
  getRazorpayClient,
} from "../config/razorpay";

// Recover a missing Razorpay gateway order ID.

export const recoverMissingGatewayOrder = async (
  checkout: IOnlineCheckout,

  expectedGatewayOrderId?: string
): Promise<IOnlineCheckout | null> => {
  // Only recover interrupted, expired checkouts.

  if (
    checkout.inventoryStatus !== "held" ||

    ![
      "creating_gateway_order",
      "requires_reconciliation",
    ].includes(checkout.status) ||

    checkout.expiresAt.getTime() > Date.now() ||

    checkout.capturedPaymentId ||

    checkout.capturedAt ||

    checkout.order
  ) {
    return null;
  }

  if (checkout.gatewayOrderId) {
    return (
      !expectedGatewayOrderId ||
      checkout.gatewayOrderId ===
        expectedGatewayOrderId
    )
      ? checkout
      : null;
  }

  // Validate the original receipt.

  if (
    checkout.receipt !==
      `BR-${String(checkout._id)}`
  ) {
    throw new Error(
      "INVALID_CHECKOUT_RECEIPT"
    );
  }

  const razorpay = getRazorpayClient();

  // Locate gateway orders using the original receipt.

  const query = {
    receipt: checkout.receipt,

    count: 100,

    skip: 0,
  };

  const result = await razorpay.orders.all(
    query
  );

  if (!Array.isArray(result.items)) {
    throw new Error(
      "INVALID_GATEWAY_ORDER_COLLECTION"
    );
  }

  // Do not assume uniqueness if the response
  // reaches the maximum requested page size.

  if (result.items.length >= query.count) {
    throw new Error(
      "GATEWAY_ORDER_SEARCH_INCOMPLETE"
    );
  }

  const matchingOrders = result.items.filter(
    (entry) =>
      entry.receipt === checkout.receipt
  );

  // No matching order is currently visible.
  // Keep inventory reserved.

  if (matchingOrders.length === 0) {
    return null;
  }

  if (matchingOrders.length !== 1) {
    throw new Error(
      "AMBIGUOUS_GATEWAY_ORDER_RECEIPT"
    );
  }

  const gatewayOrder = matchingOrders[0];

  if (
    typeof gatewayOrder.id !== "string" ||

    !/^order_[a-zA-Z0-9]{1,100}$/.test(
      gatewayOrder.id
    ) ||

    gatewayOrder.amount !==
      checkout.amountPaise ||

    gatewayOrder.currency !== "INR" ||

    (
      expectedGatewayOrderId !== undefined &&
      gatewayOrder.id !==
        expectedGatewayOrderId
    )
  ) {
    throw new Error(
      "RECOVERED_GATEWAY_ORDER_MISMATCH"
    );
  }

  // Atomically restore the gateway order reference.

  const recoveredCheckout =
    await OnlineCheckout.findOneAndUpdate(
      {
        _id: checkout._id,

        receipt: checkout.receipt,

        amountPaise: checkout.amountPaise,

        status: {
          $in: [
            "creating_gateway_order",
            "requires_reconciliation",
          ],
        },

        inventoryStatus: "held",

        gatewayOrderId: null,

        capturedPaymentId: null,

        capturedAt: null,

        order: null,

        expiresAt: {
          $lte: new Date(),
        },
      },

      {
        $set: {
          gatewayOrderId: gatewayOrder.id,

          status: "awaiting_payment",
        },

        $unset: {
          recoveryError: 1,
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

  if (recoveredCheckout) {
    return recoveredCheckout;
  }

  // Another worker may have already recovered it.

  return OnlineCheckout.findOne({
    _id: checkout._id,

    gatewayOrderId: gatewayOrder.id,
  });
};

// Resolve an incoming gateway order reference.

export const resolveCheckoutForGatewayOrder =
  async (
    gatewayOrderId: string
  ): Promise<IOnlineCheckout | null> => {
    const existingCheckout =
      await OnlineCheckout.findOne({
        gatewayOrderId,
      });

    if (existingCheckout) {
      return existingCheckout;
    }

    const razorpay = getRazorpayClient();

    const gatewayOrder =
      await razorpay.orders.fetch(
        gatewayOrderId
      );

    const receipt = gatewayOrder.receipt;
    const amountPaise = gatewayOrder.amount;

    // Validate and narrow Razorpay response types.

    if (
      gatewayOrder.id !== gatewayOrderId ||

      typeof receipt !== "string" ||

      !/^BR-[a-fA-F0-9]{24}$/.test(receipt) ||

      typeof amountPaise !== "number" ||

      !Number.isSafeInteger(amountPaise) ||

      amountPaise <= 0 ||

      gatewayOrder.currency !== "INR"
    ) {
      return null;
    }

    const checkout =
      await OnlineCheckout.findOne({
        receipt,
        amountPaise,
        gatewayOrderId: null,
        inventoryStatus: "held",
      });

    if (!checkout) {
      return null;
    }

    return recoverMissingGatewayOrder(
      checkout,
      gatewayOrderId
    );
  };