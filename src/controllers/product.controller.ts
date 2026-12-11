import { Request, Response } from "express";
import Product, { ProductCategory } from "../models/Product";

// Supported product categories.
const productCategories: ProductCategory[] = [
  "toothpaste",
  "toothbrush",
  "tongue-care",
  "bundles",
];

// Temporary public visibility rules.
//
// Vendor products will be included after
// vendor eligibility enforcement is implemented.
const publicProductFilter: Record<string, unknown> = {
  ownershipType: "platform",
  $or: [{ vendor: null }, { vendor: { $exists: false } }],
  isActive: true,
  approvalStatus: "approved",
  isArchived: false,
  isAdminRestricted: false,
};

// Expose only customer-facing product fields.
const publicProductFields =
  "_id name slug description category images " +
  "price compareAtPrice stock isActive isFeatured " +
  "createdAt updatedAt";

// Escape regex special characters.
const escapeRegex = (value: string): string => {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
};

// GET /api/products
export const getProducts = async (req: Request, res: Response) => {
  try {
    const { category, featured, search } = req.query;

    const filter: Record<string, unknown> = {
      ...publicProductFilter,
    };

    // Category filtering.
    if (category !== undefined) {
      if (
        typeof category !== "string" ||
        !productCategories.includes(category as ProductCategory)
      ) {
        return res.status(400).json({
          success: false,
          message: "Invalid product category.",
        });
      }

      filter.category = category;
    }

    // Featured product filtering.
    if (featured !== undefined) {
      if (featured !== "true" && featured !== "false") {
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
      if (typeof search !== "string" || search.trim().length > 100) {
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

    const products = await Product.find(filter)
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
    console.error("Get products error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to fetch products.",
    });
  }
};

// GET /api/products/:slug
export const getProductBySlug = async (req: Request, res: Response) => {
  try {
    const rawSlug = req.params.slug;

    if (typeof rawSlug !== "string" || !rawSlug.trim() || rawSlug.length > 250) {
      return res.status(400).json({
        success: false,
        message: "Invalid product slug.",
      });
    }

    const normalizedSlug = rawSlug.trim().toLowerCase();

    const product = await Product.findOne({
      ...publicProductFilter,
      slug: normalizedSlug,
    })
      .select(publicProductFields)
      .lean();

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
    const err = error as { name?: string; message?: string; stack?: string };
    console.error("Get product error:", {
      name: err?.name,
      message: err?.message,
      stack: err?.stack,
    });

    return res.status(500).json({
      success: false,
      message: "Unable to fetch product.",
    });
  }
};