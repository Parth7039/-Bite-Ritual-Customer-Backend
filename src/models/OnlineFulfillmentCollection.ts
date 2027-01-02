import mongoose, { Schema, Types } from "mongoose";
import type { Document, Model } from "mongoose";

// An immutable vendor-fulfillment funding reference, NOT another bank credit.
// A single OnlineCollection may fund multiple vendor fulfillments. Each
// earning/fulfillment can only have one such reference across all settlements.
export interface IOnlineFulfillmentCollection extends Document {
  _id: Types.ObjectId;
  onlineCollection: Types.ObjectId;
  order: Types.ObjectId;
  fulfillment: Types.ObjectId;
  vendor: Types.ObjectId;
  earning: Types.ObjectId;
  mode: "live";
  currency: "INR";
  calculationVersion: 1;
  grossAmountPaise: number;
  commissionAmountPaise: number;
  vendorAmountPaise: number;
  deliveredAt: Date;
  collectionConfirmedAt: Date;
  gatewayVerifiedAt: Date;
  eligibleAt: Date;
  confirmedBy: Types.ObjectId;
  // Administrator attestation, not an automated dispute clearance.
  manualRefundDisputeReviewConfirmed: true;
  reportDate: string;
  createdAt: Date;
  updatedAt: Date;
}

const paise = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const amountField = (min: number) => ({
  type: Number, required: true, immutable: true, min,
  validate: { validator: paise, message: "Amount must be an integer in paise." },
});

const validTime = (value: unknown): value is Date =>
  value instanceof Date && Number.isFinite(value.getTime()) &&
  value.getTime() <= Date.now();

const validReportDate = (value: unknown): boolean => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + "T00:00:00.000Z");
  const todayIST = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
  return Number.isFinite(date.getTime()) &&
    date.toISOString().slice(0, 10) === value &&
    value >= "2000-01-01" && value <= todayIST;
};

const schema = new Schema<IOnlineFulfillmentCollection>({
  onlineCollection: { type: Schema.Types.ObjectId, ref: "OnlineCollection", required: true, immutable: true },
  order: { type: Schema.Types.ObjectId, ref: "Order", required: true, immutable: true },
  fulfillment: { type: Schema.Types.ObjectId, ref: "OrderFulfillment", required: true, immutable: true },
  vendor: { type: Schema.Types.ObjectId, ref: "Vendor", required: true, immutable: true },
  earning: { type: Schema.Types.ObjectId, ref: "VendorEarning", required: true, immutable: true },
  mode: { type: String, enum: ["live"], required: true, immutable: true },
  currency: { type: String, enum: ["INR"], required: true, immutable: true },
  calculationVersion: { type: Number, enum: [1], required: true, default: 1, immutable: true },
  grossAmountPaise: amountField(1),
  commissionAmountPaise: amountField(0),
  vendorAmountPaise: amountField(1),
  deliveredAt: { type: Date, required: true, immutable: true },
  collectionConfirmedAt: { type: Date, required: true, immutable: true },
  gatewayVerifiedAt: { type: Date, required: true, immutable: true },
  eligibleAt: { type: Date, required: true, immutable: true },
  confirmedBy: { type: Schema.Types.ObjectId, ref: "User", required: true, immutable: true },
  manualRefundDisputeReviewConfirmed: {
    type: Boolean, required: true, immutable: true,
    validate: {
      validator: (value: boolean) => value === true,
      message: "Manual refund and dispute review is required.",
    },
  },
  // Store which report was independently verified at eligibility review.
  reportDate: {
    type: String, required: true, immutable: true,
    validate: { validator: validReportDate, message: "Invalid reconciliation report date." },
  },
}, { timestamps: true, optimisticConcurrency: true });

schema.pre("validate", function () {
  if (!paise(this.grossAmountPaise) || this.grossAmountPaise <= 0 ||
      !paise(this.commissionAmountPaise) ||
      !paise(this.vendorAmountPaise) || this.vendorAmountPaise <= 0 ||
      this.grossAmountPaise - this.commissionAmountPaise !== this.vendorAmountPaise) {
    this.invalidate("vendorAmountPaise", "Vendor funding amounts do not reconcile.");
  }
  // Eligibility cannot precede delivery, confirmed bank collection, or the
  // fresh provider verification performed at eligibility review.
  if (!validTime(this.deliveredAt) || !validTime(this.collectionConfirmedAt) ||
      !validTime(this.gatewayVerifiedAt) || !validTime(this.eligibleAt) ||
      this.collectionConfirmedAt.getTime() > this.gatewayVerifiedAt.getTime() ||
      this.deliveredAt.getTime() > this.eligibleAt.getTime() ||
      this.gatewayVerifiedAt.getTime() > this.eligibleAt.getTime()) {
    this.invalidate("eligibleAt", "Invalid online earning eligibility dates.");
  }
});

// Do NOT make collection unique: several vendors can share one payment.
// These permanent unique claims are independent of settlement cancellation.
schema.index(
  { fulfillment: 1 },
  { unique: true, name: "unique_online_funding_fulfillment" }
);
schema.index(
  { earning: 1 },
  { unique: true, name: "unique_online_funding_earning" }
);
schema.index({ onlineCollection: 1 });
schema.index({ order: 1 });
schema.index({ vendor: 1, eligibleAt: -1 });

const OnlineFulfillmentCollection =
  (mongoose.models.OnlineFulfillmentCollection as Model<IOnlineFulfillmentCollection> | undefined) ||
  mongoose.model<IOnlineFulfillmentCollection>("OnlineFulfillmentCollection", schema);

export default OnlineFulfillmentCollection;
