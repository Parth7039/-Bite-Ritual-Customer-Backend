import mongoose, { Schema, Types } from "mongoose";
import type { Document, Model } from "mongoose";

// One actual bank credit corresponding to one Razorpay settlement.
// Test-mode gateway data must never be inserted into this live ledger.
export interface IOnlineCollectionBatch extends Document {
  _id: Types.ObjectId;
  mode: "live";
  currency: "INR";
  gatewaySettlementId: string;
  utr: string;
  gatewayAmountPaise: number;
  bankCreditAmountPaise: number;
  allocatedAmountPaise: number;
  gatewayCreatedAt: Date;
  gatewayVerifiedAt: Date;
  bankCreditedAt: Date;
  confirmedAt: Date;
  confirmedBy: Types.ObjectId;
  bankConfirmationMethod: "manual_bank_statement_reconciliation";
  createdAt: Date;
  updatedAt: Date;
}

const validPaise = (value: number): boolean =>
  Number.isSafeInteger(value) && value >= 0;

const amountField = (minimum: number) => ({
  type: Number,
  required: true,
  immutable: true,
  min: minimum,
  validate: {
    validator: validPaise,
    message: "Amount must be an integer in paise.",
  },
});

const validDate = (value: unknown): value is Date =>
  value instanceof Date &&
  Number.isFinite(value.getTime()) &&
  value.getTime() <= Date.now();

const onlineCollectionBatchSchema = new Schema<IOnlineCollectionBatch>({
  mode: { type: String, enum: ["live"], required: true, immutable: true },
  currency: { type: String, enum: ["INR"], required: true, immutable: true },

  gatewaySettlementId: {
    type: String,
    required: true,
    immutable: true,
    match: /^setl_[a-zA-Z0-9]{1,100}$/,
  },

  // Normalized settlement UTR. The confirmation service must match it
  // against the actual bank statement and provider settlement reference.
  utr: {
    type: String,
    required: true,
    immutable: true,
    trim: true,
    uppercase: true,
    match: /^[A-Z0-9][A-Z0-9._/-]{2,149}$/,
  },

  gatewayAmountPaise: amountField(1),
  bankCreditAmountPaise: amountField(1),

  // Only the allocation service may increment this field, atomically
  // with creating the related OnlineCollection in the same transaction.
  allocatedAmountPaise: {
    type: Number,
    default: 0,
    required: true,
    min: 0,
    validate: {
      validator: validPaise,
      message: "Allocated amount must be an integer in paise.",
    },
  },

  gatewayCreatedAt: { type: Date, required: true, immutable: true },
  gatewayVerifiedAt: { type: Date, required: true, immutable: true },
  bankCreditedAt: { type: Date, required: true, immutable: true },
  confirmedAt: { type: Date, required: true, immutable: true },
  confirmedBy: {
    type: Schema.Types.ObjectId,
    ref: "User",
    required: true,
    immutable: true,
  },
  bankConfirmationMethod: {
    type: String,
    enum: ["manual_bank_statement_reconciliation"],
    required: true,
    immutable: true,
  },
}, { timestamps: true, optimisticConcurrency: true });

onlineCollectionBatchSchema.pre("validate", function () {
  if (
    !validPaise(this.gatewayAmountPaise) ||
    this.gatewayAmountPaise <= 0 ||
    this.gatewayAmountPaise !== this.bankCreditAmountPaise
  ) {
    this.invalidate("bankCreditAmountPaise", "Bank credit must match the verified settlement.");
  }

  if (
    !validPaise(this.allocatedAmountPaise) ||
    this.allocatedAmountPaise > this.bankCreditAmountPaise ||
    (this.isNew && this.allocatedAmountPaise !== 0)
  ) {
    this.invalidate("allocatedAmountPaise", "Invalid settlement allocation.");
  }

  if (
    !validDate(this.gatewayCreatedAt) ||
    !validDate(this.gatewayVerifiedAt) ||
    !validDate(this.bankCreditedAt) ||
    !validDate(this.confirmedAt) ||
    this.gatewayCreatedAt.getTime() > this.gatewayVerifiedAt.getTime() ||
    this.gatewayCreatedAt.getTime() > this.bankCreditedAt.getTime() ||
    this.gatewayVerifiedAt.getTime() > this.confirmedAt.getTime() ||
    this.bankCreditedAt.getTime() > this.confirmedAt.getTime()
  ) {
    this.invalidate("confirmedAt", "Invalid settlement confirmation dates.");
  }
});

// Mandatory safety indexes: verify they exist before allowing writes.
onlineCollectionBatchSchema.index(
  { gatewaySettlementId: 1 },
  { unique: true, name: "unique_online_collection_gateway_settlement" }
);
onlineCollectionBatchSchema.index(
  { utr: 1 },
  { unique: true, name: "unique_online_collection_bank_utr" }
);
onlineCollectionBatchSchema.index({ confirmedAt: -1 });

const OnlineCollectionBatch =
  (mongoose.models.OnlineCollectionBatch as Model<IOnlineCollectionBatch> | undefined) ||
  mongoose.model<IOnlineCollectionBatch>("OnlineCollectionBatch", onlineCollectionBatchSchema);

export default OnlineCollectionBatch;
