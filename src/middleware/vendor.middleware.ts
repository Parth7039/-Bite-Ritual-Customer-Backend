import {
  Response,
  NextFunction,
} from "express";

import { Types } from "mongoose";

import Vendor from "../models/Vendor";
import User from "../models/User";

import {
  AuthRequest,
} from "./auth.middleware";

import {
  evaluateVendorEligibility,
  vendorRestrictionMessages,
} from "../utils/vendorEligibility";

import type {
  VendorEligibilityResult,
} from "../utils/vendorEligibility";

// Vendor information attached to the request.
export interface VendorRequestContext {
  vendorId: string;

  businessName: string;

  status: string;

  commissionRate: number | null;

  eligibility: VendorEligibilityResult;
}

// Extended authenticated vendor request.
export interface VendorRequest extends AuthRequest {
  vendorContext?: VendorRequestContext;
}

// Retrieve the business profile belonging to
// the authenticated vendor account.
export const requireVendorProfile = async (
  req: VendorRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    // Verify authentication.
    if (!req.userId) {
      return res.status(401).json({
        success: false,

        message: "Authentication required.",
      });
    }

    // Verify the authenticated role.
    if (req.role !== "vendor") {
      return res.status(403).json({
        success: false,

        message: "Vendor access required.",
      });
    }

    if (
      !Types.ObjectId.isValid(req.userId)
    ) {
      return res.status(401).json({
        success: false,

        message: "Invalid authenticated account.",
      });
    }

    // Retrieve the associated vendor profile.
    //
    // Never accept a vendor ID supplied
    // by the client for ownership resolution.
    const vendor = await Vendor.findOne({
      user: req.userId,
    })
      .select(
        "user businessName contactName " +
        "contactEmail contactPhone " +
        "businessAddress status commissionRate " +
        "invitationAcceptedAt"
      )
      .lean();

    if (!vendor) {
      return res.status(404).json({
        success: false,

        code: "VENDOR_PROFILE_NOT_FOUND",

        message: "Vendor business profile not found.",
      });
    }

    // Verify the associated account still exists
    // and remains an active vendor account.
    const account = await User.findById(
      vendor.user
    )
      .select("role isActive")
      .lean();

    if (
      !account ||
      account.role !== "vendor"
    ) {
      return res.status(403).json({
        success: false,

        code: "INVALID_VENDOR_ACCOUNT",

        message: "Invalid associated vendor account.",
      });
    }

    if (account.isActive !== true) {
      return res.status(403).json({
        success: false,

        code: "INACTIVE_VENDOR_ACCOUNT",

        message: "Your vendor account is inactive.",
      });
    }

    // Evaluate selling requirements.
    const eligibility =
      evaluateVendorEligibility(
        vendor,
        account
      );

    // Attach server-resolved vendor context.
    req.vendorContext = {
      vendorId: String(vendor._id),

      businessName: vendor.businessName,

      status: vendor.status,

      commissionRate:
        vendor.commissionRate ?? null,

      eligibility,
    };

    return next();

  } catch (error) {
    console.error(
      "Vendor profile middleware error:",
      error
    );

    return res.status(500).json({
      success: false,

      message:
        "Unable to verify vendor business information.",
    });
  }
};

// Restrict selling operations to eligible vendors.
//
// Must be registered after requireVendorProfile.
export const requireVendorSellingEligibility = (
  req: VendorRequest,
  res: Response,
  next: NextFunction
) => {
  const context = req.vendorContext;

  // Missing context means the middleware chain
  // has not been configured correctly.
  if (!context) {
    console.error(
      "Vendor eligibility middleware invoked without vendor context."
    );

    return res.status(500).json({
      success: false,

      message:
        "Unable to verify vendor selling eligibility.",
    });
  }

  const eligibility = context.eligibility;

  if (!eligibility.canSell) {
    const restrictions =
      eligibility.restrictions.map(
        (restriction) => ({
          code: restriction,

          message:
            vendorRestrictionMessages[restriction],
        })
      );

    return res.status(403).json({
      success: false,

      code: "VENDOR_SELLING_RESTRICTED",

      message:
        "Your business is not currently eligible to perform this selling operation.",

      restrictions,
    });
  }

  return next();
};