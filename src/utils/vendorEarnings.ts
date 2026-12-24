import type { IOrder } from "../models/Order";

import type {
  IOrderFulfillment,
} from "../models/OrderFulfillment";

import {
  isValidCommissionRate,
} from "./vendorEligibility";

// Convert rupees into integer paise.

const toPaise = (value: number): number => {
  const scaled = value * 100;

  const rounded = Math.round(scaled);

  if (
    !Number.isFinite(value) ||
    value < 0 ||
    !Number.isSafeInteger(rounded) ||
    Math.abs(scaled - rounded) >= 1e-8
  ) {
    throw new Error("Invalid monetary value.");
  }

  return rounded;
};

// Verify safe integer calculations.

const safeInteger = (value: number): number => {
  if (
    !Number.isSafeInteger(value) ||
    value < 0
  ) {
    throw new Error("Invalid earnings calculation.");
  }

  return value;
};

// Calculate commission without unsafe
// intermediate multiplication.

const calculateCommissionPaise = (
  grossPaise: number,

  commissionBasisPoints: number
): number => {
  const quotient = Math.floor(
    grossPaise / 10000
  );

  const remainder = grossPaise % 10000;

  return safeInteger(
    quotient * commissionBasisPoints +

    Math.floor(
      (
        remainder * commissionBasisPoints +
        5000
      ) / 10000
    )
  );
};

// Individual product earnings.

export interface VendorItemEarnings {
  productId: string;

  name: string;

  quantity: number;

  commissionRate: number;

  grossAmountPaise: number;

  commissionAmountPaise: number;

  vendorAmountPaise: number;
}

// Complete vendor fulfillment calculation.

export interface VendorFulfillmentEarnings {
  orderId: string;

  fulfillmentId: string;

  vendorId: string;

  currency: "INR";

  grossAmountPaise: number;

  commissionAmountPaise: number;

  vendorAmountPaise: number;

  items: VendorItemEarnings[];
}

// Calculate original merchandise earnings
// using immutable order snapshots.

export const calculateVendorFulfillmentEarnings = (
  order: Pick<
    IOrder,
    | "_id"
    | "fulfillmentVersion"
    | "items"
    | "subtotal"
    | "shippingCost"
    | "discount"
    | "totalAmount"
  >,

  fulfillment: Pick<
    IOrderFulfillment,
    | "_id"
    | "order"
    | "ownershipType"
    | "vendor"
    | "sellerKey"
    | "productIds"
    | "subtotal"
  >
): VendorFulfillmentEarnings => {

  // Validate fulfillment ownership.

  if (
    order.fulfillmentVersion !== 1 ||

    String(fulfillment.order) !==
      String(order._id) ||

    fulfillment.ownershipType !== "vendor" ||

    !fulfillment.vendor
  ) {
    throw new Error(
      "Invalid vendor fulfillment."
    );
  }

  const vendorId = String(
    fulfillment.vendor
  );

  if (
    fulfillment.sellerKey !==
      `vendor:${vendorId}`
  ) {
    throw new Error(
      "Invalid fulfillment seller key."
    );
  }

  // Shipping and discount allocation
  // will be handled separately.

  if (
    order.shippingCost !== 0 ||

    order.discount !== 0 ||

    toPaise(order.totalAmount) !==
      toPaise(order.subtotal)
  ) {
    throw new Error(
      "Order requires additional reconciliation."
    );
  }

  // Validate product allocation.

  const productIds = new Set(
    fulfillment.productIds
  );

  if (
    productIds.size === 0 ||

    productIds.size !==
      fulfillment.productIds.length
  ) {
    throw new Error(
      "Invalid fulfillment product allocation."
    );
  }

  const vendorItems = order.items.filter(
    (item) =>
      item.ownershipType === "vendor" &&

      String(item.vendor) === vendorId
  );

  const allocatedItems = new Set(
    vendorItems.map(
      (item) => item.productId
    )
  );

  if (
    vendorItems.length !== productIds.size ||

    allocatedItems.size !== productIds.size ||

    vendorItems.some(
      (item) =>
        !productIds.has(item.productId)
    )
  ) {
    throw new Error(
      "Vendor product allocation mismatch."
    );
  }

  let grossAmountPaise = 0;

  let commissionAmountPaise = 0;

  let vendorAmountPaise = 0;

  const items: VendorItemEarnings[] = [];

  for (const item of vendorItems) {

    // Use commission captured at purchase.

    const commissionRate =
      item.commissionRate;

    if (
      !isValidCommissionRate(
        commissionRate
      )
    ) {
      throw new Error(
        "Invalid commission snapshot."
      );
    }

    if (
      !Number.isSafeInteger(item.quantity) ||
      item.quantity < 1
    ) {
      throw new Error(
        "Invalid product quantity."
      );
    }

    const unitPricePaise =
      toPaise(item.unitPrice);

    const itemGrossPaise = safeInteger(
      unitPricePaise * item.quantity
    );

    if (
      itemGrossPaise !==
        toPaise(item.totalPrice)
    ) {
      throw new Error(
        "Order item amount mismatch."
      );
    }

    // 15% = 1500 basis points.

    const commissionBasisPoints =
      Math.round(commissionRate * 100);

    const itemCommissionPaise =
      calculateCommissionPaise(
        itemGrossPaise,

        commissionBasisPoints
      );

    const itemVendorPaise =
      itemGrossPaise -
      itemCommissionPaise;

    grossAmountPaise = safeInteger(
      grossAmountPaise + itemGrossPaise
    );

    commissionAmountPaise = safeInteger(
      commissionAmountPaise +
      itemCommissionPaise
    );

    vendorAmountPaise = safeInteger(
      vendorAmountPaise +
      itemVendorPaise
    );

    items.push({
      productId: item.productId,

      name: item.name,

      quantity: item.quantity,

      commissionRate,

      grossAmountPaise:
        itemGrossPaise,

      commissionAmountPaise:
        itemCommissionPaise,

      vendorAmountPaise:
        itemVendorPaise,
    });
  }

  // Verify fulfillment subtotal.

  if (
    grossAmountPaise !==
      toPaise(fulfillment.subtotal)
  ) {
    throw new Error(
      "Fulfillment subtotal mismatch."
    );
  }

  return {
    orderId: String(order._id),

    fulfillmentId: String(
      fulfillment._id
    ),

    vendorId,

    currency: "INR",

    grossAmountPaise,

    commissionAmountPaise,

    vendorAmountPaise,

    items,
  };
};