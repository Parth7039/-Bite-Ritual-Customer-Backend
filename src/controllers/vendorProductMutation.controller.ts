import { Response } from "express";

import type { QueryFilter } from "mongoose";

import Product from "../models/Product";

import type { IProduct } from "../models/Product";

import type {
  VendorRequest,
} from "../middleware/vendor.middleware";

import {
  updateVendorProductSchema,
  updateVendorProductStockSchema,
  archiveVendorProductSchema,
} from "../validators/vendorProduct.validator";

const objectIdPattern = /^[a-fA-F0-9]{24}$/;

const productFields =
  "_id ownershipType vendor name slug sku " +
  "description category images imageAssets " +
  "price compareAtPrice stock approvalStatus " +
  "submittedAt reviewedAt rejectionReason " +
  "isActive isFeatured publishedAt " +
  "isAdminRestricted restrictionReason restrictedAt " +
  "isArchived archivedAt createdAt updatedAt __v";

// Structured product mutation error.
class ProductMutationError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string
  ) {
    super(message);

    this.name = "ProductMutationError";
  }
}

// Verify authenticated vendor context.
const getMutationContext = (req: VendorRequest) => {
  if (!req.userId) {
    throw new ProductMutationError(
      401,
      "AUTHENTICATION_REQUIRED",
      "Authentication required."
    );
  }

  if (req.role !== "vendor") {
    throw new ProductMutationError(
      403,
      "VENDOR_ACCESS_REQUIRED",
      "Vendor access required."
    );
  }

  if (!req.vendorContext) {
    throw new ProductMutationError(
      500,
      "VENDOR_CONTEXT_MISSING",
      "Unable to verify vendor ownership."
    );
  }

  if (!req.vendorContext.eligibility.canSell) {
    throw new ProductMutationError(
      403,
      "VENDOR_SELLING_RESTRICTED",
      "Your business is not currently eligible to modify products."
    );
  }

  const productId = req.params.productId;

  if (
    typeof productId !== "string" ||
    !objectIdPattern.test(productId)
  ) {
    throw new ProductMutationError(
      400,
      "INVALID_PRODUCT_ID",
      "Invalid product identifier."
    );
  }

  return {
    vendorId: req.vendorContext.vendorId,

    productId: productId.toLowerCase(),
  };
};

// Retrieve an owned product and verify its state.
const getMutableProduct = async (
  productId: string,
  vendorId: string,
  version: number
) => {
  const product = await Product.findOne({
    _id: productId,

    ownershipType: "vendor",

    vendor: vendorId,
  }).lean();

  if (!product) {
    throw new ProductMutationError(
      404,
      "PRODUCT_NOT_FOUND",
      "Product not found."
    );
  }

  if (product.isArchived !== false) {
    throw new ProductMutationError(
      409,
      "PRODUCT_ARCHIVED",
      "Archived products cannot be modified."
    );
  }

  if (product.isAdminRestricted !== false) {
    throw new ProductMutationError(
      409,
      "PRODUCT_ADMIN_RESTRICTED",
      "This product is restricted by the administrator."
    );
  }

  if (product.approvalStatus === "pending_review") {
    throw new ProductMutationError(
      409,
      "PRODUCT_PENDING_REVIEW",
      "Products awaiting administrative review cannot be modified."
    );
  }

  if (
    !["draft", "approved", "rejected"].includes(
      product.approvalStatus
    )
  ) {
    throw new ProductMutationError(
      409,
      "INVALID_PRODUCT_STATE",
      "The product cannot be modified in its current state."
    );
  }

  if (product.__v !== version) {
    throw new ProductMutationError(
      409,
      "PRODUCT_VERSION_CONFLICT",
      "This product has changed. Refresh and try again."
    );
  }

  return product;
};

// Build an atomic update filter.
//
// QueryFilter is used for Mongoose 9 compatibility.
const createMutationFilter = (
  productId: string,
  vendorId: string,
  version: number
): QueryFilter<IProduct> => {
  return {
    _id: productId,

    ownershipType: "vendor",

    vendor: vendorId,

    isArchived: false,

    isAdminRestricted: false,

    approvalStatus: {
      $in: ["draft", "approved", "rejected"],
    },

    __v: version,
  };
};

// Handle product mutation errors.
const sendMutationError = (
  res: Response,
  error: unknown
) => {
  if (error instanceof ProductMutationError) {
    return res.status(error.statusCode).json({
      success: false,

      code: error.code,

      message: error.message,
    });
  }

  // Handle duplicate SKU index violations.
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === 11000
  ) {
    return res.status(409).json({
      success: false,

      code: "DUPLICATE_PRODUCT_SKU",

      message: "This SKU is already in use.",

      errors: {
        sku: ["This SKU is already in use."],
      },
    });
  }

  console.error(
    "Vendor product mutation error:",
    error
  );

  return res.status(500).json({
    success: false,

    message:
      "Unable to modify the product. Please refresh and try again.",
  });
};

// Normalize monetary values.
const normalizePrice = (price: number): number => {
  return Math.round(price * 100) / 100;
};

// PATCH /api/vendor/products/:productId
export const updateVendorProduct = async (
  req: VendorRequest,
  res: Response
) => {
  try {
    const { productId, vendorId } =
      getMutationContext(req);

    const validation =
      updateVendorProductSchema.safeParse(req.body);

    if (!validation.success) {
      return res.status(400).json({
        success: false,

        message: "Invalid product information.",

        errors:
          validation.error.flatten().fieldErrors,

        formErrors:
          validation.error.flatten().formErrors,
      });
    }

    const data = validation.data;

    const product = await getMutableProduct(
      productId,
      vendorId,
      data.version
    );

    // Calculate the final selling price.
    const finalPrice =
      data.price !== undefined
        ? normalizePrice(data.price)
        : product.price;

    // Calculate the final comparison price.
    const finalCompareAtPrice =
      data.compareAtPrice === null
        ? undefined
        : data.compareAtPrice !== undefined
          ? normalizePrice(data.compareAtPrice)
          : product.compareAtPrice;

    // Validate the final combined price values,
    // not just the fields supplied in the request.
    if (
      finalCompareAtPrice != null &&
      finalCompareAtPrice <= finalPrice
    ) {
      return res.status(400).json({
        success: false,

        message:
          "Comparison price must be greater than the selling price.",

        errors: {
          compareAtPrice: [
            "Comparison price must be greater than the selling price.",
          ],
        },
      });
    }

    // Determine whether content has changed.
    const contentChanged =
      (
        data.name !== undefined &&
        data.name !== product.name
      ) ||
      (
        data.sku !== undefined &&
        data.sku !== product.sku
      ) ||
      (
        data.description !== undefined &&
        data.description !== product.description
      ) ||
      (
        data.category !== undefined &&
        data.category !== product.category
      );

    // Verify SKU uniqueness within the vendor.
    if (
      data.sku !== undefined &&
      data.sku !== product.sku
    ) {
      const existingSku = await Product.exists({
        _id: {
          $ne: productId,
        },

        ownershipType: "vendor",

        vendor: vendorId,

        sku: data.sku,
      });

      if (existingSku) {
        throw new ProductMutationError(
          409,
          "DUPLICATE_PRODUCT_SKU",
          "This SKU is already in use."
        );
      }
    }

    // Prepare explicitly permitted updates.
    const setFields: Record<string, unknown> = {};

    const unsetFields: Record<string, 1> = {};

    if (
      data.name !== undefined &&
      data.name !== product.name
    ) {
      setFields.name = data.name;
    }

    if (
      data.sku !== undefined &&
      data.sku !== product.sku
    ) {
      setFields.sku = data.sku;
    }

    if (
      data.description !== undefined &&
      data.description !== product.description
    ) {
      setFields.description = data.description;
    }

    if (
      data.category !== undefined &&
      data.category !== product.category
    ) {
      setFields.category = data.category;
    }

    if (
      data.price !== undefined &&
      finalPrice !== product.price
    ) {
      setFields.price = finalPrice;
    }

    if (
      data.compareAtPrice === null &&
      product.compareAtPrice != null
    ) {
      unsetFields.compareAtPrice = 1;
    } else if (
      data.compareAtPrice !== undefined &&
      data.compareAtPrice !== null &&
      finalCompareAtPrice !== product.compareAtPrice
    ) {
      setFields.compareAtPrice =
        finalCompareAtPrice;
    }

    // Content changes require administrative
    // reapproval for approved or rejected products.
    const returnToDraft =
      product.approvalStatus !== "draft" &&
      (
        contentChanged ||
        data.returnToDraft === true
      );

      // Approved products must maintain a valid
// positive selling price unless returned to draft.
if (
  product.approvalStatus === "approved" &&
  !returnToDraft &&
  (
    !Number.isFinite(finalPrice) ||
    finalPrice <= 0
  )
) {
  return res.status(400).json({
    success: false,

    code: "INVALID_APPROVED_PRODUCT_PRICE",

    message:
      "Approved products must have a selling price greater than zero.",

    errors: {
      price: [
        "Selling price must be greater than zero.",
      ],
    },
  });
}

    if (returnToDraft) {
      setFields.approvalStatus = "draft";

      setFields.isActive = false;

      setFields.isFeatured = false;

      // Remove metadata from the previous
      // approval cycle.
      unsetFields.submittedAt = 1;

      unsetFields.reviewedBy = 1;

      unsetFields.reviewedAt = 1;

      unsetFields.rejectionReason = 1;

      unsetFields.publishedAt = 1;
    }

    // Avoid unnecessary database updates.
    if (
      Object.keys(setFields).length === 0 &&
      Object.keys(unsetFields).length === 0
    ) {
      return res.status(200).json({
        success: true,

        message: "No product changes were detected.",

        requiresReapproval: false,

        product,
      });
    }

    // Atomically apply changes only if the
    // product version and state still match.
    const updatedProduct =
      await Product.findOneAndUpdate(
        createMutationFilter(
          productId,
          vendorId,
          data.version
        ),
        {
          ...(Object.keys(setFields).length > 0
            ? { $set: setFields }
            : {}),

          ...(Object.keys(unsetFields).length > 0
            ? { $unset: unsetFields }
            : {}),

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

    if (!updatedProduct) {
      throw new ProductMutationError(
        409,
        "PRODUCT_VERSION_CONFLICT",
        "The product changed during the update. Refresh and try again."
      );
    }

    return res.status(200).json({
      success: true,

      message: returnToDraft
        ? "Product updated and returned to draft for administrative review."
        : "Product updated successfully.",

      requiresReapproval: returnToDraft,

      product: updatedProduct,
    });

  } catch (error) {
    return sendMutationError(res, error);
  }
};

// PATCH /api/vendor/products/:productId/stock
export const updateVendorProductStock = async (
  req: VendorRequest,
  res: Response
) => {
  try {
    const { productId, vendorId } =
      getMutationContext(req);

    const validation =
      updateVendorProductStockSchema.safeParse(
        req.body
      );

    if (!validation.success) {
      return res.status(400).json({
        success: false,

        message: "Invalid inventory information.",

        errors:
          validation.error.flatten().fieldErrors,

        formErrors:
          validation.error.flatten().formErrors,
      });
    }

    const { version, stock } = validation.data;

    const product = await getMutableProduct(
      productId,
      vendorId,
      version
    );

    if (product.stock === stock) {
      return res.status(200).json({
        success: true,

        message: "Stock quantity is unchanged.",

        previousStock: product.stock,

        currentStock: product.stock,

        product,
      });
    }

    const updatedProduct =
      await Product.findOneAndUpdate(
        createMutationFilter(
          productId,
          vendorId,
          version
        ),
        {
          $set: {
            stock,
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

    if (!updatedProduct) {
      throw new ProductMutationError(
        409,
        "PRODUCT_VERSION_CONFLICT",
        "Inventory changed during the update. Refresh and try again."
      );
    }

    return res.status(200).json({
      success: true,

      message: "Product inventory updated successfully.",

      previousStock: product.stock,

      currentStock: updatedProduct.stock,

      product: updatedProduct,
    });

  } catch (error) {
    return sendMutationError(res, error);
  }
};

// DELETE /api/vendor/products/:productId
// Archive rather than permanently delete products.
export const archiveVendorProduct = async (
  req: VendorRequest,
  res: Response
) => {
  try {
    const { productId, vendorId } =
      getMutationContext(req);

    const validation =
      archiveVendorProductSchema.safeParse(
        req.body
      );

    if (!validation.success) {
      return res.status(400).json({
        success: false,

        message: "Invalid archive request.",

        errors:
          validation.error.flatten().fieldErrors,

        formErrors:
          validation.error.flatten().formErrors,
      });
    }

    const { version } = validation.data;

    await getMutableProduct(
      productId,
      vendorId,
      version
    );

    const archivedProduct =
      await Product.findOneAndUpdate(
        createMutationFilter(
          productId,
          vendorId,
          version
        ),
        {
          $set: {
            isArchived: true,

            archivedAt: new Date(),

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

    if (!archivedProduct) {
      throw new ProductMutationError(
        409,
        "PRODUCT_VERSION_CONFLICT",
        "The product changed during archiving. Refresh and try again."
      );
    }

    return res.status(200).json({
      success: true,

      message: "Product archived successfully.",

      product: archivedProduct,
    });

  } catch (error) {
    return sendMutationError(res, error);
  }
};