import mongoose, {
  Document,
  Schema,
  Types,
  Model,
} from "mongoose";

// Supported product categories.
export type ProductCategory =
  | "toothpaste"
  | "toothbrush"
  | "tongue-care"
  | "bundles";

// Product ownership.
export type ProductOwnershipType =
  | "platform"
  | "vendor";

// Administrative product approval status.
export type ProductApprovalStatus =
  | "draft"
  | "pending_review"
  | "approved"
  | "rejected";

export interface IProductImageAsset {
  assetId: string;

  publicId: string;

  secureUrl: string;

  width: number;

  height: number;

  format: string;

  bytes: number;

  uploadedAt: Date;
}

// Product document interface.
export interface IProduct extends Document {
  // Product ownership.
  ownershipType: ProductOwnershipType;
  vendor: Types.ObjectId | null;

  // Basic product information.
  name: string;
  slug: string;
  sku?: string;
  description: string;
  category: ProductCategory;

  // Product images.
  // Customer-facing product image URLs.
  images: string[];

  // Cloudinary asset management information.
  imageAssets: IProductImageAsset[];

  // Pricing and inventory.
  price: number;
  compareAtPrice?: number;
  stock: number;

  // Administrative approval.
  approvalStatus: ProductApprovalStatus;
  submittedAt?: Date;
  reviewedBy?: Types.ObjectId;
  reviewedAt?: Date;
  rejectionReason?: string;

  // Product publication.
  isActive: boolean;
  isFeatured: boolean;
  publishedAt?: Date;

  // Administrative moderation.
  isAdminRestricted: boolean;
  restrictionReason?: string;
  restrictedBy?: Types.ObjectId;
  restrictedAt?: Date;

  // Soft deletion.
  isArchived: boolean;
  archivedAt?: Date;

  // Timestamps.
  createdAt: Date;
  updatedAt: Date;
}

// Validate monetary values.
const isValidPrice = (value: number): boolean => {
  if (!Number.isFinite(value) || value < 0) {
    return false;
  }

  const scaled = value * 100;

  return (
    Number.isSafeInteger(Math.round(scaled)) &&
    Math.abs(scaled - Math.round(scaled)) < 1e-8
  );
};

// Cloudinary product image metadata.
const productImageAssetSchema =
  new Schema<IProductImageAsset>(
    {
      assetId: {
        type: String,
        required: true,
        trim: true,
      },

      publicId: {
        type: String,
        required: true,
        trim: true,
      },

      secureUrl: {
        type: String,
        required: true,
        trim: true,

        validate: {
          validator: (value: string) => {
            try {
              const url = new URL(value);

              return (
                url.protocol === "https:" &&
                url.hostname === "res.cloudinary.com"
              );
            } catch {
              return false;
            }
          },

          message:
            "Invalid Cloudinary image URL",
        },
      },

      width: {
        type: Number,
        required: true,
        min: 1,

        validate: Number.isSafeInteger,
      },

      height: {
        type: Number,
        required: true,
        min: 1,

        validate: Number.isSafeInteger,
      },

      format: {
        type: String,
        required: true,

        enum: [
          "jpg",
          "jpeg",
          "png",
          "webp",
        ],
      },

      bytes: {
        type: Number,
        required: true,
        min: 1,

        validate: Number.isSafeInteger,
      },

      uploadedAt: {
        type: Date,
        required: true,
        default: Date.now,
      },
    },
    {
      _id: false,
    }
  );

const productSchema = new Schema<IProduct>(
  {
    // -----------------------------------------
    // Product ownership.
    // -----------------------------------------
    ownershipType: {
      type: String,
      enum: ["platform", "vendor"],
      required: true,
      default: "vendor",
    },

    vendor: {
      type: Schema.Types.ObjectId,
      ref: "Vendor",
      default: null,

      required: function (this: IProduct) {
        return this.ownershipType === "vendor";
      },
    },

    // -----------------------------------------
    // Basic product information.
    // -----------------------------------------
    name: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 200,
    },

    slug: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      maxlength: 250,

      match: [
        /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
        "Invalid product slug",
      ],
    },

    sku: {
      type: String,
      trim: true,
      uppercase: true,
      minlength: 2,
      maxlength: 80,

      match: [
        /^[A-Z0-9_-]+$/,
        "SKU contains invalid characters",
      ],

      required: function (this: IProduct) {
        return this.ownershipType === "vendor";
      },
    },

    description: {
      type: String,
      required: true,
      trim: true,
      maxlength: 10000,
    },

    category: {
      type: String,
      enum: [
        "toothpaste",
        "toothbrush",
        "tongue-care",
        "bundles",
      ],
      required: true,
    },

    // -----------------------------------------
    // Product images.
    // -----------------------------------------
    // Customer-facing image URLs.
images: {
  type: [String],

  default: [],

  validate: {
    validator: (images: string[]) => {
      return (
        Array.isArray(images) &&
        images.length <= 5 &&
        new Set(images).size === images.length
      );
    },

    message:
      "A product can contain up to five unique images",
  },
},

// Cloudinary asset information.
imageAssets: {
  type: [productImageAssetSchema],

  default: [],

  validate: {
    validator: (
      assets: IProductImageAsset[]
    ) => {
      if (
        !Array.isArray(assets) ||
        assets.length > 5
      ) {
        return false;
      }

      const publicIds = assets.map(
        (asset) => asset.publicId
      );

      const assetIds = assets.map(
        (asset) => asset.assetId
      );

      return (
        new Set(publicIds).size === assets.length &&
        new Set(assetIds).size === assets.length
      );
    },

    message:
      "A product can contain up to five unique Cloudinary assets",
  },
},

    // -----------------------------------------
    // Product pricing.
    // -----------------------------------------
    price: {
      type: Number,
      required: true,
      min: 0,

      validate: {
        validator: isValidPrice,
        message: "Invalid product price",
      },
    },

    compareAtPrice: {
      type: Number,
      min: 0,

      validate: {
        validator: isValidPrice,
        message: "Invalid comparison price",
      },
    },

    // -----------------------------------------
    // Product inventory.
    // -----------------------------------------
    stock: {
      type: Number,
      required: true,
      default: 0,
      min: 0,

      validate: {
        validator: (value: number) => {
          return Number.isSafeInteger(value);
        },

        message:
          "Stock must be a non-negative whole number",
      },
    },

    // -----------------------------------------
    // Administrative approval.
    // -----------------------------------------
    approvalStatus: {
      type: String,

      enum: [
        "draft",
        "pending_review",
        "approved",
        "rejected",
      ],

      required: true,
      default: "draft",
    },

    submittedAt: {
      type: Date,
    },

    reviewedBy: {
      type: Schema.Types.ObjectId,
      ref: "User",
    },

    reviewedAt: {
      type: Date,
    },

    rejectionReason: {
      type: String,
      trim: true,
      minlength: 10,
      maxlength: 1000,
    },

    // -----------------------------------------
    // Product publication.
    // -----------------------------------------
    isActive: {
      type: Boolean,
      default: false,
    },

    isFeatured: {
      type: Boolean,
      default: false,
    },

    publishedAt: {
      type: Date,
    },

    // -----------------------------------------
    // Administrative moderation.
    // -----------------------------------------
    isAdminRestricted: {
      type: Boolean,
      default: false,
    },

    restrictionReason: {
      type: String,
      trim: true,
      minlength: 10,
      maxlength: 1000,
    },

    restrictedBy: {
      type: Schema.Types.ObjectId,
      ref: "User",
    },

    restrictedAt: {
      type: Date,
    },

    // -----------------------------------------
    // Product archiving.
    // -----------------------------------------
    isArchived: {
      type: Boolean,
      default: false,
    },

    archivedAt: {
      type: Date,
    },
  },

  {
    timestamps: true,
    optimisticConcurrency: true,
  }
);

// -----------------------------------------
// Cross-field document validation.
// -----------------------------------------
productSchema.pre("validate", function () {
  // Platform products must not belong to a vendor.
  if (
    this.ownershipType === "platform" &&
    this.vendor != null
  ) {
    this.invalidate(
      "vendor",
      "Platform products cannot belong to a vendor"
    );
  }

  // Vendor products must have an owner.
  if (
    this.ownershipType === "vendor" &&
    this.vendor == null
  ) {
    this.invalidate(
      "vendor",
      "Vendor ownership is required"
    );
  }

  // Original price must be greater than
  // the current selling price.
  if (
    this.compareAtPrice != null &&
    this.compareAtPrice <= this.price
  ) {
    this.invalidate(
      "compareAtPrice",
      "Comparison price must be greater than the selling price"
    );
  }

  // Only approved products can be published.
  if (
    this.isActive &&
    this.approvalStatus !== "approved"
  ) {
    this.invalidate(
      "isActive",
      "Only approved products can be published"
    );
  }

  // Archived products cannot be published.
  if (this.isArchived && this.isActive) {
    this.invalidate(
      "isActive",
      "Archived products cannot be published"
    );
  }

  // Administratively restricted products
  // cannot be published.
  if (this.isAdminRestricted && this.isActive) {
    this.invalidate(
      "isActive",
      "Administratively restricted products cannot be published"
    );
  }

  // Vendor product URLs must correspond to
// backend-managed Cloudinary image assets.
if (this.ownershipType === "vendor") {
  const images = this.images ?? [];

  const assets = this.imageAssets ?? [];

  const assetUrls = assets.map(
    (asset) => asset.secureUrl
  );

  const imagesAreSynchronized =
    images.length === assetUrls.length &&
    images.every(
      (url, index) => url === assetUrls[index]
    );

  if (!imagesAreSynchronized) {
    this.invalidate(
      "images",
      "Product images must match their Cloudinary assets"
    );
  }
}
});

// -----------------------------------------
// Database indexes.
// -----------------------------------------

// Preserve existing customer catalogue index.
productSchema.index({
  category: 1,
  isActive: 1,
});

// Vendor product management.
productSchema.index({
  vendor: 1,
  isArchived: 1,
  createdAt: -1,
});

// Vendor product status filtering.
productSchema.index({
  vendor: 1,
  approvalStatus: 1,
  isArchived: 1,
});

// Admin product review queue.
productSchema.index({
  approvalStatus: 1,
  isArchived: 1,
  submittedAt: 1,
});

// Public product catalogue.
productSchema.index({
  isActive: 1,
  approvalStatus: 1,
  isArchived: 1,
  isAdminRestricted: 1,
  createdAt: -1,
});

// SKU must be unique within a vendor's catalogue.
productSchema.index(
  {
    vendor: 1,
    sku: 1,
  },
  {
    unique: true,

    partialFilterExpression: {
      ownershipType: "vendor",
      sku: { $type: "string" },
    },
  }
);

const Product =
  (mongoose.models.Product as
    | Model<IProduct>
    | undefined) ||
  mongoose.model<IProduct>(
    "Product",
    productSchema
  );

export default Product;