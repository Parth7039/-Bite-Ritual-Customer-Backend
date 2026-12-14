import type { IProduct } from "../models/Product";

import {
  createVendorProductSchema,
} from "../validators/vendorProduct.validator";

export type ProductReadinessCode =
  | "INVALID_PRODUCT_INFORMATION"
  | "INVALID_SELLING_PRICE"
  | "PRODUCT_IMAGE_REQUIRED"
  | "PRODUCT_IMAGE_LIMIT_EXCEEDED"
  | "INVALID_PRODUCT_IMAGES";

export interface ProductReadinessIssue {
  code: ProductReadinessCode;
  field: string;
  message: string;
}

export interface ProductReadinessResult {
  isReady: boolean;
  issues: ProductReadinessIssue[];
  checks: {
    hasValidInformation: boolean;
    hasValidPricing: boolean;
    hasRequiredImages: boolean;
    hasValidImages: boolean;
  };
}

type ProductReadinessInput = Pick<
  IProduct,
  | "name"
  | "sku"
  | "description"
  | "category"
  | "price"
  | "compareAtPrice"
  | "stock"
  | "images"
  | "imageAssets"
>;

const MAX_IMAGES = 5;

// Validate managed Cloudinary URLs.
const isValidCloudinaryUrl = (
  value: string
): boolean => {
  try {
    const url = new URL(value);

    return (
      url.protocol === "https:" &&
      url.hostname === "res.cloudinary.com" &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
};

// Evaluate whether product content is ready
// for administrative review.
export const evaluateProductReadiness = (
  product: ProductReadinessInput
): ProductReadinessResult => {
  const issues: ProductReadinessIssue[] = [];

  // Reuse existing product validation.
  const validation =
    createVendorProductSchema.safeParse({
      name: product.name,
      sku: product.sku,
      description: product.description,
      category: product.category,
      price: product.price,
      compareAtPrice: product.compareAtPrice,
      stock: product.stock,
    });

  if (!validation.success) {
    for (const issue of validation.error.issues) {
      issues.push({
        code: "INVALID_PRODUCT_INFORMATION",
        field: issue.path.join(".") || "product",
        message: issue.message,
      });
    }
  }

  // Draft products can have zero pricing,
  // but submitted products must have a valid
  // positive selling price.
  const hasValidPricing =
    Number.isFinite(product.price) &&
    product.price > 0 &&
    (
      product.compareAtPrice === undefined ||
      (
        Number.isFinite(product.compareAtPrice) &&
        product.compareAtPrice > product.price
      )
    );

  if (!hasValidPricing) {
    issues.push({
      code: "INVALID_SELLING_PRICE",
      field: "price",
      message:
        "A product must have a selling price greater than zero and valid comparison pricing.",
    });
  }

  const images = product.images ?? [];

  const imageAssets = product.imageAssets ?? [];

  const hasRequiredImages = images.length > 0;

  if (!hasRequiredImages) {
    issues.push({
      code: "PRODUCT_IMAGE_REQUIRED",
      field: "images",
      message:
        "Upload at least one product image before submitting for review.",
    });
  }

  const hasValidImageCount =
    images.length <= MAX_IMAGES &&
    imageAssets.length <= MAX_IMAGES;

  if (!hasValidImageCount) {
    issues.push({
      code: "PRODUCT_IMAGE_LIMIT_EXCEEDED",
      field: "images",
      message:
        "A product cannot contain more than five images.",
    });
  }

  // Verify that the URL array and Cloudinary
  // metadata array are synchronized.
  const hasValidImages =
    Array.isArray(images) &&
    Array.isArray(imageAssets) &&
    hasValidImageCount &&
    images.length === imageAssets.length &&
    new Set(images).size === images.length &&
    new Set(
      imageAssets.map((asset) => asset.assetId)
    ).size === imageAssets.length &&
    new Set(
      imageAssets.map((asset) => asset.publicId)
    ).size === imageAssets.length &&
    images.every((url, index) => {
      const asset = imageAssets[index];

      return (
        typeof url === "string" &&
        isValidCloudinaryUrl(url) &&
        Boolean(asset) &&
        asset.secureUrl === url &&
        Boolean(asset.assetId) &&
        Boolean(asset.publicId) &&
        Number.isSafeInteger(asset.width) &&
        asset.width > 0 &&
        Number.isSafeInteger(asset.height) &&
        asset.height > 0 &&
        Number.isSafeInteger(asset.bytes) &&
        asset.bytes > 0 &&
        ["jpg", "jpeg", "png", "webp"].includes(
          asset.format
        )
      );
    });

  if (!hasValidImages) {
    issues.push({
      code: "INVALID_PRODUCT_IMAGES",
      field: "images",
      message:
        "Product image records are invalid or inconsistent.",
    });
  }

  return {
    isReady: issues.length === 0,

    issues,

    checks: {
      hasValidInformation: validation.success,
      hasValidPricing,
      hasRequiredImages,
      hasValidImages,
    },
  };
};