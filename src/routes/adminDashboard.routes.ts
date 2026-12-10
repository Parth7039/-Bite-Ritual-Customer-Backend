import { Router } from "express";

import {
  protect,
  authorize,
} from "../middleware/auth.middleware";

import {
  getAdminDashboard,
} from "../controllers/adminDashboard.controller";

const router = Router();

// All dashboard routes require administrator access.
router.use(
  protect,
  authorize("admin")
);

// GET /api/admin/dashboard
// Retrieve marketplace dashboard statistics.
router.get("/", getAdminDashboard);

export default router;