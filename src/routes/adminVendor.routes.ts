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
  approveVendor,
  rejectVendor,
  suspendVendor,
  reactivateVendor,
  updateVendorCommission,
} from "../controllers/adminVendor.Controller";

const router = Router();

// All routes require authenticated admin access.
router.use(
  protect,
  authorize("admin")
);

// Retrieve all vendors.
router.get(
  "/",
  getVendors
);

// Retrieve individual vendor details.
router.get(
  "/:vendorId",
  getVendorById
);

// Create and invite vendor.
router.post(
  "/",
  createVendorInvitation
);

// Resend vendor invitation.
router.post(
  "/:vendorId/resend-invitation",
  resendVendorInvitation
);

// Approve vendor application.
router.patch(
  "/:vendorId/approve",
  approveVendor
);

// Reject vendor application.
router.patch(
  "/:vendorId/reject",
  rejectVendor
);

// Suspend approved vendor.
router.patch(
  "/:vendorId/suspend",
  suspendVendor
);

// Reactivate suspended vendor.
router.patch(
  "/:vendorId/reactivate",
  reactivateVendor
);

// Configure or update vendor commission.
router.patch(
  "/:vendorId/commission",
  updateVendorCommission
);

export default router;