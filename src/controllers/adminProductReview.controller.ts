import { Response } from "express";

import type { QueryFilter } from "mongoose";

import Product from "../models/Product";
import Vendor from "../models/Vendor";
import User from "../models/User";

import type { IProduct } from "../models/Product";

import type {
  AuthRequest,
} from "../middleware/auth.middleware";

import {
  approveAdminProductSchema,
  rejectAdminProductSchema,
} from "../validators/adminProduct.validator";

import {
  evaluateProductReadiness,
} from "../utils/productReadiness";

import {
  evaluateVendorEligibility,
} from "../utils/vendorEligibility";

const objectIdPattern = /^[a-fA-F0-9]{24}$/;

// Product fields returned after a review decision.
const productFields =
  "_id ownershipType vendor name slug sku " +
  "description category images imageAssets " +
  "price compareAtPrice stock approvalStatus " +
  "submittedAt reviewedBy reviewedAt rejectionReason " +
  "isActive isFeatured publishedAt " +
  "isAdminRestricted restrictionReason restrictedBy " +
  "restrictedAt isArchived archivedAt " +
  "createdAt updatedAt __v";

// Structured administrative review errors.
class AdminProductReviewError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string
  ) {
    super(message);

    this.name = "AdminProductReviewError";
  }
}

// -----------------------------------------
// Verify administrator and product identifier.
// -----------------------------------------
const getReviewContext = (
  req: AuthRequest
) => {
  if (!req.userId) {
    throw new AdminProductReviewError(
      401,
      "AUTHENTICATION_REQUIRED",
      "Authentication required."
    );
  }

  if (req.role !== "admin") {
    throw new AdminProductReviewError(
      403,
      "ADMIN_ACCESS_REQUIRED",
      "Administrator access required."
    );
  }

  const productId = req.params.productId;

  if (
    typeof productId !== "string" ||
    !objectIdPattern.test(productId)
  ) {
    throw new AdminProductReviewError(
      400,
      "INVALID_PRODUCT_ID",
      "Invalid product identifier."
    );
  }

  return {
    adminId: req.userId,

    productId: productId.toLowerCase(),
  };
};

// -----------------------------------------
// Retrieve a product eligible for review.
// -----------------------------------------
const getReviewableProduct = async (
  productId: string,
  version: number
) => {
  const product = await Product.findById(
    productId
  ).lean();

  if (!product) {
    throw new AdminProductReviewError(
      404,
      "PRODUCT_NOT_FOUND",
      "Product not found."
    );
  }

  // Platform products are not reviewed
  // through the vendor approval workflow.
  if (product.ownershipType !== "vendor") {
    throw new AdminProductReviewError(
      409,
      "INVALID_PRODUCT_OWNERSHIP",
      "Only vendor-owned products can be reviewed."
    );
  }

  if (product.isArchived !== false) {
    throw new AdminProductReviewError(
      409,
      "PRODUCT_ARCHIVED",
      "Archived products cannot be reviewed."
    );
  }

  if (
    product.approvalStatus !== "pending_review"
  ) {
    throw new AdminProductReviewError(
      409,
      "PRODUCT_NOT_PENDING_REVIEW",
      "This product is not awaiting administrative review."
    );
  }

  if (product.isActive !== false) {
    throw new AdminProductReviewError(
      409,
      "PRODUCT_ALREADY_PUBLISHED",
      "Published products cannot undergo this review operation."
    );
  }

  // Ensure a valid submission exists.
  if (
    !product.submittedAt ||
    !Number.isFinite(
      new Date(product.submittedAt).getTime()
    )
  ) {
    throw new AdminProductReviewError(
      409,
      "INVALID_PRODUCT_SUBMISSION",
      "The product does not have a valid submission timestamp."
    );
  }

  // Verify optimistic concurrency version.
  if (product.__v !== version) {
    throw new AdminProductReviewError(
      409,
      "PRODUCT_VERSION_CONFLICT",
      "This product has changed. Refresh and review the latest information."
    );
  }

  return product;
};

// -----------------------------------------
// Build atomic review update filter.
// -----------------------------------------
const createReviewFilter = (
  productId: string,
  version: number,
  requireUnrestricted: boolean
): QueryFilter<IProduct> => {
  return {
    _id: productId,

    ownershipType: "vendor",

    approvalStatus: "pending_review",

    isActive: false,

    isArchived: false,

    __v: version,

    ...(requireUnrestricted
      ? {
          isAdminRestricted: false,
        }
      : {}),
  };
};

// -----------------------------------------
// Handle administrative review errors.
// -----------------------------------------
const sendReviewError = (
  res: Response,
  error: unknown
) => {
  if (error instanceof AdminProductReviewError) {
    return res.status(error.statusCode).json({
      success: false,

      code: error.code,

      message: error.message,
    });
  }

  console.error(
    "Admin product review error:",
    error
  );

  return res.status(500).json({
    success: false,

    code: "ADMIN_PRODUCT_REVIEW_FAILED",

    message:
      "Unable to complete the product review. Refresh the product before trying again.",
  });
};

// =========================================
// PATCH /api/admin/products/:productId/approve
// =========================================
export const approveAdminProduct = async (
  req: AuthRequest,
  res: Response
) => {
  try {
    const { adminId, productId } =
      getReviewContext(req);

    // Validate approval request.
    const validation =
      approveAdminProductSchema.safeParse(
        req.body
      );

    if (!validation.success) {
      return res.status(400).json({
        success: false,

        code: "INVALID_APPROVAL_REQUEST",

        message:
          "Invalid product approval request.",

        errors:
          validation.error.flatten().fieldErrors,

        formErrors:
          validation.error.flatten().formErrors,
      });
    }

    const { version } = validation.data;

    // Retrieve the current product state.
    const product = await getReviewableProduct(
      productId,
      version
    );

    // Restricted products cannot be approved.
    if (product.isAdminRestricted !== false) {
      throw new AdminProductReviewError(
        409,
        "PRODUCT_ADMIN_RESTRICTED",
        "Remove the administrative restriction before approving this product."
      );
    }

    // Verify vendor ownership reference.
    if (!product.vendor) {
      throw new AdminProductReviewError(
        409,
        "VENDOR_PROFILE_NOT_FOUND",
        "The product does not have an associated vendor."
      );
    }

    // Retrieve vendor business information.
    const vendor = await Vendor.findById(
      product.vendor
    )
      .select(
        "_id user businessName contactName " +
        "contactEmail contactPhone businessAddress " +
        "status commissionRate invitationAcceptedAt"
      )
      .lean();

    if (!vendor) {
      throw new AdminProductReviewError(
        409,
        "VENDOR_PROFILE_NOT_FOUND",
        "The associated vendor profile is unavailable."
      );
    }

    // Retrieve the associated vendor account.
    const vendorAccount = vendor.user
      ? await User.findById(vendor.user)
          .select("_id role isActive")
          .lean()
      : null;

    // Revalidate current vendor eligibility.
    const vendorEligibility =
      evaluateVendorEligibility(
        vendor,
        vendorAccount
      );

    if (!vendorEligibility.canSell) {
      return res.status(409).json({
        success: false,

        code: "VENDOR_NOT_ELIGIBLE",

        message:
          "The vendor does not currently satisfy selling eligibility requirements.",

        restrictions:
          vendorEligibility.restrictions,
      });
    }

    // Revalidate product content readiness.
    const readiness =
      evaluateProductReadiness(product);

    if (!readiness.isReady) {
      const errors: Record<string, string[]> = {};

      for (const issue of readiness.issues) {
        if (!errors[issue.field]) {
          errors[issue.field] = [];
        }

        errors[issue.field].push(issue.message);
      }

      return res.status(409).json({
        success: false,

        code: "PRODUCT_NOT_READY",

        message:
          "The product does not satisfy all approval requirements.",

        errors,

        readiness,
      });
    }

    // Atomically approve the product.
    const approvedProduct =
      await Product.findOneAndUpdate(
        {
          ...createReviewFilter(
            productId,
            version,
            true
          ),

          vendor: product.vendor,

          submittedAt: product.submittedAt,
        },
        {
          $set: {
            approvalStatus: "approved",

            reviewedBy: adminId,

            reviewedAt: new Date(),

            // Approval does not publish products.
            isActive: false,

            isFeatured: false,
          },

          $unset: {
            rejectionReason: 1,

            publishedAt: 1,
          },

          $inc: {
            __v: 1,
          },
        },
        {
          new: true,

          runValidators: true,
        }
      )
        .select(productFields)
        .lean();

    // Detect concurrent product changes.
    if (!approvedProduct) {
      throw new AdminProductReviewError(
        409,
        "PRODUCT_VERSION_CONFLICT",
        "The product changed during approval. Refresh and try again."
      );
    }

    return res.status(200).json({
      success: true,

      message:
        "Product approved successfully. The vendor can publish it once publication functionality is available.",

      product: approvedProduct,
    });

  } catch (error) {
    return sendReviewError(res, error);
  }
};

// =========================================
// PATCH /api/admin/products/:productId/reject
// =========================================
export const rejectAdminProduct = async (
  req: AuthRequest,
  res: Response
) => {
  try {
    const { adminId, productId } =
      getReviewContext(req);

    // Validate rejection request.
    const validation =
      rejectAdminProductSchema.safeParse(
        req.body
      );

    if (!validation.success) {
      return res.status(400).json({
        success: false,

        code: "INVALID_REJECTION_REQUEST",

        message:
          "Provide a valid product rejection reason.",

        errors:
          validation.error.flatten().fieldErrors,

        formErrors:
          validation.error.flatten().formErrors,
      });
    }

    const { version, reason } =
      validation.data;

    // Retrieve the current product state.
    const product = await getReviewableProduct(
      productId,
      version
    );

    // Rejection does not require current vendor
    // selling eligibility or product readiness.
    //
    // Restricted pending products may also
    // be rejected without removing restrictions.

    const rejectedProduct =
      await Product.findOneAndUpdate(
        {
          ...createReviewFilter(
            productId,
            version,
            false
          ),

          submittedAt: product.submittedAt,
        },
        {
          $set: {
            approvalStatus: "rejected",

            reviewedBy: adminId,

            reviewedAt: new Date(),

            rejectionReason: reason,

            isActive: false,

            isFeatured: false,
          },

          $unset: {
            publishedAt: 1,
          },

          $inc: {
            __v: 1,
          },
        },
        {
          new: true,

          runValidators: true,
        }
      )
        .select(productFields)
        .lean();

    if (!rejectedProduct) {
      throw new AdminProductReviewError(
        409,
        "PRODUCT_VERSION_CONFLICT",
        "The product changed during rejection. Refresh and try again."
      );
    }

    return res.status(200).json({
      success: true,

      message:
        "Product rejected successfully. The rejection reason is available to the vendor.",

      product: rejectedProduct,
    });

  } catch (error) {
    return sendReviewError(res, error);
  }
};