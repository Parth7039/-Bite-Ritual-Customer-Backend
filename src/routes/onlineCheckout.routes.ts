import { Router } from "express";

import {
  protect,
  authorize,
} from "../middleware/auth.middleware";

import {
  createOnlineCheckout,
  verifyOnlineCheckoutPayment,
} from "../controllers/onlineCheckout.controller";

const router = Router();

router.use(
  protect,
  authorize("customer")
);

// Create online checkout reservation.

router.post(
  "/",
  createOnlineCheckout
);

// Verify payment and finalize customer order.

router.post(
  "/:checkoutId/verify",
  verifyOnlineCheckoutPayment
);

export default router;