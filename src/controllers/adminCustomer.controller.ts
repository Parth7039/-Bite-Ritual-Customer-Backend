import type { Request, Response } from "express";
import { Types } from "mongoose";
import type { Model, QueryFilter } from "mongoose";
import { z } from "zod";

import User from "../models/User";
import type { IUser } from "../models/User";
import Order from "../models/Order";

// Keep the existing User model and schema unchanged.
const CustomerModel = User as Model<IUser>;

const paginationFields = {
  page: z.coerce.number().int().min(1).max(10000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
};

const listSchema = z.object({
  ...paginationFields,
  search: z.string().trim().max(254).default(""),
  status: z.enum(["all", "active", "inactive"]).default("all"),
}).strict();

const detailSchema = z.object(paginationFields).strict();

const objectIdPattern = /^[a-fA-F0-9]{24}$/;

const escapeRegex = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const customerFields = "_id name email isActive createdAt updatedAt";

const getPagination = (page: number, limit: number, totalItems: number) => {
  const totalPages = Math.max(1, Math.ceil(totalItems / limit));

  return {
    currentPage: page,
    limit,
    totalItems,
    totalPages,
    hasNextPage: page < totalPages,
    hasPreviousPage: page > 1,
  };
};

// Analytics only, not the cash reconciliation ledger.
// Paid order value excludes cancelled, returned and refunded orders.
// Partially collected COD orders remain excluded until fully paid.
interface CustomerOrderSummary {
  orderCount: number;
  paidOrderCount: number;
  paidOrderValue: number;
  paidOrdersMissingAmount: number;
  lastOrderAt: Date | null;
}

interface CustomerOrderAggregate extends CustomerOrderSummary {
  _id: Types.ObjectId;
}

const emptySummary = (): CustomerOrderSummary => ({
  orderCount: 0,
  paidOrderCount: 0,
  paidOrderValue: 0,
  paidOrdersMissingAmount: 0,
  lastOrderAt: null,
});

const getOrderSummaries = async (
  customerIds: Types.ObjectId[]
): Promise<Map<string, CustomerOrderSummary>> => {
  if (customerIds.length === 0) return new Map();

  const rows = await Order.aggregate<CustomerOrderAggregate>([
    { $match: { user: { $in: customerIds } } },
    {
      $project: {
        user: 1,
        createdAt: 1,
        eligiblePaidOrder: {
          $and: [
            { $eq: ["$paymentStatus", "paid"] },
            { $not: [{ $in: ["$orderStatus", ["cancelled", "returned", "refunded"]] }] },
          ],
        },
        amount: {
          $cond: [
            { $eq: ["$fulfillmentVersion", 1] },
            "$remainingAmount",
            "$totalAmount",
          ],
        },
      },
    },
    {
      $project: {
        user: 1,
        createdAt: 1,
        eligiblePaidOrder: 1,
        amount: 1,
        amountValid: {
          $and: [
            { $isNumber: "$amount" },
            { $gte: ["$amount", 0] },
            { $lte: ["$amount", Number.MAX_SAFE_INTEGER / 100] },
          ],
        },
      },
    },
    {
      $group: {
        _id: "$user",
        orderCount: { $sum: 1 },
        paidOrderCount: {
          $sum: { $cond: ["$eligiblePaidOrder", 1, 0] },
        },
        paidOrderValue: {
          $sum: {
            $cond: [
              { $and: ["$eligiblePaidOrder", "$amountValid"] },
              "$amount",
              0,
            ],
          },
        },
        paidOrdersMissingAmount: {
          $sum: {
            $cond: [
              { $and: ["$eligiblePaidOrder", { $not: ["$amountValid"] }] },
              1,
              0,
            ],
          },
        },
        lastOrderAt: { $max: "$createdAt" },
      },
    },
    {
      $project: {
        orderCount: 1,
        paidOrderCount: 1,
        paidOrderValue: { $round: ["$paidOrderValue", 2] },
        paidOrdersMissingAmount: 1,
        lastOrderAt: 1,
      },
    },
  ]);

  return new Map(rows.map(({ _id, ...summary }) => [String(_id), summary]));
};

const invalidQuery = (res: Response, error: z.ZodError) =>
  res.status(400).json({
    success: false,
    code: "INVALID_CUSTOMER_QUERY",
    message: "Invalid customer filters or pagination.",
    errors: error.flatten().fieldErrors,
  });

// GET /api/admin/customers
export const getAdminCustomers = async (req: Request, res: Response) => {
  try {
    const validation = listSchema.safeParse(req.query);
    if (!validation.success) return invalidQuery(res, validation.error);

    const { page, limit, search, status } = validation.data;
    const filter: QueryFilter<IUser> = { role: "customer" };

    if (status === "active") filter.isActive = true;
    if (status === "inactive") filter.isActive = { $ne: true };

    if (search) {
      const pattern = { $regex: escapeRegex(search), $options: "i" };
      filter.$or = [{ name: pattern }, { email: pattern }];
    }

    const [customers, totalItems, totalCustomers, activeCustomers] =
      await Promise.all([
        CustomerModel.find(filter)
          .select(customerFields)
          .sort({ createdAt: -1, _id: -1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .lean(),
        CustomerModel.countDocuments(filter),
        CustomerModel.countDocuments({ role: "customer" }),
        CustomerModel.countDocuments({ role: "customer", isActive: true }),
      ]);

    const summaries = await getOrderSummaries(
      customers.map((customer) => new Types.ObjectId(String(customer._id)))
    );

    return res.status(200).json({
      success: true,
      message: "Customers retrieved successfully.",
      customers: customers.map((customer) => ({
        id: String(customer._id),
        name: customer.name,
        email: customer.email,
        isActive: customer.isActive === true,
        createdAt: customer.createdAt,
        updatedAt: customer.updatedAt,
        ...(summaries.get(String(customer._id)) ?? emptySummary()),
      })),
      pagination: getPagination(page, limit, totalItems),
      statistics: {
        totalCustomers,
        activeCustomers,
        inactiveCustomers: totalCustomers - activeCustomers,
      },
      filters: { search, status },
    });
  } catch (error: unknown) {
    console.error("Admin customer listing error:", error instanceof Error ? error.name : "Unknown error");

    return res.status(500).json({
      success: false,
      message: "Unable to retrieve customers.",
    });
  }
};

// GET /api/admin/customers/:customerId?page=1&limit=20
export const getAdminCustomerById = async (req: Request, res: Response) => {
  try {
    const id = req.params.customerId;
    if (typeof id !== "string" || !objectIdPattern.test(id)) {
      return res.status(400).json({
        success: false,
        code: "INVALID_CUSTOMER_ID",
        message: "Invalid customer identifier.",
      });
    }

    const validation = detailSchema.safeParse(req.query);
    if (!validation.success) return invalidQuery(res, validation.error);
    const { page, limit } = validation.data;
    const customerId = new Types.ObjectId(id);

    // Never expose administrators or vendors through customer endpoints.
    const customer = await CustomerModel.findOne({
      _id: customerId,
      role: "customer",
    }).select(customerFields).lean();

    if (!customer) {
      return res.status(404).json({
        success: false,
        message: "Customer not found.",
      });
    }

    const [summaries, orders, totalItems] = await Promise.all([
      getOrderSummaries([customerId]),
      Order.find({ user: customerId })
        .select("_id orderNumber orderStatus paymentStatus paymentMethod totalAmount remainingAmount cancelledSubtotal fulfillmentVersion createdAt")
        .sort({ createdAt: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      Order.countDocuments({ user: customerId }),
    ]);

    return res.status(200).json({
      success: true,
      message: "Customer retrieved successfully.",
      customer: {
        id: String(customer._id),
        name: customer.name,
        email: customer.email,
        isActive: customer.isActive === true,
        createdAt: customer.createdAt,
        updatedAt: customer.updatedAt,
        ...(summaries.get(String(customer._id)) ?? emptySummary()),
      },
      orders: orders.map((order) => ({
        id: String(order._id),
        orderNumber: order.orderNumber,
        orderStatus: order.orderStatus,
        paymentStatus: order.paymentStatus,
        paymentMethod: order.paymentMethod,
        totalAmount: order.totalAmount,
        remainingAmount: order.fulfillmentVersion === 1
          ? order.remainingAmount ?? null
          : order.remainingAmount ?? order.totalAmount,
        cancelledSubtotal: order.cancelledSubtotal ?? null,
        createdAt: order.createdAt,
      })),
      pagination: getPagination(page, limit, totalItems),
    });
  } catch (error: unknown) {
    console.error("Admin customer details error:", error instanceof Error ? error.name : "Unknown error");

    return res.status(500).json({
      success: false,
      message: "Unable to retrieve customer details.",
    });
  }
};

const accountStatusSchema = z.object({
  isActive: z.boolean(),

  expectedUpdatedAt: z.iso.datetime({
    offset: true,
  }),
}).strict();

// PATCH /api/admin/customers/:customerId/account-status

export const updateCustomerAccountStatus = async (
  req: Request,
  res: Response
) => {
  try {
    const customerId = req.params.customerId;

    if (
      typeof customerId !== "string" ||
      !objectIdPattern.test(customerId)
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid customer identifier.",
      });
    }

    const validation =
      accountStatusSchema.safeParse(req.body);

    if (!validation.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid account status request.",
        errors: validation.error.flatten().fieldErrors,
      });
    }

    const { isActive, expectedUpdatedAt } =
      validation.data;

    // Restrict updates to customer accounts.
    const customer = await CustomerModel.findOneAndUpdate(
      {
        _id: customerId,

        role: "customer",

        updatedAt: new Date(expectedUpdatedAt),

        isActive: isActive
          ? { $ne: true }
          : true,
      },
      {
        $set: {
          isActive,
        },
      },
      {
        new: true,
        runValidators: true,
      }
    ).select(customerFields).lean();

    if (!customer) {
      const exists = await CustomerModel.exists({
        _id: customerId,
        role: "customer",
      });

      if (!exists) {
        return res.status(404).json({
          success: false,
          message: "Customer not found.",
        });
      }

      return res.status(409).json({
        success: false,
        code: "CUSTOMER_STATUS_CONFLICT",
        message:
          "Customer information changed or already has the requested status. Please refresh.",
      });
    }

    return res.status(200).json({
      success: true,

      message: isActive
        ? "Customer account activated successfully."
        : "Customer account deactivated successfully.",

      customer: {
        id: String(customer._id),
        name: customer.name,
        email: customer.email,
        isActive: customer.isActive,
        createdAt: customer.createdAt,
        updatedAt: customer.updatedAt,
      },
    });

  } catch (error: unknown) {
    console.error(
      "Customer account status update failed:",
      error instanceof Error
        ? error.name
        : "Unknown error"
    );

    return res.status(500).json({
      success: false,
      message: "Unable to update customer account status.",
    });
  }
};
