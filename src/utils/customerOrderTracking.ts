
import type { IOrder } from "../models/Order";

import OrderFulfillment, {
  type IOrderFulfillment,
} from "../models/OrderFulfillment";

import Vendor from "../models/Vendor";

// Fields required from the customer order.

type CustomerOrderSource = Pick<
  IOrder,
  | "_id"
  | "orderNumber"
  | "fulfillmentVersion"
  | "items"
  | "shippingAddress"
  | "subtotal"
  | "shippingCost"
  | "discount"
  | "totalAmount"
  | "cancelledSubtotal"
  | "remainingAmount"
  | "paymentMethod"
  | "paymentStatus"
  | "orderStatus"
  | "trackingNumber"
  | "courierName"
  | "trackingUrl"
  | "trackingHistory"
  | "createdAt"
  | "updatedAt"
>;

// Fields required from seller fulfillments.

type FulfillmentSource = Pick<
  IOrderFulfillment,
  | "_id"
  | "order"
  | "fulfillmentNumber"
  | "ownershipType"
  | "vendor"
  | "productIds"
  | "subtotal"
  | "status"
  | "courierName"
  | "trackingNumber"
  | "shippedAt"
  | "deliveredAt"
  | "cancelledAt"
  | "trackingHistory"
  | "createdAt"
  | "updatedAt"
>;

// Verify complete product allocation.

const hasValidAllocation = (
  order: CustomerOrderSource,

  fulfillments: FulfillmentSource[]
): boolean => {
  if (fulfillments.length === 0) {
    return false;
  }

  const itemMap = new Map(
    order.items.map(
      (item) => [
        item.productId,
        item,
      ]
    )
  );

  if (
    itemMap.size !== order.items.length
  ) {
    return false;
  }

  const allocatedIds =
    new Set<string>();

  for (const fulfillment of fulfillments) {
    if (fulfillment.productIds.length === 0) {
      return false;
    }

    for (
      const productId of
      fulfillment.productIds
    ) {
      const item =
        itemMap.get(productId);

      if (
        !item ||
        allocatedIds.has(productId)
      ) {
        return false;
      }

      if (
        item.ownershipType !==
        fulfillment.ownershipType
      ) {
        return false;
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
          return false;
        }
      } else if (
        item.vendor ||
        fulfillment.vendor
      ) {
        return false;
      }

      allocatedIds.add(productId);
    }
  }

  return (
    allocatedIds.size ===
    order.items.length
  );
};

// Remove internal seller information from
// customer-facing product snapshots.

const serializeOrderItem = (
  item: CustomerOrderSource["items"][number]
) => ({
  productId: item.productId,

  name: item.name,

  slug: item.slug,

  image: item.image ?? null,

  quantity: item.quantity,

  unitPrice: item.unitPrice,

  totalPrice: item.totalPrice,

  ownershipType:
    item.ownershipType,
});

// Determine overall fulfillment progress.

const getDisplayStatus = (
  order: CustomerOrderSource,

  fulfillments: FulfillmentSource[],

  allocationStatus:
    | "legacy"
    | "complete"
    | "inconsistent"
): string => {
  // Historical order.

  if (allocationStatus === "legacy") {
    return order.orderStatus;
  }

  // Do not present misleading progress when
  // fulfillment allocation is inconsistent.

  if (
    allocationStatus === "inconsistent"
  ) {
    return "tracking_unavailable";
  }

  // Payment refunds are not overridden
  // by fulfillment progress.

  if (order.orderStatus === "refunded") {
    return "refunded";
  }

  // Ignore cancelled fulfillments when
  // determining active shipment progress.

  const activeFulfillments =
    fulfillments.filter(
      (fulfillment) =>
        fulfillment.status !== "cancelled"
    );

  if (activeFulfillments.length === 0) {
    return "cancelled";
  }

  const statuses = new Set(
    activeFulfillments.map(
      (fulfillment) =>
        fulfillment.status
    )
  );

  // All active fulfillments share a status.

  if (statuses.size === 1) {
    return activeFulfillments[0].status;
  }

  // Seller shipments are at different stages.

  return "mixed_fulfillment";
};

// Check whether a complete customer
// cancellation is currently available.

const canCancelCustomerOrder = (
  order: CustomerOrderSource,

  fulfillments: FulfillmentSource[],

  allocationStatus:
    | "legacy"
    | "complete"
    | "inconsistent"
): boolean => {
  if (
    allocationStatus === "inconsistent"
  ) {
    return false;
  }

  if (
    order.orderStatus !== "placed" &&
    order.orderStatus !== "processing"
  ) {
    return false;
  }

  if (
    order.paymentMethod !== "cod" ||
    ![
      "pending",
      "cod_pending",
    ].includes(order.paymentStatus)
  ) {
    return false;
  }

  if (allocationStatus === "legacy") {
    return true;
  }

  const activeFulfillments =
    fulfillments.filter(
      (fulfillment) =>
        fulfillment.status !== "cancelled"
    );

  if (activeFulfillments.length === 0) {
    return false;
  }

  return activeFulfillments.every(
    (fulfillment) =>
      fulfillment.status === "placed" ||
      fulfillment.status === "processing"
  );
};

// Serialize a customer-facing order.

const serializeCustomerOrder = (
  order: CustomerOrderSource,

  fulfillments: FulfillmentSource[],

  vendorNames: Map<string, string>
) => {
  const isLegacy =
    order.fulfillmentVersion !== 1 &&
    fulfillments.length === 0;

  const allocationStatus:
    | "legacy"
    | "complete"
    | "inconsistent" =
    isLegacy
      ? "legacy"
      : (
          hasValidAllocation(
            order,
            fulfillments
          ) &&
          !(
            order.orderStatus === "cancelled" &&
            fulfillments.some(
              (fulfillment) =>
                fulfillment.status !== "cancelled"
            )
          )
        )
        ? "complete"
        : "inconsistent";

  const cancelledFulfillments =
    fulfillments.filter(
      (fulfillment) =>
        fulfillment.status === "cancelled"
    );

  const hasPartialCancellation =
    allocationStatus === "complete" &&
    cancelledFulfillments.length > 0 &&
    cancelledFulfillments.length <
      fulfillments.length;

  const isFullyCancelled =
    order.orderStatus === "cancelled";

  // Preserve original amounts and expose
  // cancellation adjustments separately.

  const cancelledSubtotal =
    order.cancelledSubtotal ??
    (
      isFullyCancelled
        ? order.subtotal
        : hasPartialCancellation
          ? null
          : 0
    );

  const remainingAmount =
    order.remainingAmount ??
    (
      isFullyCancelled
        ? 0
        : hasPartialCancellation
          ? null
          : order.totalAmount
    );

  const displayStatus =
    getDisplayStatus(
      order,
      fulfillments,
      allocationStatus
    );

  // Explicitly serialize customer-facing
  // shipment information.

  const customerFulfillments =
    allocationStatus === "complete"
      ? fulfillments.map(
          (fulfillment) => {
            const productIds = new Set(
              fulfillment.productIds
            );

            const items = order.items
              .filter(
                (item) =>
                  productIds.has(
                    item.productId
                  )
              )
              .map(serializeOrderItem);

            const sellerName =
              fulfillment.ownershipType ===
              "platform"
                ? "Bite Ritual"
                : (
                    vendorNames.get(
                      String(
                        fulfillment.vendor
                      )
                    ) ?? "Marketplace Seller"
                  );

            return {
              id: String(
                fulfillment._id
              ),

              fulfillmentNumber:
                fulfillment.fulfillmentNumber,

              sellerName,

              ownershipType:
                fulfillment.ownershipType,

              status:
                fulfillment.status,

              subtotal:
                fulfillment.subtotal,

              items,

              courierName:
                fulfillment.courierName ??
                null,

              trackingNumber:
                fulfillment.trackingNumber ??
                null,

              shippedAt:
                fulfillment.shippedAt ??
                null,

              deliveredAt:
                fulfillment.deliveredAt ??
                null,

              cancelledAt:
                fulfillment.cancelledAt ??
                null,

              trackingHistory:
                fulfillment.trackingHistory.map(
                  (event) => ({
                    status: event.status,

                    description:
                      event.status === "cancelled"
                        ? "This shipment has been cancelled."
                        : event.description,

                    timestamp:
                      event.timestamp,
                  })
                ),

              createdAt:
                fulfillment.createdAt,

              updatedAt:
                fulfillment.updatedAt,
            };
          }
        )
      : [];

  // Explicit response fields prevent exposure
  // of vendor account IDs and commissions.

  return {
    _id: String(order._id),

    orderNumber:
      order.orderNumber,

    items:
      order.items.map(
        serializeOrderItem
      ),

    shippingAddress:
      order.shippingAddress,

    subtotal:
      order.subtotal,

    shippingCost:
      order.shippingCost,

    discount:
      order.discount,

    totalAmount:
      order.totalAmount,

    cancelledSubtotal,

    remainingAmount,

    paymentMethod:
      order.paymentMethod,

    paymentStatus:
      order.paymentStatus,

    orderStatus:
      order.orderStatus,

    displayStatus,

    allocationStatus,

    hasPartialCancellation,

    canCancel:
      canCancelCustomerOrder(
        order,
        fulfillments,
        allocationStatus
      ),

    fulfillmentVersion:
      order.fulfillmentVersion ??
      null,

    fulfillmentCount:
      fulfillments.length,

    fulfillments:
      customerFulfillments,

    // Preserve old tracking fields
    // for historical orders.

    trackingNumber:
      order.trackingNumber,

    courierName:
      order.courierName,

    trackingUrl:
      order.trackingUrl,

    trackingHistory:
      order.trackingHistory.map(
        (event) => ({
          status: event.status,

          description:
            event.description,

          timestamp:
            event.timestamp,
        })
      ),

    createdAt:
      order.createdAt,

    updatedAt:
      order.updatedAt,
  };
};

// =========================================
// Retrieve customer-facing order views
// =========================================

export const getCustomerOrderViews = async (
  orders: CustomerOrderSource[]
) => {
  if (orders.length === 0) {
    return [];
  }

  // Retrieve fulfillments in one query.

  const orderIds =
    orders.map(
      (order) => order._id
    );

  const fulfillments: FulfillmentSource[] =
    await OrderFulfillment.find({
      order: {
        $in: orderIds,
      },
    })
      .select(
        "_id order fulfillmentNumber " +
        "ownershipType vendor productIds " +
        "subtotal status courierName " +
        "trackingNumber shippedAt deliveredAt " +
        "cancelledAt trackingHistory " +
        "createdAt updatedAt"
      )
      .sort({
        createdAt: 1,
        _id: 1,
      })
      .lean();

  // Group fulfillments by parent order.

  const fulfillmentMap = new Map<
    string,
    FulfillmentSource[]
  >();

  for (const fulfillment of fulfillments) {
    const orderId =
      String(fulfillment.order);

    const existing =
      fulfillmentMap.get(orderId) ?? [];

    existing.push(fulfillment);

    fulfillmentMap.set(
      orderId,
      existing
    );
  }

  // Retrieve seller business names in one query.

  const vendorIds = Array.from(
    new Set(
      fulfillments
        .filter(
          (fulfillment) =>
            fulfillment.vendor !== null &&
            fulfillment.vendor !== undefined
        )
        .map(
          (fulfillment) =>
            String(fulfillment.vendor)
        )
    )
  );

  const vendorNames =
    new Map<string, string>();

  if (vendorIds.length > 0) {
    const vendors = await Vendor.find({
      _id: {
        $in: vendorIds,
      },
    })
      .select("_id businessName")
      .lean();

    for (const vendor of vendors) {
      vendorNames.set(
        String(vendor._id),

        vendor.businessName
      );
    }
  }

  // Serialize every customer order.

  return orders.map(
    (order) =>
      serializeCustomerOrder(
        order,

        fulfillmentMap.get(
          String(order._id)
        ) ?? [],

        vendorNames
      )
  );
};
