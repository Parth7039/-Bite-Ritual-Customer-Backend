import { z } from "zod";

import {
  getVendorProductsQuerySchema,
} from "./vendorProduct.validator";

import {
  productVersionSchema,
} from "./vendorProduct.validator";

// Administrator-specific product filters.
export const getAdminProductsQuerySchema =
  getVendorProductsQuerySchema
    .extend({
      ownership: z
        .enum([
          "all",
          "platform",
          "vendor",
        ])
        .default("all"),

      vendorId: z
        .string()
        .regex(
          /^[a-fA-F0-9]{24}$/,
          "Invalid vendor identifier."
        )
        .optional(),

      restriction: z
        .enum([
          "all",
          "restricted",
          "unrestricted",
        ])
        .default("all"),
    })
    .strict()
    .superRefine((data, context) => {
      // Platform products do not belong to vendors.
      if (
        data.ownership === "platform" &&
        data.vendorId
      ) {
        context.addIssue({
          code: "custom",
          path: ["vendorId"],
          message:
            "Vendor filtering cannot be combined with platform ownership.",
        });
      }
    });

// Validate administrative product approval.
export const approveAdminProductSchema = z
  .object({
    version: productVersionSchema,
  })
  .strict();

// Validate administrative product rejection.
export const rejectAdminProductSchema = z
  .object({
    version: productVersionSchema,

    reason: z
      .string()
      .trim()
      .min(
        10,
        "Rejection reason must contain at least 10 characters."
      )
      .max(
        1000,
        "Rejection reason cannot exceed 1000 characters."
      ),
  })
  .strict();

// Validate administrative product restriction.
export const restrictAdminProductSchema = z
  .object({
    version: productVersionSchema,

    reason: z
      .string()
      .trim()
      .min(
        10,
        "Restriction reason must contain at least 10 characters."
      )
      .max(
        1000,
        "Restriction reason cannot exceed 1000 characters."
      ),
  })
  .strict();

// Validate administrative restriction removal.
export const unrestrictAdminProductSchema = z
  .object({
    version: productVersionSchema,
  })
  .strict();

export type RestrictAdminProductInput = z.infer<
  typeof restrictAdminProductSchema
>;

export type UnrestrictAdminProductInput = z.infer<
  typeof unrestrictAdminProductSchema
>;

export type ApproveAdminProductInput = z.infer<
  typeof approveAdminProductSchema
>;

export type RejectAdminProductInput = z.infer<
  typeof rejectAdminProductSchema
>;

export type GetAdminProductsQuery = z.infer<
  typeof getAdminProductsQuerySchema
>;

