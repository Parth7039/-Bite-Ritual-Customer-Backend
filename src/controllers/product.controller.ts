import { Request, Response } from "express";

import type { QueryFilter } from "mongoose";

import Product from "../models/Product";

import type {
  IProduct,
  ProductCategory,
} from "../models/Product";

import {
  buildPublicProductFilter,
} from "../utils/publicProductVisibility";

// Supported product categories.

const productCategories: ProductCategory[] = [
  "toothpaste",
  "toothbrush",
  "tongue-care",
  "bundles",
];

// Generate public catalogue visibility rules.
//
// Vendor products are enabled through an
// environment variable.

const getPublicProductFilter = async () => {
  return buildPublicProductFilter({
    includeVendorProducts:
      process.env.PUBLIC_VENDOR_CATALOGUE_ENABLED ===
      "true",
  });
};

// Expose only customer-facing product fields.

const publicProductFields =
  "_id name slug description category images " +
  "price compareAtPrice stock isActive isFeatured " +
  "ownershipType createdAt updatedAt";

// Escape regex special characters.

const escapeRegex = (value: string): string => {
  return value.replace(
    /[.*+?^${}()|[\]\\]/g,
    "\\$&"
  );
};

// =========================================
// GET /api/products
// =========================================

export const getProducts = async (
  req: Request,
  res: Response
) => {
  try {
    const {
      category,
      featured,
      search,
    } = req.query;

    const filter: QueryFilter<IProduct> = {};

    // Category filtering.

    if (category !== undefined) {
      if (
        typeof category !== "string" ||
        !productCategories.includes(
          category as ProductCategory
        )
      ) {
        return res.status(400).json({
          success: false,

          message: "Invalid product category.",
        });
      }

      filter.category =
        category as ProductCategory;
    }

    // Featured product filtering.

    if (featured !== undefined) {
      if (
        featured !== "true" &&
        featured !== "false"
      ) {
        return res.status(400).json({
          success: false,

          message: "Invalid featured filter.",
        });
      }

      if (featured === "true") {
        filter.isFeatured = true;
      }
    }

    // Product search.

    if (search !== undefined) {
      if (
        typeof search !== "string" ||
        search.trim().length > 100
      ) {
        return res.status(400).json({
          success: false,

          message: "Invalid product search.",
        });
      }

      const searchTerm = search.trim();

      if (searchTerm) {
        filter.name = {
          $regex: escapeRegex(searchTerm),

          $options: "i",
        };
      }
    }

    // Retrieve current public visibility rules.
    //
    // This includes eligible vendor IDs when the
    // marketplace catalogue is enabled.

    const visibilityFilter =
      await getPublicProductFilter();

    // Combine visibility and search filters.

    const combinedFilter: QueryFilter<IProduct> = {
      $and: [
        visibilityFilter,
        filter,
      ],
    };

    // Retrieve publicly visible products.

    const products = await Product.find(
      combinedFilter
    )
      .select(publicProductFields)

      .sort({
        createdAt: -1,

        _id: -1,
      })

      .lean();

    return res.status(200).json({
      success: true,

      count: products.length,

      products,
    });

  } catch (error: unknown) {
    console.error(
      "Get products error:",
      error
    );

    return res.status(500).json({
      success: false,

      message: "Unable to fetch products.",
    });
  }
};

// =========================================
// GET /api/products/:slug
// =========================================

export const getProductBySlug = async (
  req: Request,
  res: Response
) => {
  try {
    const rawSlug = req.params.slug;

    // Validate product slug.

    if (
      typeof rawSlug !== "string" ||
      !rawSlug.trim() ||
      rawSlug.length > 250
    ) {
      return res.status(400).json({
        success: false,

        message: "Invalid product slug.",
      });
    }

    const normalizedSlug =
      rawSlug.trim().toLowerCase();

    // Use the same visibility rules as the
    // public product listing.

    const visibilityFilter =
      await getPublicProductFilter();

    const filter: QueryFilter<IProduct> = {
      $and: [
        visibilityFilter,

        {
          slug: normalizedSlug,
        },
      ],
    };

    const product = await Product.findOne(
      filter
    )
      .select(publicProductFields)
      .lean();

    // Hidden or unavailable products must not
    // be accessible through their direct URL.

    if (!product) {
      return res.status(404).json({
        success: false,

        message: "Product not found.",
      });
    }

    return res.status(200).json({
      success: true,

      product,
    });

  } catch (error: unknown) {
    console.error(
      "Get product error:",
      error
    );

    return res.status(500).json({
      success: false,

      message: "Unable to fetch product.",
    });
  }
};