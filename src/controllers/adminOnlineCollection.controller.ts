import type { Response } from "express";
import { Types } from "mongoose";
import type { AuthRequest } from "../middleware/auth.middleware";

import OnlineCollectionBatch from "../models/OnlineCollectionBatch";
import OnlineCollection from "../models/OnlineCollection";

import {
  OnlineCollectionOperationError,
  confirmOnlineCollectionBatch,
  allocateOnlineCollection,
} from "../utils/onlineCollectionOperations";

import {
  RazorpaySettlementVerificationError,
} from "../utils/razorpaySettlementVerification";

import {
  OnlineFulfillmentPaymentError,
} from "../utils/validateOnlineFulfillmentPayment";

// Monetary values accepted by this API are integer paise, never rupees.
// All identity and gateway evidence is independently verified by the service.
const idPattern = /^[a-fA-F0-9]{24}$/;
const settlementIdPattern = /^setl_[A-Za-z0-9]{1,100}$/;
const paymentIdPattern = /^pay_[A-Za-z0-9]{1,100}$/;
const utrPattern = /^[A-Z0-9][A-Z0-9._/-]{2,149}$/;

class InvalidCollectionRequest extends Error {}

const invalid = (): never => {
  throw new InvalidCollectionRequest();
};

const strictObject = (
  value: unknown,
  allowed: readonly string[]
): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return invalid();
  }

  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => !allowed.includes(key))) return invalid();
  return record;
};

const requireString = (value: unknown, pattern: RegExp): string => {
  if (typeof value !== "string" || !pattern.test(value)) return invalid();
  return value;
};

const optionalString = (value: unknown, pattern: RegExp): string | undefined =>
  value === undefined ? undefined : requireString(value, pattern);

const positivePaise = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    return invalid();
  }
  return value;
};

// Accept UTC timestamps generated with Date.toISOString() (milliseconds
// optional). Reject ambiguous local times and invalid/normalized dates.
const parseBankDate = (value: unknown): Date => {
  if (typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) {
    return invalid();
  }
  const date = new Date(value);
  const canonical = value.length === 20 ? value.slice(0, -1) + ".000Z" : value;
  if (!Number.isFinite(date.getTime()) ||
      date.toISOString() !== canonical ||
      date.getTime() > Date.now()) return invalid();
  return date;
};

const parseReportDate = (value: unknown): string => {
  const date = requireString(value, /^\d{4}-\d{2}-\d{2}$/);
  const utc = new Date(date + "T00:00:00.000Z");
  const todayIST = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
  if (!Number.isFinite(utc.getTime()) ||
      utc.toISOString().slice(0, 10) !== date ||
      date < "2000-01-01" || date > todayIST) return invalid();
  return date;
};

const parsePaginationNumber = (value: unknown, fallback: number, max: number): number => {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !/^[1-9]\d{0,4}$/.test(value)) return invalid();
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > max) return invalid();
  return parsed;
};

const parsePagination = (query: Record<string, unknown>) => ({
  page: parsePaginationNumber(query.page, 1, 1000),
  limit: parsePaginationNumber(query.limit, 20, 50),
});

const pagination = (page: number, limit: number, totalItems: number) => {
  const totalPages = Math.ceil(totalItems / limit);
  return {
    currentPage: page,
    limit,
    totalItems,
    totalPages,
    hasNextPage: page < totalPages,
    hasPreviousPage: page > 1,
  };
};

// This reports the effective feature gate, not gateway connectivity.
// Reads remain available while collection writes are disabled.
const confirmationEnabled = (): boolean =>
  process.env.ONLINE_COLLECTION_CONFIRMATION_ENABLED === "true" &&
  process.env.RAZORPAY_SETTLEMENT_VERIFICATION_ENABLED === "true" &&
  process.env.RAZORPAY_LIVE_SETTLEMENT_VERIFICATION_ENABLED === "true" &&
  /^rzp_live_[A-Za-z0-9]+$/.test(process.env.RAZORPAY_KEY_ID ?? "") &&
  Boolean(process.env.RAZORPAY_KEY_SECRET) &&
  process.env.RAZORPAY_REFUND_SUBMISSION_ENABLED !== "true";

const adminId = (req: AuthRequest, res: Response): string | null => {
  res.setHeader("Cache-Control", "no-store");
  if (typeof req.userId !== "string" || !idPattern.test(req.userId)) {
    res.status(401).json({
      success: false,
      code: "AUTHENTICATION_REQUIRED",
      message: "Authentication required.",
    });
    return null;
  }
  if (req.role !== "admin") {
    res.status(403).json({
      success: false,
      code: "ADMIN_ACCESS_REQUIRED",
      message: "Administrator access is required.",
    });
    return null;
  }
  return req.userId;
};

const handleError = (res: Response, error: unknown) => {
  if (error instanceof InvalidCollectionRequest) {
    return res.status(400).json({
      success: false,
      code: "INVALID_ONLINE_COLLECTION_REQUEST",
      message: "Invalid collection request.",
    });
  }
  if (
    error instanceof OnlineCollectionOperationError ||
    error instanceof RazorpaySettlementVerificationError
  ) {
    return res.status(error.statusCode).json({
      success: false,
      code: error.code,
      message: error.message,
    });
  }
  if (error instanceof OnlineFulfillmentPaymentError ||
      (error instanceof Error &&
        ["ValidationError", "VersionError"].includes(error.name))) {
    return res.status(409).json({
      success: false,
      code: "ONLINE_COLLECTION_RECONCILIATION_REQUIRED",
      message: "Collection records require administrative reconciliation.",
    });
  }

  // Never log raw provider data, payment IDs, bank references or request bodies.
  console.error("Admin online collection request failed.");
  return res.status(500).json({
    success: false,
    code: "ONLINE_COLLECTION_REQUEST_FAILED",
    message: "Unable to complete the collection request. Please try again.",
  });
};

// GET /api/admin/online-collections/batches
export const getAdminOnlineCollectionBatches = async (
  req: AuthRequest, res: Response
) => {
  if (!adminId(req, res)) return;
  try {
    const query = strictObject(req.query, ["page", "limit", "gatewaySettlementId"]);
    const { page, limit } = parsePagination(query);
    const gatewaySettlementId = optionalString(query.gatewaySettlementId, settlementIdPattern);

    const filter = {
      mode: "live" as const,
      ...(gatewaySettlementId === undefined ? {} : { gatewaySettlementId }),
    };
    const [records, totalItems] = await Promise.all([
      OnlineCollectionBatch.find(filter)
        .select(
          "_id mode currency gatewaySettlementId utr gatewayAmountPaise " +
          "bankCreditAmountPaise allocatedAmountPaise gatewayCreatedAt " +
          "gatewayVerifiedAt bankCreditedAt confirmedAt confirmedBy bankConfirmationMethod"
        )
        .sort({ confirmedAt: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      OnlineCollectionBatch.countDocuments(filter),
    ]);
    return res.status(200).json({
      success: true,
      message: "Online collection batches retrieved.",
      currency: "INR",
      confirmationEnabled: confirmationEnabled(),
      batches: records.map((batch) => ({
        id: String(batch._id),
        mode: batch.mode,
        currency: batch.currency,
        gatewaySettlementId: batch.gatewaySettlementId,
        utr: batch.utr,
        gatewayAmountPaise: batch.gatewayAmountPaise,
        bankCreditAmountPaise: batch.bankCreditAmountPaise,
        allocatedAmountPaise: batch.allocatedAmountPaise,
        remainingBatchAmountPaise: batch.bankCreditAmountPaise - batch.allocatedAmountPaise,
        gatewayCreatedAt: batch.gatewayCreatedAt,
        gatewayVerifiedAt: batch.gatewayVerifiedAt,
        bankCreditedAt: batch.bankCreditedAt,
        confirmedAt: batch.confirmedAt,
        confirmedBy: String(batch.confirmedBy),
        bankConfirmationMethod: batch.bankConfirmationMethod,
      })),
      pagination: pagination(page, limit, totalItems),
      filters: { gatewaySettlementId: gatewaySettlementId ?? null },
    });
  } catch (error) {
    return handleError(res, error);
  }
};

// GET /api/admin/online-collections/allocations
export const getAdminOnlineCollectionAllocations = async (
  req: AuthRequest, res: Response
) => {
  if (!adminId(req, res)) return;
  try {
    const query = strictObject(req.query, [
      "page", "limit", "batchId", "checkoutId", "orderId", "gatewayPaymentId",
    ]);
    const { page, limit } = parsePagination(query);
    const batchId = optionalString(query.batchId, idPattern);
    const checkoutId = optionalString(query.checkoutId, idPattern);
    const orderId = optionalString(query.orderId, idPattern);
    const gatewayPaymentId = optionalString(query.gatewayPaymentId, paymentIdPattern);

    const filter = {
      mode: "live" as const,
      ...(batchId === undefined ? {} : { batch: new Types.ObjectId(batchId) }),
      ...(checkoutId === undefined ? {} : { checkout: new Types.ObjectId(checkoutId) }),
      ...(orderId === undefined ? {} : { order: new Types.ObjectId(orderId) }),
      ...(gatewayPaymentId === undefined ? {} : { gatewayPaymentId }),
    };
    const [records, totalItems] = await Promise.all([
      OnlineCollection.find(filter)
        .select(
          "_id batch checkout order mode currency gatewayOrderId gatewayPaymentId " +
          "grossAmountPaise netCreditPaise deductionsPaise providerSettledAt " +
          "gatewayVerifiedAt confirmedAt confirmedBy"
        )
        .sort({ confirmedAt: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      OnlineCollection.countDocuments(filter),
    ]);
    return res.status(200).json({
      success: true,
      message: "Online collection allocations retrieved.",
      currency: "INR",
      confirmationEnabled: confirmationEnabled(),
      allocations: records.map((entry) => ({
        id: String(entry._id),
        batchId: String(entry.batch),
        checkoutId: String(entry.checkout),
        orderId: String(entry.order),
        mode: entry.mode,
        currency: entry.currency,
        gatewayOrderId: entry.gatewayOrderId,
        gatewayPaymentId: entry.gatewayPaymentId,
        grossAmountPaise: entry.grossAmountPaise,
        netCreditPaise: entry.netCreditPaise,
        deductionsPaise: entry.deductionsPaise,
        providerSettledAt: entry.providerSettledAt,
        gatewayVerifiedAt: entry.gatewayVerifiedAt,
        confirmedAt: entry.confirmedAt,
        confirmedBy: String(entry.confirmedBy),
      })),
      pagination: pagination(page, limit, totalItems),
      filters: {
        batchId: batchId ?? null,
        checkoutId: checkoutId ?? null,
        orderId: orderId ?? null,
        gatewayPaymentId: gatewayPaymentId ?? null,
      },
    });
  } catch (error) {
    return handleError(res, error);
  }
};

// POST /api/admin/online-collections/batches
export const confirmAdminOnlineCollectionBatch = async (
  req: AuthRequest, res: Response
) => {
  const authenticatedAdminId = adminId(req, res);
  if (!authenticatedAdminId) return;
  try {
    if (!req.is("application/json")) return invalid();
    const body = strictObject(req.body, [
      "gatewaySettlementId", "bankUtr", "bankCreditAmountPaise",
      "bankCreditedAt", "bankStatementConfirmed",
    ]);
    const gatewaySettlementId = requireString(body.gatewaySettlementId, settlementIdPattern);
    if (typeof body.bankUtr !== "string" || body.bankUtr.length > 150) return invalid();
    const bankUtr = requireString(body.bankUtr.trim().toUpperCase(), utrPattern);
    const bankCreditAmountPaise = positivePaise(body.bankCreditAmountPaise);
    const bankCreditedAt = parseBankDate(body.bankCreditedAt);
    if (body.bankStatementConfirmed !== true) return invalid();

    const result = await confirmOnlineCollectionBatch(authenticatedAdminId, {
      gatewaySettlementId,
      bankUtr,
      bankCreditAmountPaise,
      bankCreditedAt,
      bankStatementConfirmed: true,
    });

    return res.status(result.alreadyConfirmed ? 200 : 201).json({
      success: true,
      message: result.alreadyConfirmed
        ? "Bank credit was already confirmed."
        : "Bank credit confirmed successfully.",
      batch: result,
    });
  } catch (error) {
    return handleError(res, error);
  }
};

// POST /api/admin/online-collections/allocations
export const allocateAdminOnlineCollection = async (
  req: AuthRequest, res: Response
) => {
  const authenticatedAdminId = adminId(req, res);
  if (!authenticatedAdminId) return;
  try {
    if (!req.is("application/json")) return invalid();
    const body = strictObject(req.body, ["batchId", "checkoutId", "reportDate"]);
    const batchId = requireString(body.batchId, idPattern);
    const checkoutId = requireString(body.checkoutId, idPattern);
    const reportDate = parseReportDate(body.reportDate);

    const result = await allocateOnlineCollection(authenticatedAdminId, {
      batchId, checkoutId, reportDate,
    });

    return res.status(result.alreadyAllocated ? 200 : 201).json({
      success: true,
      message: result.alreadyAllocated
        ? "Online collection was already allocated."
        : "Online collection allocated successfully.",
      allocation: result,
    });
  } catch (error) {
    return handleError(res, error);
  }
};
