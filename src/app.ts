import express from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import mongoose from "mongoose";

import accountRoutes from "./routes/account.routes";
import authRoutes from "./routes/auth.routes";
import orderRoutes from "./routes/order.routes";
import productRoutes from "./routes/product.routes";
import adminVendorRoutes from "./routes/adminVendor.routes";
import vendorInvitationRoutes from "./routes/vendorInvitation.routes";
import vendorRoutes from "./routes/vendor.routes";
import adminDashboardRoutes from "./routes/adminDashboard.routes";
import vendorProductRoutes from "./routes/vendorProduct.routes";
import adminProductRoutes from "./routes/adminProduct.routes";
import vendorOrderRoutes from "./routes/vendorOrder.routes";
import adminOrderRoutes from "./routes/adminOrder.routes";
import vendorEarningRoutes from "./routes/vendorEarning.routes";
import adminPaymentRoutes from "./routes/adminPayment.routes";
import adminVendorSettlementRoutes from "./routes/adminVendorSettlement.routes";
import adminCustomerRoutes from "./routes/adminCustomer.routes";
import type { ErrorRequestHandler } from "express";
import { getAllowedOrigins } from "./config/env";
import onlineCheckoutRoutes from "./routes/onlineCheckout.routes";
import razorpayWebhookRoutes from "./routes/razorpayWebhook.routes";
import adminOnlineRefundRoutes from "./routes/adminOnlineRefund.routes";
import adminOnlineCollectionRoutes from "./routes/adminOnlineCollection.routes";

const app = express();
app.disable("x-powered-by");
if (process.env.NODE_ENV === "production") {
  app.set("trust proxy", 1);
}

// Security headers
app.use(helmet());

// Razorpay server-to-server webhooks.
app.use(
  "/api/webhooks/razorpay",
  razorpayWebhookRoutes
);

// Allowed frontend origins
const allowedOrigins = getAllowedOrigins();

// Reject untrusted origins and protect
// state-changing browser requests.

app.use((req, res, next) => {
  const origin = req.get("Origin");

  if (origin && !allowedOrigins.includes(origin)) {
    return res.status(403).json({
      success: false,
      code: "ORIGIN_NOT_ALLOWED",
      message: "Request origin is not allowed.",
    });
  }

  const safeMethods = [
    "GET",
    "HEAD",
    "OPTIONS",
  ];

  if (
    !safeMethods.includes(req.method) &&
    !origin
  ) {
    return res.status(403).json({
      success: false,
      code: "ORIGIN_REQUIRED",
      message: "Request origin is required.",
    });
  }

  next();
});

// CORS configuration
app.use(
  cors({
    origin: allowedOrigins,
    credentials: true,

    methods: [
      "GET",
      "POST",
      "PUT",
      "PATCH",
      "DELETE",
      "OPTIONS",
    ],

    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "X-Client-Role",
    ],
  })
);

// Request parsers
app.use(express.json({ limit: "10kb" }));
app.use(cookieParser());

// Health check
app.get("/api/health", (_req, res) => {
  const databaseConnected =
    mongoose.connection.readyState === 1;

  return res
    .status(databaseConnected ? 200 : 503)
    .json({
      success: databaseConnected,

      message: databaseConnected
        ? " Bite Ritual API is running"
        : "Database connection unavailable",

      database: databaseConnected
        ? "connected"
        : "disconnected",
    });
});

// Authentication rate limiter
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: "draft-8",
  legacyHeaders: false,

  message: {
    success: false,
    message:
      "Too many authentication attempts. Please try again later.",
  },
});

// API routes
app.use("/api/auth", authLimiter, authRoutes);
app.use("/api/account", accountRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/products", productRoutes);
app.use("/api/vendor", vendorRoutes);

// Admin routes
app.use("/api/admin/vendors", adminVendorRoutes);

// Vendor invitation routes
app.use(
  "/api/vendor-invitations",
  vendorInvitationRoutes
);

app.use(
  "/api/admin/dashboard",
  adminDashboardRoutes
);

app.use(
  "/api/vendor/products",
  vendorProductRoutes
);

app.use(
  "/api/admin/products",
  adminProductRoutes
);

app.use(
  "/api/vendor/orders",
  vendorOrderRoutes
);

// Admin order management routes.

app.use(
  "/api/admin/orders",
  adminOrderRoutes
);

app.use(
  "/api/vendor/earnings",
  vendorEarningRoutes
);

app.use("/api/admin/payments", adminPaymentRoutes);

// Admin vendor settlement management.
app.use(
  "/api/admin/vendor-settlements",
  adminVendorSettlementRoutes
);

// Admin customer management.
app.use(
  "/api/admin/customers",
  adminCustomerRoutes
);

app.use(
  "/api/online-checkouts",
  onlineCheckoutRoutes
);

// Administrative online refund management.
app.use(
  "/api/admin/refunds",
  adminOnlineRefundRoutes
);

// Administrative online collection management.
app.use(
  "/api/admin/online-collections",
  adminOnlineCollectionRoutes
);

// Handle unknown API endpoints.

app.use((_req, res) => {
  return res.status(404).json({
    success: false,
    code: "ROUTE_NOT_FOUND",
    message: "Requested endpoint was not found.",
  });
});

// Administrative online refund management.

app.use(
  "/api/admin/refunds",
  adminOnlineRefundRoutes
);

// Centralized API error handling.

const errorHandler: ErrorRequestHandler = (
  error,
  req,
  res,
  next
) => {
  if (res.headersSent) {
    next(error);
    return;
  }

  const candidate = error?.status;

  const status =
    typeof candidate === "number" &&
    Number.isInteger(candidate) &&
    candidate >= 400 &&
    candidate <= 599
      ? candidate
      : 500;

  if (status >= 500) {
    console.error("Unhandled API error", {
      method: req.method,
      status,
    });
  }

  let message = "Unable to process the request.";

  if (status === 400) {
    message = "Invalid request data.";
  } else if (status === 413) {
    message = "Request payload is too large.";
  } else if (status === 415) {
    message = "Unsupported request format.";
  } else if (status >= 500) {
    message = "An internal server error occurred.";
  }

  res.status(status).json({
    success: false,
    message,
    code:
      status >= 500
        ? "INTERNAL_SERVER_ERROR"
        : "REQUEST_ERROR",
  });
};

app.use(errorHandler);

// Admin online collection management.
app.use(
  "/api/admin/online-collections",
  adminOnlineCollectionRoutes
);

export default app;