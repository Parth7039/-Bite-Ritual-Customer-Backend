import { z } from "zod";

// Vendor approval validation.
export const approveVendorSchema = z
  .object({})
  .strict();

// Vendor rejection validation.
export const rejectVendorSchema = z
  .object({
    rejectionReason: z
      .string()
      .trim()
      .min(
        10,
        "Rejection reason must contain at least 10 characters"
      )
      .max(
        1000,
        "Rejection reason cannot exceed 1000 characters"
      ),
  })
  .strict();

// Vendor suspension validation.
export const suspendVendorSchema = z
  .object({
    suspensionReason: z
      .string()
      .trim()
      .min(
        10,
        "Suspension reason must contain at least 10 characters"
      )
      .max(
        1000,
        "Suspension reason cannot exceed 1000 characters"
      ),
  })
  .strict();

// Vendor reactivation validation.
export const reactivateVendorSchema = z
  .object({
    reactivationReason: z
      .string()
      .trim()
      .min(
        10,
        "Reactivation reason must contain at least 10 characters"
      )
      .max(
        1000,
        "Reactivation reason cannot exceed 1000 characters"
      ),
  })
  .strict();

export type RejectVendorInput = z.infer<
  typeof rejectVendorSchema
>;

export type SuspendVendorInput = z.infer<
  typeof suspendVendorSchema
>;

export type ReactivateVendorInput = z.infer<
  typeof reactivateVendorSchema
>;

// Vendor commission configuration validation.
export const updateVendorCommissionSchema = z
  .object({
    commissionRate: z
      .number()
      .finite()
      .min(
        0,
        "Commission rate cannot be below 0%"
      )
      .max(
        100,
        "Commission rate cannot exceed 100%"
      )
      .refine(
        (value) => {
          const scaled = value * 100;

          return (
            Math.abs(
              scaled - Math.round(scaled)
            ) < 1e-8
          );
        },
        {
          message:
            "Commission rate must contain a maximum of two decimal places",
        }
      ),

    commissionUpdateReason: z
      .string()
      .trim()
      .min(
        10,
        "Commission update reason must contain at least 10 characters"
      )
      .max(
        1000,
        "Commission update reason cannot exceed 1000 characters"
      ),
  })
  .strict();

export type UpdateVendorCommissionInput =
  z.infer<typeof updateVendorCommissionSchema>;