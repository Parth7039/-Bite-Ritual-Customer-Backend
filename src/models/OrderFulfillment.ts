import mongoose, {
  Document,
  Schema,
  Types,
  Model,
} from "mongoose";

export const fulfillmentStatuses = [
  "placed",
  "processing",
  "packed",
  "shipped",
  "out_for_delivery",
  "delivered",
  "cancelled",
  "delivery_failed",
  "returned",
] as const;

export type FulfillmentStatus =
  (typeof fulfillmentStatuses)[number];

export type FulfillmentOwnershipType =
  "platform" | "vendor";

export interface IFulfillmentTrackingEvent {
  status: FulfillmentStatus;

  description: string;

  timestamp: Date;
}

export interface IOrderFulfillment extends Document {
  _id: Types.ObjectId;

  order: Types.ObjectId;

  fulfillmentNumber: string;

  sellerKey: string;

  ownershipType: FulfillmentOwnershipType;

  vendor: Types.ObjectId | null;

  productIds: string[];

  subtotal: number;

  status: FulfillmentStatus;

  courierName?: string;

  trackingNumber?: string;

  trackingUrl?: string;

  shippedAt?: Date;

  deliveredAt?: Date;

  cancelledAt?: Date;

  cancellationReason?: string;

  trackingHistory: IFulfillmentTrackingEvent[];

  createdAt: Date;

  updatedAt: Date;
}

const fulfillmentTrackingEventSchema =
  new Schema<IFulfillmentTrackingEvent>(
    {
      status: {
        type: String,
        enum: fulfillmentStatuses,
        required: true,
      },

      description: {
        type: String,
        required: true,
        trim: true,
        maxlength: 1000,
      },

      timestamp: {
        type: Date,
        default: Date.now,
      },
    },
    { _id: false }
  );

const orderFulfillmentSchema =
  new Schema<IOrderFulfillment>(
    {
      order: {
        type: Schema.Types.ObjectId,
        ref: "Order",
        required: true,
        immutable: true,
      },

      fulfillmentNumber: {
        type: String,
        required: true,
        unique: true,
        immutable: true,
        trim: true,
      },

      // Identifies a seller within a customer order.
      sellerKey: {
        type: String,
        required: true,
        immutable: true,
        trim: true,
      },

      ownershipType: {
        type: String,
        enum: ["platform", "vendor"],
        required: true,
        immutable: true,
      },

      vendor: {
        type: Schema.Types.ObjectId,
        ref: "Vendor",
        default: null,
        immutable: true,
      },

      productIds: {
        type: [String],
        required: true,
        immutable: true,

        validate: {
          validator: (value: string[]) => {
            return (
              Array.isArray(value) &&
              value.length > 0 &&
              value.every((id) =>
                /^[a-fA-F0-9]{24}$/.test(id)
              ) &&
              new Set(value).size === value.length
            );
          },

          message:
            "Fulfillment must contain valid, unique product IDs.",
        },
      },

      // Merchandise subtotal only.
      // Shipping, discounts and settlements
      // will be handled separately.
      subtotal: {
        type: Number,
        required: true,
        min: 0,
        immutable: true,

        validate: {
          validator: (value: number) => {
            const scaled = value * 100;

            return (
              Number.isFinite(value) &&
              Number.isSafeInteger(
                Math.round(scaled)
              ) &&
              Math.abs(
                scaled - Math.round(scaled)
              ) < 1e-8
            );
          },

          message: "Invalid fulfillment subtotal.",
        },
      },

      status: {
        type: String,
        enum: fulfillmentStatuses,
        required: true,
        default: "placed",
      },

      courierName: {
        type: String,
        trim: true,
        maxlength: 100,
      },

      trackingNumber: {
        type: String,
        trim: true,
        maxlength: 100,
      },

      trackingUrl: {
        type: String,
        trim: true,
        maxlength: 2048,
      },

      shippedAt: {
        type: Date,
      },

      deliveredAt: {
        type: Date,
      },

      cancelledAt: {
        type: Date,
      },

      cancellationReason: {
        type: String,
        trim: true,
        maxlength: 1000,
      },

      trackingHistory: {
        type: [fulfillmentTrackingEventSchema],
        default: [],
      },
    },
    {
      timestamps: true,
    }
  );

// Validate seller ownership when creating or saving
// fulfillment documents.
orderFulfillmentSchema.pre("validate", function () {
  if (this.ownershipType === "vendor") {
    if (!this.vendor) {
      this.invalidate(
        "vendor",
        "Vendor fulfillment requires a vendor reference."
      );

      return;
    }

    if (
      this.sellerKey !== `vendor:${String(this.vendor)}`
    ) {
      this.invalidate(
        "sellerKey",
        "Invalid vendor seller key."
      );
    }
  }

  if (this.ownershipType === "platform") {
    if (this.vendor !== null && this.vendor !== undefined) {
      this.invalidate(
        "vendor",
        "Platform fulfillment cannot have a vendor reference."
      );
    }

    if (this.sellerKey !== "platform") {
      this.invalidate(
        "sellerKey",
        "Invalid platform seller key."
      );
    }
  }
});

// Only one fulfillment per seller per order.
orderFulfillmentSchema.index(
  {
    order: 1,
    sellerKey: 1,
  },
  {
    unique: true,
  }
);

// Vendor order listing.
orderFulfillmentSchema.index({
  vendor: 1,
  createdAt: -1,
});

// Vendor order status filtering.
orderFulfillmentSchema.index({
  vendor: 1,
  status: 1,
  createdAt: -1,
});

// Administrative order listing.
orderFulfillmentSchema.index({
  status: 1,
  createdAt: -1,
});

const OrderFulfillment =
  (mongoose.models.OrderFulfillment as
    | Model<IOrderFulfillment>
    | undefined) ||
  mongoose.model<IOrderFulfillment>(
    "OrderFulfillment",
    orderFulfillmentSchema
  );

export default OrderFulfillment;