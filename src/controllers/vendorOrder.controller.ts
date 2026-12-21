import { Response } from "express";

import { Types } from "mongoose";

import type { QueryFilter } from "mongoose";

import { z } from "zod";

import Order from "../models/Order";

import OrderFulfillment, {
  fulfillmentStatuses,
} from "../models/OrderFulfillment";

import type {
  IOrderFulfillment,
} from "../models/OrderFulfillment";

import type {
  VendorRequest,
} from "../middleware/vendor.middleware";

const objectIdPattern = /^[a-fA-F0-9]{24}$/;

// Validate order listing filters.
const vendorOrdersQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(10000).default(1),

  limit: z.coerce.number().int().min(1).max(100).default(20),

  status: z
    .enum(fulfillmentStatuses)
    .optional(),

  search: z
    .string()
    .trim()
    .max(100)
    .optional(),
});

// Escape regular expression characters.
const escapeRegex = (value: string): string => {
  return value.replace(
    /[.*+?^${}()|[\]\\]/g,
    "\\$&"
  );
};

// Retrieve vendor identity from middleware,
// never from request body or query parameters.
const getVendorId = (
  req: VendorRequest
): Types.ObjectId | null => {
  const rawVendorId = String(
    req.vendorContext?.vendorId ?? ""
  );

  if (!objectIdPattern.test(rawVendorId)) {
    return null;
  }

  return new Types.ObjectId(rawVendorId);
};

// =========================================
// GET /api/vendor/orders
// Retrieve authenticated vendor fulfillments.
// =========================================

export const getVendorOrders = async (
  req: VendorRequest,

  res: Response
) => {
  try {
    if (!req.userId || req.role !== "vendor") {
      return res.status(403).json({
        success: false,

        message: "Vendor access required.",
      });
    }

    const vendorId = getVendorId(req);

    if (!vendorId) {
      return res.status(403).json({
        success: false,

        message: "Vendor profile unavailable.",
      });
    }

    // Validate query parameters.
    const validation =
      vendorOrdersQuerySchema.safeParse(
        req.query
      );

    if (!validation.success) {
      return res.status(400).json({
        success: false,

        message: "Invalid order filters.",

        errors:
          validation.error.flatten().fieldErrors,
      });
    }

    const {
      page,
      limit,
      status,
      search,
    } = validation.data;

    const skip = (page - 1) * limit;

    // Restrict every query to the authenticated vendor.
    const filter: QueryFilter<IOrderFulfillment> = {
      ownershipType: "vendor",

      vendor: vendorId,
    };

    // Filter by fulfillment status.
    if (status) {
      filter.status = status;
    }

    // Search by order or fulfillment number.
    if (search) {
      filter.fulfillmentNumber = {
        $regex: escapeRegex(search),

        $options: "i",
      };
    }

    const [
      fulfillments,
      totalItems,
    ] = await Promise.all([
      OrderFulfillment.find(filter)

        .select(
          "_id fulfillmentNumber productIds " +
          "subtotal status courierName " +
          "trackingNumber createdAt updatedAt"
        )

        .sort({
          createdAt: -1,

          _id: -1,
        })

        .skip(skip)

        .limit(limit)

        .lean(),

      OrderFulfillment.countDocuments(filter),
    ]);

    // Return only vendor-facing information.
    const orders = fulfillments.map(
      (fulfillment) => ({
        id: String(fulfillment._id),

        fulfillmentNumber:
          fulfillment.fulfillmentNumber,

        productCount:
          fulfillment.productIds.length,

        subtotal: fulfillment.subtotal,

        status: fulfillment.status,

        courierName:
          fulfillment.courierName ?? null,

        trackingNumber:
          fulfillment.trackingNumber ?? null,

        createdAt: fulfillment.createdAt,

        updatedAt: fulfillment.updatedAt,
      })
    );

    const totalPages = Math.max(
      1,

      Math.ceil(totalItems / limit)
    );

    return res.status(200).json({
      success: true,

      message: "Vendor orders retrieved successfully.",

      orders,

      pagination: {
        currentPage: page,

        limit,

        totalItems,

        totalPages,

        hasNextPage: page < totalPages,

        hasPreviousPage: page > 1,
      },

      filters: {
        status: status ?? null,

        search: search ?? "",
      },
    });

  } catch (error) {
    console.error(
      "Get vendor orders error:",
      error
    );

    return res.status(500).json({
      success: false,

      message:
        "Unable to retrieve vendor orders.",
    });
  }
};

// =========================================
// GET /api/vendor/orders/:fulfillmentId
// Retrieve a specific vendor fulfillment.
// =========================================

export const getVendorOrderById = async (
  req: VendorRequest,

  res: Response
) => {
  try {
    if (!req.userId || req.role !== "vendor") {
      return res.status(403).json({
        success: false,

        message: "Vendor access required.",
      });
    }

    const vendorId = getVendorId(req);

    if (!vendorId) {
      return res.status(403).json({
        success: false,

        message: "Vendor profile unavailable.",
      });
    }

    const fulfillmentId =
      req.params.fulfillmentId;

    // Validate order fulfillment identifier.
    if (
      typeof fulfillmentId !== "string" ||
      !objectIdPattern.test(fulfillmentId)
    ) {
      return res.status(400).json({
        success: false,

        message: "Invalid fulfillment identifier.",
      });
    }

    // Verify fulfillment ownership.
    const fulfillment =
      await OrderFulfillment.findOne({
        _id: fulfillmentId,
        

        ownershipType: "vendor",

        vendor: vendorId,
      })

        .select("-__v")

        .lean();

    // Do not reveal whether another vendor
    // owns the requested fulfillment.
    if (!fulfillment) {
      return res.status(404).json({
        success: false,

        message: "Order not found.",
      });
    }

    // Retrieve the associated customer order.
    const order = await Order.findById(
      fulfillment.order
    )

      .select(
        "orderNumber items shippingAddress " +
        "paymentMethod createdAt"
      )

      .lean();

    if (!order) {
      console.error(
        "Parent order missing for fulfillment:",
        fulfillmentId
      );

      return res.status(409).json({
        success: false,

        message:
          "This order requires administrative assistance.",
      });
    }

    // Retrieve only the items allocated to
    // this vendor's fulfillment.
    const productIds = new Set(
      fulfillment.productIds
    );

    const vendorItems = order.items.filter(
      (item) =>
        item.ownershipType === "vendor" &&

        String(item.vendor) ===
          String(vendorId) &&

        productIds.has(item.productId)
    );

    // Verify that all allocated items belong
    // to the requested vendor.
    const uniqueItemIds = new Set(
      vendorItems.map(
        (item) => item.productId
      )
    );

    if (
      vendorItems.length !== productIds.size ||

      uniqueItemIds.size !== productIds.size ||

      productIds.size !==
        fulfillment.productIds.length
    ) {
      console.error(
        "Invalid vendor fulfillment allocation:",
        fulfillmentId
      );

      return res.status(409).json({
        success: false,

        message:
          "This order requires administrative assistance.",
      });
    }

    // Explicitly construct vendor-facing items.
    const items = vendorItems.map(
      (item) => ({
        productId: item.productId,

        name: item.name,

        slug: item.slug,

        image: item.image ?? null,

        quantity: item.quantity,

        unitPrice: item.unitPrice,

        totalPrice: item.totalPrice,

        commissionRate:
          item.commissionRate ?? null,
      })
    );

    // Only expose delivery information while
    // the shipment requires fulfillment.
    const showShippingAddress = [
      "placed",

      "processing",

      "packed",

      "shipped",

      "out_for_delivery",

      "delivery_failed",
    ].includes(fulfillment.status);

    const shippingAddress =
      showShippingAddress
        ? {
            fullName:
              order.shippingAddress.fullName,

            phone:
              order.shippingAddress.phone,

            addressLine1:
              order.shippingAddress.addressLine1,

            addressLine2:
              order.shippingAddress.addressLine2 ?? "",

            city:
              order.shippingAddress.city,

            state:
              order.shippingAddress.state,

            postalCode:
              order.shippingAddress.postalCode,

            country:
              order.shippingAddress.country,
          }
        : null;

    return res.status(200).json({
      success: true,

      message:
        "Vendor order retrieved successfully.",

      order: {
        id: String(fulfillment._id),

        version: fulfillment.__v,

        fulfillmentNumber:
          fulfillment.fulfillmentNumber,

        orderNumber:
          order.orderNumber,

        ownershipType: "vendor",

        status:
          fulfillment.status,

        items,

        totalQuantity: items.reduce(
          (total, item) =>
            total + item.quantity,

          0
        ),

        subtotal:
          fulfillment.subtotal,

        paymentMethod:
          order.paymentMethod,

        shippingAddress,

        courierName:
          fulfillment.courierName ?? null,

        trackingNumber:
          fulfillment.trackingNumber ?? null,

        trackingUrl:
          fulfillment.trackingUrl ?? null,

        trackingHistory:
          fulfillment.trackingHistory.map(
            (event) => ({
              status: event.status,

              description: event.description,

              timestamp: event.timestamp,
            })
          ),

        shippedAt:
          fulfillment.shippedAt ?? null,

        deliveredAt:
          fulfillment.deliveredAt ?? null,

        cancelledAt:
          fulfillment.cancelledAt ?? null,

        cancellationReason:
          fulfillment.cancellationReason ?? null,

        createdAt:
          fulfillment.createdAt,

        updatedAt:
          fulfillment.updatedAt,
      },
    });

  } catch (error) {
    console.error(
      "Get vendor order details error:",
      error
    );

    return res.status(500).json({
      success: false,

      message:
        "Unable to retrieve vendor order details.",
    });
  }
};