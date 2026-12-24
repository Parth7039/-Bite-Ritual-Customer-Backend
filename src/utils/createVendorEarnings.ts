import type { ClientSession } from "mongoose";

import type { IOrder } from "../models/Order";

import VendorEarning from "../models/VendorEarning";
import OrderFulfillment from "../models/OrderFulfillment";

import {
  calculateVendorFulfillmentEarnings,
} from "./vendorEarnings";

import {
  validateFulfillmentAllocation,
} from "./orderCancellation";

// Verify storage and duplicate prevention indexes.

export const verifyVendorEarningStorage = async () => {
  try {
    await VendorEarning.init();

    const indexes =
      await VendorEarning.collection.indexes();

    const uniqueIndexExists = indexes.some(
      (index) =>
        index.unique === true &&
        Object.keys(index.key).length === 1 &&
        index.key.fulfillment === 1 &&
        !index.sparse &&
        !index.partialFilterExpression
    );

    if (!uniqueIndexExists) {
      throw new Error(
        "Vendor earning unique index is missing."
      );
    }
  } catch (error) {
    console.error(
      "Vendor earning storage error:",
      error
    );

    throw new Error(
      "VENDOR_EARNINGS_STORAGE_NOT_READY"
    );
  }
};

// Create earnings for a newly placed order.

export const createVendorEarnings = async (
  order: IOrder,
  session: ClientSession
): Promise<void> => {
  if (!session.inTransaction()) {
    throw new Error(
      "Vendor earnings creation requires an active transaction."
    );
  }

  // Ensure this is a newly created modern COD order.

  if (
    order.fulfillmentVersion !== 1 ||
    order.paymentMethod !== "cod" ||
    order.paymentStatus !== "cod_pending" ||
    order.orderStatus !== "placed"
  ) {
    throw new Error(
      "Order is not eligible for earnings creation."
    );
  }

  // Platform-only orders do not generate vendor earnings.

  const containsVendorProducts =
    order.items.some(
      (item) => item.ownershipType === "vendor"
    );

  if (!containsVendorProducts) {
    return;
  }

  // Retrieve fulfillment records created during checkout.

  const fulfillments =
    await OrderFulfillment.find({
      order: order._id,
    }).session(session);

  if (fulfillments.length === 0) {
    throw new Error(
      "ORDER_FULFILLMENTS_MISSING"
    );
  }

  // Verify complete product allocation.

  validateFulfillmentAllocation(
    order,
    fulfillments
  );

  const vendorFulfillments =
    fulfillments.filter(
      (fulfillment) =>
        fulfillment.ownershipType === "vendor"
    );

  if (vendorFulfillments.length === 0) {
    throw new Error(
      "VENDOR_FULFILLMENTS_MISSING"
    );
  }

  const processedVendors = new Set<string>();

  // Create one earnings record per vendor fulfillment.

  for (const fulfillment of vendorFulfillments) {
    if (
      !fulfillment.vendor ||
      fulfillment.status !== "placed"
    ) {
      throw new Error(
        "INVALID_VENDOR_FULFILLMENT"
      );
    }

    const vendorId = String(fulfillment.vendor);

    if (processedVendors.has(vendorId)) {
      throw new Error(
        "DUPLICATE_VENDOR_FULFILLMENT"
      );
    }

    processedVendors.add(vendorId);

    // Calculate using original purchase snapshots.

    const earnings =
      calculateVendorFulfillmentEarnings(
        order,
        fulfillment
      );

    // Create a permanent financial record.

    const earning = new VendorEarning({
      order: order._id,

      fulfillment: fulfillment._id,

      vendor: fulfillment.vendor,

      calculationVersion: 1,

      currency: earnings.currency,

      grossAmountPaise:
        earnings.grossAmountPaise,

      commissionAmountPaise:
        earnings.commissionAmountPaise,

      vendorAmountPaise:
        earnings.vendorAmountPaise,

      items: earnings.items,

      status: "pending_collection",
    });

    await earning.save({
      session,
    });
  }
};