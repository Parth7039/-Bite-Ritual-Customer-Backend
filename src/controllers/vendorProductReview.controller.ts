import { Response } from "express";

import type { QueryFilter } from "mongoose";

import Product from "../models/Product";

import type { IProduct } from "../models/Product";

import type {
  VendorRequest,
} from "../middleware/vendor.middleware";

import {
  submitVendorProductSchema,
} from "../validators/vendorProduct.validator";

import {
  evaluateProductReadiness,
} from "../utils/productReadiness";

const objectIdPattern = /^[a-fA-F0-9]{24}$/;

const productFields =
  "_id ownershipType vendor name slug sku " +
  "description category images imageAssets " +
  "price compareAtPrice stock approvalStatus " +
  "submittedAt reviewedAt rejectionReason " +
  "isActive isFeatured publishedAt " +
  "isAdminRestricted restrictionReason restrictedAt " +
  "isArchived archivedAt createdAt updatedAt __v";

// POST /api/vendor/products/:productId/submit
// Submit an owned product for administrative review.
export const submitVendorProduct = async (
  req: VendorRequest,
  res: Response
) => {
  try {
    // Verify authentication.
    if (!req.userId) {
      return res.status(401).json({
        success: false,
        code: "AUTHENTICATION_REQUIRED",
        message: "Authentication required.",
      });
    }

    if (req.role !== "vendor") {
      return res.status(403).json({
        success: false,
        code: "VENDOR_ACCESS_REQUIRED",
        message: "Vendor access required.",
      });
    }

    const context = req.vendorContext;

    if (!context) {
      return res.status(500).json({
        success: false,
        code: "VENDOR_CONTEXT_MISSING",
        message: "Unable to verify vendor ownership.",
      });
    }

    // Verify selling eligibility.
    if (!context.eligibility.canSell) {
      return res.status(403).json({
        success: false,
        code: "VENDOR_SELLING_RESTRICTED",
        message:
          "Your business is not currently eligible to submit products.",
      });
    }

    const vendorId = context.vendorId;

    const productId = req.params.productId;

    // Validate product identifier.
    if (
      typeof productId !== "string" ||
      !objectIdPattern.test(productId)
    ) {
      return res.status(400).json({
        success: false,
        code: "INVALID_PRODUCT_ID",
        message: "Invalid product identifier.",
      });
    }

    // Validate request body.
    const validation =
      submitVendorProductSchema.safeParse(
        req.body
      );

    if (!validation.success) {
      return res.status(400).json({
        success: false,
        code: "INVALID_SUBMISSION_REQUEST",
        message: "Invalid product submission request.",

        errors:
          validation.error.flatten().fieldErrors,

        formErrors:
          validation.error.flatten().formErrors,
      });
    }

    const { version } = validation.data;

    // Retrieve product owned by this vendor.
    const product = await Product.findOne({
      _id: productId,
      ownershipType: "vendor",
      vendor: vendorId,
    }).lean();

    if (!product) {
      return res.status(404).json({
        success: false,
        code: "PRODUCT_NOT_FOUND",
        message: "Product not found.",
      });
    }

    // Archived products cannot be submitted.
    if (product.isArchived !== false) {
      return res.status(409).json({
        success: false,
        code: "PRODUCT_ARCHIVED",
        message:
          "Archived products cannot be submitted for review.",
      });
    }

    // Administratively restricted products
    // cannot bypass restrictions through submission.
    if (product.isAdminRestricted !== false) {
      return res.status(409).json({
        success: false,
        code: "PRODUCT_ADMIN_RESTRICTED",
        message:
          "This product is restricted by an administrator.",
      });
    }

    // Prevent duplicate submissions.
    if (product.approvalStatus === "pending_review") {
      return res.status(409).json({
        success: false,
        code: "PRODUCT_ALREADY_SUBMITTED",
        message:
          "This product is already awaiting administrative review.",
      });
    }

    // Approved products must return to draft
    // before beginning another review cycle.
    if (
      product.approvalStatus !== "draft" &&
      product.approvalStatus !== "rejected"
    ) {
      return res.status(409).json({
        success: false,
        code: "INVALID_PRODUCT_STATE",
        message:
          "Only draft or rejected products can be submitted for review.",
      });
    }

    if (product.isActive !== false) {
      return res.status(409).json({
        success: false,
        code: "PRODUCT_ALREADY_PUBLISHED",
        message:
          "Published products cannot be submitted for review.",
      });
    }

    // Verify optimistic concurrency version.
    if (product.__v !== version) {
      return res.status(409).json({
        success: false,
        code: "PRODUCT_VERSION_CONFLICT",
        message:
          "This product has changed. Refresh and try again.",
      });
    }

    // Validate product content readiness.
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

      return res.status(400).json({
        success: false,
        code: "PRODUCT_NOT_READY",
        message:
          "Complete the product requirements before submitting for review.",

        errors,

        readiness,
      });
    }

    // Atomically verify product ownership,
    // lifecycle state and version.
    const filter: QueryFilter<IProduct> = {
      _id: productId,

      ownershipType: "vendor",

      vendor: vendorId,

      approvalStatus: {
        $in: ["draft", "rejected"],
      },

      isActive: false,

      isArchived: false,

      isAdminRestricted: false,

      __v: version,
    };

    const submittedProduct =
      await Product.findOneAndUpdate(
        filter,
        {
          $set: {
            approvalStatus: "pending_review",

            submittedAt: new Date(),

            isActive: false,

            isFeatured: false,
          },

          // Clear metadata from the previous
          // review cycle when resubmitting.
          $unset: {
            reviewedBy: 1,

            reviewedAt: 1,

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

    // Another request may have modified
    // the product after initial validation.
    if (!submittedProduct) {
      return res.status(409).json({
        success: false,
        code: "PRODUCT_VERSION_CONFLICT",
        message:
          "The product changed during submission. Refresh and try again.",
      });
    }

    return res.status(200).json({
      success: true,

      message:
        "Product submitted for administrative review successfully.",

      product: submittedProduct,
    });

  } catch (error) {
    console.error(
      "Submit vendor product error:",
      error
    );

    return res.status(500).json({
      success: false,
      code: "PRODUCT_SUBMISSION_FAILED",
      message:
        "Unable to submit the product for review.",
    });
  }
};