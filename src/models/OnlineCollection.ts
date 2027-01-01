import mongoose, { Schema, Types } from "mongoose";
import type { Document, Model } from "mongoose";

// One immutable reconciled Razorpay payment for the whole customer order.
// Individual seller earnings must reference this evidence through their order,
// not duplicate the customer payment amount.
export interface IOnlineCollection extends Document {
  _id: Types.ObjectId;
  batch: Types.ObjectId;
  checkout: Types.ObjectId;
  order: Types.ObjectId;
  mode: "live";
  currency: "INR";
  gatewayOrderId: string;
  gatewayPaymentId: string;
  grossAmountPaise: number;
  netCreditPaise: number;
  deductionsPaise: number;
  providerSettledAt: Date;
  gatewayVerifiedAt: Date;
  confirmedAt: Date;
  confirmedBy: Types.ObjectId;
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

const onlineCollectionSchema = new Schema<IOnlineCollection>({
  batch: { type: Schema.Types.ObjectId, ref: "OnlineCollectionBatch", required: true, immutable: true },
  checkout: { type: Schema.Types.ObjectId, ref: "OnlineCheckout", required: true, immutable: true },
  order: { type: Schema.Types.ObjectId, ref: "Order", required: true, immutable: true },

  mode: { type: String, enum: ["live"], required: true, immutable: true },
  currency: { type: String, enum: ["INR"], required: true, immutable: true },

  gatewayOrderId: {
    type: String,
    required: true,
    immutable: true,
    match: /^order_[a-zA-Z0-9]{1,100}$/,
  },
  gatewayPaymentId: {
    type: String,
    required: true,
    immutable: true,
    match: /^pay_[a-zA-Z0-9]{1,100}$/,
  },

  // Net credit comes from the provider's reconciled payment row.
  // Deductions are the difference between gross and net, not assumptions
  // about how the payment provider reports its fees and taxes.
  grossAmountPaise: amountField(1),
  netCreditPaise: amountField(1),
  deductionsPaise: amountField(0),

  providerSettledAt: { type: Date, required: true, immutable: true },
  gatewayVerifiedAt: { type: Date, required: true, immutable: true },
  confirmedAt: { type: Date, required: true, immutable: true },
  confirmedBy: {
    type: Schema.Types.ObjectId,
    ref: "User",
    required: true,
    immutable: true,
  },
}, { timestamps: true, optimisticConcurrency: true });

onlineCollectionSchema.pre("validate", function () {
  if (
    !validPaise(this.grossAmountPaise) ||
    this.grossAmountPaise <= 0 ||
    !validPaise(this.netCreditPaise) ||
    this.netCreditPaise <= 0 ||
    !validPaise(this.deductionsPaise) ||
    this.netCreditPaise > this.grossAmountPaise ||
    this.grossAmountPaise - this.netCreditPaise !== this.deductionsPaise
  ) {
    this.invalidate("netCreditPaise", "Online collection amounts do not reconcile.");
  }

  if (
    !validDate(this.providerSettledAt) ||
    !validDate(this.gatewayVerifiedAt) ||
    !validDate(this.confirmedAt) ||
    this.providerSettledAt.getTime() > this.gatewayVerifiedAt.getTime() ||
    this.gatewayVerifiedAt.getTime() > this.confirmedAt.getTime()
  ) {
    this.invalidate("confirmedAt", "Invalid online collection dates.");
  }
});

// A captured payment can fund at most one checkout and one customer order.
onlineCollectionSchema.index(
  { checkout: 1 },
  { unique: true, name: "unique_online_collection_checkout" }
);
onlineCollectionSchema.index(
  { order: 1 },
  { unique: true, name: "unique_online_collection_order" }
);
onlineCollectionSchema.index(
  { gatewayPaymentId: 1 },
  { unique: true, name: "unique_online_collection_gateway_payment" }
);
onlineCollectionSchema.index(
  { gatewayOrderId: 1 },
  { unique: true, name: "unique_online_collection_gateway_order" }
);
onlineCollectionSchema.index({ batch: 1, confirmedAt: -1 });

const OnlineCollection =
  (mongoose.models.OnlineCollection as Model<IOnlineCollection> | undefined) ||
  mongoose.model<IOnlineCollection>("OnlineCollection", onlineCollectionSchema);

export default OnlineCollection;
