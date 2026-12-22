import { Router } from "express";

import {
  protect,
  authorize,
} from "../middleware/auth.middleware";

import {
  getAdminOrders,
  getAdminOrderById,
} from "../controllers/adminOrder.controller";

const router = Router();

// Only administrators can access order management.

router.use(
  protect,
  authorize("admin")
);

// Prevent caching of private order information.

router.use((_req, res, next) => {
  res.setHeader(
    "Cache-Control",
    "no-store"
  );

  next();
});

// Retrieve all customer orders.

router.get(
  "/",
  getAdminOrders
);

// Retrieve individual order details.

router.get(
  "/:orderId",
  getAdminOrderById
);

export default router;