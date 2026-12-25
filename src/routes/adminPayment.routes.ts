import { Router } from "express";

import { protect, authorize } from "../middleware/auth.middleware";
import { getAdminPayments } from "../controllers/adminPayment.controller";

const router = Router();

// Admin-only read access to confirmed COD receipts.
router.use(protect, authorize("admin"));

router.use((_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

router.get("/", getAdminPayments);

export default router;
