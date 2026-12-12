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

const router = Router();

// All routes require authenticated vendor access.
router.use(
  protect,
  authorize("vendor"),
  requireVendorProfile
);

// GET /api/vendor/products
// Retrieve the vendor's product catalogue.
router.get(
  "/",
  getVendorProducts
);

// GET /api/vendor/products/:productId
// Retrieve individual product details.
router.get(
  "/:productId",
  getVendorProductById
);

// POST /api/vendor/products
// Create a new product draft.
router.post(
  "/",
  requireVendorSellingEligibility,
  createVendorProduct
);

// POST /api/vendor/products/:productId/images
// Upload a product image.
router.post(
  "/:productId/images",
  requireVendorSellingEligibility,
  uploadProductImage,
  addVendorProductImage
);

// DELETE /api/vendor/products/:productId/images/:assetId
// Remove a product image.
router.delete(
  "/:productId/images/:assetId",
  requireVendorSellingEligibility,
  removeVendorProductImage
);

export default router;