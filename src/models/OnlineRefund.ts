import mongoose, {
  Document,
  Schema,
  Types,
  Model,
} from "mongoose";

export const onlineRefundStatuses = [
  "prepared",
  "submitting",
  "pending",
  "processed",
  "failed",
  "requires_reconciliation",
] as const;

export type OnlineRefundStatus =
  (typeof onlineRefundStatuses)[number];

export interface IOnlineRefund extends Document {
  _id: Types.ObjectId;

  checkout: Types.ObjectId;

  user: Types.ObjectId;

  gatewayOrderId: string;

  gatewayPaymentId: string;

  gatewayRefundId?: string;

  receipt: string;

  idempotencyKey: string;

  currency: "INR";

  amountPaise: number;

  reason: "late_capture_after_release";

  status: OnlineRefundStatus;

  requestedBy: Types.ObjectId;

  submittedBy?: Types.ObjectId;

  gatewayStatus?: "pending" | "processed" | "failed";

  submittedAt?: Date;

  processedAt?: Date;

  verifiedAt?: Date;

  verificationAttempts: number;

  verificationNextAttemptAt?: Date;

  verificationError?: string;

  failureReason?: string;

  createdAt: Date;

  updatedAt: Date;
}

const onlineRefundSchema =
  new Schema<IOnlineRefund>(
    {
      checkout: {
        type: Schema.Types.ObjectId,

        ref: "OnlineCheckout",

        required: true,

        unique: true,

        immutable: true,
      },

      user: {
        type: Schema.Types.ObjectId,

        ref: "User",

        required: true,

        immutable: true,
      },

      gatewayOrderId: {
        type: String,

        required: true,

        immutable: true,

        match: /^order_[a-zA-Z0-9]{1,100}$/,
      },

      gatewayPaymentId: {
        type: String,

        required: true,

        unique: true,

        immutable: true,

        match: /^pay_[a-zA-Z0-9]{1,100}$/,
      },

      gatewayRefundId: {
        type: String,

        unique: true,

        sparse: true,

        match: /^rfnd_[a-zA-Z0-9]{1,100}$/,
      },

      receipt: {
        type: String,

        required: true,

        unique: true,

        immutable: true,

        maxlength: 40,
      },

      idempotencyKey: {
        type: String,

        required: true,

        unique: true,

        immutable: true,

        match: /^[a-zA-Z0-9_-]{10,100}$/,
      },

      currency: {
        type: String,

        enum: ["INR"],

        default: "INR",

        required: true,

        immutable: true,
      },

      amountPaise: {
        type: Number,

        required: true,

        min: 1,

        immutable: true,

        validate: {
          validator: Number.isSafeInteger,

          message:
            "Refund amount must be an integer in paise.",
        },
      },

      reason: {
        type: String,

        enum: ["late_capture_after_release"],

        required: true,

        immutable: true,
      },

      status: {
        type: String,

        enum: onlineRefundStatuses,

        default: "prepared",

        required: true,
      },

      requestedBy: {
        type: Schema.Types.ObjectId,

        ref: "User",

        required: true,

        immutable: true,
      },
      submittedBy: {
        type: Schema.Types.ObjectId,

        ref: "User",
      },

      gatewayStatus: {
        type: String,

        enum: [
          "pending",
          "processed",
          "failed",
        ],
      },

      submittedAt: Date,

      processedAt: Date,
      verifiedAt: Date,

      verificationAttempts: {
        type: Number,

        default: 0,

        min: 0,

        validate: {
          validator: Number.isSafeInteger,

          message: "Invalid verification attempt count.",
        },
      },

      verificationNextAttemptAt: {
        type: Date,
      },

      verificationError: {
        type: String,

        maxlength: 500,
      },

            failureReason: {
              type: String,

              maxlength: 500,
            },
    },

    {
      timestamps: true,

      writeConcern: {
        w: "majority",
      },
    }
  );

// Validate refund lifecycle.

onlineRefundSchema.pre(
  "validate",
  function () {
    if (
      this.isNew &&
      this.status !== "prepared"
    ) {
      this.invalidate(
        "status",
        "New refunds must start as prepared."
      );
    }

    if (
      ["pending", "processed", "failed"].includes(
        this.status
      ) &&
      !this.gatewayRefundId
    ) {
      this.invalidate(
        "gatewayRefundId",
        "Gateway refund reference is required."
      );
    }

    if (
      this.status === "processed" &&
      !this.processedAt
    ) {
      this.invalidate(
        "processedAt",
        "Processed refunds require confirmation."
      );
    }
  }
);

// Administrative refund listing.

onlineRefundSchema.index({
  status: 1,

  createdAt: -1,
});

// Customer refund history.

onlineRefundSchema.index({
  user: 1,

  createdAt: -1,
});

onlineRefundSchema.index({
  status: 1,

  verificationNextAttemptAt: 1,

  createdAt: 1,
});

const OnlineRefund =
  (mongoose.models.OnlineRefund as
    | Model<IOnlineRefund>
    | undefined) ||
  mongoose.model<IOnlineRefund>(
    "OnlineRefund",

    onlineRefundSchema
  );

export default OnlineRefund;