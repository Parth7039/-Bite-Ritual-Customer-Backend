import { Response } from "express";
import mongoose, { type QueryFilter } from "mongoose";

import Product, { type IProduct } from "../models/Product";

import { type VendorRequest } from "../middleware/vendor.middleware";

import { evaluateProductPublication } from "../utils/productPublication";

import {
  publishVendorProductSchema,
  unpublishVendorProductSchema,
} from "../validators/vendorProduct.validator";


// PATCH /api/vendor/products/:productId/publish

export const publishVendorProduct = async (
  req: VendorRequest,
  res: Response
) => {
  try {
    const vendorContext = req.vendorContext;

    if (!vendorContext) {
      return res.status(403).json({
        success: false,
        message: "Vendor profile is required.",
      });
    }

    const vendorId = vendorContext.vendorId;
    const productId = req.params.productId;

    // Validate product ID.

    if (
      typeof productId !== "string" ||
      !mongoose.isObjectIdOrHexString(productId)
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid product ID.",
      });
    }

    // Validate request body.

    const parsed = publishVendorProductSchema.safeParse(
      req.body
    );

    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid publication details.",
        errors: parsed.error.flatten().fieldErrors,
      });
    }

    const { version } = parsed.data;

    // Find the product belonging to this vendor.

    const product = await Product.findOne({
      _id: productId,
      ownershipType: "vendor",
      vendor: vendorId,
    });

    if (!product) {
      return res.status(404).json({
        success: false,
        message: "Product not found.",
      });
    }

    // Prevent updates using an outdated product version.

    const currentVersion = product.__v ?? 0;

    if (currentVersion !== version) {
  return res.status(409).json({
    success: false,
    code: "PRODUCT_VERSION_CONFLICT",
    message:
      "This product has changed. Refresh the page and try again.",
  });
}

    // Evaluate publication eligibility.

    const publication = evaluateProductPublication(
      product,
      vendorContext.eligibility.canSell
    );

    if (!publication.canPublish) {
      return res.status(409).json({
        success: false,
        message:
          "This product is not eligible for publication.",

        restrictions: publication.restrictions,
        checks: publication.checks,
      });
    }

    // Atomic update filter.

    const filter: QueryFilter<IProduct> = {
      _id: productId,
      ownershipType: "vendor",
      vendor: vendorId,

      approvalStatus: "approved",

      isActive: false,
      isArchived: false,
      isAdminRestricted: false,

      __v: version,
    };

    // Publish the product.

    const updatedProduct = await Product.findOneAndUpdate(
      filter,
      {
        $set: {
          isActive: true,
          publishedAt: new Date(),
        },

        $inc: {
          __v: 1,
        },
      },
      {
        new: true,
        runValidators: true,
      }
    );

    // Handle concurrent modifications.

    if (!updatedProduct) {
  return res.status(409).json({
    success: false,
    code: "PRODUCT_VERSION_CONFLICT",
    message:
      "Product status has changed. Refresh the page and try again.",
  });
}

    return res.status(200).json({
      success: true,
      message: "Product published successfully.",

      product: updatedProduct,

      publication: evaluateProductPublication(
        updatedProduct,
        vendorContext.eligibility.canSell
      ),
    });

  } catch (error) {
    console.error("Publish vendor product error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to publish product.",
    });
  }
};

// PATCH /api/vendor/products/:productId/unpublish

export const unpublishVendorProduct = async (
  req: VendorRequest,
  res: Response
) => {
  try {
    const vendorContext = req.vendorContext;

    if (!vendorContext) {
      return res.status(403).json({
        success: false,
        message: "Vendor profile is required.",
      });
    }

    const vendorId = vendorContext.vendorId;
    const productId = req.params.productId;

    // Validate product ID.

    if (
      typeof productId !== "string" ||
      !mongoose.isObjectIdOrHexString(productId)
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid product ID.",
      });
    }

    // Validate request body.

    const parsed = unpublishVendorProductSchema.safeParse(
      req.body
    );

    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid unpublication details.",
        errors: parsed.error.flatten().fieldErrors,
      });
    }

    const { version } = parsed.data;

    // Find the product belonging to the vendor.

    const product = await Product.findOne({
      _id: productId,
      ownershipType: "vendor",
      vendor: vendorId,
    });

    if (!product) {
      return res.status(404).json({
        success: false,
        message: "Product not found.",
      });
    }

    // Check product version.

    const currentVersion = product.__v ?? 0;

   if (currentVersion !== version) {
  return res.status(409).json({
    success: false,
    code: "PRODUCT_VERSION_CONFLICT",
    message:
      "This product has changed. Refresh the page and try again.",
  });
}

    // Evaluate unpublication eligibility.

    const publication = evaluateProductPublication(
      product,
      vendorContext.eligibility.canSell
    );

    if (!publication.canUnpublish) {
      return res.status(409).json({
        success: false,
        message: "This product is not currently published.",
      });
    }

    // Atomic update filter.

    const filter: QueryFilter<IProduct> = {
      _id: productId,
      ownershipType: "vendor",
      vendor: vendorId,
      isActive: true,
      __v: version,
    };

    // Unpublish the product.

    const updatedProduct = await Product.findOneAndUpdate(
      filter,
      {
        $set: {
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
    );

    // Handle concurrent modifications.

    if (!updatedProduct) {
  return res.status(409).json({
    success: false,
    code: "PRODUCT_VERSION_CONFLICT",
    message:
      "Product status has changed. Refresh the page and try again.",
  });
}

    return res.status(200).json({
      success: true,
      message: "Product unpublished successfully.",

      product: updatedProduct,

      publication: evaluateProductPublication(
        updatedProduct,
        vendorContext.eligibility.canSell
      ),
    });

  } catch (error) {
    console.error(
      "Unpublish vendor product error:",
      error
    );

    return res.status(500).json({
      success: false,
      message: "Unable to unpublish product.",
    });
  }
};