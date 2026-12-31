import { Router } from "express";

import {
  protect,
  authorize,
} from "../middleware/auth.middleware";

import {
  prepareLateCheckoutRefund,

  submitAdminOnlineRefund,
} from "../controllers/adminOnlineRefund.controller";

const router = Router();

// Only administrators can manage refunds.

router.use(
  protect,

  authorize("admin")
);

// Prevent caching of financial information.

router.use((_req, res, next) => {
  res.setHeader(
    "Cache-Control",
    "no-store"
  );

  next();
});

// Prepare a late-payment refund.

router.post(
  "/late-checkouts/:checkoutId/prepare",

  prepareLateCheckoutRefund
);

router.post(
  "/:refundId/submit",

  submitAdminOnlineRefund
);

export default router;