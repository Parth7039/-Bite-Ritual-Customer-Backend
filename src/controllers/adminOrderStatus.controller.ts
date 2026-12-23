import {
  createFulfillmentStatusHandler,
} from "./fulfillmentStatus.controller";

// PATCH /api/admin/orders/:orderId/fulfillments/:fulfillmentId/status

export const updateAdminOrderStatus =
  createFulfillmentStatusHandler("admin");