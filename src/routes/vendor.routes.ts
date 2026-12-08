import { Router } from "express";

import {
  protect,
  authorize,
} from "../middleware/auth.middleware";

import {
  getVendorProfile,
} from "../controllers/vendor.controller";

const router = Router();

// All vendor endpoints require an authenticated
// user with the vendor role.
router.use(
  protect,
  authorize("vendor")
);

// Retrieve authenticated vendor profile.
router.get(
  "/profile",
  getVendorProfile
);

export default router;