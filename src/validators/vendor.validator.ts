import { z } from "zod";

// Business address validation.
export const businessAddressSchema = z
  .object({
    addressLine1: z
      .string()
      .trim()
      .min(5, "Enter a valid address")
      .max(200),

    addressLine2: z
      .string()
      .trim()
      .max(200)
      .optional()
      .default(""),

    city: z
      .string()
      .trim()
      .min(2, "City is required")
      .max(100),

    state: z
      .string()
      .trim()
      .min(2, "State is required")
      .max(100),

    postalCode: z
      .string()
      .trim()
      .min(3, "Enter a valid postal code")
      .max(12)
      .regex(
        /^[A-Za-z0-9 -]+$/,
        "Invalid postal code"
      ),

    country: z
      .string()
      .trim()
      .min(2, "Country is required")
      .max(100),
  })
  .strict();

// Business name validation.
const businessNameSchema = z
  .string()
  .trim()
  .min(2, "Business name is required")
  .max(150);

// Contact name validation.
const contactNameSchema = z
  .string()
  .trim()
  .min(2, "Contact name is required")
  .max(80);

// Contact phone validation.
const contactPhoneSchema = z
  .string()
  .trim()
  .max(20)
  .regex(
    /^\+?[\d\s()-]+$/,
    "Invalid phone number"
  )
  .refine(
    (value) => {
      const digits = value.replace(/\D/g, "");

      return (
        digits.length >= 7 &&
        digits.length <= 15
      );
    },
    {
      message: "Enter a valid contact phone number",
    }
  );

// Update vendor profile validation.
// All top-level fields are optional because
// this endpoint uses PATCH.
export const updateVendorProfileSchema = z
  .object({
    businessName: businessNameSchema.optional(),

    contactName: contactNameSchema.optional(),

    contactPhone: contactPhoneSchema.optional(),

    businessAddress:
      businessAddressSchema.optional(),
  })
  .strict()
  .refine(
    (data) => Object.keys(data).length > 0,
    {
      message:
        "At least one profile field must be provided",
    }
  );

// Complete business profile validation.
// Used before submitting the application.
export const completeVendorProfileSchema = z.object({
  businessName: businessNameSchema,

  contactName: contactNameSchema,

  contactEmail: z
    .string()
    .trim()
    .email("Invalid contact email")
    .max(254),

  contactPhone: contactPhoneSchema,

  businessAddress: businessAddressSchema,
});

export type UpdateVendorProfileInput = z.infer<
  typeof updateVendorProfileSchema
>;