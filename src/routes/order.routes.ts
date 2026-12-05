
import { Router } from "express";
import {
  createOrder,
  getMyOrders,
  getOrderById,
  cancelOrder,
} from "../controllers/order.controller";

import {
  protect,
  authorize,
} from "../middleware/auth.middleware";

const router = Router();

// All order routes require authentication.
router.use(protect, authorize("customer"));

// Retrieve all customer orders.
router.get("/", getMyOrders);

// Create a new order.
router.post("/", createOrder);

// Cancel an eligible order.
router.patch("/:orderId/cancel", cancelOrder);

// Retrieve a specific order.
router.get("/:orderId", getOrderById);

export default router;
