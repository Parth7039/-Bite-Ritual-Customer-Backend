import { Router } from "express";

import {
  protect,
  authorize,
} from "../middleware/auth.middleware";

import {
  getAdminProducts,
  getAdminProductById,
} from "../controllers/adminProduct.controller";

import {
  approveAdminProduct,
  rejectAdminProduct,
} from "../controllers/adminProductReview.controller";

import {
  restrictAdminProduct,
  unrestrictAdminProduct,
} from "../controllers/adminProductModeration.controller";

const router = Router();

// All administrative product endpoints
// require authenticated administrator access.
router.use(
  protect,
  authorize("admin")
);

// Retrieve marketplace products.
router.get(
  "/",
  getAdminProducts
);

// Retrieve complete product details.
router.get(
  "/:productId",
  getAdminProductById
);

// Approve submitted vendor product.
router.patch(
  "/:productId/approve",
  approveAdminProduct
);

// Reject submitted vendor product.
router.patch(
  "/:productId/reject",
  rejectAdminProduct
);

// Restrict and unpublish a vendor product.
router.patch(
  "/:productId/restrict",
  restrictAdminProduct
);

// Remove an administrative restriction.
router.patch(
  "/:productId/unrestrict",
  unrestrictAdminProduct
);

export default router;