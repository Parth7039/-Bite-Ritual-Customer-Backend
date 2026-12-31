import mongoose, {
  Document,
  Schema,
  Types,
  Model,
} from "mongoose";

export const onlineCheckoutStatuses = [
  "reserved",
  "creating_gateway_order",
  "awaiting_payment",
  "completed",
  "released",
  "requires_reconciliation",
] as const;

export type OnlineCheckoutStatus =
  (typeof onlineCheckoutStatuses)[number];

export type InventoryReservationStatus =
  | "held"
  | "consumed"
  | "released";

// Immutable product snapshot.

export interface OnlineCheckoutItem {
  productId: string;
  ownershipType: "platform" | "vendor";
  vendor: Types.ObjectId | null;
  commissionRate: number | null;
  name: string;
  slug: string;
  image?: string;
  quantity: number;
  unitPricePaise: number;
  totalPricePaise: number;
}

// Shipping address snapshot.

export interface OnlineCheckoutAddress {
  fullName: string;
  phone: string;
  addressLine1: string;
  addressLine2?: string;
  city: string;
  state: string;
  postalCode: string;
  country: string;
}

export interface IOnlineCheckout extends Document {
  _id: Types.ObjectId;
  user: Types.ObjectId;
  idempotencyKey: string;
  requestHash: string;
  receipt: string;
  items: OnlineCheckoutItem[];
  shippingAddress: OnlineCheckoutAddress;
  currency: "INR";
  subtotalPaise: number;
  amountPaise: number;
  status: OnlineCheckoutStatus;
  inventoryStatus: InventoryReservationStatus;
  gatewayOrderId?: string;
  capturedPaymentId?: string;
  capturedAt?: Date;
  order?: Types.ObjectId;
  expiresAt: Date;
  recoveryNextAttemptAt?: Date;
  recoveryError?: string;
  createdAt: Date;
  updatedAt: Date;
}

// Validate positive monetary amounts.

const positivePaiseField = () => ({
  type: Number,
  required: true,
  min: 1,
  immutable: true,
  validate: {
    validator: Number.isSafeInteger,
    message: "Amount must be an integer in paise.",
  },
});

const checkoutItemSchema =
  new Schema<OnlineCheckoutItem>(
    {
      productId: {
        type: String,
        required: true,
        match: /^[a-fA-F0-9]{24}$/,
      },

      ownershipType: {
        type: String,
        enum: ["platform", "vendor"],
        required: true,
      },

      vendor: {
        type: Schema.Types.ObjectId,
        ref: "Vendor",
        default: null,
      },

      commissionRate: {
        type: Number,
        default: null,
        min: 0,
        max: 100,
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
        max: 10,
        validate: {
          validator: Number.isSafeInteger,
          message: "Invalid product quantity.",
        },
      },

      unitPricePaise: positivePaiseField(),
      totalPricePaise: positivePaiseField(),
    },
    { _id: false }
  );

const checkoutAddressSchema =
  new Schema<OnlineCheckoutAddress>(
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

const onlineCheckoutSchema =
  new Schema<IOnlineCheckout>(
    {
      user: {
        type: Schema.Types.ObjectId,
        ref: "User",
        required: true,
        immutable: true,
      },

      idempotencyKey: {
        type: String,
        required: true,
        immutable: true,
        match: /^[a-zA-Z0-9_-]{16,100}$/,
      },

      requestHash: {
        type: String,
        required: true,
        immutable: true,
        match: /^[a-f0-9]{64}$/,
      },

      receipt: {
        type: String,
        required: true,
        unique: true,
        immutable: true,
        maxlength: 40,
      },

      items: {
        type: [checkoutItemSchema],
        required: true,
        immutable: true,
        validate: {
          validator: (items: OnlineCheckoutItem[]) =>
            Array.isArray(items) && items.length > 0,
          message: "Checkout must contain products.",
        },
      },

      shippingAddress: {
        type: checkoutAddressSchema,
        required: true,
        immutable: true,
      },

      currency: {
        type: String,
        enum: ["INR"],
        default: "INR",
        required: true,
        immutable: true,
      },

      subtotalPaise: positivePaiseField(),
      amountPaise: positivePaiseField(),

      status: {
        type: String,
        enum: onlineCheckoutStatuses,
        default: "reserved",
        required: true,
      },

      inventoryStatus: {
        type: String,
        enum: ["held", "consumed", "released"],
        default: "held",
        required: true,
      },

      gatewayOrderId: {
        type: String,
        unique: true,
        sparse: true,
      },

      capturedPaymentId: {
        type: String,
        unique: true,
        sparse: true,
      },

      capturedAt: Date,

      order: {
        type: Schema.Types.ObjectId,
        ref: "Order",
        unique: true,
        sparse: true,
      },

      expiresAt: {
        type: Date,
        required: true,
        immutable: true,
      },

      recoveryNextAttemptAt: {
        type: Date,
      },

      recoveryError: {
        type: String,
        maxlength: 500,
      },
    },
    {
      timestamps: true,
    }
  );

// Validate snapshot and financial consistency.

onlineCheckoutSchema.pre("validate", function () {
  let subtotal = 0;

  const productIds = new Set<string>();

  for (const item of this.items) {
    if (productIds.has(item.productId.toLowerCase())) {
      this.invalidate("items", "Duplicate product.");
      return;
    }

    productIds.add(item.productId.toLowerCase());

    const expectedTotal =
      item.unitPricePaise * item.quantity;

    if (
      !Number.isSafeInteger(expectedTotal) ||
      expectedTotal !== item.totalPricePaise
    ) {
      this.invalidate("items", "Invalid item total.");
      return;
    }

    if (item.ownershipType === "vendor") {
      const rate = item.commissionRate;

      if (
        !item.vendor ||
        typeof rate !== "number" ||
        !Number.isFinite(rate) ||
        rate < 0 ||
        rate > 100 ||
        Math.abs(rate * 100 - Math.round(rate * 100)) >= 1e-8
      ) {
        this.invalidate(
          "items",
          "Invalid vendor ownership or commission."
        );
        return;
      }
    }

    if (
      item.ownershipType === "platform" &&
      (item.vendor != null ||
        item.commissionRate != null)
    ) {
      this.invalidate(
        "items",
        "Invalid platform ownership."
      );
      return;
    }

    subtotal += item.totalPricePaise;
  }

  // Shipping and discounts remain zero in this version.

  if (
    !Number.isSafeInteger(subtotal) ||
    subtotal !== this.subtotalPaise ||
    subtotal !== this.amountPaise
  ) {
    this.invalidate(
      "amountPaise",
      "Checkout amounts do not reconcile."
    );
  }

  if (
    this.isNew &&
    (
      this.status !== "reserved" ||
      this.inventoryStatus !== "held"
    )
  ) {
    this.invalidate(
      "status",
      "Invalid initial checkout status."
    );
  }

  if (
    this.status === "awaiting_payment" &&
    !this.gatewayOrderId
  ) {
    this.invalidate(
      "gatewayOrderId",
      "Gateway order reference is required."
    );
  }

  if (
    this.status === "completed" &&
    (
      !this.gatewayOrderId ||
      !this.capturedPaymentId ||
      !this.capturedAt ||
      !this.order ||
      this.inventoryStatus !== "consumed"
    )
  ) {
    this.invalidate(
      "status",
      "Completed checkout requires payment confirmation."
    );
  }

  if (
    this.status === "released" &&
    this.inventoryStatus !== "released"
  ) {
    this.invalidate(
      "inventoryStatus",
      "Reserved inventory has not been released."
    );
  }

  if (
    [
      "reserved",
      "creating_gateway_order",
      "awaiting_payment",
    ].includes(this.status) &&
    this.inventoryStatus !== "held"
  ) {
    this.invalidate(
      "inventoryStatus",
      "Active checkout requires reserved inventory."
    );
  }
});

// Prevent duplicate checkout requests.

onlineCheckoutSchema.index(
  {
    user: 1,
    idempotencyKey: 1,
  },
  {
    unique: true,
  }
);

// Customer checkout history.

onlineCheckoutSchema.index({
  user: 1,
  createdAt: -1,
});

// Locate expired reservations.

onlineCheckoutSchema.index({
  status: 1,
  expiresAt: 1,
});

// Recovery and expiration scanner queries.

onlineCheckoutSchema.index({
  inventoryStatus: 1,
  status: 1,
  expiresAt: 1,
  recoveryNextAttemptAt: 1,
});

// Allow only one active inventory reservation per customer.

onlineCheckoutSchema.index(
  { user: 1 },
  {
    unique: true,
    partialFilterExpression: {
      inventoryStatus: "held",
    },
    name: "unique_active_customer_checkout",
  }
);

const OnlineCheckout =
  (mongoose.models.OnlineCheckout as
    | Model<IOnlineCheckout>
    | undefined) ||
  mongoose.model<IOnlineCheckout>(
    "OnlineCheckout",
    onlineCheckoutSchema
  );

export default OnlineCheckout;