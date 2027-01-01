import { Router } from "express";

import {
  protect,
  authorize,
} from "../middleware/auth.middleware";

import {
  getAdminOnlineRefunds,
  getAdminLatePaymentCheckouts,
  prepareLateCheckoutRefund,
  submitAdminOnlineRefund,
} from "../controllers/adminOnlineRefund.controller";

const router = Router();

// Administrator access only.

router.use(protect, authorize("admin"));

// Prevent caching of financial information.

router.use((_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

// Retrieve existing refund records.

router.get("/", getAdminOnlineRefunds);

// Retrieve unprepared late payment checkouts.

router.get(
  "/late-checkouts",
  getAdminLatePaymentCheckouts
);

// Prepare a refund record.

router.post(
  "/late-checkouts/:checkoutId/prepare",
  prepareLateCheckoutRefund
);

// Submit a prepared refund.

router.post(
  "/:refundId/submit",
  submitAdminOnlineRefund
);

export default router;