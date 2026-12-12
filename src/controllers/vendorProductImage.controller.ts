import { Response } from "express";

import Product from "../models/Product";
import type { QueryFilter } from "mongoose";

import type {
    IProduct,
  IProductImageAsset,
} from "../models/Product";

import type {
  VendorRequest,
} from "../middleware/vendor.middleware";

import {
  MAX_PRODUCT_IMAGES,
} from "../middleware/productImage.middleware";

import {
  optimizeProductImage,
  uploadProductImageToCloudinary,
  deleteProductImageFromCloudinary,
  ProductImageError,
} from "../services/productImage.service";

// Supported MongoDB ObjectId format.
const objectIdPattern = /^[a-fA-F0-9]{24}$/;

// Cloudinary asset IDs are stored as strings.
const assetIdPattern = /^[a-zA-Z0-9_-]{1,128}$/;

// Product fields returned to the vendor.
const vendorProductImageFields =
  "_id ownershipType vendor name slug sku " +
  "description category images imageAssets " +
  "price compareAtPrice stock approvalStatus " +
  "submittedAt reviewedAt rejectionReason " +
  "isActive isFeatured publishedAt " +
  "isAdminRestricted restrictionReason restrictedAt " +
  "isArchived archivedAt createdAt updatedAt __v";

// Structured controller errors.
class ProductImageControllerError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string
  ) {
    super(message);

    this.name = "ProductImageControllerError";
  }
}

// Retrieve and verify authenticated vendor context.
const getVendorContext = (req: VendorRequest) => {
  if (!req.userId) {
    throw new ProductImageControllerError(
      401,
      "AUTHENTICATION_REQUIRED",
      "Authentication required."
    );
  }

  if (req.role !== "vendor") {
    throw new ProductImageControllerError(
      403,
      "VENDOR_ACCESS_REQUIRED",
      "Vendor access required."
    );
  }

  if (!req.vendorContext) {
    throw new ProductImageControllerError(
      500,
      "VENDOR_CONTEXT_MISSING",
      "Unable to verify vendor ownership."
    );
  }

  if (!req.vendorContext.eligibility.canSell) {
    throw new ProductImageControllerError(
      403,
      "VENDOR_SELLING_RESTRICTED",
      "Your business is not currently eligible to manage product images."
    );
  }

  return req.vendorContext;
};

// Validate product identifier.
const getProductId = (
  req: VendorRequest
): string => {
  const productId = req.params.productId;

  if (
    typeof productId !== "string" ||
    !objectIdPattern.test(productId)
  ) {
    throw new ProductImageControllerError(
      400,
      "INVALID_PRODUCT_ID",
      "Invalid product identifier."
    );
  }

  return productId.toLowerCase();
};

// Retrieve the product belonging to the
// authenticated vendor and verify edit permissions.
const getEditableProduct = async (
  productId: string,
  vendorId: string
) => {
  const product = await Product.findOne({
    _id: productId,

    ownershipType: "vendor",

    vendor: vendorId,
  })
    .select(
      "ownershipType vendor approvalStatus " +
      "isActive isArchived isAdminRestricted " +
      "images imageAssets __v"
    )
    .lean();

  // Return 404 for nonexistent products
  // and products owned by other vendors.
  if (!product) {
    throw new ProductImageControllerError(
      404,
      "PRODUCT_NOT_FOUND",
      "Product not found."
    );
  }

  if (product.isArchived !== false) {
    throw new ProductImageControllerError(
      409,
      "PRODUCT_ARCHIVED",
      "Archived products cannot be edited."
    );
  }

  if (product.isAdminRestricted !== false) {
    throw new ProductImageControllerError(
      409,
      "PRODUCT_ADMIN_RESTRICTED",
      "This product is restricted by the administrator."
    );
  }

  if (
    !["draft", "rejected"].includes(
      product.approvalStatus
    )
  ) {
    throw new ProductImageControllerError(
      409,
      "PRODUCT_IMAGES_NOT_EDITABLE",
      "Images can only be modified for draft or rejected products."
    );
  }

  if (product.isActive !== false) {
    throw new ProductImageControllerError(
      409,
      "PRODUCT_PUBLISHED",
      "Published products cannot have their images modified."
    );
  }

  // Existing vendor drafts might not yet have
  // an imageAssets field in MongoDB.
  const images = product.images ?? [];

  const imageAssets = product.imageAssets ?? [];

  // Protect against inconsistent database records.
  const synchronized =
    Array.isArray(images) &&
    Array.isArray(imageAssets) &&
    images.length === imageAssets.length &&
    images.length <= MAX_PRODUCT_IMAGES &&
    new Set(images).size === images.length &&
    new Set(
      imageAssets.map((asset) => asset.assetId)
    ).size === imageAssets.length &&
    new Set(
      imageAssets.map((asset) => asset.publicId)
    ).size === imageAssets.length &&
    images.every(
      (url, index) =>
        url === imageAssets[index]?.secureUrl
    );

  if (!synchronized) {
    throw new ProductImageControllerError(
      409,
      "PRODUCT_IMAGE_DATA_INCONSISTENT",
      "The product image records require administrative attention."
    );
  }

  return product;
};

// Create an atomic product update filter.
//
// The version check prevents simultaneous image
// modifications from overwriting each other.
const createImageUpdateFilter = (
  productId: string,
  vendorId: string,
  version: number | undefined
): QueryFilter<IProduct> => {
  return {
    _id: productId,
    ownershipType: "vendor",
    vendor: vendorId,

    approvalStatus: {
      $in: ["draft", "rejected"],
    },

    isActive: false,
    isArchived: false,
    isAdminRestricted: false,

    __v:
      typeof version === "number"
        ? version
        : { $exists: false },
  };
};
// Best-effort Cloudinary cleanup.
//
// A cleanup failure must not overwrite the
// original controller error.
const cleanupCloudinaryAsset = async (
  publicId: string,
  vendorId: string,
  productId: string
): Promise<boolean> => {
  try {
    await deleteProductImageFromCloudinary(
      publicId,
      vendorId,
      productId
    );

    return true;

  } catch (error) {
    console.error(
      "PRODUCT_IMAGE_CLEANUP_REQUIRED",
      {
        publicId,
        vendorId,
        productId,
      }
    );

    return false;
  }
};

// Return structured image operation errors.
const sendImageError = (
  res: Response,
  error: unknown
) => {
  if (
    error instanceof ProductImageControllerError ||
    error instanceof ProductImageError
  ) {
    return res.status(error.statusCode).json({
      success: false,

      code: error.code,

      message: error.message,
    });
  }

  console.error(
    "Vendor product image error:",
    error
  );

  return res.status(500).json({
    success: false,

    code: "PRODUCT_IMAGE_OPERATION_FAILED",

    message:
      "Unable to complete the product image operation. Please refresh and try again.",
  });
};

// POST /api/vendor/products/:productId/images
// Upload an image to an owned vendor product.
export const addVendorProductImage = async (
  req: VendorRequest,
  res: Response
) => {
  try {
    const context = getVendorContext(req);

    const vendorId = context.vendorId;

    const productId = getProductId(req);

    // Verify ownership and current product state.
    const product = await getEditableProduct(
      productId,
      vendorId
    );

    const currentImages = product.images ?? [];

    const currentAssets =
      product.imageAssets ?? [];

    // Check the maximum number of product images.
    if (
      currentImages.length >= MAX_PRODUCT_IMAGES
    ) {
      throw new ProductImageControllerError(
        409,
        "PRODUCT_IMAGE_LIMIT_REACHED",
        "A product cannot contain more than five images."
      );
    }

    if (!req.file?.buffer?.length) {
      throw new ProductImageControllerError(
        400,
        "IMAGE_REQUIRED",
        "Please select an image to upload."
      );
    }

    // Decode, validate and optimize the image.
    const optimizedImage =
      await optimizeProductImage(
        req.file.buffer
      );

    // Upload the processed image to Cloudinary.
    const uploadedAsset =
      await uploadProductImageToCloudinary(
        optimizedImage,
        vendorId,
        productId
      );

    // Prepare synchronized image arrays.
    const updatedImages = [
      ...currentImages,
      uploadedAsset.secureUrl,
    ];

    const updatedAssets: IProductImageAsset[] = [
      ...currentAssets,
      uploadedAsset,
    ];

    let updatedProduct;

    try {
      // Atomically save both image arrays.
      updatedProduct =
        await Product.findOneAndUpdate(
          createImageUpdateFilter(
            productId,
            vendorId,
            product.__v
          ),
          {
            $set: {
              images: updatedImages,

              imageAssets: updatedAssets,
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
          .select(vendorProductImageFields)
          .lean();

    } catch (databaseError) {
      // The database write might have succeeded
      // despite a network or response failure.
      //
      // Do not blindly delete an uploaded asset
      // after an ambiguous database write.
      try {
        const persistedProduct =
          await Product.findOne({
            _id: productId,

            ownershipType: "vendor",

            vendor: vendorId,

            "imageAssets.assetId":
              uploadedAsset.assetId,
          })
            .select(vendorProductImageFields)
            .lean();

        if (persistedProduct) {
          return res.status(201).json({
            success: true,

            message:
              "Product image uploaded successfully.",

            image: uploadedAsset,

            product: persistedProduct,
          });
        }

      } catch (verificationError) {
        console.error(
          "Unable to verify product image persistence:",
          uploadedAsset.publicId
        );
      }

      // Leave the asset intact for reconciliation
      // because the final write outcome is uncertain.
      console.error(
        "PRODUCT_IMAGE_RECONCILIATION_REQUIRED",
        {
          vendorId,

          productId,

          assetId: uploadedAsset.assetId,

          publicId: uploadedAsset.publicId,
        }
      );

      throw databaseError;
    }

    // No matching document means the product
    // changed before this update could be applied.
    if (!updatedProduct) {
      await cleanupCloudinaryAsset(
        uploadedAsset.publicId,
        vendorId,
        productId
      );

      throw new ProductImageControllerError(
        409,
        "PRODUCT_IMAGE_UPDATE_CONFLICT",
        "The product changed during upload. Please refresh and try again."
      );
    }

    return res.status(201).json({
      success: true,

      message:
        "Product image uploaded successfully.",

      image: uploadedAsset,

      product: updatedProduct,
    });

  } catch (error) {
    return sendImageError(res, error);
  }
};

// DELETE /api/vendor/products/:productId/images/:assetId
// Remove a stored image from an owned product.
export const removeVendorProductImage = async (
  req: VendorRequest,
  res: Response
) => {
  try {
    const context = getVendorContext(req);
    const vendorId = context.vendorId;
    const productId = getProductId(req);
    const assetId = req.params.assetId;

    if (
      typeof assetId !== "string" ||
      !assetIdPattern.test(assetId)
    ) {
      throw new ProductImageControllerError(
        400,
        "INVALID_IMAGE_ASSET_ID",
        "Invalid product image identifier."
      );
    }

    // Verify product ownership and permissions.
    const product = await getEditableProduct(
      productId,
      vendorId
    );

    const currentAssets = product.imageAssets ?? [];

    // Only delete assets actually associated
    // with the requested product.
    const assetToRemove = currentAssets.find(
      (asset) => asset.assetId === assetId
    );

    if (!assetToRemove) {
      throw new ProductImageControllerError(
        404,
        "PRODUCT_IMAGE_NOT_FOUND",
        "Product image not found."
      );
    }

    // Remove the selected asset.
    const updatedAssets = currentAssets.filter(
      (asset) => asset.assetId !== assetId
    );

    // Rebuild image URLs using the remaining assets.
    const updatedImages = updatedAssets.map(
      (asset) => asset.secureUrl
    );

    // First remove the database references.
    //
    // Do not delete the cloud image first because
    // a database failure could leave broken URLs.
    const updatedProduct =
      await Product.findOneAndUpdate(
        {
          ...createImageUpdateFilter(
            productId,
            vendorId,
            product.__v
          ),
          imageAssets: {
            $elemMatch: {
              assetId: assetId,
            },
          },
        },
        {
          $set: {
            images: updatedImages,
            imageAssets: updatedAssets,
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
        .select(vendorProductImageFields)
        .lean();

    if (!updatedProduct) {
      throw new ProductImageControllerError(
        409,
        "PRODUCT_IMAGE_UPDATE_CONFLICT",
        "The product changed during image removal. Please refresh and try again."
      );
    }

    // Delete the detached asset from Cloudinary.
    const cloudinaryDeleted =
      await cleanupCloudinaryAsset(
        assetToRemove.publicId,
        vendorId,
        productId
      );

    return res.status(200).json({
      success: true,
      message: cloudinaryDeleted
        ? "Product image removed successfully."
        : "Product image removed. Cloud storage cleanup is pending.",
      removedAssetId: assetId,
      cloudinaryDeleted,
      cleanupPending: !cloudinaryDeleted,
      product: updatedProduct,
    });
  } catch {
    return sendImageError(res, null);
  }
};