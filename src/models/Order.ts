
import mongoose, {
  Document,
  Schema,
  Types,
  Model,
} from "mongoose";

export type OrderStatus =
  | "placed"
  | "payment_confirmed"
  | "processing"
  | "packed"
  | "shipped"
  | "out_for_delivery"
  | "delivered"
  | "cancelled"
  | "delivery_failed"
  | "returned"
  | "refunded";

export type PaymentStatus =
  | "pending"
  | "paid"
  | "failed"
  | "cod_pending"
  | "refunded";

interface IOrderItem {
  productId: string;

  // Product ownership at the time of purchase.
  ownershipType?: "platform" | "vendor";

  // Vendor responsible for this order item.
  vendor?: Types.ObjectId | null;

  // Commission percentage at the time of purchase.
  commissionRate?: number | null;

  // Product information snapshot.
  name: string;
  slug: string;
  image?: string;

  quantity: number;
  unitPrice: number;
  totalPrice: number;
}

interface IShippingAddress {
  fullName: string;
  phone: string;
  addressLine1: string;
  addressLine2?: string;
  city: string;
  state: string;
  postalCode: string;
  country: string;
}

interface ITrackingEvent {
  status: string;
  description: string;
  timestamp: Date;
}

export interface IOrder extends Document {
  _id: Types.ObjectId;

  // New orders use independent seller fulfillments.
  // Historical orders may not have this field.
  fulfillmentVersion?: 1;

  orderNumber: string;
  user: Types.ObjectId;
  items: IOrderItem[];
  shippingAddress: IShippingAddress;
  subtotal: number;
  shippingCost: number;
  discount: number;
  totalAmount: number;

// Merchandise value of cancelled fulfillments.
cancelledSubtotal?: number;

// Remaining order value after cancellations.
remainingAmount?: number;

paymentMethod: string;
  paymentStatus: PaymentStatus;
  orderStatus: OrderStatus;
  trackingNumber?: string;
  courierName?: string;
  trackingUrl?: string;
  trackingHistory: ITrackingEvent[];
  createdAt: Date;
  updatedAt: Date;
}

const orderItemSchema = new Schema<IOrderItem>(
  {
    productId: {
      type: String,
      required: true,
    },

    ownershipType: {
      type: String,
      enum: ["platform", "vendor"],
    },

    vendor: {
      type: Schema.Types.ObjectId,
      ref: "Vendor",
    },

    commissionRate: {
      type: Number,
      min: 0,
      max: 100,

      validate: {
        validator: (value: number | null) => {
          if (value === null) return true;

          return (
            Number.isFinite(value) &&
            Math.abs(
              value * 100 - Math.round(value * 100)
            ) < 1e-8
          );
        },

        message: "Invalid commission rate.",
      },
    },

    name: {
      type: String,
      required: true,
    },

    slug: {
      type: String,
      required: true,
    },

    image: String,

    quantity: {
      type: Number,
      required: true,
      min: 1,
    },

    unitPrice: {
      type: Number,
      required: true,
      min: 0,
    },

    totalPrice: {
      type: Number,
      required: true,
      min: 0,
    },
  },
  { _id: false }
);

const shippingAddressSchema = new Schema<IShippingAddress>(
  {
    fullName: { type: String, required: true },
    phone: { type: String, required: true },
    addressLine1: { type: String, required: true },
    addressLine2: String,
    city: { type: String, required: true },
    state: { type: String, required: true },
    postalCode: { type: String, required: true },
    country: { type: String, required: true },
  },
  { _id: false }
);

const trackingEventSchema = new Schema<ITrackingEvent>(
  {
    status: { type: String, required: true },
    description: { type: String, required: true },
    timestamp: { type: Date, default: Date.now },
  },
  { _id: false }
);

const orderSchema = new Schema<IOrder>(
  {

    fulfillmentVersion: {
      type: Number,
      enum: [1],
      immutable: true,
    },
    
    orderNumber: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },

    user: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },

    items: {
      type: [orderItemSchema],
      required: true,
    },

    shippingAddress: {
      type: shippingAddressSchema,
      required: true,
    },

    subtotal: { type: Number, required: true, min: 0 },
    shippingCost: { type: Number, default: 0, min: 0 },
    discount: { type: Number, default: 0, min: 0 },
    totalAmount: { type: Number, required: true, min: 0 },
    cancelledSubtotal: {
      type: Number,
      min: 0,
    },

    remainingAmount: {
      type: Number,
      min: 0,
    },

    paymentMethod: {
      type: String,
      required: true,
    },

    paymentStatus: {
      type: String,
      enum: ["pending", "paid", "failed", "cod_pending", "refunded"],
      default: "pending",
    },

    orderStatus: {
      type: String,
      enum: [
        "placed",
        "payment_confirmed",
        "processing",
        "packed",
        "shipped",
        "out_for_delivery",
        "delivered",
        "cancelled",
        "delivery_failed",
        "returned",
        "refunded",
      ],
      default: "placed",
    },

    trackingNumber: String,
    courierName: String,
    trackingUrl: String,

    trackingHistory: {
      type: [trackingEventSchema],
      default: [],
    },
  },
  { timestamps: true }
);

orderSchema.index({ user: 1, createdAt: -1 });

orderSchema.index({
  "items.vendor": 1,
  createdAt: -1,
});

const Order =
  (mongoose.models.Order as Model<IOrder> | undefined) ||
  mongoose.model<IOrder>("Order", orderSchema);

export default Order;
