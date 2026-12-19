import { Router } from "express";

import {
  protect,
  authorize,
} from "../middleware/auth.middleware";

import {
  requireVendorProfile,
  requireVendorSellingEligibility,
} from "../middleware/vendor.middleware";

import {
  uploadProductImage,
} from "../middleware/productImage.middleware";

import {
  createVendorProduct,
  getVendorProducts,
  getVendorProductById,
} from "../controllers/vendorProduct.controller";

import {
  addVendorProductImage,
  removeVendorProductImage,
} from "../controllers/vendorProductImage.controller";

import {
  updateVendorProduct,
  updateVendorProductStock,
  archiveVendorProduct,
} from "../controllers/vendorProductMutation.controller";

import {
  submitVendorProduct,
} from "../controllers/vendorProductReview.controller";

import {
  publishVendorProduct,
  unpublishVendorProduct,
} from "../controllers/vendorProductPublication.controller";


const router = Router();

// All endpoints require authenticated vendor access.
router.use(
  protect,
  authorize("vendor"),
  requireVendorProfile
);

// Retrieve vendor products.
router.get(
  "/",
  getVendorProducts
);

// Retrieve individual product.
router.get(
  "/:productId",
  getVendorProductById
);

// Create product draft.
router.post(
  "/",
  requireVendorSellingEligibility,
  createVendorProduct
);

// Update product information.
router.patch(
  "/:productId",
  requireVendorSellingEligibility,
  updateVendorProduct
);

// Update product inventory.
router.patch(
  "/:productId/stock",
  requireVendorSellingEligibility,
  updateVendorProductStock
);

// Publish an approved vendor product.

router.patch(
  "/:productId/publish",
  requireVendorSellingEligibility,
  publishVendorProduct
);

// Unpublish a published vendor product.

router.patch(
  "/:productId/unpublish",
  unpublishVendorProduct
);

// Upload product image.
router.post(
  "/:productId/images",
  requireVendorSellingEligibility,
  uploadProductImage,
  addVendorProductImage
);

// Remove product image.
router.delete(
  "/:productId/images/:assetId",
  requireVendorSellingEligibility,
  removeVendorProductImage
);

// Archive product.
router.delete(
  "/:productId",
  requireVendorSellingEligibility,
  archiveVendorProduct
);

// Submit a product for administrative review.
router.post(
  "/:productId/submit",
  requireVendorSellingEligibility,
  submitVendorProduct
);

export default router;