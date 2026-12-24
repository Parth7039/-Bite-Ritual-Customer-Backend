import mongoose, {
  Document,
  Schema,
  Types,
  Model,
} from "mongoose";

// Confirmed fulfillment payment record.

export interface IFulfillmentPayment
  extends Document {
  _id: Types.ObjectId;

  order: Types.ObjectId;

  fulfillment: Types.ObjectId;

  ownershipType: "platform" | "vendor";

  vendor: Types.ObjectId | null;

  currency: "INR";

  paymentMethod: "cod";

  confirmationMethod:
    "manual_courier_reconciliation";

  expectedAmountPaise: number;

  receivedAmountPaise: number;

  courierName: string;

  remittanceReference: string;

  remittanceLineReference: string;

  receivedAt: Date;

  confirmedAt: Date;

  confirmedBy: Types.ObjectId;

  notes?: string;

  createdAt: Date;

  updatedAt: Date;
}

// Validate payment amounts.

const isValidPaymentAmount = (
  value: number
): boolean => {
  return (
    Number.isSafeInteger(value) &&
    value > 0
  );
};

const paymentAmountField = () => ({
  type: Number,

  required: true,

  min: 1,

  immutable: true,

  validate: {
    validator: isValidPaymentAmount,

    message:
      "Payment amount must be a positive integer in paise.",
  },
});

// Fulfillment payment schema.

const fulfillmentPaymentSchema =
  new Schema<IFulfillmentPayment>(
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

      currency: {
        type: String,

        enum: ["INR"],

        default: "INR",

        required: true,

        immutable: true,
      },

      paymentMethod: {
        type: String,

        enum: ["cod"],

        required: true,

        immutable: true,
      },

      confirmationMethod: {
        type: String,

        enum: [
          "manual_courier_reconciliation",
        ],

        default:
          "manual_courier_reconciliation",

        required: true,

        immutable: true,
      },

      expectedAmountPaise:
        paymentAmountField(),

      receivedAmountPaise:
        paymentAmountField(),

      courierName: {
        type: String,

        required: true,

        trim: true,

        lowercase: true,

        minlength: 2,

        maxlength: 100,

        immutable: true,
      },

      // Courier remittance or bank
      // reconciliation batch reference.

      remittanceReference: {
        type: String,

        required: true,

        trim: true,

        minlength: 1,

        maxlength: 150,

        immutable: true,
      },

      // Unique shipment entry within
      // the remittance batch.

      remittanceLineReference: {
        type: String,

        required: true,

        trim: true,

        minlength: 1,

        maxlength: 150,

        immutable: true,
      },

      // Actual date funds were received.

      receivedAt: {
        type: Date,

        required: true,

        immutable: true,
      },

      // Administrative confirmation date.

      confirmedAt: {
        type: Date,

        required: true,

        default: Date.now,

        immutable: true,
      },

      // Administrator who confirmed receipt.

      confirmedBy: {
        type: Schema.Types.ObjectId,

        ref: "User",

        required: true,

        immutable: true,
      },

      notes: {
        type: String,

        trim: true,

        maxlength: 1000,

        immutable: true,
      },
    },

    {
      timestamps: true,
    }
  );

// Validate payment consistency.

fulfillmentPaymentSchema.pre(
  "validate",
  function () {

    // Validate seller ownership.

    if (
      this.ownershipType === "vendor" &&
      !this.vendor
    ) {
      this.invalidate(
        "vendor",

        "Vendor payment requires a vendor reference."
      );
    }

    if (
      this.ownershipType === "platform" &&
      this.vendor != null
    ) {
      this.invalidate(
        "vendor",

        "Platform payments cannot have a vendor reference."
      );
    }

    // Currently, only full merchandise
    // payment confirmation is supported.

    if (
      this.expectedAmountPaise !==
      this.receivedAmountPaise
    ) {
      this.invalidate(
        "receivedAmountPaise",

        "Received amount does not match the expected payment."
      );
    }

    // Validate payment dates.

    const receivedTime =
      this.receivedAt?.getTime();

    const confirmedTime =
      this.confirmedAt?.getTime();

    if (
      !Number.isFinite(receivedTime) ||

      !Number.isFinite(confirmedTime) ||

      receivedTime > confirmedTime ||

      confirmedTime > Date.now()
    ) {
      this.invalidate(
        "receivedAt",

        "Invalid payment confirmation dates."
      );
    }
  }
);

// Prevent the same remittance entry
// from being recorded against multiple fulfillments.

fulfillmentPaymentSchema.index(
  {
    courierName: 1,

    remittanceReference: 1,

    remittanceLineReference: 1,
  },

  {
    unique: true,
  }
);

// Parent order payment reconciliation.

fulfillmentPaymentSchema.index({
  order: 1,
});

// Vendor payment history.

fulfillmentPaymentSchema.index({
  vendor: 1,

  confirmedAt: -1,
});

// Administrative payment history.

fulfillmentPaymentSchema.index({
  confirmedAt: -1,
});

const FulfillmentPayment =
  (
    mongoose.models.FulfillmentPayment as
      | Model<IFulfillmentPayment>
      | undefined
  ) ||

  mongoose.model<IFulfillmentPayment>(
    "FulfillmentPayment",

    fulfillmentPaymentSchema
  );

export default FulfillmentPayment;