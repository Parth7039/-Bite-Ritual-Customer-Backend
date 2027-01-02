import { Router } from "express";
import { protect, authorize } from "../middleware/auth.middleware";

import {
  getAdminOnlineCollectionBatches,
  getAdminOnlineCollectionAllocations,
  confirmAdminOnlineCollectionBatch,
  allocateAdminOnlineCollection,
} from "../controllers/adminOnlineCollection.controller";

const router = Router();

// Apply cache protection even to failed authentication responses.
router.use((_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

router.use(protect, authorize("admin"));

// History remains readable even when write feature flags are disabled.
router.get("/batches", getAdminOnlineCollectionBatches);
router.get("/allocations", getAdminOnlineCollectionAllocations);

// The operation service independently verifies all write feature flags,
// authenticated administrator, gateway evidence and database uniqueness.
router.post("/batches", confirmAdminOnlineCollectionBatch);
router.post("/allocations", allocateAdminOnlineCollection);

export default router;
