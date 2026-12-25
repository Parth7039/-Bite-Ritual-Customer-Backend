import { Router } from "express";
import { protect, authorize } from "../middleware/auth.middleware";

import {
  getAdminVendorSettlements,
  getAvailableVendorEarnings,
  getAdminVendorSettlementById,
  createAdminVendorSettlement,
  startAdminVendorSettlementTransfer,
  confirmAdminVendorSettlementPaid,
  cancelAdminVendorSettlement,
} from "../controllers/adminVendorSettlement.controller";

const router = Router();

// Never cache administrative financial data, including errors.
router.use((_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

router.use(protect, authorize("admin"));

router.get("/", getAdminVendorSettlements);

// Static routes must precede the ID route.
router.get("/available-earnings", getAvailableVendorEarnings);
router.get("/:settlementId", getAdminVendorSettlementById);

router.post("/", createAdminVendorSettlement);
router.post("/:settlementId/start-transfer", startAdminVendorSettlementTransfer);
router.post("/:settlementId/confirm-paid", confirmAdminVendorSettlementPaid);
router.post("/:settlementId/cancel", cancelAdminVendorSettlement);

export default router;