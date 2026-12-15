import { Response } from "express";

import type { QueryFilter } from "mongoose";

import Product from "../models/Product";
import Vendor from "../models/Vendor";

import type { IProduct } from "../models/Product";

import type {
  AuthRequest,
} from "../middleware/auth.middleware";

import {
  getAdminProductsQuerySchema,
} from "../validators/adminProduct.validator";

import type {
  GetAdminProductsQuery,
} from "../validators/adminProduct.validator";

import User from "../models/User";

import {
  evaluateProductReadiness,
} from "../utils/productReadiness";

import {
  evaluateVendorEligibility,
} from "../utils/vendorEligibility";

const LOW_STOCK_THRESHOLD = 10;

// Fields returned in the admin product catalogue.
const adminProductListFields =
  "_id ownershipType vendor name slug sku " +
  "category images price compareAtPrice stock " +
  "approvalStatus submittedAt reviewedAt " +
  "isActive isFeatured publishedAt " +
  "isAdminRestricted restrictedAt " +
  "isArchived archivedAt createdAt updatedAt __v";

// Vendor information required by administrators.
const vendorSummaryFields =
  "_id businessName contactName contactEmail " +
  "status commissionRate";

// Escape special regular expression characters.
const escapeSearch = (value: string): string => {
  return value.replace(
    /[.*+?^${}()|[\]\\]/g,
    "\\$&"
  );
};

// Convert sorting options into MongoDB sorting.
const getAdminProductSort = (
  sort: GetAdminProductsQuery["sort"]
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

// Marketplace-wide product statistics.
interface AdminProductStatistics {
  total: number;

  platformProducts: number;
  vendorProducts: number;

  draft: number;
  pendingReview: number;
  approved: number;
  rejected: number;

  published: number;
  unpublished: number;

  lowStock: number;
  outOfStock: number;

  restricted: number;
  archived: number;
}

// Default statistics when the collection is empty.
const emptyStatistics: AdminProductStatistics = {
  total: 0,

  platformProducts: 0,
  vendorProducts: 0,

  draft: 0,
  pendingReview: 0,
  approved: 0,
  rejected: 0,

  published: 0,
  unpublished: 0,

  lowStock: 0,
  outOfStock: 0,

  restricted: 0,
  archived: 0,
};

// GET /api/admin/products
// Retrieve marketplace-wide product listings.
// GET /api/admin/products/:productId
// Retrieve complete product information for
// administrative review and moderation.
export const getAdminProductById = async (
  req: AuthRequest,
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

    // Verify administrator role.
    if (req.role !== "admin") {
      return res.status(403).json({
        success: false,
        code: "ADMIN_ACCESS_REQUIRED",
        message: "Administrator access required.",
      });
    }

    const productId = req.params.productId;

    // Validate product identifier.
    if (
      typeof productId !== "string" ||
      !adminProductObjectIdPattern.test(productId)
    ) {
      return res.status(400).json({
        success: false,
        code: "INVALID_PRODUCT_ID",
        message: "Invalid product identifier.",
      });
    }

    // Retrieve the complete product.
    const product = await Product.findById(
      productId
    )
      .select(adminProductDetailsFields)
      .lean();

    if (!product) {
      return res.status(404).json({
        success: false,
        code: "PRODUCT_NOT_FOUND",
        message: "Product not found.",
      });
    }

    // Determine product ownership.
    const isVendorProduct =
      product.ownershipType === "vendor";

    const isPlatformProduct =
      product.ownershipType === "platform";

    // Retrieve vendor and administrator records.
    const [
      vendor,
      reviewedBy,
      restrictedBy,
    ] = await Promise.all([
      isVendorProduct && product.vendor
        ? Vendor.findById(product.vendor)
            .select(adminProductVendorFields)
            .lean()
        : Promise.resolve(null),

      product.reviewedBy
        ? User.findById(product.reviewedBy)
            .select(administratorSummaryFields)
            .lean()
        : Promise.resolve(null),

      product.restrictedBy
        ? User.findById(product.restrictedBy)
            .select(administratorSummaryFields)
            .lean()
        : Promise.resolve(null),
    ]);

    // Retrieve the account associated with
    // the product's vendor.
    const vendorAccount =
      vendor?.user
        ? await User.findById(vendor.user)
            .select(
              "_id name email role isActive createdAt"
            )
            .lean()
        : null;

    // Evaluate vendor selling eligibility.
    //
    // Platform products do not require
    // vendor selling eligibility.
    const vendorEligibility = vendor
      ? evaluateVendorEligibility(
          vendor,
          vendorAccount
        )
      : null;

    // Evaluate vendor product readiness.
    //
    // Existing platform products may use
    // different image metadata requirements.
    const readiness = isVendorProduct
      ? evaluateProductReadiness(product)
      : null;

    // Normalize image arrays.
    const images = product.images ?? [];

    const imageAssets =
      product.imageAssets ?? [];

    // Determine lifecycle states.
    const isDraft =
      product.approvalStatus === "draft";

    const isPendingReview =
      product.approvalStatus === "pending_review";

    const isApproved =
      product.approvalStatus === "approved";

    const isRejected =
      product.approvalStatus === "rejected";

    const isArchived =
      product.isArchived !== false;

    const isRestricted =
      product.isAdminRestricted !== false;

    const isPublished =
      product.isActive === true;

    // Verify that a valid submission exists.
    const hasValidSubmission =
      Boolean(product.submittedAt) &&
      Number.isFinite(
        new Date(
          product.submittedAt ?? 0
        ).getTime()
      );

    // Determine whether the vendor record
    // and associated account are available.
    const hasVendorProfile =
      Boolean(vendor);

    const hasVendorAccount =
      Boolean(
        vendorAccount &&
        vendorAccount.role === "vendor"
      );

    const isVendorEligible =
      vendorEligibility?.canSell === true;

    // Determine administrative permissions.
    //
    // Approval requires a valid vendor,
    // complete product information and a
    // pending administrative review.
    const canApprove =
      isVendorProduct &&
      isPendingReview &&
      hasValidSubmission &&
      !isArchived &&
      !isRestricted &&
      !isPublished &&
      isVendorEligible &&
      readiness?.isReady === true;

    // Administrators may reject a pending
    // product even if the vendor has become
    // suspended or otherwise ineligible.
    const canReject =
      isVendorProduct &&
      isPendingReview &&
      hasValidSubmission &&
      !isArchived &&
      !isPublished;

    // Administrative moderation permissions.
    const canRestrict =
      isVendorProduct &&
      !isArchived &&
      product.isAdminRestricted === false;

    const canRemoveRestriction =
      isVendorProduct &&
      !isArchived &&
      product.isAdminRestricted === true;

    // Calculate product inventory status.
    const inventoryStatus =
      product.stock === 0
        ? "out_of_stock"
        : product.stock <= LOW_STOCK_THRESHOLD
          ? "low_stock"
          : "in_stock";

    // Calculate product discount percentage.
    const discountPercentage =
      typeof product.compareAtPrice === "number" &&
      product.compareAtPrice > product.price &&
      product.compareAtPrice > 0
        ? Math.round(
            (
              (product.compareAtPrice -
                product.price) /
              product.compareAtPrice
            ) * 100
          )
        : 0;

    // Explain why a product cannot be approved.
    const approvalBlockers: {
      code: string;
      message: string;
    }[] = [];

    if (!isVendorProduct) {
      approvalBlockers.push({
        code: "PLATFORM_PRODUCT",
        message:
          "Platform-owned products do not use the vendor approval workflow.",
      });
    }

    if (!isPendingReview) {
      approvalBlockers.push({
        code: "PRODUCT_NOT_PENDING_REVIEW",
        message:
          "The product must be awaiting administrative review.",
      });
    }

    if (isArchived) {
      approvalBlockers.push({
        code: "PRODUCT_ARCHIVED",
        message:
          "Archived products cannot be approved.",
      });
    }

    if (isRestricted) {
      approvalBlockers.push({
        code: "PRODUCT_ADMIN_RESTRICTED",
        message:
          "Remove the administrative restriction before approving this product.",
      });
    }

    if (isPublished) {
      approvalBlockers.push({
        code: "PRODUCT_ALREADY_PUBLISHED",
        message:
          "Published products cannot enter this approval operation.",
      });
    }

    if (
      isPendingReview &&
      !hasValidSubmission
    ) {
      approvalBlockers.push({
        code: "INVALID_PRODUCT_SUBMISSION",
        message:
          "The product does not contain a valid submission timestamp.",
      });
    }

    if (
      isVendorProduct &&
      !hasVendorProfile
    ) {
      approvalBlockers.push({
        code: "VENDOR_PROFILE_NOT_FOUND",
        message:
          "The product's associated vendor profile is unavailable.",
      });
    }

    if (
      isVendorProduct &&
      hasVendorProfile &&
      !hasVendorAccount
    ) {
      approvalBlockers.push({
        code: "INVALID_VENDOR_ACCOUNT",
        message:
          "The vendor does not have a valid associated account.",
      });
    }

    if (
      isVendorProduct &&
      hasVendorProfile &&
      !isVendorEligible
    ) {
      approvalBlockers.push({
        code: "VENDOR_NOT_ELIGIBLE",
        message:
          "The vendor does not currently satisfy selling eligibility requirements.",
      });
    }

    if (
      isVendorProduct &&
      readiness?.isReady === false
    ) {
      approvalBlockers.push({
        code: "PRODUCT_NOT_READY",
        message:
          "The product does not satisfy all review requirements.",
      });
    }

    // Return complete administrative product details.
    return res.status(200).json({
      success: true,

      message:
        "Administrative product details retrieved successfully.",

      product: {
        ...product,

        images,

        imageAssets,

        vendor: vendor
          ? {
              ...vendor,
              user: vendorAccount,
            }
          : null,

        reviewedBy,

        restrictedBy,
      },

      pricing: {
        price: product.price,

        compareAtPrice:
          product.compareAtPrice ?? null,

        discountPercentage,

        currency: "INR",
      },

      inventory: {
        stock: product.stock,

        status: inventoryStatus,

        lowStockThreshold:
          LOW_STOCK_THRESHOLD,
      },

      imageInformation: {
        totalImages: images.length,

        maximumImages:
          isVendorProduct ? 5 : null,

        hasImages: images.length > 0,

        hasManagedImageAssets:
          imageAssets.length > 0,
      },

      vendorEligibility,

      readiness,

      review: {
        submittedAt:
          product.submittedAt ?? null,

        reviewedAt:
          product.reviewedAt ?? null,

        reviewedBy,

        rejectionReason:
          product.rejectionReason ?? null,

        hasValidSubmission,
      },

      restriction: {
        isRestricted,

        reason:
          product.restrictionReason ?? null,

        restrictedAt:
          product.restrictedAt ?? null,

        restrictedBy,
      },

      lifecycle: {
        isVendorProduct,

        isPlatformProduct,

        isDraft,

        isPendingReview,

        isApproved,

        isRejected,

        isArchived,

        isRestricted,

        isPublished,
      },

      permissions: {
        canApprove,

        canReject,

        canRestrict,

        canRemoveRestriction,
      },

      approvalBlockers,
    });

  } catch (error) {
    console.error(
      "Get admin product details error:",
      error
    );

    return res.status(500).json({
      success: false,

      code: "ADMIN_PRODUCT_RETRIEVAL_FAILED",

      message:
        "Unable to retrieve administrative product details.",
    });
  }
};

export const getAdminProducts = async (
  req: AuthRequest,
  res: Response
) => {
  try {
    // Verify authentication.
    if (!req.userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
    }

    // Verify administrative privileges.
    if (req.role !== "admin") {
      return res.status(403).json({
        success: false,
        message: "Administrator access required.",
      });
    }

    // Validate incoming query parameters.
    const validation =
      getAdminProductsQuerySchema.safeParse(
        req.query
      );

    if (!validation.success) {
      return res.status(400).json({
        success: false,

        code: "INVALID_PRODUCT_FILTERS",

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
      ownership,
      vendorId,
      restriction,
    } = validation.data;

    const skip = (page - 1) * limit;

    const filter: QueryFilter<IProduct> = {};

    // Archive filtering.
    if (archived === "exclude") {
      filter.isArchived = false;
    }

    if (archived === "only") {
      filter.isArchived = true;
    }

    // Ownership filtering.
    if (ownership !== "all") {
      filter.ownershipType = ownership;
    }

    // Filter products belonging to a specific vendor.
    if (vendorId) {
      filter.ownershipType = "vendor";
      filter.vendor = vendorId;
    }

    // Category filtering.
    if (category !== "all") {
      filter.category = category;
    }

    // Approval status filtering.
    if (status !== "all") {
      filter.approvalStatus = status;
    }

    // Search by name, SKU or slug.
    if (search) {
      const searchTerm = escapeSearch(search);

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
        {
          slug: {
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

    // Administrative restriction filtering.
    if (restriction === "restricted") {
      filter.isAdminRestricted = true;
    }

    if (restriction === "unrestricted") {
      filter.isAdminRestricted = false;
    }

    // Define conditions used by the statistics
    // aggregation pipeline.
    const nonArchived = {
      $eq: ["$isArchived", false],
    };

    const publishedCondition = {
      $and: [
        nonArchived,
        { $eq: ["$approvalStatus", "approved"] },
        { $eq: ["$isActive", true] },
        { $eq: ["$isAdminRestricted", false] },
      ],
    };

    // Retrieve products, matching count and
    // marketplace statistics concurrently.
    const [
      products,
      totalItems,
      statisticsResult,
    ] = await Promise.all([
      // Paginated catalogue results.
      Product.find(filter)
        .select(adminProductListFields)
        .populate({
          path: "vendor",
          model: Vendor,
          select: vendorSummaryFields,
        })
        .sort(getAdminProductSort(sort))
        .skip(skip)
        .limit(limit)
        .lean(),

      // Total products matching current filters.
      Product.countDocuments(filter),

      // Global marketplace statistics.
      Product.aggregate<AdminProductStatistics>([
        {
          $group: {
            _id: null,

            total: {
              $sum: {
                $cond: [
                  nonArchived,
                  1,
                  0,
                ],
              },
            },

            platformProducts: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      nonArchived,
                      {
                        $eq: [
                          "$ownershipType",
                          "platform",
                        ],
                      },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },

            vendorProducts: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      nonArchived,
                      {
                        $eq: [
                          "$ownershipType",
                          "vendor",
                        ],
                      },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },

            draft: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      nonArchived,
                      {
                        $eq: [
                          "$approvalStatus",
                          "draft",
                        ],
                      },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },

            pendingReview: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      nonArchived,
                      {
                        $eq: [
                          "$approvalStatus",
                          "pending_review",
                        ],
                      },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },

            approved: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      nonArchived,
                      {
                        $eq: [
                          "$approvalStatus",
                          "approved",
                        ],
                      },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },

            rejected: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      nonArchived,
                      {
                        $eq: [
                          "$approvalStatus",
                          "rejected",
                        ],
                      },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },

            published: {
              $sum: {
                $cond: [
                  publishedCondition,
                  1,
                  0,
                ],
              },
            },

            unpublished: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      nonArchived,
                      {
                        $not: [
                          publishedCondition,
                        ],
                      },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },

            lowStock: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      nonArchived,
                      {
                        $gt: ["$stock", 0],
                      },
                      {
                        $lte: [
                          "$stock",
                          LOW_STOCK_THRESHOLD,
                        ],
                      },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },

            outOfStock: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      nonArchived,
                      {
                        $eq: ["$stock", 0],
                      },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },

            restricted: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      nonArchived,
                      {
                        $eq: [
                          "$isAdminRestricted",
                          true,
                        ],
                      },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },

            archived: {
              $sum: {
                $cond: [
                  {
                    $eq: [
                      "$isArchived",
                      true,
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
          },
        },

        // Remove unnecessary aggregation identifier.
        {
          $project: {
            _id: 0,
          },
        },
      ]),
    ]);

    const statistics =
      statisticsResult[0] ?? emptyStatistics;

    const totalPages = Math.ceil(
      totalItems / limit
    );

    return res.status(200).json({
      success: true,

      message:
        "Marketplace products retrieved successfully.",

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

      statistics,

      filters: {
        search,

        category,

        status,

        stock,

        publication,

        archived,

        sort,

        ownership,

        vendorId: vendorId ?? null,

        restriction,
      },

      configuration: {
        lowStockThreshold:
          LOW_STOCK_THRESHOLD,
      },
    });

  } catch (error) {
    console.error(
      "Get admin products error:",
      error
    );

    return res.status(500).json({
      success: false,

      code: "ADMIN_PRODUCTS_RETRIEVAL_FAILED",

      message:
        "Unable to retrieve marketplace products.",
    });
  }
};
// Validate MongoDB ObjectId strings.
const adminProductObjectIdPattern =
  /^[a-fA-F0-9]{24}$/;

// Complete product fields for administrative review.
const adminProductDetailsFields =
  "_id ownershipType vendor name slug sku " +
  "description category images imageAssets " +
  "price compareAtPrice stock approvalStatus " +
  "submittedAt reviewedBy reviewedAt rejectionReason " +
  "isActive isFeatured publishedAt " +
  "isAdminRestricted restrictionReason " +
  "restrictedBy restrictedAt " +
  "isArchived archivedAt createdAt updatedAt __v";

// Complete vendor information required for review.
const adminProductVendorFields =
  "_id user businessName contactName " +
  "contactEmail contactPhone businessAddress " +
  "status commissionRate invitationAcceptedAt " +
  "reviewedAt rejectionReason suspensionReason " +
  "suspendedAt createdAt updatedAt";

// Basic administrator information.
const administratorSummaryFields =
  "_id name email role";