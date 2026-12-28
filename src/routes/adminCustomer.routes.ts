import { Router } from "express";

import {
  protect,
  authorize,
} from "../middleware/auth.middleware";

import {
  getAdminCustomers,
  getAdminCustomerById,
  updateCustomerAccountStatus,
} from "../controllers/adminCustomer.controller";

const router = Router();

router.use((_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

router.use(
  protect,
  authorize("admin")
);

router.get(
  "/",
  getAdminCustomers
);

router.get(
  "/:customerId",
  getAdminCustomerById
);

router.patch(
  "/:customerId/account-status",
  updateCustomerAccountStatus
);

export default router;