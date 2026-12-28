import { Router } from "express";

import {
  protect,
  authorize,
} from "../middleware/auth.middleware";

import {
  requireVendorProfile,
} from "../middleware/vendor.middleware";

import {
  getVendorEarnings,
  getVendorEarningById,
} from "../controllers/vendorEarning.controller";

import {
  getVendorSettlements,
  getVendorSettlementById,
} from "../controllers/vendorSettlement.controller";

import {
  getVendorDashboardAnalytics,
} from "../controllers/vendorDashboardAnalytics.controller";

const router = Router();

// Require authenticated vendor access.

router.use(
  protect,
  authorize("vendor"),
  requireVendorProfile
);

// Prevent caching of financial information.

router.use((_req, res, next) => {
  res.setHeader(
    "Cache-Control",
    "no-store"
  );

  next();
});

// Retrieve earnings and financial summary.

// Retrieve all vendor earnings.

router.get("/settlements", getVendorSettlements);

router.get(
  "/settlements/:settlementId",
  getVendorSettlementById
);

router.get(
  "/",
  getVendorEarnings
);

// Retrieve individual earnings details.

router.get(
  "/dashboard-analytics",
  getVendorDashboardAnalytics
);

router.get(
  "/:earningId",
  getVendorEarningById
);

export default router;