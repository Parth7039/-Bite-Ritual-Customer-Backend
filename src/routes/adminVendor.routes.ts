
import { Router } from "express";

import { protect, authorize } from "../middleware/auth.middleware";

import {
  createVendorInvitation,
} from "../controllers/adminVendor.Controller";

const router = Router();

// Every admin vendor endpoint requires an authenticated admin.
router.use(protect, authorize("admin"));

// Create a vendor account and send an invitation.
router.post("/", createVendorInvitation);

export default router;
