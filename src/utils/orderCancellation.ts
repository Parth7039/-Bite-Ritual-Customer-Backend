import type { ClientSession } from "mongoose";

import Order, {
  type IOrder,
} from "../models/Order";

import OrderFulfillment, {
  type IOrderFulfillment,
} from "../models/OrderFulfillment";

import {
  reconcileVendorEarningsForOrder,
} from "./vendorEarningReconciliation";

import {
  reconcileCodOrderPaymentStatus,
  CodPaymentReconciliationError,
} from "./codPaymentReconciliation";

import Product from "../models/Product";

// Supported cancellation statuses.

const cancellableStatuses: ("placed" | "processing")[] = [
  "placed",
  "processing",
];

// Structured cancellation errors.

export class OrderCancellationError extends Error {
  statusCode: number;

  code: string;

  constructor(
    statusCode: number,
    code: string,
    message: string
  ) {
    super(message);

    this.name = "OrderCancellationError";

    this.statusCode = statusCode;

    this.code = code;
  }
}

// Reject inconsistent order data.

const inconsistentOrder = () =>
  new OrderCancellationError(
    409,
    "ORDER_FULFILLMENT_INCONSISTENT",
    "This order requires administrative assistance before cancellation."
  );

// Convert monetary values into integer paise.

const toPaise = (value: number): number => {
  const scaled = value * 100;

  const rounded = Math.round(scaled);

  if (
    !Number.isFinite(value) ||
    value < 0 ||
    !Number.isSafeInteger(rounded) ||
    Math.abs(scaled - rounded) >= 1e-8
  ) {
    throw inconsistentOrder();
  }

  return rounded;
};

// Calculate merchandise subtotal.

const calculateSubtotal = (
  items: IOrder["items"]
): number => {
  let subtotal = 0;

  for (const item of items) {
    const itemTotal = toPaise(
      item.totalPrice
    );

    subtotal += itemTotal;

    if (!Number.isSafeInteger(subtotal)) {
      throw inconsistentOrder();
    }
  }

  return subtotal;
};

// Verify complete fulfillment allocation.

export const validateFulfillmentAllocation = (
  order: IOrder,
  fulfillments: IOrderFulfillment[]
) => {
  const itemMap = new Map<
    string,
    IOrder["items"][number]
  >();

  for (const item of order.items) {
    if (
      !/^[a-fA-F0-9]{24}$/.test(
        item.productId
      ) ||
      itemMap.has(item.productId) ||
      !Number.isSafeInteger(item.quantity) ||
      item.quantity < 1
    ) {
      throw inconsistentOrder();
    }

    itemMap.set(
      item.productId,
      item
    );
  }

  const allocatedIds = new Set<string>();

  for (const fulfillment of fulfillments) {
    if (fulfillment.productIds.length === 0) {
      throw inconsistentOrder();
    }

    const fulfillmentItems: IOrder["items"] = [];

    for (const productId of fulfillment.productIds) {
      const item = itemMap.get(productId);

      if (
        !item ||
        allocatedIds.has(productId)
      ) {
        throw inconsistentOrder();
      }

      // Verify original product ownership.

      if (
        item.ownershipType !==
        fulfillment.ownershipType
      ) {
        throw inconsistentOrder();
      }

      if (
        fulfillment.ownershipType === "vendor"
      ) {
        if (
          !item.vendor ||
          !fulfillment.vendor ||
          String(item.vendor) !==
            String(fulfillment.vendor)
        ) {
          throw inconsistentOrder();
        }
      } else if (
        item.vendor ||
        fulfillment.vendor
      ) {
        throw inconsistentOrder();
      }

      allocatedIds.add(productId);

      fulfillmentItems.push(item);
    }

    // Verify stored fulfillment subtotal.

    if (
      calculateSubtotal(fulfillmentItems) !==
      toPaise(fulfillment.subtotal)
    ) {
      throw inconsistentOrder();
    }
  }

  if (
    allocatedIds.size !== order.items.length
  ) {
    throw inconsistentOrder();
  }

  if (
    calculateSubtotal(order.items) !==
    toPaise(order.subtotal)
  ) {
    throw inconsistentOrder();
  }
};

// Restore inventory using original order quantities.

const restoreInventory = async (
  items: IOrder["items"],
  session: ClientSession
) => {
  for (const item of items) {
    if (
      !/^[a-fA-F0-9]{24}$/.test(
        item.productId
      ) ||
      !Number.isSafeInteger(item.quantity) ||
      item.quantity < 1
    ) {
      throw inconsistentOrder();
    }

    const product = await Product.findById(
      item.productId
    )
      .select("stock")
      .session(session);

    if (
      !product ||
      !Number.isSafeInteger(product.stock) ||
      product.stock < 0 ||
      !Number.isSafeInteger(
        product.stock + item.quantity
      )
    ) {
      throw new OrderCancellationError(
        409,
        "ORDER_INVENTORY_RESTORE_FAILED",
        "Unable to safely restore product inventory."
      );
    }

    const result = await Product.updateOne(
      {
        _id: item.productId,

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
      }
    );

    if (result.matchedCount !== 1) {
      throw new OrderCancellationError(
        409,
        "ORDER_INVENTORY_RESTORE_FAILED",
        "Unable to restore product inventory."
      );
    }
  }
};

// Vendor-specific cancellation request.

export interface VendorCancellationSelection {
  ownershipType?: "vendor";

  fulfillmentId: string;

  vendorId: string;

  version: number;

  reason: string;
}

export interface PlatformCancellationSelection {
  ownershipType: "platform";

  fulfillmentId: string;

  version: number;

  reason: string;
}

export type FulfillmentCancellationSelection =
  | VendorCancellationSelection
  | PlatformCancellationSelection;

// Shared cancellation operation.
//
// Without selection: customer cancels all
// remaining eligible fulfillments.
//
// With selection: cancel one vendor fulfillment.
//
// Must be executed inside a MongoDB transaction.

export const cancelOrderAllocation = async (
  order: IOrder,
  session: ClientSession,
  selection?: FulfillmentCancellationSelection
) => {
  if (!session.inTransaction()) {
    throw new Error(
      "Cancellation requires an active transaction."
    );
  }

  // Verify the parent order is still cancellable.

  if (
    !cancellableStatuses.some(
    (status) => status === order.orderStatus
    )
  ) {
    throw new OrderCancellationError(
      409,
      "ORDER_CANNOT_BE_CANCELLED",
      "This order can no longer be cancelled."
    );
  }

  // Restrict cancellation to unpaid COD.

  if (
    order.paymentMethod !== "cod" ||
    ![
      "cod_pending",
      "pending",
    ].includes(order.paymentStatus)
  ) {
    throw new OrderCancellationError(
      409,
      "PAYMENT_REQUIRES_SEPARATE_HANDLING",
      "This order requires separate payment handling."
    );
  }

  const fulfillments =
    await OrderFulfillment.find({
      order: order._id,
    }).session(session);

  const usesFulfillments =
    order.fulfillmentVersion === 1 ||
    fulfillments.length > 0;

  let targetFulfillments:
    IOrderFulfillment[] = [];

  let itemsToRestore: IOrder["items"] = [];

  let allCancelled = true;

  let cancelledSubtotalPaise = 0;

  const originalSubtotalPaise =
    toPaise(order.subtotal);

  const originalTotalPaise =
    toPaise(order.totalAmount);

  if (usesFulfillments) {
    if (fulfillments.length === 0) {
      throw inconsistentOrder();
    }

    validateFulfillmentAllocation(
      order,
      fulfillments
    );

    // Previously cancelled fulfillments must not
    // have their inventory restored again.

    const alreadyCancelled =
      fulfillments.filter(
        (fulfillment) =>
          fulfillment.status === "cancelled"
      );

    for (const fulfillment of alreadyCancelled) {
      if (!fulfillment.cancelledAt) {
        throw inconsistentOrder();
      }

      cancelledSubtotalPaise += toPaise(
        fulfillment.subtotal
      );
    }

    if (
      alreadyCancelled.length > 0 &&
      (
        order.cancelledSubtotal === undefined ||
        toPaise(order.cancelledSubtotal) !==
          cancelledSubtotalPaise
      )
    ) {
      throw inconsistentOrder();
    }

    // Select one vendor fulfillment.

    // Select one authorized seller fulfillment.

if (selection) {
  const target = fulfillments.find(
    (fulfillment) => {
      if (
        String(fulfillment._id) !==
        selection.fulfillmentId
      ) {
        return false;
      }

      // Administrator cancellation.

      if (
        selection.ownershipType === "platform"
      ) {
        return (
          fulfillment.ownershipType ===
            "platform" &&

          fulfillment.vendor == null &&

          fulfillment.sellerKey ===
            "platform"
        );
      }

      // Vendor cancellation.

      return (
        fulfillment.ownershipType ===
          "vendor" &&

        String(fulfillment.vendor) ===
          selection.vendorId
      );
    }
  );

      if (!target) {
        throw new OrderCancellationError(
          404,
          "ORDER_NOT_FOUND",
          "Order not found."
        );
      }

      if (target.__v !== selection.version) {
        throw new OrderCancellationError(
          409,
          "ORDER_VERSION_CONFLICT",
          "This order has changed. Refresh and try again."
        );
      }

      targetFulfillments = [target];

    } else {
      // Full customer cancellation must exclude
      // previously cancelled fulfillments.

      targetFulfillments =
        fulfillments.filter(
          (fulfillment) =>
            fulfillment.status !== "cancelled"
        );
    }

    if (targetFulfillments.length === 0) {
      throw new OrderCancellationError(
        409,
        "ORDER_ALREADY_CANCELLED",
        "This order has already been cancelled."
      );
    }

    // Every selected fulfillment must still
    // be in an eligible cancellation status.

    for (const fulfillment of targetFulfillments) {
      if (
        !cancellableStatuses.some(
        (status) => status === fulfillment.status
        )
      ) {
        throw new OrderCancellationError(
          409,
          "ORDER_CANNOT_BE_CANCELLED",
          "One or more selected fulfillments can no longer be cancelled."
        );
      }

      cancelledSubtotalPaise += toPaise(
        fulfillment.subtotal
      );
    }

    allCancelled =
      alreadyCancelled.length +
      targetFulfillments.length ===
      fulfillments.length;

    // Partial cancellation currently supports
    // free shipping and no discounts only.

    if (
      selection &&
      (
        order.shippingCost !== 0 ||
        order.discount !== 0 ||
        originalTotalPaise !== originalSubtotalPaise
      )
    ) {
      throw new OrderCancellationError(
        409,
        "ORDER_AMOUNT_REQUIRES_RECONCILIATION",
        "This order requires administrative amount reconciliation."
      );
    }

    const targetProductIds = new Set(
      targetFulfillments.flatMap(
        (fulfillment) =>
          fulfillment.productIds
      )
    );

    itemsToRestore = order.items.filter(
      (item) =>
        targetProductIds.has(item.productId)
    );

  } else {
    // Compatibility with older orders that
    // do not have seller fulfillments.

    if (selection) {
      throw inconsistentOrder();
    }

    itemsToRestore = order.items;

    cancelledSubtotalPaise =
      originalSubtotalPaise;
  }

  if (
    !Number.isSafeInteger(
      cancelledSubtotalPaise
    ) ||
    cancelledSubtotalPaise >
      originalSubtotalPaise ||
    itemsToRestore.length === 0
  ) {
    throw inconsistentOrder();
  }

  const remainingAmountPaise =
    allCancelled
      ? 0
      : originalTotalPaise -
        cancelledSubtotalPaise;

  if (remainingAmountPaise < 0) {
    throw inconsistentOrder();
  }

  const now = new Date();

  const cancellationReason =
    selection?.reason ??
    "Cancelled by customer";

  // 1. Cancel selected fulfillment records.

  if (targetFulfillments.length > 0) {
    const result =
      await OrderFulfillment.updateMany(
        {
          _id: {
            $in: targetFulfillments.map(
              (fulfillment) => fulfillment._id
            ),
          },

          order: order._id,

          status: {
            $in: cancellableStatuses,
          },

          ...(selection
            ? {
                __v: selection.version,
              }
            : {}),
        },

        {
          $set: {
            status: "cancelled",

            cancelledAt: now,

            cancellationReason,
          },

          $push: {
            trackingHistory: {
              status: "cancelled",

              description: !selection
                ? "Fulfillment cancelled by customer."
                : selection.ownershipType === "platform"
                  ? "Fulfillment cancelled by Bite Ritual."
                  : "Fulfillment cancelled by vendor.",

              timestamp: now,
            },
          },

          $inc: {
            __v: 1,
          },
        },

        {
          session,

          runValidators: true,
        }
      );

    if (
      result.matchedCount !==
      targetFulfillments.length
    ) {
      throw new OrderCancellationError(
        409,
        "ORDER_ALREADY_UPDATED",
        "This order has changed. Refresh and try again."
      );
    }
  }

  // 2. Restore only newly cancelled products.

  await restoreInventory(
    itemsToRestore,
    session
  );

  // 3. Reconcile the parent order.
  //
  // Original purchase amounts remain unchanged.

  const updatedOrder =
    await Order.findOneAndUpdate(
      {
        _id: order._id,

        orderStatus: order.orderStatus,

        paymentStatus: order.paymentStatus,

        paymentMethod: "cod",
      },

      {
        $set: {
          cancelledSubtotal:
            cancelledSubtotalPaise / 100,

          remainingAmount:
            remainingAmountPaise / 100,

          ...(allCancelled
            ? {
                orderStatus: "cancelled",
              }
            : {}),
        },

        $push: {
          trackingHistory: {
            status: allCancelled
              ? "cancelled"
              : "partially_cancelled",

            description: allCancelled
              ? "Your order has been cancelled."
              : "A seller fulfillment in your order has been cancelled.",

            timestamp: now,
          },
        },

        $inc: {
          __v: 1,
        },
      },

      {
        new: true,

        session,

        runValidators: true,
      }
    );

  if (!updatedOrder) {
    throw new OrderCancellationError(
      409,
      "ORDER_ALREADY_UPDATED",
      "This order has changed. Refresh and try again."
    );
  }

  try {
  await reconcileCodOrderPaymentStatus(
    updatedOrder._id,
    session
  );

  await reconcileVendorEarningsForOrder(
    updatedOrder._id,
    session
  );
} catch (error) {
  if (error instanceof CodPaymentReconciliationError) {
    throw new OrderCancellationError(
      409,
      "PAYMENT_RECONCILIATION_REQUIRED",
      error.message
    );
  }

  throw error;
}

  return {
    allCancelled,

    cancelledSubtotal:
      cancelledSubtotalPaise / 100,

    remainingAmount:
      remainingAmountPaise / 100,
  };
};