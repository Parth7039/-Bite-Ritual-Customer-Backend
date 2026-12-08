import { Response } from "express";

import Vendor from "../models/Vendor";

import { AuthRequest } from "../middleware/auth.middleware";

// GET /api/vendor/profile
// Retrieve the authenticated vendor's business profile.
export const getVendorProfile = async (
  req: AuthRequest,
  res: Response
) => {
  try {
    // Verify authenticated user ID.
    if (!req.userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    // Retrieve the vendor associated with
    // the authenticated user account.
    const vendor = await Vendor.findOne({
      user: req.userId,
    })
      .select(
        "user businessName contactName contactEmail " +
        "contactPhone businessAddress status " +
        "commissionRate rejectionReason reviewedAt " +
        "invitationAcceptedAt createdAt updatedAt"
      )
      .populate(
        "user",
        "name email role isActive createdAt"
      )
      .lean();

    // Check whether a vendor profile exists.
    if (!vendor) {
      return res.status(404).json({
        success: false,
        message: "Vendor profile not found",
      });
    }

    // Determine invitation acceptance.
    const hasAcceptedInvitation = Boolean(
      vendor.invitationAcceptedAt
    );

    // Determine whether business information
    // has been provided.
    const hasBusinessAddress = Boolean(
      vendor.businessAddress?.addressLine1 &&
      vendor.businessAddress?.city &&
      vendor.businessAddress?.state &&
      vendor.businessAddress?.postalCode &&
      vendor.businessAddress?.country
    );

    // Determine whether business profile is complete.
    const isBusinessProfileComplete = Boolean(
      vendor.businessName?.trim() &&
      vendor.contactName?.trim() &&
      vendor.contactEmail?.trim() &&
      vendor.contactPhone?.trim() &&
      hasBusinessAddress
    );

    // Determine onboarding submission status.
    const isOnboardingSubmitted =
      hasAcceptedInvitation &&
      [
        "pending_review",
        "approved",
        "rejected",
        "suspended",
      ].includes(vendor.status);

    // Determine administrative approval.
    const isApproved =
      vendor.status === "approved";

    // Determine whether the vendor can submit
    // their business profile for review.
    const canSubmitOnboarding =
      hasAcceptedInvitation &&
      isBusinessProfileComplete &&
      vendor.status === "invited";

    // Determine selling eligibility.
    const canSell =
      hasAcceptedInvitation &&
      isBusinessProfileComplete &&
      isApproved &&
      vendor.user?.role === "vendor" &&
      vendor.user?.isActive === true;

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
      },

      permissions: {
        canSubmitOnboarding,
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