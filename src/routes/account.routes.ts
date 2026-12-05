
import { Router } from "express";
import {
  protect,
  authorize,
} from "../middleware/auth.middleware";

import {
  getAccount,
  updateProfile,
  addAddress,
  updateAddress,
  deleteAddress,
  setDefaultAddress,
} from "../controllers/account.controller";

const router = Router();

// All account endpoints require authentication.
router.use(protect, authorize("customer"));

router.get("/", getAccount);
router.patch("/profile", updateProfile);

router.post("/addresses", addAddress);
router.patch("/addresses/:addressId", updateAddress);
router.delete("/addresses/:addressId", deleteAddress);
router.patch("/addresses/:addressId/default", setDefaultAddress);

export default router;
