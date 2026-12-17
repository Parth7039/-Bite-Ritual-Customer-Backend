import { Response } from "express";

import Product from "../models/Product";
import type { QueryFilter } from "mongoose";

import type { IProduct } from "../models/Product";
import {
  evaluateProductPublication,
} from "../utils/productPublication";

import type {
  VendorRequest,
} from "../middleware/vendor.middleware";

import {
  createVendorProductSchema,
  getVendorProductsQuerySchema,
} from "../validators/vendorProduct.validator";

import type {
  GetVendorProductsQuery,
} from "../validators/vendorProduct.validator";
import {
  generateProductSlug,
} from "../utils/productSlug";

import {
  evaluateProductReadiness,
} from "../utils/productReadiness";

// Product fields visible to the owning vendor.
const vendorProductFields =
  "_id ownershipType vendor name slug sku " +
  "description category images imageAssets price compareAtPrice " +
  "stock approvalStatus submittedAt reviewedAt " +
  "rejectionReason isActive isFeatured publishedAt " +
  "isAdminRestricted restrictionReason restrictedAt " +
  "isArchived archivedAt createdAt updatedAt __v";

// MongoDB duplicate key error information.
interface DuplicateKeyError {
  code: number;

  keyPattern?: Record<string, number>;

  keyValue?: Record<string, unknown>;
}

// Identify unique index violations.
const isDuplicateKeyError = (
  error: unknown
): error is DuplicateKeyError => {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === 11000
  );
};

// Identify duplicate SKU errors.
const isDuplicateSkuError = (
  error: DuplicateKeyError
): boolean => {
  return Boolean(
    error.keyPattern?.sku ||
    error.keyValue?.sku !== undefined
  );
};

// Identify duplicate slug errors.
const isDuplicateSlugError = (
  error: DuplicateKeyError
): boolean => {
  return Boolean(
    error.keyPattern?.slug ||
    error.keyValue?.slug !== undefined
  );
};

// POST /api/vendor/products
// Create a new vendor-owned draft product.
export const createVendorProduct = async (
  req: VendorRequest,
  res: Response
) => {
  try {
    // Verify authenticated vendor access.
    if (!req.userId) {
      return res.status(401).json({
        success: false,

        message: "Authentication required.",
      });
    }

    if (req.role !== "vendor") {
      return res.status(403).json({
        success: false,

        message: "Vendor access required.",
      });
    }

    // Retrieve server-resolved vendor ownership.
    const context = req.vendorContext;

    if (!context) {
      return res.status(500).json({
        success: false,

        message:
          "Unable to verify vendor ownership.",
      });
    }

    // Selling eligibility is also checked
    // by the route middleware.
    if (!context.eligibility.canSell) {
      return res.status(403).json({
        success: false,

        code: "VENDOR_SELLING_RESTRICTED",

        message:
          "Your business is not currently eligible to create products.",
      });
    }

    const vendorId = context.vendorId;

    // Validate the incoming product information.
    const validation =
      createVendorProductSchema.safeParse(
        req.body
      );

    if (!validation.success) {
      const errors =
        validation.error.flatten();

      return res.status(400).json({
        success: false,

        message: "Invalid product information.",

        errors: errors.fieldErrors,

        formErrors: errors.formErrors,
      });
    }

    const {
      name,
      sku,
      description,
      category,
      price,
      compareAtPrice,
      stock,
    } = validation.data;

    // Check whether the vendor already uses
    // the requested SKU.
    //
    // Archived products continue reserving SKUs.
    const existingSku = await Product.exists({
      ownershipType: "vendor",

      vendor: vendorId,

      sku,
    });

    if (existingSku) {
      return res.status(409).json({
        success: false,

        code: "DUPLICATE_PRODUCT_SKU",

        message:
          "A product with this SKU already exists in your catalogue.",

        errors: {
          sku: [
            "This SKU is already in use.",
          ],
        },
      });
    }

    // Normalize validated monetary values.
    const normalizedPrice =
      Math.round(price * 100) / 100;

    const normalizedCompareAtPrice =
      compareAtPrice !== undefined
        ? Math.round(compareAtPrice * 100) / 100
        : undefined;

    // Retry creation if a randomly generated slug
    // conflicts with an existing product slug.
    const maxSlugAttempts = 5;

    for (
      let attempt = 0;
      attempt < maxSlugAttempts;
      attempt++
    ) {
      const slug = generateProductSlug(name);

      try {
        const product = await Product.create({
          // Server-controlled ownership.
          ownershipType: "vendor",

          vendor: vendorId,

          // Validated product information.
          name,

          slug,

          sku,

          description,

          category,

          // Images are uploaded separately.
          images: [],

          imageAssets: [],

          price: normalizedPrice,

          compareAtPrice:
            normalizedCompareAtPrice,

          stock,

          // New products always start as drafts.
          approvalStatus: "draft",

          // Publication is not permitted
          // during product creation.
          isActive: false,

          isFeatured: false,

          // Administrative moderation.
          isAdminRestricted: false,

          // Archive state.
          isArchived: false,
        });

        // Explicitly select vendor-facing fields.
        const createdProduct =
          await Product.findOne({
            _id: product._id,

            ownershipType: "vendor",

            vendor: vendorId,
          })
            .select(vendorProductFields)
            .lean();

        return res.status(201).json({
          success: true,

          message:
            "Product draft created successfully.",

          product:
            createdProduct ?? product.toObject(),
        });

      } catch (error) {
        if (!isDuplicateKeyError(error)) {
          throw error;
        }

        // Handle concurrent requests attempting
        // to create the same vendor SKU.
        if (isDuplicateSkuError(error)) {
          return res.status(409).json({
            success: false,

            code: "DUPLICATE_PRODUCT_SKU",

            message:
              "A product with this SKU already exists in your catalogue.",

            errors: {
              sku: [
                "This SKU is already in use.",
              ],
            },
          });
        }

        // Generate a fresh slug and retry.
        if (isDuplicateSlugError(error)) {
          continue;
        }

        // Unknown unique index conflict.
        throw error;
      }
    }

    return res.status(503).json({
      success: false,

      code: "PRODUCT_SLUG_GENERATION_FAILED",

      message:
        "Unable to generate a unique product URL. Please try again.",
    });

  } catch (error) {
    console.error(
      "Create vendor product error:",
      error
    );

    return res.status(500).json({
      success: false,

      message:
        "Unable to create product. Please try again.",
    });
  }
};

// Maximum stock quantity considered low stock.
const LOW_STOCK_THRESHOLD = 10;

// Validate MongoDB ObjectId strings.
const productObjectIdPattern = /^[a-fA-F0-9]{24}$/;

// Escape user-provided regular expression characters.
const escapeProductSearch = (
  value: string
): string => {
  return value.replace(
    /[.*+?^${}()|[\]\\]/g,
    "\\$&"
  );
};

// Fields required by the vendor product list.
//
// Full descriptions and Cloudinary asset metadata
// are retrieved through the product detail endpoint.
const vendorProductListFields =
  "_id ownershipType vendor name slug sku " +
  "category images price compareAtPrice stock " +
  "approvalStatus isActive isFeatured " +
  "isAdminRestricted isArchived " +
  "createdAt updatedAt __v";

// Convert validated sorting options
// into MongoDB sort definitions.
const getVendorProductSort = (
  sort: GetVendorProductsQuery["sort"]
): Record<string, 1 | -1> => {
  switch (sort) {
    case "oldest":
      return {
        createdAt: 1,
        _id: 1,
      };

    case "name_asc":
      return {
        name: 1,
        _id: 1,
      };

    case "name_desc":
      return {
        name: -1,
        _id: -1,
      };

    case "price_low":
      return {
        price: 1,
        _id: 1,
      };

    case "price_high":
      return {
        price: -1,
        _id: -1,
      };

    case "stock_low":
      return {
        stock: 1,
        _id: 1,
      };

    case "stock_high":
      return {
        stock: -1,
        _id: -1,
      };

    case "recently_updated":
      return {
        updatedAt: -1,
        _id: -1,
      };

    case "newest":
    default:
      return {
        createdAt: -1,
        _id: -1,
      };
  }
};

// GET /api/vendor/products
// Retrieve products belonging to the authenticated vendor.
export const getVendorProducts = async (
  req: VendorRequest,
  res: Response
) => {
  try {
    if (!req.userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
    }

    if (req.role !== "vendor") {
      return res.status(403).json({
        success: false,
        message: "Vendor access required.",
      });
    }

    const context = req.vendorContext;

    if (!context) {
      return res.status(500).json({
        success: false,
        message: "Unable to verify vendor ownership.",
      });
    }

    const vendorId = context.vendorId;

    // Validate query parameters.
    const validation =
      getVendorProductsQuerySchema.safeParse(
        req.query
      );

    if (!validation.success) {
      return res.status(400).json({
        success: false,

        message: "Invalid product filters.",

        errors:
          validation.error.flatten().fieldErrors,

        formErrors:
          validation.error.flatten().formErrors,
      });
    }

    const {
      page,
      limit,
      search,
      category,
      status,
      stock,
      publication,
      archived,
      sort,
    } = validation.data;

    const skip = (page - 1) * limit;

    // Ownership is always resolved from
    // authenticated vendor context.
    const ownershipFilter: QueryFilter<IProduct> = {
      ownershipType: "vendor",
      vendor: vendorId,
    };

    const filter: QueryFilter<IProduct> = {
      ...ownershipFilter,
    };

    // Archive filtering.
    if (archived === "exclude") {
      filter.isArchived = false;
    }

    if (archived === "only") {
      filter.isArchived = true;
    }

    // Category filtering.
    if (category !== "all") {
      filter.category = category;
    }

    // Approval status filtering.
    if (status !== "all") {
      filter.approvalStatus = status;
    }

    // Search by product name or SKU.
    if (search) {
      const searchTerm =
        escapeProductSearch(search);

      filter.$or = [
        {
          name: {
            $regex: searchTerm,
            $options: "i",
          },
        },
        {
          sku: {
            $regex: searchTerm,
            $options: "i",
          },
        },
      ];
    }

    // Inventory filtering.
    if (stock === "in_stock") {
      filter.stock = {
        $gt: 0,
      };
    }

    if (stock === "low_stock") {
      filter.stock = {
        $gt: 0,
        $lte: LOW_STOCK_THRESHOLD,
      };
    }

    if (stock === "out_of_stock") {
      filter.stock = 0;
    }

    // Publication filtering.
    if (publication === "published") {
      filter.isActive = true;
    }

    if (publication === "unpublished") {
      filter.isActive = false;
    }

    // Statistics include all non-archived products,
    // independently of the selected search filters.
    const statisticsFilter: QueryFilter<IProduct> = {
      ...ownershipFilter,
      isArchived: false,
    };

    const [
      products,
      totalItems,
      totalProducts,
      draftProducts,
      pendingProducts,
      approvedProducts,
      rejectedProducts,
      publishedProducts,
      lowStockProducts,
      outOfStockProducts,
      archivedProducts,
      restrictedProducts,
    ] = await Promise.all([
      // Paginated product results.
      Product.find(filter)
        .select(vendorProductListFields)
        .sort(getVendorProductSort(sort))
        .skip(skip)
        .limit(limit)
        .lean(),

      // Total products matching current filters.
      Product.countDocuments(filter),

      // Global non-archived product statistics.
      Product.countDocuments(statisticsFilter),

      Product.countDocuments({
        ...statisticsFilter,
        approvalStatus: "draft",
      }),

      Product.countDocuments({
        ...statisticsFilter,
        approvalStatus: "pending_review",
      }),

      Product.countDocuments({
        ...statisticsFilter,
        approvalStatus: "approved",
      }),

      Product.countDocuments({
        ...statisticsFilter,
        approvalStatus: "rejected",
      }),

      Product.countDocuments({
        ...statisticsFilter,
        approvalStatus: "approved",
        isActive: true,
        isAdminRestricted: false,
      }),

      Product.countDocuments({
        ...statisticsFilter,
        stock: {
          $gt: 0,
          $lte: LOW_STOCK_THRESHOLD,
        },
      }),

      Product.countDocuments({
        ...statisticsFilter,
        stock: 0,
      }),

      Product.countDocuments({
        ...ownershipFilter,
        isArchived: true,
      }),

      Product.countDocuments({
        ...statisticsFilter,
        isAdminRestricted: true,
      }),
    ]);

    const totalPages = Math.ceil(
      totalItems / limit
    );

    return res.status(200).json({
      success: true,

      message:
        "Vendor products retrieved successfully.",

      products,

      pagination: {
        currentPage: page,

        limit,

        totalItems,

        totalPages,

        hasNextPage:
          page < totalPages,

        hasPreviousPage:
          page > 1 && totalPages > 0,
      },

      statistics: {
        total: totalProducts,

        draft: draftProducts,

        pendingReview: pendingProducts,

        approved: approvedProducts,

        rejected: rejectedProducts,

        published: publishedProducts,

        lowStock: lowStockProducts,

        outOfStock: outOfStockProducts,

        archived: archivedProducts,

        restricted: restrictedProducts,
      },

      permissions: {
        canSell: context.eligibility.canSell,

        canCreateProduct:
          context.eligibility.canSell,
      },

      filters: {
        search,

        category,

        status,

        stock,

        publication,

        archived,

        sort,
      },

      configuration: {
        lowStockThreshold:
          LOW_STOCK_THRESHOLD,
      },
    });

  } catch (error) {
    console.error(
      "Get vendor products error:",
      error
    );

    return res.status(500).json({
      success: false,

      message:
        "Unable to retrieve vendor products.",
    });
  }
};

// GET /api/vendor/products/:productId
// Retrieve an individual owned product.
export const getVendorProductById = async (
  req: VendorRequest,
  res: Response
) => {
  try {
    if (!req.userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
    }

    if (req.role !== "vendor") {
      return res.status(403).json({
        success: false,
        message: "Vendor access required.",
      });
    }

    const context = req.vendorContext;

    if (!context) {
      return res.status(500).json({
        success: false,
        message: "Unable to verify vendor ownership.",
      });
    }

    const productId = req.params.productId;

    if (
      typeof productId !== "string" ||
      !productObjectIdPattern.test(productId)
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid product identifier.",
      });
    }

    // Retrieve only products owned by
    // the authenticated vendor.
    const product = await Product.findOne({
      _id: productId,

      ownershipType: "vendor",

      vendor: context.vendorId,
    })
      .select(vendorProductFields)
      .lean();

    // Do not disclose whether a product
    // belongs to another vendor.
    if (!product) {
      return res.status(404).json({
        success: false,
        message: "Product not found.",
      });
    }

    const canSell =
      context.eligibility.canSell;

    const isEditableStatus =
      product.approvalStatus === "draft" ||
      product.approvalStatus === "rejected";

    const isPendingReview =
      product.approvalStatus === "pending_review";

    const isApproved =
      product.approvalStatus === "approved";

    const isArchived =
      product.isArchived !== false;

    const isRestricted =
      product.isAdminRestricted !== false;

    const isPublished =
      product.isActive === true;

    const canModifyProduct =
  canSell &&
  !isArchived &&
  !isRestricted &&
  (
    isEditableStatus ||
    isApproved
  );

const canEditProduct = canModifyProduct;

const canUpdateStock = canModifyProduct;

const canArchiveProduct = canModifyProduct;

const canReturnToDraft =
  canModifyProduct &&
  (
    isApproved ||
    product.approvalStatus === "rejected"
  );

    const canManageImages =
      canSell &&
      !isArchived &&
      !isRestricted &&
      !isPublished &&
      isEditableStatus;

    const images = product.images ?? [];

    const imageAssets =
      product.imageAssets ?? [];

    // Evaluate product content readiness.
    const readiness =
      evaluateProductReadiness(product);

      // =========================================
      // Evaluate publication permissions
      // =========================================

      const publication =
        evaluateProductPublication(
          product,
          canSell
        );

    // Determine whether the product can enter
    // the administrative review process.
    const canSubmitForReview =
      canSell &&
      !isArchived &&
      !isRestricted &&
      !isPublished &&
      isEditableStatus &&
      readiness.isReady;

      const canPublish =
        publication.canPublish;

      const canUnpublish =
        publication.canUnpublish;

    // Calculate product inventory status.
    const inventoryStatus =
      product.stock === 0
        ? "out_of_stock"
        : product.stock <= LOW_STOCK_THRESHOLD
          ? "low_stock"
          : "in_stock";

    return res.status(200).json({
      success: true,

      message:
        "Vendor product retrieved successfully.",

      product: {
        ...product,

        images,

        imageAssets,
      },

      inventory: {
        status: inventoryStatus,

        lowStockThreshold:
          LOW_STOCK_THRESHOLD,
      },

      imageInformation: {
        totalImages: images.length,

        maximumImages: 5,

        remainingSlots:
          Math.max(0, 5 - images.length),
      },

      readiness,

      publication,

      permissions: {
        canSell,

        canEditProduct,

        canUpdateStock,

        canArchiveProduct,

        canReturnToDraft,

        canManageImages,

        canUploadImage:
          canManageImages && images.length < 5,

        canRemoveImage:
          canManageImages && imageAssets.length > 0,

        canSubmitForReview,

        canPublish,

        canUnpublish,
      },

      lifecycle: {
        isEditableStatus,

        isPendingReview,

        isApproved,

        isArchived,

        isRestricted,

        isPublished,
      },
    });

  } catch (error) {
    console.error(
      "Get vendor product details error:",
      error
    );

    return res.status(500).json({
      success: false,

      message:
        "Unable to retrieve product details.",
    });
  }
};