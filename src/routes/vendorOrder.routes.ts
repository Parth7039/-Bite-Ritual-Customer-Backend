import { Router } from "express";

import {
  protect,
  authorize,
} from "../middleware/auth.middleware";

import {
  updateVendorOrderStatus,
} from "../controllers/vendorOrderStatus.controller";

import {
  requireVendorProfile,
} from "../middleware/vendor.middleware";

import {
  getVendorOrders,
  getVendorOrderById,
} from "../controllers/vendorOrder.controller";

const router = Router();

// All endpoints require authenticated
// vendor access and an associated profile.
router.use(
  protect,

  authorize("vendor"),

  requireVendorProfile
);

// Retrieve vendor fulfillments.
router.get(
  "/",

  getVendorOrders
);

// Retrieve an individual fulfillment.
router.get(
  "/:fulfillmentId",

  getVendorOrderById
);

// Update an owned fulfillment's status.

router.patch(
  "/:fulfillmentId/status",
  updateVendorOrderStatus
);

export default router;