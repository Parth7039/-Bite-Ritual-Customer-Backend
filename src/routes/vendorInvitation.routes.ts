
import { Router } from "express";

import {
  acceptVendorInvitation,
} from "../controllers/vendorInvitation.controller";

const router = Router();

// Public endpoint: possession of a valid invitation token is required.
router.post("/accept", acceptVendorInvitation);

export default router;
