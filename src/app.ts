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

const app = express();
if (process.env.NODE_ENV === "production") {
  app.set("trust proxy", 1);
}

// Security headers
app.use(helmet());

// Allowed frontend origins
const allowedOrigins = [
  // Local development
  "http://localhost:3000",
  "http://localhost:3001",
  "http://localhost:3002",

  // Live customer website
  "https://www.biteritual.cv",
  "https://biteritual.cv",

  // Live vendor website
  "https://biteritualvendor.vercel.app",

  // Live admin website
  "https://biteritualadmin.vercel.app",

  // Environment variables
  process.env.CLIENT_URL,
  process.env.VENDOR_CLIENT_URL,
  process.env.ADMIN_CLIENT_URL,
]
  .filter(
    (origin): origin is string =>
      typeof origin === "string" &&
      origin.trim().length > 0
  )
  .map((origin) =>
    origin.trim().replace(/\/+$/, "")
  );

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

export default app;