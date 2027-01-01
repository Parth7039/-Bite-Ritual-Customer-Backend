import type { IOnlineCheckout } from "../models/OnlineCheckout";

export class RazorpaySettlementVerificationError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "RazorpaySettlementVerificationError";
  }
}

type GatewayMode = "test" | "live";
type JsonObject = Record<string, unknown>;

export interface VerifiedRazorpaySettlementEvidence {
  mode: GatewayMode;
  currency: "INR";
  gatewaySettlementId: string;
  utr: string;
  gatewayAmountPaise: number;
  gatewayCreatedAt: Date;
  gatewayVerifiedAt: Date;
  // Provider processing is not evidence that the bank account was credited.
  bankCreditVerified: false;
}

export interface VerifiedRazorpayCollectionEvidence {
  mode: GatewayMode;
  currency: "INR";
  checkoutId: string;
  orderId: string;
  gatewayOrderId: string;
  gatewayPaymentId: string;
  settlement: VerifiedRazorpaySettlementEvidence;
  grossAmountPaise: number;
  netCreditPaise: number;
  deductionsPaise: number;
  providerSettledAt: Date;
  gatewayVerifiedAt: Date;
  bankCreditVerified: false;
}

const API_BASE = "https://api.razorpay.com/v1";
const PAGE_SIZE = 1000;
const MAX_PAGES = 5;
const TIMEOUT_MS = 45_000;

const invalid = (code = "ONLINE_COLLECTION_RECONCILIATION_REQUIRED"): never => {
  throw new RazorpaySettlementVerificationError(
    409,
    code,
    "Razorpay settlement evidence requires administrative reconciliation."
  );
};

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const positivePaise = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const normalizeUtr = (value: unknown): string => {
  if (typeof value !== "string") return invalid();
  const utr = value.trim().toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9._/-]{2,149}$/.test(utr)) return invalid();
  return utr;
};

const unixDate = (value: unknown): Date => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    return invalid();
  }

  const date = new Date(value * 1000);
  if (!Number.isFinite(date.getTime()) || date.getTime() > Date.now()) {
    return invalid();
  }
  return date;
};

const getCredentials = () => {
  if (process.env.RAZORPAY_SETTLEMENT_VERIFICATION_ENABLED !== "true") {
    throw new RazorpaySettlementVerificationError(
      503,
      "RAZORPAY_SETTLEMENT_VERIFICATION_DISABLED",
      "Razorpay settlement verification is disabled."
    );
  }

  const keyId = process.env.RAZORPAY_KEY_ID;
  const secret = process.env.RAZORPAY_KEY_SECRET;

  if (!keyId || !secret || !/^rzp_(test|live)_[A-Za-z0-9]+$/.test(keyId)) {
    throw new RazorpaySettlementVerificationError(
      503,
      "RAZORPAY_SETTLEMENT_CONFIGURATION_INVALID",
      "Razorpay settlement credentials are not configured."
    );
  }

  const mode: GatewayMode = keyId.startsWith("rzp_test_") ? "test" : "live";

  // Live verification has its own explicit feature flag and is GET-only.
  if (
    mode === "live" &&
    process.env.RAZORPAY_LIVE_SETTLEMENT_VERIFICATION_ENABLED !== "true"
  ) {
    throw new RazorpaySettlementVerificationError(
      503,
      "RAZORPAY_LIVE_SETTLEMENT_VERIFICATION_DISABLED",
      "Live settlement verification is disabled."
    );
  }

  return {
    mode,
    authorization: "Basic " + Buffer.from(`${keyId}:${secret}`, "utf8").toString("base64"),
  };
};

type Credentials = ReturnType<typeof getCredentials>;

// All calls use fixed Razorpay HTTPS endpoints. Never return or log raw
// provider responses: they may contain customer or payment information.
const gatewayGet = async (
  path: string,
  credentials: Credentials,
  signal: AbortSignal
): Promise<JsonObject> => {
  try {
    const response = await fetch(API_BASE + path, {
      method: "GET",
      headers: {
        Authorization: credentials.authorization,
        Accept: "application/json",
      },
      signal,
      redirect: "error",
      cache: "no-store",
    });

    if (!response.ok) throw new Error("Gateway request failed");

    // Enforce an upper bound even when Content-Length is absent or incorrect.
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Missing gateway response");

    const chunks: Uint8Array[] = [];
    let size = 0;
    const maxBytes = 8 * 1024 * 1024;

    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        size += next.value.byteLength;
        if (size > maxBytes) {
          await reader.cancel();
          throw new Error("Gateway response exceeds size limit");
        }
        chunks.push(next.value);
      }
    } finally {
      reader.releaseLock();
    }

    const data: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!isObject(data)) throw new Error("Invalid gateway response");

    return data;
  } catch {
    throw new RazorpaySettlementVerificationError(
      502,
      "RAZORPAY_SETTLEMENT_LOOKUP_FAILED",
      "Unable to verify Razorpay settlement evidence. No collection was confirmed."
    );
  }
};

const parseReportDate = (value: string) => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return invalid("INVALID_SETTLEMENT_REPORT_DATE");
  }

  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const date = new Date(Date.UTC(year, month - 1, day));

  // Compare dates against the current IST calendar date.
  const todayIST = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);

  if (
    year < 2000 ||
    !Number.isFinite(date.getTime()) ||
    date.toISOString().slice(0, 10) !== value ||
    value > todayIST
  ) return invalid("INVALID_SETTLEMENT_REPORT_DATE");

  return { year, month, day };
};

const readSettlement = async (
  gatewaySettlementId: string,
  credentials: Credentials,
  signal: AbortSignal
): Promise<VerifiedRazorpaySettlementEvidence> => {
  if (
    typeof gatewaySettlementId !== "string" ||
    !/^setl_[A-Za-z0-9]{1,100}$/.test(gatewaySettlementId)
  ) return invalid("INVALID_GATEWAY_SETTLEMENT_ID");

  const settlement = await gatewayGet(
    `/settlements/${encodeURIComponent(gatewaySettlementId)}`,
    credentials,
    signal
  );

  if (
    settlement.entity !== "settlement" ||
    settlement.id !== gatewaySettlementId ||
    settlement.currency !== "INR" ||
    settlement.status !== "processed" ||
    !positivePaise(settlement.amount)
  ) return invalid();

  return {
    mode: credentials.mode,
    currency: "INR",
    gatewaySettlementId,
    utr: normalizeUtr(settlement.utr),
    gatewayAmountPaise: settlement.amount,
    gatewayCreatedAt: unixDate(settlement.created_at),
    gatewayVerifiedAt: new Date(),
    bankCreditVerified: false,
  };
};

export const fetchVerifiedRazorpaySettlement = async (
  gatewaySettlementId: string
): Promise<VerifiedRazorpaySettlementEvidence> =>
  readSettlement(gatewaySettlementId, getCredentials(), AbortSignal.timeout(TIMEOUT_MS));

const readPaymentReconRow = async (
  reportDate: string,
  gatewayPaymentId: string,
  gatewayOrderId: string,
  credentials: Credentials,
  signal: AbortSignal
): Promise<JsonObject> => {
  const { year, month, day } = parseReportDate(reportDate);
  const seenRows = new Set<string>();
  let matched: JsonObject | null = null;

  // Fail closed if the whole requested report cannot be scanned.
  // Never accept the first matching row without checking for duplicates.
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const query = new URLSearchParams({
      year: String(year),
      month: String(month),
      day: String(day),
      count: String(PAGE_SIZE),
      skip: String(page * PAGE_SIZE),
    });

    const report = await gatewayGet(
      `/settlements/recon/combined?${query.toString()}`,
      credentials,
      signal
    );

    if (
      report.entity !== "collection" ||
      !Array.isArray(report.items) ||
      report.items.length > PAGE_SIZE ||
      report.count !== report.items.length
    ) return invalid("INVALID_SETTLEMENT_RECON_REPORT");

    for (const entry of report.items) {
      if (!isObject(entry) ||
          typeof entry.entity_id !== "string" ||
          typeof entry.type !== "string") {
        return invalid("INVALID_SETTLEMENT_RECON_REPORT");
      }

      const rowKey = `${entry.type}:${entry.entity_id}`;
      if (seenRows.has(rowKey)) return invalid("DUPLICATE_SETTLEMENT_RECON_ROW");
      seenRows.add(rowKey);

      if (entry.entity_id === gatewayPaymentId) {
        if (entry.type !== "payment" || matched) return invalid();
        matched = entry;
        continue;
      }

      // Refunds, transfers or adjustments associated with this payment
      // or order need a separate accounting workflow.
      if (
        entry.payment_id === gatewayPaymentId ||
        (entry.order_id === gatewayOrderId && entry.type !== "payment")
      ) return invalid("PAYMENT_HAS_RECONCILIATION_ADJUSTMENTS");
    }

    if (report.items.length < PAGE_SIZE) {
      if (!matched) return invalid("PAYMENT_SETTLEMENT_ROW_NOT_FOUND");
      return matched;
    }
  }

  return invalid("SETTLEMENT_RECON_REPORT_INCOMPLETE");
};

type CheckoutEvidence = Pick<
  IOnlineCheckout,
  "_id" | "order" | "status" | "inventoryStatus" | "currency" |
  "amountPaise" | "subtotalPaise" | "receipt" | "capturedAt" |
  "gatewayOrderId" | "capturedPaymentId"
>;

// The checkout must be retrieved by the server from MongoDB.
// Never construct this argument from an administrator's request body.
export const fetchVerifiedRazorpayCollection = async (
  checkout: CheckoutEvidence,
  gatewaySettlementId: string,
  reportDate: string
): Promise<VerifiedRazorpayCollectionEvidence> => {
  const gatewayOrderId = checkout.gatewayOrderId;
  const gatewayPaymentId = checkout.capturedPaymentId;

  if (
    checkout.status !== "completed" ||
    checkout.inventoryStatus !== "consumed" ||
    !checkout.order ||
    checkout.currency !== "INR" ||
    !positivePaise(checkout.amountPaise) ||
    checkout.subtotalPaise !== checkout.amountPaise ||
    checkout.receipt !== `BR-${String(checkout._id)}` ||
    !(checkout.capturedAt instanceof Date) ||
    !Number.isFinite(checkout.capturedAt.getTime()) ||
    checkout.capturedAt.getTime() > Date.now() ||
    typeof gatewayOrderId !== "string" ||
    !/^order_[A-Za-z0-9]{1,100}$/.test(gatewayOrderId) ||
    typeof gatewayPaymentId !== "string" ||
    !/^pay_[A-Za-z0-9]{1,100}$/.test(gatewayPaymentId)
  ) return invalid();

  // Validate inputs before making any provider requests.
  parseReportDate(reportDate);
  const credentials = getCredentials();
  const signal = AbortSignal.timeout(TIMEOUT_MS);

  const settlement = await readSettlement(gatewaySettlementId, credentials, signal);

  const row = await readPaymentReconRow(
    reportDate, gatewayPaymentId, gatewayOrderId, credentials, signal
  );

  if (
    row.entity_id !== gatewayPaymentId ||
    row.type !== "payment" ||
    row.order_id !== gatewayOrderId ||
    row.settlement_id !== settlement.gatewaySettlementId ||
    normalizeUtr(row.settlement_utr) !== settlement.utr ||
    row.currency !== "INR" ||
    row.amount !== checkout.amountPaise ||
    row.settled !== true ||
    row.on_hold !== false ||
    row.debit !== 0 ||
    !positivePaise(row.credit) ||
    row.credit > checkout.amountPaise ||
    row.credit > settlement.gatewayAmountPaise ||
    row.dispute_id != null
  ) return invalid();

  const providerSettledAt = unixDate(row.settled_at);

  const order = await gatewayGet(
    `/orders/${encodeURIComponent(gatewayOrderId)}`,
    credentials,
    signal
  );

  if (
    order.entity !== "order" ||
    order.id !== gatewayOrderId ||
    order.status !== "paid" ||
    order.currency !== "INR" ||
    order.receipt !== checkout.receipt ||
    order.amount !== checkout.amountPaise ||
    order.amount_paid !== checkout.amountPaise ||
    order.amount_due !== 0
  ) return invalid();

  // Fetch payment last to check its current capture and refund state.
  const payment = await gatewayGet(
    `/payments/${encodeURIComponent(gatewayPaymentId)}`,
    credentials,
    signal
  );

  if (
    payment.entity !== "payment" ||
    payment.id !== gatewayPaymentId ||
    payment.order_id !== gatewayOrderId ||
    payment.currency !== "INR" ||
    payment.amount !== checkout.amountPaise ||
    payment.status !== "captured" ||
    payment.captured !== true ||
    payment.amount_refunded !== 0 ||
    payment.refund_status !== null
  ) return invalid("PAYMENT_NOT_FULLY_CAPTURED_OR_REFUNDED");

  return {
    mode: credentials.mode,
    currency: "INR",
    checkoutId: String(checkout._id),
    orderId: String(checkout.order),
    gatewayOrderId,
    gatewayPaymentId,
    settlement,
    grossAmountPaise: checkout.amountPaise,
    netCreditPaise: row.credit,
    deductionsPaise: checkout.amountPaise - row.credit,
    providerSettledAt,
    gatewayVerifiedAt: new Date(),
    bankCreditVerified: false,
  };
};
