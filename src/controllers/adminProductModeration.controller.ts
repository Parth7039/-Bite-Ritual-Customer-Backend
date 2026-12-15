import { Response } from "express";

import type { QueryFilter } from "mongoose";

import Product from "../models/Product";

import type { IProduct } from "../models/Product";

import type {
  AuthRequest,
} from "../middleware/auth.middleware";

import {
  restrictAdminProductSchema,
  unrestrictAdminProductSchema,
} from "../validators/adminProduct.validator";

const objectIdPattern = /^[a-fA-F0-9]{24}$/;

// Fields returned after moderation operations.
const productFields =
  "_id ownershipType vendor name slug sku " +
  "description category images imageAssets " +
  "price compareAtPrice stock approvalStatus " +
  "submittedAt reviewedBy reviewedAt rejectionReason " +
  "isActive isFeatured publishedAt " +
  "isAdminRestricted restrictionReason restrictedBy " +
  "restrictedAt isArchived archivedAt " +
  "createdAt updatedAt __v";

// Structured moderation errors.
class AdminProductModerationError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string
  ) {
    super(message);

    this.name = "AdminProductModerationError";
  }
}

// -----------------------------------------
// Verify administrator context.
// -----------------------------------------
const getModerationContext = (
  req: AuthRequest
) => {
  if (!req.userId) {
    throw new AdminProductModerationError(
      401,
      "AUTHENTICATION_REQUIRED",
      "Authentication required."
    );
  }

  if (req.role !== "admin") {
    throw new AdminProductModerationError(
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
    throw new AdminProductModerationError(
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
// Retrieve a product eligible for moderation.
// -----------------------------------------
const getModeratableProduct = async (
  productId: string,
  version: number
) => {
  const product = await Product.findById(
    productId
  ).lean();

  if (!product) {
    throw new AdminProductModerationError(
      404,
      "PRODUCT_NOT_FOUND",
      "Product not found."
    );
  }

  // Platform products have a separate
  // administrative workflow.
  if (product.ownershipType !== "vendor") {
    throw new AdminProductModerationError(
      409,
      "INVALID_PRODUCT_OWNERSHIP",
      "Only vendor-owned products can be moderated through this endpoint."
    );
  }

  if (product.isArchived !== false) {
    throw new AdminProductModerationError(
      409,
      "PRODUCT_ARCHIVED",
      "Archived products cannot be moderated."
    );
  }

  // Reject inconsistent legacy records.
  if (
    typeof product.isAdminRestricted !== "boolean"
  ) {
    throw new AdminProductModerationError(
      409,
      "INVALID_RESTRICTION_STATE",
      "The product has an invalid administrative restriction state."
    );
  }

  // Verify the current product version.
  if (product.__v !== version) {
    throw new AdminProductModerationError(
      409,
      "PRODUCT_VERSION_CONFLICT",
      "This product has changed. Refresh and try again."
    );
  }

  return product;
};

// -----------------------------------------
// Build atomic moderation filter.
// -----------------------------------------
const createModerationFilter = (
  productId: string,
  version: number,
  currentlyRestricted: boolean
): QueryFilter<IProduct> => {
  return {
    _id: productId,

    ownershipType: "vendor",

    isArchived: false,

    isAdminRestricted: currentlyRestricted,

    __v: version,
  };
};

// -----------------------------------------
// Handle administrative moderation errors.
// -----------------------------------------
const sendModerationError = (
  res: Response,
  error: unknown
) => {
  if (
    error instanceof AdminProductModerationError
  ) {
    return res.status(error.statusCode).json({
      success: false,

      code: error.code,

      message: error.message,
    });
  }

  console.error(
    "Admin product moderation error:",
    error
  );

  return res.status(500).json({
    success: false,

    code: "ADMIN_PRODUCT_MODERATION_FAILED",

    message:
      "Unable to complete product moderation. Refresh the product before trying again.",
  });
};

// =========================================
// PATCH /api/admin/products/:productId/restrict
// =========================================
export const restrictAdminProduct = async (
  req: AuthRequest,
  res: Response
) => {
  try {
    const { adminId, productId } =
      getModerationContext(req);

    // Validate restriction request.
    const validation =
      restrictAdminProductSchema.safeParse(
        req.body
      );

    if (!validation.success) {
      return res.status(400).json({
        success: false,

        code: "INVALID_RESTRICTION_REQUEST",

        message:
          "Provide a valid product restriction reason.",

        errors:
          validation.error.flatten().fieldErrors,

        formErrors:
          validation.error.flatten().formErrors,
      });
    }

    const { version, reason } =
      validation.data;

    // Retrieve and verify product state.
    const product =
      await getModeratableProduct(
        productId,
        version
      );

    // Prevent duplicate restrictions.
    if (product.isAdminRestricted === true) {
      throw new AdminProductModerationError(
        409,
        "PRODUCT_ALREADY_RESTRICTED",
        "This product is already restricted."
      );
    }

    const wasPublished =
      product.isActive === true;

    // Atomically restrict and unpublish product.
    const restrictedProduct =
      await Product.findOneAndUpdate(
        createModerationFilter(
          productId,
          version,
          false
        ),
        {
          $set: {
            isAdminRestricted: true,

            restrictionReason: reason,

            restrictedBy: adminId,

            restrictedAt: new Date(),

            // Restricted products must not
            // remain available for publication.
            isActive: false,

            isFeatured: false,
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
    if (!restrictedProduct) {
      throw new AdminProductModerationError(
        409,
        "PRODUCT_VERSION_CONFLICT",
        "The product changed during restriction. Refresh and try again."
      );
    }

    return res.status(200).json({
      success: true,

      message: wasPublished
        ? "Product restricted and unpublished successfully."
        : "Product restricted successfully.",

      wasPublished,

      product: restrictedProduct,
    });

  } catch (error) {
    return sendModerationError(res, error);
  }
};

// =========================================
// PATCH /api/admin/products/:productId/unrestrict
// =========================================
export const unrestrictAdminProduct = async (
  req: AuthRequest,
  res: Response
) => {
  try {
    const { productId } =
      getModerationContext(req);

    // Validate restriction removal request.
    const validation =
      unrestrictAdminProductSchema.safeParse(
        req.body
      );

    if (!validation.success) {
      return res.status(400).json({
        success: false,

        code: "INVALID_UNRESTRICT_REQUEST",

        message:
          "Invalid restriction removal request.",

        errors:
          validation.error.flatten().fieldErrors,

        formErrors:
          validation.error.flatten().formErrors,
      });
    }

    const { version } = validation.data;

    // Retrieve and verify product state.
    const product =
      await getModeratableProduct(
        productId,
        version
      );

    // Product must currently be restricted.
    if (product.isAdminRestricted !== true) {
      throw new AdminProductModerationError(
        409,
        "PRODUCT_NOT_RESTRICTED",
        "This product does not have an active administrative restriction."
      );
    }

    // Atomically remove the restriction.
    const unrestrictedProduct =
      await Product.findOneAndUpdate(
        createModerationFilter(
          productId,
          version,
          true
        ),
        {
          $set: {
            isAdminRestricted: false,

            // Removing a restriction must
            // never automatically publish.
            isActive: false,

            isFeatured: false,
          },

          // Remove active restriction metadata.
          $unset: {
            restrictionReason: 1,

            restrictedBy: 1,

            restrictedAt: 1,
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

    if (!unrestrictedProduct) {
      throw new AdminProductModerationError(
        409,
        "PRODUCT_VERSION_CONFLICT",
        "The product changed during restriction removal. Refresh and try again."
      );
    }

    return res.status(200).json({
      success: true,

      message:
        "Product restriction removed successfully. The product remains unpublished.",

      product: unrestrictedProduct,
    });

  } catch (error) {
    return sendModerationError(res, error);
  }
};