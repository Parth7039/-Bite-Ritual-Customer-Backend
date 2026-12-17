import type { IProduct } from "../models/Product";

import {
  evaluateProductReadiness,
} from "./productReadiness";

// =========================================
// Product publication restriction codes
// =========================================

export type ProductPublicationRestrictionCode =
  | "INVALID_PRODUCT_OWNERSHIP"
  | "PRODUCT_NOT_APPROVED"
  | "PRODUCT_ARCHIVED"
  | "PRODUCT_ADMIN_RESTRICTED"
  | "PRODUCT_ALREADY_PUBLISHED"
  | "INVALID_PUBLICATION_STATE"
  | "VENDOR_NOT_ELIGIBLE"
  | "PRODUCT_NOT_READY";

// =========================================
// Publication restriction
// =========================================

export interface ProductPublicationRestriction {
  code: ProductPublicationRestrictionCode;

  message: string;
}

// =========================================
// Required product information
// =========================================

type PublicationProduct = Pick<
  IProduct,
  | "ownershipType"
  | "vendor"
  | "name"
  | "sku"
  | "description"
  | "category"
  | "price"
  | "compareAtPrice"
  | "stock"
  | "images"
  | "imageAssets"
  | "approvalStatus"
  | "isActive"
  | "isArchived"
  | "isAdminRestricted"
>;

// =========================================
// Publication checks
// =========================================

export interface ProductPublicationChecks {
  hasValidOwnership: boolean;

  isVendorEligible: boolean;

  isApproved: boolean;

  isNotArchived: boolean;

  isNotRestricted: boolean;

  isUnpublished: boolean;

  isContentReady: boolean;
}

// =========================================
// Publication evaluation result
// =========================================

export interface ProductPublicationEligibility {
  canPublish: boolean;

  canUnpublish: boolean;

  isPublished: boolean;

  checks: ProductPublicationChecks;

  restrictions: ProductPublicationRestriction[];
}

// =========================================
// Evaluate product publication eligibility
// =========================================

export const evaluateProductPublication = (
  product: PublicationProduct,

  vendorCanSell: boolean
): ProductPublicationEligibility => {
  const restrictions:
    ProductPublicationRestriction[] = [];

  const hasValidOwnership =
    product.ownershipType === "vendor" &&
    product.vendor !== null &&
    product.vendor !== undefined;

  const isVendorEligible =
    vendorCanSell === true;

  const isApproved =
    product.approvalStatus === "approved";

  // Fail closed when lifecycle fields
  // are missing or contain invalid values.
  const isNotArchived =
    product.isArchived === false;

  const isNotRestricted =
    product.isAdminRestricted === false;

  const isUnpublished =
    product.isActive === false;

  const hasValidPublicationState =
    typeof product.isActive === "boolean";

  const isPublished =
    product.isActive === true;

  // Reuse existing content validation.
  const readiness =
    evaluateProductReadiness(product);

  const isContentReady =
    readiness.isReady === true;

  // =========================================
  // Ownership validation
  // =========================================

  if (!hasValidOwnership) {
    restrictions.push({
      code: "INVALID_PRODUCT_OWNERSHIP",

      message:
        "Only vendor-owned products can be published through the vendor portal.",
    });
  }

  // =========================================
  // Vendor eligibility validation
  // =========================================

  if (!isVendorEligible) {
    restrictions.push({
      code: "VENDOR_NOT_ELIGIBLE",

      message:
        "The vendor does not currently satisfy all marketplace selling requirements.",
    });
  }

  // =========================================
  // Administrative approval validation
  // =========================================

  if (!isApproved) {
    restrictions.push({
      code: "PRODUCT_NOT_APPROVED",

      message:
        "The product must receive administrative approval before publication.",
    });
  }

  // =========================================
  // Archive validation
  // =========================================

  if (!isNotArchived) {
    restrictions.push({
      code: "PRODUCT_ARCHIVED",

      message:
        "Archived products cannot be published.",
    });
  }

  // =========================================
  // Administrative restriction validation
  // =========================================

  if (!isNotRestricted) {
    restrictions.push({
      code: "PRODUCT_ADMIN_RESTRICTED",

      message:
        "The administrative restriction must be removed before publication.",
    });
  }

  // =========================================
  // Current publication state validation
  // =========================================

  if (!hasValidPublicationState) {
    restrictions.push({
      code: "INVALID_PUBLICATION_STATE",

      message:
        "The product has an invalid publication state.",
    });
  } else if (isPublished) {
    restrictions.push({
      code: "PRODUCT_ALREADY_PUBLISHED",

      message:
        "The product is already published.",
    });
  }

  // =========================================
  // Content readiness validation
  // =========================================

  if (!isContentReady) {
    restrictions.push({
      code: "PRODUCT_NOT_READY",

      message:
        "The product does not satisfy all publication readiness requirements.",
    });
  }

  // =========================================
  // Final permissions
  // =========================================

  const canPublish =
    restrictions.length === 0;

  // Unpublishing removes a listing from
  // its active state. Selling eligibility,
  // approval and content readiness are
  // intentionally not required.
  const canUnpublish =
    hasValidOwnership &&
    isPublished;

  return {
    canPublish,

    canUnpublish,

    isPublished,

    checks: {
      hasValidOwnership,

      isVendorEligible,

      isApproved,

      isNotArchived,

      isNotRestricted,

      isUnpublished,

      isContentReady,
    },

    restrictions,
  };
};