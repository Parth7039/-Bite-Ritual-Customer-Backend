
import { Response } from "express";
import { AuthRequest } from "../middleware/auth.middleware";
import mongoose from "mongoose";
import Order, { type IOrder } from "../models/Order";
import { randomBytes } from "crypto";
import Product from "../models/Product";
import User, { IAddress } from "../models/User";
import Vendor from "../models/Vendor";

import {
  evaluateVendorEligibility,
  isValidCommissionRate,
} from "../utils/vendorEligibility";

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
export const createOrder = async (req: AuthRequest, res: Response) => {
  if (!req.userId) {
    return res.status(401).json({ success: false, message: "Authentication required." });
  }
  if (req.role !== "customer") {
    return res.status(403).json({ success: false, message: "Customer access required." });
  }

  const session = await mongoose.startSession();

  try {
    const { items, addressId, paymentMethod } = req.body;

    // 1. Validate request
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Your cart is empty.",
      });
    }

    if (!mongoose.Types.ObjectId.isValid(String(addressId))) {
      return res.status(400).json({
        success: false,
        message: "Please select a valid shipping address.",
      });
    }

    // Online payment will be enabled after payment gateway integration.
    if (paymentMethod !== "cod") {
      return res.status(400).json({
        success: false,
        message: "Currently, only Cash on Delivery is available.",
      });
    }

    // 2. Validate and combine duplicate product entries
    const quantities = new Map<string, number>();

    const expectedPrices = new Map<string, number>();

    for (const item of items) {
      if (
        !item ||
        typeof item.productId !== "string" ||
        !mongoose.Types.ObjectId.isValid(item.productId) ||
        !Number.isInteger(item.quantity) ||
        item.quantity < 1 ||
        item.quantity > 10
      ) {
        return res.status(400).json({
          success: false,
          message: "One or more cart items are invalid.",
        });
      }

      const productId = item.productId.toLowerCase();
      if (item.expectedUnitPrice !== undefined) {
        const price = item.expectedUnitPrice;

        if (
          typeof price !== "number" ||
          !Number.isFinite(price) ||
          price <= 0
        ) {
          return res.status(400).json({
            success: false,
            message: "Invalid expected product price.",
          });
        }

        const scaledPrice = price * 100;
        const pricePaise = Math.round(scaledPrice);

        if (
          !Number.isSafeInteger(pricePaise) ||
          Math.abs(scaledPrice - pricePaise) >= 1e-8
        ) {
          return res.status(400).json({
            success: false,
            message: "Invalid product price precision.",
          });
        }

        if (
          expectedPrices.has(productId) &&
          expectedPrices.get(productId) !== pricePaise
        ) {
          return res.status(400).json({
            success: false,
            message: "Conflicting product prices in your cart.",
          });
        }

        expectedPrices.set(productId, pricePaise);
      }
      const newQuantity =
        (quantities.get(productId) || 0) + item.quantity;

      if (newQuantity > 10) {
        return res.status(400).json({
          success: false,
          message: "Maximum quantity per product is 10.",
        });
      }

      quantities.set(productId, newQuantity);
    }

    let createdOrder: IOrder | null = null;

    const vendorCheckoutEnabled =
      process.env.VENDOR_CHECKOUT_ENABLED === "true" &&
      process.env.PUBLIC_VENDOR_CATALOGUE_ENABLED === "true";

      // Initialize the fulfillment collection and indexes
      // before entering the checkout transaction.
      await OrderFulfillment.init();

      // Verify financial storage before accepting
      // orders containing vendor products.

      if (vendorCheckoutEnabled) {
        await verifyVendorEarningStorage();
      }

    // 3. Create order and update inventory atomically
    await session.withTransaction(async () => {
      const user = await User.findById(req.userId)
        .select("addresses")
        .session(session);

      if (!user) {
        throw new Error("USER_NOT_FOUND");
      }

      const selectedAddress = user.addresses.find(
        (address: IAddress) => address._id?.toString() === String(addressId)
      );

      if (!selectedAddress) {
        throw new Error("ADDRESS_NOT_FOUND");
      }

      const orderItems: IOrder["items"] = [];

let subtotalPaise = 0;

for (const [productId, quantity] of quantities.entries()) {
  // Verify product visibility and stock while
  // atomically reserving inventory.
  const product = await Product.findOneAndUpdate(
    {
      _id: productId,

      approvalStatus: "approved",

      isActive: true,

      isArchived: false,

      isAdminRestricted: false,

      stock: {
        $gte: quantity,
      },

      price: {
        $gt: 0,
      },

      $or: [
        {
          ownershipType: "platform",
          vendor: null,
        },

        ...(vendorCheckoutEnabled
          ? [
              {
                ownershipType: "vendor" as const,
                vendor: { $ne: null },
              },
            ]
          : []),
      ],
    },
    {
      $inc: {
        stock: -quantity,
        __v: 1,
      },
    },
    {
      new: true,
      session,
    }
  );

  if (!product) {
    throw new Error(`PRODUCT_UNAVAILABLE:${productId}`);
  }

  let vendorId: mongoose.Types.ObjectId | null = null;

  let commissionRate: number | null = null;

  // Independently verify vendor selling eligibility.
  if (product.ownershipType === "vendor") {
    if (!product.vendor) {
      throw new Error(`PRODUCT_UNAVAILABLE:${productId}`);
    }

    const vendor = await Vendor.findById(product.vendor)
      .session(session)
      .lean();

    if (!vendor) {
      throw new Error(`PRODUCT_UNAVAILABLE:${productId}`);
    }

    const vendorAccount = await User.findById(vendor.user)
      .select("role isActive")
      .session(session)
      .lean();

    const eligibility = evaluateVendorEligibility(
      vendor,
      vendorAccount
    );

    if (
      !eligibility.canSell ||
      !isValidCommissionRate(vendor.commissionRate)
    ) {
      throw new Error(`PRODUCT_UNAVAILABLE:${productId}`);
    }

    vendorId = product.vendor;

    // Preserve the commission at the time of purchase.
    commissionRate = vendor.commissionRate;
  }

  // Calculate monetary values using integer paise.
  const scaledPrice = product.price * 100;

  const unitPricePaise = Math.round(scaledPrice);

  if (
    !Number.isFinite(product.price) ||
    product.price <= 0 ||
    !Number.isSafeInteger(unitPricePaise) ||
    Math.abs(scaledPrice - unitPricePaise) >= 1e-8
  ) {
    throw new Error(`PRODUCT_UNAVAILABLE:${productId}`);
  }

  const expectedPricePaise =
      expectedPrices.get(productId);

    if (
      expectedPricePaise !== undefined &&
      expectedPricePaise !== unitPricePaise
    ) {
      throw new Error("PRODUCT_PRICE_CHANGED");
    }

      const totalPricePaise = unitPricePaise * quantity;

      if (
        !Number.isSafeInteger(totalPricePaise) ||
        !Number.isSafeInteger(
          subtotalPaise + totalPricePaise
        )
      ) {
        throw new Error("ORDER_TOTAL_INVALID");
      }

  subtotalPaise += totalPricePaise;

  // Create a permanent snapshot of the purchased item.
  orderItems.push({
    productId: String(product._id),

    ownershipType: product.ownershipType,

    vendor: vendorId,

    commissionRate,

    name: product.name,

    slug: product.slug,

    image: product.images?.[0],

    quantity,

    unitPrice: unitPricePaise / 100,

    totalPrice: totalPricePaise / 100,
  });
}

const subtotal = subtotalPaise / 100;

      // Temporary checkout configuration:
      // Shipping is free until the actual shipping policy is decided.
      const shippingCost = 0;
      const discount = 0;
      const totalAmount = subtotal + shippingCost - discount;

      const orderNumber =
        `BR-${Date.now()}-${randomBytes(3).toString("hex").toUpperCase()}`;

      const order = await Order.create(
        [
          {
            orderNumber,

            fulfillmentVersion: 1,

            user: req.userId,

            items: orderItems,
            shippingAddress: {
              fullName: selectedAddress.fullName,
              phone: selectedAddress.phone,
              addressLine1: selectedAddress.addressLine1,
              addressLine2: selectedAddress.addressLine2,
              city: selectedAddress.city,
              state: selectedAddress.state,
              postalCode: selectedAddress.postalCode,
              country: selectedAddress.country,
            },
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

      const parentOrder = order[0];

if (!parentOrder) {
  throw new Error("ORDER_CREATION_FAILED");
}

// Create separate seller fulfillment records.
// Create separate seller fulfillment records.
await createOrderFulfillments(
  parentOrder._id,

  parentOrder.orderNumber,

  orderItems,

  session
);

// Generate vendor earnings records.
await createVendorEarnings(
  parentOrder,
  session
);

// Retrieve the customer-facing order.
createdOrder = await Order.findById(
  parentOrder._id
)

// Retrieve the customer-facing order.
createdOrder = await Order.findById(
  parentOrder._id
)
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
  } catch (error: any) {
    console.error("Create order error:", error);

    if (error.message === "USER_NOT_FOUND") {
      return res.status(404).json({
        success: false,
        message: "User not found.",
      });
    }

    if (error.message === "ADDRESS_NOT_FOUND") {
      return res.status(404).json({
        success: false,
        message: "Selected shipping address was not found.",
      });
    }

    if (error.message === "ORDER_TOTAL_INVALID") {
  return res.status(400).json({
    success: false,
    message:
      "The order total is invalid. Please update your cart.",
  });
}

   if (error.message === "PRODUCT_PRICE_CHANGED") {
  return res.status(409).json({
    success: false,
    code: "PRODUCT_PRICE_CHANGED",
    message:
      "One or more product prices have changed. Please review the updated order total before placing your order again.",
  });
}

    if (error.message?.startsWith("PRODUCT_UNAVAILABLE:")) {
      return res.status(409).json({
        success: false,
        message: "A product is unavailable or does not have enough stock. Please refresh your cart.",
      });
    }

    return res.status(500).json({
      success: false,
      message: "Unable to place your order. Please try again.",
    });
    if (
      error.message ===
      "VENDOR_EARNINGS_STORAGE_NOT_READY"
    ) {
      return res.status(503).json({
        success: false,

        code: "CHECKOUT_TEMPORARILY_UNAVAILABLE",

        message:
          "Checkout is temporarily unavailable. Please try again later.",
      });
    }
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
