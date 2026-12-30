import { Response } from "express";
import { AuthRequest } from "../middleware/auth.middleware";
import mongoose from "mongoose";
import Order, { type IOrder } from "../models/Order";
import { randomBytes } from "crypto";
import {
  CheckoutInputError,
  normalizeCheckout,
  reserveCheckoutInventory,
  isVendorCheckoutEnabled,
  toOrderItems,
} from "../utils/checkoutInventory";

import {
  cancelOrderAllocation,
  OrderCancellationError,
} from "../utils/orderCancellation";

import OrderFulfillment from "../models/OrderFulfillment";

import {
  createOrderFulfillments,
} from "../utils/orderFulfillment";

import {
  createVendorEarnings,
  verifyVendorEarningStorage,
} from "../utils/createVendorEarnings";

import {
  getCustomerOrderViews,
} from "../utils/customerOrderTracking";

const customerOrderFields =
  "-__v -items.vendor -items.commissionRate";

// GET /api/orders
// Retrieve all orders belonging to the logged-in customer.
// GET /api/orders
// Retrieve customer-facing order information.

export const getMyOrders = async (
  req: AuthRequest,

  res: Response
) => {
  if (!req.userId) {
    return res.status(401).json({
      success: false,

      message: "Authentication required.",
    });
  }

  if (req.role !== "customer") {
    return res.status(403).json({
      success: false,

      message: "Customer access required.",
    });
  }

  try {
    // Retrieve only the authenticated
    // customer's own orders.

    const orders = await Order.find({
      user: req.userId,
    })
      .sort({
        createdAt: -1,
      })
      .lean();

    // Include independent seller shipments.

    const customerOrders =
      await getCustomerOrderViews(
        orders
      );

    res.setHeader(
      "Cache-Control",
      "no-store"
    );

    return res.status(200).json({
      success: true,

      count: customerOrders.length,

      orders: customerOrders,
    });

  } catch (error) {
    console.error(
      "Get orders error:",
      error
    );

    return res.status(500).json({
      success: false,

      message:
        "Unable to retrieve your orders.",
    });
  }
};

// GET /api/orders/:orderId
// Retrieve one order belonging to the logged-in customer.
// GET /api/orders/:orderId
// Retrieve an owned customer order
// and all associated seller shipments.

export const getOrderById = async (
  req: AuthRequest,

  res: Response
) => {
  if (!req.userId) {
    return res.status(401).json({
      success: false,

      message: "Authentication required.",
    });
  }

  if (req.role !== "customer") {
    return res.status(403).json({
      success: false,

      message: "Customer access required.",
    });
  }

  try {
    const orderId =
      req.params.orderId;

    if (
      typeof orderId !== "string" ||
      !mongoose.Types.ObjectId.isValid(
        orderId
      )
    ) {
      return res.status(400).json({
        success: false,

        message: "Invalid order ID.",
      });
    }

    const order = await Order.findOne({
      _id: orderId,

      user: req.userId,
    }).lean();

    if (!order) {
      return res.status(404).json({
        success: false,

        message: "Order not found.",
      });
    }

    // Retrieve customer-facing fulfillment data.

    const customerOrders =
      await getCustomerOrderViews([
        order,
      ]);

    const customerOrder =
      customerOrders[0];

    if (!customerOrder) {
      throw new Error(
        "CUSTOMER_ORDER_SERIALIZATION_FAILED"
      );
    }

    res.setHeader(
      "Cache-Control",
      "no-store"
    );

    return res.status(200).json({
      success: true,

      order: customerOrder,
    });

  } catch (error) {
    console.error(
      "Get order details error:",
      error
    );

    return res.status(500).json({
      success: false,

      message:
        "Unable to retrieve order details.",
    });
  }
};


// POST /api/orders
export const createOrder = async (
  req: AuthRequest,
  res: Response
) => {
  if (!req.userId) {
    return res.status(401).json({
      success: false,
      message: "Authentication required.",
    });
  }

  if (req.role !== "customer") {
    return res.status(403).json({
      success: false,
      message: "Customer access required.",
    });
  }

  const userId = req.userId;
  const session = await mongoose.startSession();

  try {
    if (req.body?.paymentMethod !== "cod") {
      return res.status(400).json({
        success: false,
        message: "Currently, only Cash on Delivery is available.",
      });
    }

    const checkout = normalizeCheckout(req.body);

    let createdOrder: IOrder | null = null;

    const vendorCheckoutEnabled = isVendorCheckoutEnabled();

    // Initialize fulfillment storage before the transaction.
    await OrderFulfillment.init();

    if (vendorCheckoutEnabled) {
      await verifyVendorEarningStorage();
    }

    // Reserve inventory and create all order records atomically.
    await session.withTransaction(async () => {
      const reserved = await reserveCheckoutInventory(
        userId,
        checkout,
        session
      );

      const orderItems = toOrderItems(reserved.items);

      const subtotal = reserved.subtotalPaise / 100;

      // Shipping and discounts are zero in the current version.
      const shippingCost = 0;
      const discount = 0;
      const totalAmount = subtotal + shippingCost - discount;

      const orderNumber =
        `BR-${Date.now()}-${randomBytes(3).toString("hex").toUpperCase()}`;

      const [parentOrder] = await Order.create(
        [
          {
            orderNumber,
            fulfillmentVersion: 1,
            user: userId,
            items: orderItems,
            shippingAddress: reserved.shippingAddress,
            subtotal,
            shippingCost,
            discount,
            totalAmount,
            cancelledSubtotal: 0,
            remainingAmount: totalAmount,
            paymentMethod: "cod",
            paymentStatus: "cod_pending",
            orderStatus: "placed",
            trackingHistory: [
              {
                status: "placed",
                description: "Your order has been successfully placed.",
                timestamp: new Date(),
              },
            ],
          },
        ],
        { session }
      );

      if (!parentOrder) {
        throw new Error("ORDER_CREATION_FAILED");
      }

      // Create independent seller fulfillments.
      await createOrderFulfillments(
        parentOrder._id,
        parentOrder.orderNumber,
        orderItems,
        session
      );

      // Generate vendor earnings records.
      await createVendorEarnings(parentOrder, session);

      // Retrieve the customer-facing order.
      createdOrder = await Order.findById(parentOrder._id)
        .select(customerOrderFields)
        .session(session);

      if (!createdOrder) {
        throw new Error("ORDER_CREATION_FAILED");
      }
    });

    return res.status(201).json({
      success: true,
      message: "Your order has been placed successfully.",
      order: createdOrder,
    });
  } catch (error: unknown) {
    if (error instanceof CheckoutInputError) {
      return res.status(400).json({
        success: false,
        message: error.message,
      });
    }

    console.error("Create order error:", error);

    const message = error instanceof Error ? error.message : "";

    if (message === "USER_NOT_FOUND") {
      return res.status(404).json({
        success: false,
        message: "User not found.",
      });
    }

    if (message === "ADDRESS_NOT_FOUND") {
      return res.status(404).json({
        success: false,
        message: "Selected shipping address was not found.",
      });
    }

    if (message === "ORDER_TOTAL_INVALID") {
      return res.status(400).json({
        success: false,
        message: "The order total is invalid. Please update your cart.",
      });
    }

    if (message === "PRODUCT_PRICE_CHANGED") {
      return res.status(409).json({
        success: false,
        code: "PRODUCT_PRICE_CHANGED",
        message:
          "One or more product prices have changed. Please review the updated order total before placing your order again.",
      });
    }

    if (message.startsWith("PRODUCT_UNAVAILABLE:")) {
      return res.status(409).json({
        success: false,
        message:
          "A product is unavailable or does not have enough stock. Please refresh your cart.",
      });
    }

    if (message === "VENDOR_EARNINGS_STORAGE_NOT_READY") {
      return res.status(503).json({
        success: false,
        code: "CHECKOUT_TEMPORARILY_UNAVAILABLE",
        message: "Checkout is temporarily unavailable. Please try again later.",
      });
    }

    return res.status(500).json({
      success: false,
      message: "Unable to place your order. Please try again.",
    });
  } finally {
    await session.endSession();
  }
};

// PATCH /api/orders/:orderId/cancel
// Cancel an eligible order and restore its inventory.
// PATCH /api/orders/:orderId/cancel

export const cancelOrder = async (
  req: AuthRequest,
  res: Response
) => {
  if (!req.userId) {
    return res.status(401).json({
      success: false,
      message: "Authentication required.",
    });
  }

  if (req.role !== "customer") {
    return res.status(403).json({
      success: false,
      message: "Customer access required.",
    });
  }

  const orderId = String(
    req.params.orderId
  );

  if (
    !mongoose.Types.ObjectId.isValid(
      orderId
    )
  ) {
    return res.status(400).json({
      success: false,

      message: "Invalid order ID.",
    });
  }

  const session =
    await mongoose.startSession();

  try {
    const cancelledOrder =
      await session.withTransaction(
        async () => {
          const order = await Order.findOne({
            _id: orderId,

            user: req.userId,
          }).session(session);

          if (!order) {
            throw new OrderCancellationError(
              404,
              "ORDER_NOT_FOUND",
              "Order not found."
            );
          }

          // Cancel only remaining eligible items.

          await cancelOrderAllocation(
            order,
            session
          );

          // Retrieve updated customer-facing order.

          const updatedOrder =
            await Order.findById(order._id)
              .select(customerOrderFields)
              .session(session);

          if (!updatedOrder) {
            throw new Error(
              "ORDER_UPDATE_FAILED"
            );
          }

          return updatedOrder;
        }
      );

    return res.status(200).json({
      success: true,

      message:
        "Your order has been cancelled successfully.",

      order: cancelledOrder,
    });

  } catch (error: unknown) {
    if (
      error instanceof OrderCancellationError
    ) {
      return res.status(error.statusCode).json({
        success: false,

        code: error.code,

        message: error.message,
      });
    }

    console.error(
      "Cancel order error:",
      error
    );

    return res.status(500).json({
      success: false,

      message:
        "Unable to cancel your order. Please try again.",
    });

  } finally {
    await session.endSession();
  }
};
