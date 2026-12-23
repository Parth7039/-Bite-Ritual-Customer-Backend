import {
  createFulfillmentStatusHandler,
} from "./fulfillmentStatus.controller";

// PATCH /api/vendor/orders/:fulfillmentId/status

export const updateVendorOrderStatus =
  createFulfillmentStatusHandler("vendor");