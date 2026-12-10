import { Response } from "express";

import Vendor from "../models/Vendor";

import { AuthRequest } from "../middleware/auth.middleware";

import {
  updateVendorProfileSchema,
  completeVendorProfileSchema,
} from "../validators/vendor.validator";

// Fields that can be returned to the vendor.
const vendorProfileFields =
  "user businessName contactName contactEmail " +
  "contactPhone businessAddress status " +

  "commissionRate commissionUpdatedAt " +
  "commissionUpdateReason " +

  "rejectionReason reviewedAt " +

  "suspensionReason suspendedAt " +
  "reactivationReason reactivatedAt " +

  "invitationAcceptedAt createdAt updatedAt";

// GET /api/vendor/profile
// Retrieve the authenticated vendor's business profile.
export const getVendorProfile = async (
  req: AuthRequest,
  res: Response
) => {
  try {
    if (!req.userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    const vendor = await Vendor.findOne({
      user: req.userId,
    })
      .select(vendorProfileFields)
      .populate(
        "user",
        "name email role isActive createdAt"
      )
      .lean();

    if (!vendor) {
      return res.status(404).json({
        success: false,
        message: "Vendor profile not found",
      });
    }

    const hasAcceptedInvitation = Boolean(
      vendor.invitationAcceptedAt
    );

    const hasBusinessAddress = Boolean(
      vendor.businessAddress?.addressLine1 &&
      vendor.businessAddress?.city &&
      vendor.businessAddress?.state &&
      vendor.businessAddress?.postalCode &&
      vendor.businessAddress?.country
    );

    // Use the same validation rules as submission.
    const profileValidation =
      completeVendorProfileSchema.safeParse({
        businessName: vendor.businessName,
        contactName: vendor.contactName,
        contactEmail: vendor.contactEmail,
        contactPhone: vendor.contactPhone,

        businessAddress: vendor.businessAddress
          ? {
              addressLine1:
                vendor.businessAddress.addressLine1,

              addressLine2:
                vendor.businessAddress.addressLine2,

              city:
                vendor.businessAddress.city,

              state:
                vendor.businessAddress.state,

              postalCode:
                vendor.businessAddress.postalCode,

              country:
                vendor.businessAddress.country,
            }
          : undefined,
      });

    const isBusinessProfileComplete =
      profileValidation.success;

    const isOnboardingSubmitted =
      hasAcceptedInvitation &&
      [
        "pending_review",
        "approved",
        "rejected",
        "suspended",
      ].includes(vendor.status);

    const isApproved =
      vendor.status === "approved";

    const hasCompletedApproval =
      vendor.status === "approved" ||
      (
        vendor.status === "suspended" &&
        Boolean(vendor.reviewedAt)
      );

    const hasActiveAccount =
      vendor.user?.role === "vendor" &&
      vendor.user?.isActive === true;

    const canEditProfile =
      hasAcceptedInvitation &&
      hasActiveAccount &&
      vendor.status === "invited";

    const canSubmitOnboarding =
      canEditProfile &&
      isBusinessProfileComplete;

    // Verify that a valid marketplace commission
// has been configured for this vendor.
const hasConfiguredCommission =
  typeof vendor.commissionRate === "number" &&
  Number.isFinite(vendor.commissionRate) &&
  vendor.commissionRate >= 0 &&
  vendor.commissionRate <= 100 &&
  Math.abs(
    vendor.commissionRate * 100 -
      Math.round(vendor.commissionRate * 100)
  ) < 1e-8;

// Vendor must satisfy every selling requirement.
const canSell =
  hasAcceptedInvitation &&
  isBusinessProfileComplete &&
  isApproved &&
  hasActiveAccount &&
  hasConfiguredCommission;

    return res.status(200).json({
      success: true,

      message:
        "Vendor profile retrieved successfully",

      vendor,

      onboarding: {
        hasAcceptedInvitation,
        hasBusinessAddress,
        isBusinessProfileComplete,
        isOnboardingSubmitted,
        isApproved,
        hasCompletedApproval,
      },

      permissions: {
        canEditProfile,
        canSubmitOnboarding,
        hasConfiguredCommission,
        canSell,
      },
    });
  } catch (error) {
    console.error(
      "Get vendor profile error:",
      error
    );

    return res.status(500).json({
      success: false,
      message:
        "Unable to retrieve vendor profile",
    });
  }
};

// PATCH /api/vendor/profile
// Update the authenticated vendor's business information.
export const updateVendorProfile = async (
  req: AuthRequest,
  res: Response
) => {
  try {
    if (!req.userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    // Validate incoming request.
    const validation =
      updateVendorProfileSchema.safeParse(
        req.body
      );

    if (!validation.success) {
      return res.status(400).json({
        success: false,

        message:
          "Invalid business profile information",

        errors:
          validation.error.flatten().fieldErrors,

        formErrors:
          validation.error.flatten().formErrors,
      });
    }

    // Retrieve the authenticated vendor.
    const vendor = await Vendor.findOne({
      user: req.userId,
    })
      .select(
        "status invitationAcceptedAt"
      )
      .lean();

    if (!vendor) {
      return res.status(404).json({
        success: false,
        message: "Vendor profile not found",
      });
    }

    // Invitation acceptance is mandatory.
    if (!vendor.invitationAcceptedAt) {
      return res.status(403).json({
        success: false,

        message:
          "You must accept your invitation before updating your business profile",
      });
    }

    // Restrict editing after application submission.
    if (vendor.status !== "invited") {
      return res.status(409).json({
        success: false,

        message:
          "Your business profile cannot be edited in its current status",
      });
    }

    // Only validated, permitted fields are used.
    const updates = validation.data;

    // Atomically update the profile only if
    // the vendor is still eligible to edit it.
    const updatedVendor =
      await Vendor.findOneAndUpdate(
        {
          _id: vendor._id,

          user: req.userId,

          status: "invited",

          invitationAcceptedAt: {
            $type: "date",
          },
        },
        {
          $set: updates,

          // Increment version for concurrent
          // submission protection.
          $inc: {
            __v: 1,
          },
        },
        {
          new: true,
          runValidators: true,
        }
      )
        .select(vendorProfileFields)
        .lean();

    if (!updatedVendor) {
      return res.status(409).json({
        success: false,

        message:
          "Your vendor profile changed. Please refresh and try again.",
      });
    }

    return res.status(200).json({
      success: true,

      message:
        "Business profile updated successfully",

      vendor: updatedVendor,
    });
  } catch (error) {
    console.error(
      "Update vendor profile error:",
      error
    );

    return res.status(500).json({
      success: false,

      message:
        "Unable to update business profile",
    });
  }
};

// POST /api/vendor/onboarding/submit
// Submit the completed business profile for admin review.
export const submitVendorOnboarding = async (
  req: AuthRequest,
  res: Response
) => {
  try {
    if (!req.userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    // Submission does not accept editable fields.
    if (
      req.body !== undefined &&
      (
        req.body === null ||
        typeof req.body !== "object" ||
        Array.isArray(req.body) ||
        Object.keys(req.body).length > 0
      )
    ) {
      return res.status(400).json({
        success: false,

        message:
          "Save your business information before submitting the application",
      });
    }

    // Retrieve the vendor and its current version.
    const vendor = await Vendor.findOne({
      user: req.userId,
    })
      .select(
        "businessName contactName contactEmail " +
        "contactPhone businessAddress status " +
        "invitationAcceptedAt __v"
      )
      .lean();

    if (!vendor) {
      return res.status(404).json({
        success: false,
        message: "Vendor profile not found",
      });
    }

    // Verify invitation acceptance.
    if (!vendor.invitationAcceptedAt) {
      return res.status(403).json({
        success: false,

        message:
          "You must accept your invitation before submitting your application",
      });
    }

    // Prevent repeated submissions.
    if (vendor.status === "pending_review") {
      return res.status(409).json({
        success: false,

        message:
          "Your application has already been submitted and is awaiting review",
      });
    }

    // Only invited vendors may submit.
    if (vendor.status !== "invited") {
      return res.status(409).json({
        success: false,

        message:
          "Your application cannot be submitted in its current status",
      });
    }

    // Validate the complete stored business profile.
    const validation =
      completeVendorProfileSchema.safeParse({
        businessName: vendor.businessName,

        contactName: vendor.contactName,

        contactEmail: vendor.contactEmail,

        contactPhone: vendor.contactPhone,

        businessAddress: vendor.businessAddress
          ? {
              addressLine1:
                vendor.businessAddress.addressLine1,

              addressLine2:
                vendor.businessAddress.addressLine2,

              city:
                vendor.businessAddress.city,

              state:
                vendor.businessAddress.state,

              postalCode:
                vendor.businessAddress.postalCode,

              country:
                vendor.businessAddress.country,
            }
          : undefined,
      });

    if (!validation.success) {
      return res.status(400).json({
        success: false,

        message:
          "Please complete all required business information before submitting your application",

        errors:
          validation.error.flatten().fieldErrors,
      });
    }

    // Atomically change vendor status.
    // Version check prevents submitting information
    // that changed after validation.
    const submittedVendor =
      await Vendor.findOneAndUpdate(
        {
          _id: vendor._id,

          user: req.userId,

          status: "invited",

          invitationAcceptedAt: {
            $type: "date",
          },

          __v:
            typeof vendor.__v === "number"
              ? vendor.__v
              : { $exists: false },
        },
        {
          $set: {
            status: "pending_review",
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
        .select(vendorProfileFields)
        .lean();

    if (!submittedVendor) {
      return res.status(409).json({
        success: false,

        message:
          "Your profile changed during submission. Please refresh and try again.",
      });
    }

    return res.status(200).json({
      success: true,

      message:
        "Your business application has been submitted successfully and is awaiting administrative review",

      vendor: submittedVendor,
    });
  } catch (error) {
    console.error(
      "Submit vendor onboarding error:",
      error
    );

    return res.status(500).json({
      success: false,

      message:
        "Unable to submit business application",
    });
  }
};