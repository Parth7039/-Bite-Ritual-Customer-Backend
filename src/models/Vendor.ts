import mongoose, { Schema, Types } from "mongoose";

export type VendorStatus =
  | "invited"
  | "pending_review"
  | "approved"
  | "rejected"
  | "suspended";

export interface IVendorAddress {
  addressLine1: string;
  addressLine2?: string;
  city: string;
  state: string;
  postalCode: string;
  country: string;
}

export interface IVendor {
  user: mongoose.Types.ObjectId;

  businessName: string;
  contactName: string;
  contactEmail: string;
  contactPhone: string;

  businessAddress?: IVendorAddress;

  status: VendorStatus;

  // Percentage set by the admin.
  // Null means the commission rate has not yet been configured.
  // Marketplace commission configuration.
  commissionRate: number | null;

  // Commission administration records.
  commissionUpdatedBy?: Types.ObjectId;

  commissionUpdatedAt?: Date;

  commissionUpdateReason?: string;

  rejectionReason?: string;

  reviewedBy?: mongoose.Types.ObjectId;
  reviewedAt?: Date;

  // Vendor suspension information.
  suspensionReason?: string;

  suspendedBy?: Types.ObjectId;

  suspendedAt?: Date;

  // Vendor reactivation information.
  reactivationReason?: string;

  reactivatedBy?: Types.ObjectId;

  reactivatedAt?: Date;

  invitationTokenHash?: string;
  invitationExpiresAt?: Date;
  invitationAcceptedAt?: Date;

  createdAt: Date;
  updatedAt: Date;
}

const vendorAddressSchema = new Schema<IVendorAddress>(
  {
    addressLine1: { type: String, required: true, trim: true },
    addressLine2: { type: String, trim: true },
    city: { type: String, required: true, trim: true },
    state: { type: String, required: true, trim: true },
    postalCode: { type: String, required: true, trim: true },
    country: { type: String, required: true, default: "India" },
  },
  { _id: false }
);

const vendorSchema = new Schema<IVendor>(
  {
    user: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      unique: true,
    },

    businessName: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 150,
    },

    contactName: {
      type: String,
      required: true,
      trim: true,
      maxlength: 80,
    },

    contactEmail: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
      maxlength: 254,
    },

    contactPhone: {
      type: String,
      required: true,
      trim: true,
      maxlength: 20,
    },

    businessAddress: {
      type: vendorAddressSchema,
      required: false,
    },

    status: {
      type: String,
      enum: [
        "invited",
        "pending_review",
        "approved",
        "rejected",
        "suspended",
      ],
      default: "invited",
      required: true,
    },

    // Marketplace commission percentage.
      commissionRate: {
        type: Number,

        default: null,

        min: [
          0,
          "Commission rate cannot be below 0%",
        ],

        max: [
          100,
          "Commission rate cannot exceed 100%",
        ],

        validate: {
          validator: (value: number | null) => {
            if (value === null) {
              return true;
            }

            if (!Number.isFinite(value)) {
              return false;
            }

            // Allow a maximum of two decimal places.
            const scaled = value * 100;

            return (
              Math.abs(
                scaled - Math.round(scaled)
              ) < 1e-8
            );
          },

          message:
            "Commission rate must contain a maximum of two decimal places",
        },
      },

      // Administrator responsible for the
// latest commission configuration.
commissionUpdatedBy: {
  type: Schema.Types.ObjectId,

  ref: "User",
},

// Date and time of the latest
// commission configuration.
commissionUpdatedAt: {
  type: Date,
},

// Reason for configuring or
// modifying the commission rate.
commissionUpdateReason: {
  type: String,

  trim: true,

  minlength: 10,

  maxlength: 1000,
},

    rejectionReason: {
      type: String,
      trim: true,
      maxlength: 1000,
    },

    reviewedBy: {
      type: Schema.Types.ObjectId,
      ref: "User",
    },

    reviewedAt: {
      type: Date,
    },

    // Vendor suspension records.
suspensionReason: {
  type: String,
  trim: true,
  minlength: 10,
  maxlength: 1000,
},

suspendedBy: {
  type: Schema.Types.ObjectId,
  ref: "User",
},

suspendedAt: {
  type: Date,
},

// Vendor reactivation records.
reactivationReason: {
  type: String,
  trim: true,
  minlength: 10,
  maxlength: 1000,
},

reactivatedBy: {
  type: Schema.Types.ObjectId,
  ref: "User",
},

reactivatedAt: {
  type: Date,
},

    invitationTokenHash: {
      type: String,
      select: false,
    },

    invitationExpiresAt: {
      type: Date,
    },

    invitationAcceptedAt: {
      type: Date,
    },
  },
  { timestamps: true }
);

vendorSchema.index({ status: 1 });
vendorSchema.index({ businessName: 1 });

const Vendor =
  mongoose.models.Vendor ||
  mongoose.model<IVendor>("Vendor", vendorSchema);

export default Vendor;