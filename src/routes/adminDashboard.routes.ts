import { Router } from "express";

import {
  protect,
  authorize,
} from "../middleware/auth.middleware";

import {
  getAdminDashboard,
} from "../controllers/adminDashboard.controller";

import {
  getAdminDashboardAnalytics,
} from "../controllers/adminDashboardAnalytics.controller";

import {
  getAdminSettlementAnalytics,
} from "../controllers/adminSettlementAnalytics.controller";

const router = Router();

router.use((_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

router.use(
  protect,
  authorize("admin")
);

router.get("/", getAdminDashboard);

router.get("/analytics", getAdminDashboardAnalytics);

// Retrieve vendor settlement analytics.
router.get(
  "/settlement-analytics",
  getAdminSettlementAnalytics
);

export default router;