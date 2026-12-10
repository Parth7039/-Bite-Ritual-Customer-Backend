import { Router } from "express";

import {
  protect,
  authorize,
} from "../middleware/auth.middleware";

import {
  getVendorProfile,
  updateVendorProfile,
  submitVendorOnboarding,
} from "../controllers/vendor.controller";

const router = Router();

// All vendor endpoints require an authenticated
// account with the vendor role.
router.use(
  protect,
  authorize("vendor")
);

// Retrieve vendor profile.
router.get(
  "/profile",
  getVendorProfile
);

// Update business information.
router.patch(
  "/profile",
  updateVendorProfile
);

// Submit business application for admin review.
router.post(
  "/onboarding/submit",
  submitVendorOnboarding
);

export default router;