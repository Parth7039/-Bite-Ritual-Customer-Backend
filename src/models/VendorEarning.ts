import mongoose, {
  Document,
  Schema,
  Types,
  Model,
} from "mongoose";

import {
  isValidCommissionRate,
} from "../utils/vendorEligibility";

// Supported earnings statuses.

export const vendorEarningStatuses = [
  "pending_collection",
  "eligible",
  "voided",
] as const;

export type VendorEarningStatus =
  (typeof vendorEarningStatuses)[number];

// Individual product earnings snapshot.

export interface IVendorEarningItem {
  productId: string;

  name: string;

  quantity: number;

  commissionRate: number;

  grossAmountPaise: number;

  commissionAmountPaise: number;

  vendorAmountPaise: number;
}

// Vendor earnings document.

export interface IVendorEarning extends Document {
  _id: Types.ObjectId;

  order: Types.ObjectId;

  fulfillment: Types.ObjectId;

  vendor: Types.ObjectId;

  calculationVersion: 1;

  currency: "INR";

  grossAmountPaise: number;

  commissionAmountPaise: number;

  vendorAmountPaise: number;

  items: IVendorEarningItem[];

  status: VendorEarningStatus;

  settlement?: Types.ObjectId | null;

  eligibleAt?: Date;

  voidedAt?: Date;

  voidReason?: string;

  createdAt: Date;

  updatedAt: Date;
}

// Validate integer monetary amounts.

const isValidPaise = (
  value: number
): boolean => {
  return (
    Number.isSafeInteger(value) &&
    value >= 0
  );
};

const amountField = () => ({
  type: Number,

  required: true,

  min: 0,

  immutable: true,

  validate: {
    validator: isValidPaise,

    message:
      "Amount must be a non-negative safe integer in paise.",
  },
});

// Individual earnings item schema.

const vendorEarningItemSchema =
  new Schema<IVendorEarningItem>(
    {
      productId: {
        type: String,

        required: true,

        immutable: true,

        match: /^[a-fA-F0-9]{24}$/,
      },

      name: {
        type: String,

        required: true,

        immutable: true,
      },

      quantity: {
        type: Number,

        required: true,

        min: 1,

        immutable: true,

        validate: {
          validator: Number.isSafeInteger,

          message:
            "Quantity must be a positive integer.",
        },
      },

      commissionRate: {
        type: Number,

        required: true,

        immutable: true,

        validate: {
          validator: isValidCommissionRate,

          message:
            "Invalid commission percentage.",
        },
      },

      grossAmountPaise:
        amountField(),

      commissionAmountPaise:
        amountField(),

      vendorAmountPaise:
        amountField(),
    },
    {
      _id: false,
    }
  );

// Main vendor earnings schema.

const vendorEarningSchema =
  new Schema<IVendorEarning>(
    {
      order: {
        type: Schema.Types.ObjectId,

        ref: "Order",

        required: true,

        immutable: true,
      },

      fulfillment: {
        type: Schema.Types.ObjectId,

        ref: "OrderFulfillment",

        required: true,

        unique: true,

        immutable: true,
      },

      vendor: {
        type: Schema.Types.ObjectId,

        ref: "Vendor",

        required: true,

        immutable: true,
      },

      calculationVersion: {
        type: Number,

        enum: [1],

        required: true,

        default: 1,

        immutable: true,
      },

      currency: {
        type: String,

        enum: ["INR"],

        default: "INR",

        required: true,

        immutable: true,
      },

      grossAmountPaise:
        amountField(),

      commissionAmountPaise:
        amountField(),

      vendorAmountPaise:
        amountField(),

      items: {
        type: [vendorEarningItemSchema],

        required: true,

        immutable: true,

        validate: {
          validator: (
            items: IVendorEarningItem[]
          ) =>
            Array.isArray(items) &&
            items.length > 0,

          message:
            "An earnings record must contain at least one product.",
        },
      },

      status: {
        type: String,

        enum: vendorEarningStatuses,

        default: "pending_collection",

        required: true,
      },

      settlement: {
        type: Schema.Types.ObjectId,
        ref: "VendorSettlement",
        default: null,
      },

      eligibleAt: {
        type: Date,
      },

      voidedAt: {
        type: Date,
      },

      voidReason: {
        type: String,

        trim: true,

        maxlength: 1000,
      },
    },

    {
      timestamps: true,
    }
  );

// Validate financial consistency.

vendorEarningSchema.pre(
  "validate",
  function () {

    // New records cannot start as payable.

    if (
      this.isNew &&
      this.status !== "pending_collection"
    ) {
      this.invalidate(
        "status",

        "New earnings must start as pending collection."
      );
    }

    if (
  this.settlement &&
  this.status !== "eligible"
) {
  this.invalidate(
    "settlement",
    "Only eligible earnings can belong to a settlement."
  );
}

    if (!Array.isArray(this.items)) {
      return;
    }

    let grossTotal = 0;

    let commissionTotal = 0;

    let vendorTotal = 0;

    const productIds = new Set<string>();

    for (const item of this.items) {

      // Prevent duplicate product allocation.

      if (productIds.has(item.productId)) {
        this.invalidate(
          "items",

          "Duplicate product in earnings record."
        );

        return;
      }

      productIds.add(item.productId);

      // Validate individual product amounts.

      if (
        !isValidPaise(item.grossAmountPaise) ||

        !isValidPaise(item.commissionAmountPaise) ||

        !isValidPaise(item.vendorAmountPaise) ||

        !isValidCommissionRate(
          item.commissionRate
        )
      ) {
        this.invalidate(
          "items",

          "Invalid earnings item amounts."
        );

        return;
      }

      // Calculate expected commission
      // using the original percentage.

      const basisPoints = Math.round(
        item.commissionRate * 100
      );

      const expectedCommission =
        Math.floor(
          item.grossAmountPaise / 10000
        ) * basisPoints +

        Math.floor(
          (
            (item.grossAmountPaise % 10000) *
              basisPoints +
            5000
          ) / 10000
        );

      if (
        item.commissionAmountPaise !==
          expectedCommission ||

        item.grossAmountPaise -
          item.commissionAmountPaise !==
          item.vendorAmountPaise
      ) {
        this.invalidate(
          "items",

          "Product earnings reconciliation failed."
        );

        return;
      }

      grossTotal +=
        item.grossAmountPaise;

      commissionTotal +=
        item.commissionAmountPaise;

      vendorTotal +=
        item.vendorAmountPaise;
    }

    // Validate aggregate amounts.

    if (
      !isValidPaise(grossTotal) ||

      !isValidPaise(commissionTotal) ||

      !isValidPaise(vendorTotal) ||

      grossTotal !==
        this.grossAmountPaise ||

      commissionTotal !==
        this.commissionAmountPaise ||

      vendorTotal !==
        this.vendorAmountPaise ||

      grossTotal - commissionTotal !==
        vendorTotal
    ) {
      this.invalidate(
        "items",

        "Vendor earnings totals do not reconcile."
      );
    }

    // Validate lifecycle information.

    if (
      this.status === "eligible" &&
      !this.eligibleAt
    ) {
      this.invalidate(
        "eligibleAt",

        "Eligible earnings require a confirmation timestamp."
      );
    }

    if (
      this.status === "voided" &&
      (!this.voidedAt ||
        !this.voidReason?.trim())
    ) {
      this.invalidate(
        "voidReason",

        "Voided earnings require a timestamp and reason."
      );
    }
  }
);

// Vendor earnings history.

vendorEarningSchema.index({
  vendor: 1,

  createdAt: -1,
});

// Vendor earnings status filtering.

vendorEarningSchema.index({
  vendor: 1,

  status: 1,

  createdAt: -1,
});

// Administrative earnings lookup.

vendorEarningSchema.index({
  order: 1,
});

// Administrative status filtering.

vendorEarningSchema.index({
  status: 1,

  createdAt: -1,
});

const VendorEarning =
  (mongoose.models.VendorEarning as
    | Model<IVendorEarning>
    | undefined) ||

  mongoose.model<IVendorEarning>(
    "VendorEarning",

    vendorEarningSchema
  );

export default VendorEarning;