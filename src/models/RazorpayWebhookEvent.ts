import mongoose, {
  Document,
  Schema,
  Types,
  Model,
} from "mongoose";

export const razorpayWebhookStatuses = [
  "pending",
  "processed",
  "requires_reconciliation",
] as const;

export type RazorpayWebhookStatus =
  (typeof razorpayWebhookStatuses)[number];

export interface IRazorpayWebhookEvent
  extends Document {
  _id: Types.ObjectId;

  eventId: string;

  eventType: "payment.captured";

  gatewayOrderId: string | null;

  gatewayPaymentId: string;

  status: RazorpayWebhookStatus;

  attempts: number;

  nextAttemptAt?: Date;

  processedAt?: Date;

  lastError?: string;

  createdAt: Date;

  updatedAt: Date;
}

const razorpayWebhookEventSchema =
  new Schema<IRazorpayWebhookEvent>(
    {
      eventId: {
        type: String,
        required: true,
        unique: true,
        immutable: true,
        maxlength: 200,
      },

      eventType: {
        type: String,
        enum: ["payment.captured"],
        required: true,
        immutable: true,
      },

      gatewayOrderId: {
        type: String,
        default: null,
        immutable: true,
      },

      gatewayPaymentId: {
        type: String,
        required: true,
        unique: true,
        immutable: true,
      },

      status: {
        type: String,
        enum: razorpayWebhookStatuses,
        default: "pending",
        required: true,
      },

      attempts: {
        type: Number,
        default: 0,
        min: 0,
        validate: {
          validator: Number.isSafeInteger,
          message: "Invalid attempt count.",
        },
      },

      nextAttemptAt: {
        type: Date,
        default: Date.now,
        },

      processedAt: Date,

      lastError: {
        type: String,
        maxlength: 500,
      },
    },
    {
      timestamps: true,
    }
  );

razorpayWebhookEventSchema.index({
  status: 1,
  createdAt: 1,
});

const RazorpayWebhookEvent =
  (mongoose.models.RazorpayWebhookEvent as
    | Model<IRazorpayWebhookEvent>
    | undefined) ||
  mongoose.model<IRazorpayWebhookEvent>(
    "RazorpayWebhookEvent",
    razorpayWebhookEventSchema
  );

export default RazorpayWebhookEvent;