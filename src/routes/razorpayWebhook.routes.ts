import express, { Router } from "express";

import {
  receiveRazorpayWebhook,
} from "../controllers/razorpayWebhook.controller";

const router = Router();

router.post(
  "/",

  express.raw({
    type: "application/json",
    limit: "256kb",
    inflate: false,
  }),

  receiveRazorpayWebhook
);

export default router;