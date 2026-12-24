import { Router } from "express";

import {
  protect,
  authorize,
} from "../middleware/auth.middleware";

import {
  cancelAdminFulfillment,
} from "../controllers/adminOrderCancellation.controller";

import {
  getAdminOrders,
  getAdminOrderById,
} from "../controllers/adminOrder.controller";

import {
  updateAdminOrderStatus,
} from "../controllers/adminOrderStatus.controller";

import {
  confirmFulfillmentPayment,
} from "../controllers/adminFulfillmentPayment.controller";

const router = Router();

// Only administrators can access order management.

router.use(
  protect,
  authorize("admin")
);

// Prevent caching of private order information.

router.use((_req, res, next) => {
  res.setHeader(
    "Cache-Control",
    "no-store"
  );

  next();
});

// Retrieve all customer orders.

router.get(
  "/",
  getAdminOrders
);

// Retrieve individual order details.

router.get(
  "/:orderId",
  getAdminOrderById
);

// Update platform-owned fulfillment status.

router.patch(
  "/:orderId/fulfillments/:fulfillmentId/status",
  updateAdminOrderStatus
);

// Cancel a platform-owned fulfillment.

router.patch(
  "/:orderId/fulfillments/:fulfillmentId/cancel",
  cancelAdminFulfillment
);

// Confirm centralized COD payment receipt.

router.post(
  "/:orderId/fulfillments/:fulfillmentId/payment-confirmation",

  confirmFulfillmentPayment
);

export default router;