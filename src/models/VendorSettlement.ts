import mongoose, { Schema, Types } from "mongoose";
import type { Document, Model } from "mongoose";

export const vendorSettlementStatuses = [
  "prepared",
  "transfer_in_progress",
  "paid",
  "cancelled",
] as const;

export type VendorSettlementStatus = (typeof vendorSettlementStatuses)[number];

export const MAX_SETTLEMENT_EARNINGS = 100;

export const vendorSettlementPaymentSources = ["cod", "razorpay"] as const;
export type VendorSettlementPaymentSource =
  (typeof vendorSettlementPaymentSources)[number];

export interface IVendorSettlementItem {
  earning: Types.ObjectId;
  order: Types.ObjectId;
  fulfillment: Types.ObjectId;
  // Historical records may omit the source; these are COD receipts.
  // For Razorpay this references ONE OnlineFulfillmentCollection, not
  // the whole customer payment or bank settlement.
  paymentSource?: VendorSettlementPaymentSource;
  payment: Types.ObjectId;
  grossAmountPaise: number;
  commissionAmountPaise: number;
  vendorAmountPaise: number;
  eligibleAt: Date;
}

// Undefined is legacy COD. Invalid values such as null must not be
// silently interpreted as COD (schema validation rejects them).
export const getVendorSettlementPaymentSource = (
  item: Pick<IVendorSettlementItem, "paymentSource">
): VendorSettlementPaymentSource =>
  item.paymentSource === undefined ? "cod" : item.paymentSource;

export interface IVendorSettlement extends Document {
  _id: Types.ObjectId;
  settlementNumber: string;
  vendor: Types.ObjectId;
  currency: "INR";
  calculationVersion: 1;
  items: IVendorSettlementItem[];
  grossAmountPaise: number;
  commissionAmountPaise: number;
  vendorAmountPaise: number;
  status: VendorSettlementStatus;
  // Prepared, in-progress and paid batches retain their unique earning claims.
  active: boolean;
  revision: number;
  preparedBy: Types.ObjectId;
  preparedAt: Date;
  preparationNote?: string;
  transferStartedBy?: Types.ObjectId;
  transferStartedAt?: Date;
  // Actual external bank transfer evidence; no bank transfer is initiated here.
  transferReference?: string;
  paidAmountPaise?: number;
  paidAt?: Date;
  recordedPaidBy?: Types.ObjectId;
  recordedPaidAt?: Date;
  paymentNote?: string;
  cancelledBy?: Types.ObjectId;
  cancelledAt?: Date;
  cancellationReason?: string;
  createdAt: Date;
  updatedAt: Date;
}

const isPaise = (value: number): boolean =>
  Number.isSafeInteger(value) && value >= 0;

const snapshotAmount = (minimum = 0) => ({
  type: Number,
  required: true,
  immutable: true,
  min: minimum,
  validate: {
    validator: isPaise,
    message: "Amount must be a non-negative safe integer in paise.",
  },
});

const settlementItemSchema = new Schema<IVendorSettlementItem>(
  {
    earning: { type: Schema.Types.ObjectId, ref: "VendorEarning", required: true, immutable: true },
    order: { type: Schema.Types.ObjectId, ref: "Order", required: true, immutable: true },
    fulfillment: { type: Schema.Types.ObjectId, ref: "OrderFulfillment", required: true, immutable: true },
    paymentSource: {
      type: String,
      enum: vendorSettlementPaymentSources,
      default: "cod",
      required: true,
      immutable: true,
    },
    payment: {
      type: Schema.Types.ObjectId,
      // Preserve COD population and distinguish per-fulfillment online
      // evidence. Operations must also explicitly validate the source.
      ref: function (this: IVendorSettlementItem) {
        return getVendorSettlementPaymentSource(this) === "razorpay"
          ? "OnlineFulfillmentCollection"
          : "FulfillmentPayment";
      },
      required: true,
      immutable: true,
    },
    grossAmountPaise: snapshotAmount(1),
    commissionAmountPaise: snapshotAmount(),
    vendorAmountPaise: snapshotAmount(1),
    eligibleAt: { type: Date, required: true, immutable: true },
  },
  { _id: false }
);

const vendorSettlementSchema = new Schema<IVendorSettlement>(
  {
    settlementNumber: { type: String, required: true, immutable: true, unique: true, trim: true },
    vendor: { type: Schema.Types.ObjectId, ref: "Vendor", required: true, immutable: true },
    currency: { type: String, enum: ["INR"], default: "INR", required: true, immutable: true },
    calculationVersion: { type: Number, enum: [1], default: 1, required: true, immutable: true },
    items: {
      type: [settlementItemSchema],
      required: true,
      immutable: true,
      validate: {
        validator: (items: IVendorSettlementItem[]) =>
          Array.isArray(items) && items.length > 0 && items.length <= MAX_SETTLEMENT_EARNINGS,
        message: "Invalid number of settlement earnings.",
      },
    },
    grossAmountPaise: snapshotAmount(1),
    commissionAmountPaise: snapshotAmount(),
    vendorAmountPaise: snapshotAmount(1),
    status: { type: String, enum: vendorSettlementStatuses, default: "prepared", required: true },
    active: { type: Boolean, default: true, required: true },
    revision: {
      type: Number,
      default: 0,
      required: true,
      min: 0,
      validate: { validator: Number.isSafeInteger, message: "Invalid settlement revision." },
    },
    preparedBy: { type: Schema.Types.ObjectId, ref: "User", required: true, immutable: true },
    preparedAt: { type: Date, required: true, immutable: true },
    preparationNote: { type: String, trim: true, maxlength: 1000, immutable: true },

    transferStartedBy: { type: Schema.Types.ObjectId, ref: "User" },
    transferStartedAt: Date,

    transferReference: {
      type: String,
      trim: true,
      uppercase: true,
      match: /^[A-Z0-9][A-Z0-9._/-]{2,149}$/,
    },
    paidAmountPaise: {
      type: Number,
      min: 1,
      validate: { validator: isPaise, message: "Invalid paid amount." },
    },
    paidAt: Date,
    recordedPaidBy: { type: Schema.Types.ObjectId, ref: "User" },
    recordedPaidAt: Date,
    paymentNote: { type: String, trim: true, maxlength: 1000 },

    cancelledBy: { type: Schema.Types.ObjectId, ref: "User" },
    cancelledAt: Date,
    cancellationReason: { type: String, trim: true, minlength: 10, maxlength: 1000 },
  },
  { timestamps: true, optimisticConcurrency: true }
);

const validTime = (value?: Date): value is Date =>
  value instanceof Date && Number.isFinite(value.getTime());

vendorSettlementSchema.pre("validate", function () {
  if (this.isNew && (this.status !== "prepared" || this.revision !== 0)) {
    this.invalidate("status", "New settlements must start as prepared.");
  }

  if (this.active !== (this.status !== "cancelled")) {
    this.invalidate("active", "Settlement claim state is inconsistent.");
  }

  const earnings = new Set<string>();
  const fulfillments = new Set<string>();
  const payments = new Set<string>();
  let gross = 0;
  let commission = 0;
  let vendor = 0;

  for (const item of this.items ?? []) {
    const source = getVendorSettlementPaymentSource(item);

    if (source !== "cod" && source !== "razorpay") {
      this.invalidate("items", "Invalid settlement payment source.");
      return;
    }

    // Additional feature gate for NEW online claims. Existing history is
    // retained even while writes are disabled. The current service still
    // supports COD only; this flag alone cannot enable online payouts.
    if (
      this.isNew && source === "razorpay" &&
      process.env.ONLINE_VENDOR_SETTLEMENTS_ENABLED !== "true"
    ) {
      this.invalidate("items", "Online vendor settlement preparation is disabled.");
      return;
    }

    if (
      !item.earning || !item.fulfillment || !item.payment || !item.order ||
      earnings.has(String(item.earning)) ||
      fulfillments.has(String(item.fulfillment)) ||
      payments.has(String(item.payment)) ||
      !isPaise(item.grossAmountPaise) ||
      !isPaise(item.commissionAmountPaise) ||
      !isPaise(item.vendorAmountPaise) ||
      item.vendorAmountPaise <= 0 ||
      item.grossAmountPaise - item.commissionAmountPaise !== item.vendorAmountPaise ||
      !validTime(item.eligibleAt) ||
      !validTime(this.preparedAt) ||
      item.eligibleAt.getTime() > this.preparedAt.getTime()
    ) {
      this.invalidate("items", "Duplicate or inconsistent settlement earnings.");
      return;
    }

    earnings.add(String(item.earning));
    fulfillments.add(String(item.fulfillment));
    payments.add(String(item.payment));
    gross += item.grossAmountPaise;
    commission += item.commissionAmountPaise;
    vendor += item.vendorAmountPaise;
  }

  if (
    !this.items?.length ||
    !isPaise(gross) || !isPaise(commission) || !isPaise(vendor) ||
    vendor <= 0 ||
    gross !== this.grossAmountPaise ||
    commission !== this.commissionAmountPaise ||
    vendor !== this.vendorAmountPaise ||
    gross - commission !== vendor
  ) {
    this.invalidate("items", "Settlement amounts do not reconcile.");
  }

  const now = Date.now();
  if (!validTime(this.preparedAt) || this.preparedAt.getTime() > now) {
    this.invalidate("preparedAt", "Invalid preparation timestamp.");
    return;
  }

  const started = this.status === "transfer_in_progress" || this.status === "paid";
  if (started) {
    if (
      !this.transferStartedBy ||
      !validTime(this.transferStartedAt) ||
      this.transferStartedAt.getTime() < this.preparedAt.getTime() ||
      this.transferStartedAt.getTime() > now
    ) {
      this.invalidate("transferStartedAt", "Invalid transfer start information.");
    }
  } else if (this.transferStartedBy || this.transferStartedAt) {
    this.invalidate("transferStartedAt", "Transfer has not been started.");
  }

  if (this.status === "paid") {
    if (
      !this.transferReference ||
      this.paidAmountPaise !== this.vendorAmountPaise ||
      !validTime(this.paidAt) ||
      !validTime(this.transferStartedAt) ||
      !validTime(this.recordedPaidAt) ||
      !this.recordedPaidBy ||
      this.paidAt.getTime() < this.transferStartedAt.getTime() ||
      this.paidAt.getTime() > this.recordedPaidAt.getTime() ||
      this.recordedPaidAt.getTime() > now
    ) {
      this.invalidate("paidAt", "Paid settlements require verified full transfer information.");
    }
  } else if (
    this.transferReference || this.paidAmountPaise != null || this.paidAt ||
    this.recordedPaidBy || this.recordedPaidAt || this.paymentNote
  ) {
    this.invalidate("status", "Unpaid settlements cannot contain payment confirmation details.");
  }

  if (this.status === "cancelled") {
    if (
      !this.cancelledBy ||
      !validTime(this.cancelledAt) ||
      this.cancelledAt.getTime() < this.preparedAt.getTime() ||
      this.cancelledAt.getTime() > now ||
      !this.cancellationReason?.trim()
    ) {
      this.invalidate("cancelledAt", "Cancellation information is required.");
    }
  } else if (this.cancelledBy || this.cancelledAt || this.cancellationReason) {
    this.invalidate("status", "Only cancelled settlements may contain cancellation information.");
  }
});

// Keep all existing unique indexes unchanged. payment is the unique
// per-fulfillment evidence ID for BOTH sources. Indexing the entire
// parent online collection instead would prevent legitimate multi-vendor
// settlement. Cross-source ObjectId collisions conservatively fail closed.
// Cancelled batches retain their history.
vendorSettlementSchema.index(
  { "items.earning": 1 },
  { unique: true, partialFilterExpression: { active: true }, name: "unique_active_settlement_earning" }
);
vendorSettlementSchema.index(
  { "items.fulfillment": 1 },
  { unique: true, partialFilterExpression: { active: true }, name: "unique_active_settlement_fulfillment" }
);
vendorSettlementSchema.index(
  { "items.payment": 1 },
  { unique: true, partialFilterExpression: { active: true }, name: "unique_active_settlement_payment" }
);

// One external transfer reference may only confirm one paid batch.
vendorSettlementSchema.index(
  { transferReference: 1 },
  { unique: true, partialFilterExpression: { status: "paid" }, name: "unique_paid_settlement_reference" }
);

vendorSettlementSchema.index({ vendor: 1, createdAt: -1 });
vendorSettlementSchema.index({ status: 1, createdAt: -1 });
vendorSettlementSchema.index({ vendor: 1, status: 1, createdAt: -1 });

const VendorSettlement =
  (mongoose.models.VendorSettlement as Model<IVendorSettlement> | undefined) ||
  mongoose.model<IVendorSettlement>("VendorSettlement", vendorSettlementSchema);

export default VendorSettlement;
