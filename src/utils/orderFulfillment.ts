import type {
  ClientSession,
  Types,
} from "mongoose";

import type { IOrder } from "../models/Order";

import OrderFulfillment from "../models/OrderFulfillment";

import type {
  FulfillmentOwnershipType,
} from "../models/OrderFulfillment";

interface FulfillmentGroup {
  sellerKey: string;

  ownershipType: FulfillmentOwnershipType;

  vendor: Types.ObjectId | null;

  productIds: string[];

  subtotalPaise: number;
}

// Create independent seller fulfillments
// from existing order item snapshots.
export const createOrderFulfillments = async (
  orderId: Types.ObjectId,

  orderNumber: string,

  items: IOrder["items"],

  session: ClientSession
): Promise<void> => {
  if (items.length === 0) {
    throw new Error("EMPTY_ORDER_FULFILLMENT");
  }

  const groups =
    new Map<string, FulfillmentGroup>();

  const assignedProductIds =
    new Set<string>();

  for (const item of items) {
    let sellerKey: string;

    let ownershipType: FulfillmentOwnershipType;

    let vendor: Types.ObjectId | null = null;

    // Determine ownership from the purchased
    // item snapshot, not the current product.
    if (
      item.ownershipType === "platform" &&
      !item.vendor
    ) {
      sellerKey = "platform";

      ownershipType = "platform";
    } else if (
      item.ownershipType === "vendor" &&
      item.vendor
    ) {
      vendor = item.vendor;

      sellerKey = `vendor:${String(vendor)}`;

      ownershipType = "vendor";
    } else {
      throw new Error(
        "INVALID_FULFILLMENT_OWNERSHIP"
      );
    }

    // Prevent allocating the same order item
    // to multiple fulfillments.
    if (assignedProductIds.has(item.productId)) {
      throw new Error(
        "DUPLICATE_FULFILLMENT_PRODUCT"
      );
    }

    assignedProductIds.add(item.productId);

    const itemTotalPaise = Math.round(
      item.totalPrice * 100
    );

    if (
      !Number.isSafeInteger(itemTotalPaise) ||
      itemTotalPaise < 0
    ) {
      throw new Error(
        "ORDER_TOTAL_INVALID"
      );
    }

    // Find or create seller group.
    let group = groups.get(sellerKey);

    if (!group) {
      group = {
        sellerKey,

        ownershipType,

        vendor,

        productIds: [],

        subtotalPaise: 0,
      };

      groups.set(sellerKey, group);
    }

    const nextSubtotal =
      group.subtotalPaise + itemTotalPaise;

    if (!Number.isSafeInteger(nextSubtotal)) {
      throw new Error("ORDER_TOTAL_INVALID");
    }

    group.productIds.push(item.productId);

    group.subtotalPaise = nextSubtotal;
  }

  // Convert seller groups into fulfillment documents.
  const fulfillments = Array.from(
    groups.values()
  ).map((group, index) => ({
    order: orderId,

    fulfillmentNumber:
      `${orderNumber}-F` +
      String(index + 1).padStart(2, "0"),

    sellerKey: group.sellerKey,

    ownershipType: group.ownershipType,

    vendor: group.vendor,

    productIds: group.productIds,

    subtotal: group.subtotalPaise / 100,

    status: "placed" as const,

    trackingHistory: [
      {
        status: "placed" as const,

        description:
          "Order fulfillment has been created.",

        timestamp: new Date(),
      },
    ],
  }));

  // Fulfillments must be created in the same
  // transaction as the parent order.
  await OrderFulfillment.create(
    fulfillments,
    {
      session,

      ordered: true,
    }
  );
};