import { Router } from "express";

import {
  protect,
  authorize,
} from "../middleware/auth.middleware";

import {
  createVendorInvitation,
  getVendors,
  getVendorById,
  resendVendorInvitation,
} from "../controllers/adminVendor.Controller";

const router = Router();

// All admin vendor endpoints require admin access.
router.use(
  protect,
  authorize("admin")
);

// Retrieve all vendors.
router.get("/", getVendors);

// Retrieve a specific vendor.
router.get("/:vendorId", getVendorById);

// Create vendor account and send invitation.
router.post("/", createVendorInvitation);

// Resend an existing vendor invitation.
router.post(
  "/:vendorId/resend-invitation",
  resendVendorInvitation
);

export default router;