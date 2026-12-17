import { z } from "zod";

// Supported product categories.
export const productCategorySchema = z.enum([
  "toothpaste",
  "toothbrush",
  "tongue-care",
  "bundles",
]);

// Validate monetary values with a maximum
// of two decimal places.
export const productPriceSchema = z
  .number()
  .finite()
  .min(0, "Price cannot be negative.")
  .refine(
    (value) => {
      const scaled = value * 100;

      return (
        Number.isSafeInteger(Math.round(scaled)) &&
        Math.abs(scaled - Math.round(scaled)) < 1e-8
      );
    },
    {
      message:
        "Price must be a valid monetary value with a maximum of two decimal places.",
    }
  );

// Vendor product SKU validation.
export const productSkuSchema = z
  .string()
  .trim()
  .min(2, "SKU must contain at least 2 characters.")
  .max(80, "SKU cannot exceed 80 characters.")
  .transform((value) => value.toUpperCase())
  .refine(
    (value) => /^[A-Z0-9_-]+$/.test(value),
    {
      message:
        "SKU can only contain letters, numbers, hyphens and underscores.",
    }
  );

// Product inventory validation.
export const productStockSchema = z
  .number()
  .int("Stock must be a whole number.")
  .min(0, "Stock cannot be negative.")
  .max(
    Number.MAX_SAFE_INTEGER,
    "Stock quantity exceeds the supported limit."
  );

// Product creation request.
export const createVendorProductSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(2, "Product name must contain at least 2 characters.")
      .max(200, "Product name cannot exceed 200 characters."),

    sku: productSkuSchema,

    description: z
      .string()
      .trim()
      .min(1, "Product description is required.")
      .max(
        10000,
        "Product description cannot exceed 10000 characters."
      ),

    category: productCategorySchema,

    price: productPriceSchema,

    compareAtPrice: productPriceSchema.optional(),

    stock: productStockSchema.default(0),
  })
  .strict()
  .superRefine((data, context) => {
    if (
      data.compareAtPrice !== undefined &&
      data.compareAtPrice <= data.price
    ) {
      context.addIssue({
        code: "custom",
        path: ["compareAtPrice"],
        message:
          "Comparison price must be greater than the selling price.",
      });
    }
  });

export type CreateVendorProductInput = z.infer<
  typeof createVendorProductSchema
>;

// Product approval status filter.
export const productApprovalStatusSchema = z.enum([
  "draft",
  "pending_review",
  "approved",
  "rejected",
]);

// Vendor product sorting options.
export const vendorProductSortSchema = z.enum([
  "newest",
  "oldest",
  "name_asc",
  "name_desc",
  "price_low",
  "price_high",
  "stock_low",
  "stock_high",
  "recently_updated",
]);

// Validate vendor product listing query parameters.
export const getVendorProductsQuerySchema = z
  .object({
    page: z
  .string()
  .regex(/^[1-9]\d{0,5}$/)
  .transform(Number)
  .default(1),

limit: z
  .string()
  .regex(/^[1-9]\d?$/)
  .transform(Number)
  .refine((value) => value <= 50, {
    message: "Maximum page size is 50.",
  })
  .default(10),

    search: z
      .string()
      .trim()
      .max(100)
      .default(""),

    category: z
      .enum([
        "all",
        "toothpaste",
        "toothbrush",
        "tongue-care",
        "bundles",
      ])
      .default("all"),

    status: z
      .enum([
        "all",
        "draft",
        "pending_review",
        "approved",
        "rejected",
      ])
      .default("all"),

    stock: z
      .enum([
        "all",
        "in_stock",
        "low_stock",
        "out_of_stock",
      ])
      .default("all"),

    publication: z
      .enum([
        "all",
        "published",
        "unpublished",
      ])
      .default("all"),

    archived: z
      .enum([
        "exclude",
        "include",
        "only",
      ])
      .default("exclude"),

    sort: vendorProductSortSchema.default("newest"),
  })
  .strict();

export type GetVendorProductsQuery = z.infer<
  typeof getVendorProductsQuerySchema
>;

// Product document version for concurrency protection.
export const productVersionSchema = z
  .number()
  .int()
  .min(0)
  .max(Number.MAX_SAFE_INTEGER);

// Validate product information updates.
export const updateVendorProductSchema = z
  .object({
    version: productVersionSchema,

    name: z
      .string()
      .trim()
      .min(2)
      .max(200)
      .optional(),

    sku: productSkuSchema.optional(),

    description: z
      .string()
      .trim()
      .min(1)
      .max(10000)
      .optional(),

    category: productCategorySchema.optional(),

    price: productPriceSchema.optional(),

    compareAtPrice: productPriceSchema
      .nullable()
      .optional(),

    // Explicitly return an approved or rejected
    // product to draft for further editing.
    returnToDraft: z.literal(true).optional(),
  })
  .strict()
  .superRefine((data, context) => {
    const { version, ...updates } = data;

    if (Object.keys(updates).length === 0) {
      context.addIssue({
        code: "custom",
        message: "Provide at least one product update.",
      });
    }

    if (
      data.price !== undefined &&
      data.compareAtPrice !== undefined &&
      data.compareAtPrice !== null &&
      data.compareAtPrice <= data.price
    ) {
      context.addIssue({
        code: "custom",
        path: ["compareAtPrice"],
        message:
          "Comparison price must be greater than the selling price.",
      });
    }
  });

// Validate inventory updates.
export const updateVendorProductStockSchema = z
  .object({
    version: productVersionSchema,

    stock: productStockSchema,
  })
  .strict();

// Validate archive request.
export const archiveVendorProductSchema = z
  .object({
    version: productVersionSchema,
  })
  .strict();

export type UpdateVendorProductInput = z.infer<
  typeof updateVendorProductSchema
>;

export type UpdateVendorProductStockInput = z.infer<
  typeof updateVendorProductStockSchema
>;

export type ArchiveVendorProductInput = z.infer<
  typeof archiveVendorProductSchema
>;

// Validate product submission request.
export const submitVendorProductSchema = z
  .object({
    version: productVersionSchema,
  })
  .strict();

export type SubmitVendorProductInput = z.infer<
  typeof submitVendorProductSchema
>;

// =========================================
// Publish vendor product
// =========================================

export const publishVendorProductSchema = z
  .object({
    version: productVersionSchema,
  })
  .strict();

// =========================================
// Unpublish vendor product
// =========================================

export const unpublishVendorProductSchema = z
  .object({
    version: productVersionSchema,
  })
  .strict();

// =========================================
// Publication payload types
// =========================================

export type PublishVendorProductInput =
  z.infer<typeof publishVendorProductSchema>;

export type UnpublishVendorProductInput =
  z.infer<typeof unpublishVendorProductSchema>;