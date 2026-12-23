
import { Request, Response } from "express";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import { randomBytes } from "crypto";
import { z } from "zod";

import User from "../models/User";
import Vendor from "../models/Vendor";
import { AuthRequest } from "../middleware/auth.middleware";

import { generateVendorInvitation } from "../utils/vendorInvitation";
import { sendVendorInvitationEmail } from "../services/email.service";
import {
  approveVendorSchema,
  rejectVendorSchema,
  suspendVendorSchema,
  reactivateVendorSchema,
  updateVendorCommissionSchema,
} from "../validators/adminVendor.validator";

import {
  completeVendorProfileSchema,
} from "../validators/vendor.validator";

const createVendorSchema = z.object({
  businessName: z.string().trim().min(2).max(150),
  contactName: z.string().trim().min(2).max(80),
  contactEmail: z.string().trim().email().max(254),
  contactPhone: z.string().trim().min(7).max(20),
});

// Validate vendor listing query parameters.
const getVendorsSchema = z.object({
  page: z.coerce
    .number()
    .int()
    .min(1)
    .max(100000)
    .default(1),

  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(100)
    .default(10),

  search: z.string()
    .trim()
    .max(150)
    .default(""),

  status: z.enum([
    "all",
    "invited",
    "pending_review",
    "approved",
    "rejected",
    "suspended",
  ]).default("all"),

  sort: z.enum([
    "newest",
    "oldest",
    "name_asc",
    "name_desc",
  ]).default("newest"),
});

// Escape special regex characters in search input.
const escapeRegex = (value: string): string => {
  return value.replace(
    /[.*+?^${}()|[\]\\]/g,
    "\\$&"
  );
};

export const createVendorInvitation = async (
  req: AuthRequest,
  res: Response
) => {
  const session = await mongoose.startSession();

  try {
    const parsed = createVendorSchema.safeParse(req.body);

    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid vendor details",
        errors: parsed.error.flatten().fieldErrors,
      });
    }

    const {
      businessName,
      contactName,
      contactPhone,
    } = parsed.data;

    const contactEmail = parsed.data.contactEmail.toLowerCase();

    // Check whether an account already exists.
    const existingUser = await User.findOne({
      email: contactEmail,
    });

    if (existingUser) {
      return res.status(409).json({
        success: false,
        message: "An account with this email already exists",
      });
    }

    // Generate an unusable temporary password.
    // The vendor will establish their own password through the invitation.
    const temporaryPassword = randomBytes(32).toString("hex");
    const hashedPassword = await bcrypt.hash(temporaryPassword, 12);

    const invitation = generateVendorInvitation();

    const invitationBaseUrl = process.env.VENDOR_INVITATION_URL;

    if (!invitationBaseUrl) {
      throw new Error("VENDOR_INVITATION_URL is missing");
    }

    const invitationUrl = new URL(invitationBaseUrl);
    invitationUrl.searchParams.set("token", invitation.token);

    let vendorId: string;

    // Create the user and vendor profile atomically.
    session.startTransaction();

    const [user] = await User.create(
      [
        {
          name: contactName,
          email: contactEmail,
          password: hashedPassword,
          role: "vendor",
          isActive: true,
        },
      ],
      { session }
    );

    const [vendor] = await Vendor.create(
      [
        {
          user: user._id,
          businessName,
          contactName,
          contactEmail,
          contactPhone,
          status: "invited",
          commissionRate: null,
          invitationTokenHash: invitation.tokenHash,
          invitationExpiresAt: invitation.expiresAt,
        },
      ],
      { session }
    );

    vendorId = String(vendor._id);

    await session.commitTransaction();

    // Send the email only after the database transaction commits.
    try {
      await sendVendorInvitationEmail({
        email: contactEmail,
        contactName,
        businessName,
        invitationUrl: invitationUrl.toString(),
      });
    } catch (emailError) {
      console.error("Vendor invitation delivery failed:", emailError);

      return res.status(502).json({
        success: false,
        message:
          "Vendor account was created, but the invitation email could not be sent. Retry delivery before asking the vendor to proceed.",
        vendorId,
        emailSent: false,
      });
    }

    return res.status(201).json({
      success: true,
      message: "Vendor account created and invitation email sent",
      vendor: {
        id: vendorId,
        businessName,
        contactName,
        contactEmail,
        status: "invited",
      },
      emailSent: true,
    });
  } catch (error) {
    if (session.inTransaction()) {
      await session.abortTransaction();
    }

    console.error("Vendor creation error:", error);

    if (
      error instanceof Error &&
      "code" in error &&
      error.code === 11000
    ) {
      return res.status(409).json({
        success: false,
        message: "A user or vendor account with these details already exists",
      });
    }

    return res.status(500).json({
      success: false,
      message: "Unable to create vendor account",
    });
  } finally {
    await session.endSession();
  }
};

// GET /api/admin/vendors
// Retrieve vendors with pagination, search and filters.
export const getVendors = async (
  req: AuthRequest,
  res: Response
) => {
  try {
    // Validate query parameters.
    const parsed = getVendorsSchema.safeParse(
      req.query
    );

    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid vendor query parameters",
        errors: parsed.error.flatten().fieldErrors,
      });
    }

    const {
      page,
      limit,
      search,
      status,
      sort,
    } = parsed.data;

    // Calculate pagination offset.
    const skip = (page - 1) * limit;

    // Build MongoDB query filter.
    const filter: Record<string, unknown> = {};

    // Filter by vendor status.
    if (status !== "all") {
      filter.status = status;
    }

    // Search across vendor information.
    if (search) {
      const searchRegex = new RegExp(
        escapeRegex(search),
        "i"
      );

      filter.$or = [
        { businessName: searchRegex },
        { contactName: searchRegex },
        { contactEmail: searchRegex },
        { contactPhone: searchRegex },
      ];
    }

    // Configure sorting.
    const sortOptions: Record<
      string,
      Record<string, 1 | -1>
    > = {
      newest: {
        createdAt: -1,
        _id: -1,
      },

      oldest: {
        createdAt: 1,
        _id: 1,
      },

      name_asc: {
        businessName: 1,
        _id: 1,
      },

      name_desc: {
        businessName: -1,
        _id: -1,
      },
    };

    // Execute independent database queries in parallel.
    const [
      vendors,
      totalFilteredVendors,
      statusCounts,
    ] = await Promise.all([

      // Retrieve current page of vendor records.
      Vendor.find(filter)
        .select(
          "user businessName contactName contactEmail " +
          "contactPhone status commissionRate " +
          "invitationExpiresAt invitationAcceptedAt " +
          "createdAt updatedAt"
        )
        .populate(
          "user",
          "name email role isActive"
        )
        .sort(sortOptions[sort])
        .skip(skip)
        .limit(limit)
        .lean(),

      // Count vendors matching the current filters.
      Vendor.countDocuments(filter),

      // Calculate marketplace-wide vendor statistics.
      Vendor.aggregate<{
        _id: string;
        count: number;
      }>([
        {
          $group: {
            _id: "$status",
            count: { $sum: 1 },
          },
        },
      ]),
    ]);

    // Initialize vendor statistics.
    const statistics = {
      total: 0,
      invited: 0,
      pending_review: 0,
      approved: 0,
      rejected: 0,
      suspended: 0,
    };

    // Populate statistics using aggregation results.
    for (const item of statusCounts) {
      statistics.total += item.count;

      switch (item._id) {
        case "invited":
          statistics.invited = item.count;
          break;

        case "pending_review":
          statistics.pending_review = item.count;
          break;

        case "approved":
          statistics.approved = item.count;
          break;

        case "rejected":
          statistics.rejected = item.count;
          break;

        case "suspended":
          statistics.suspended = item.count;
          break;
      }
    }

    // Calculate pagination metadata.
    const totalPages = Math.ceil(
      totalFilteredVendors / limit
    );

    return res.status(200).json({
      success: true,

      message: "Vendors retrieved successfully",

      vendors,

      pagination: {
        currentPage: page,
        limit,
        totalItems: totalFilteredVendors,
        totalPages,
        hasNextPage: page < totalPages,
        hasPreviousPage:
          totalPages > 0 && page > 1,
      },

      statistics,

      filters: {
        search,
        status,
        sort,
      },
    });
  } catch (error) {
    console.error(
      "Get vendors error:",
      error
    );

    return res.status(500).json({
      success: false,
      message: "Unable to retrieve vendors",
    });
  }
};

// GET /api/admin/vendors/:vendorId
// Retrieve detailed information about a specific vendor.
export const getVendorById = async (
  req: AuthRequest,
  res: Response
) => {
  try {
    const { vendorId } = req.params;

    // Validate MongoDB ObjectId.
    if (
      typeof vendorId !== "string" ||
      !mongoose.isValidObjectId(vendorId)
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid vendor ID",
      });
    }

    // Retrieve vendor information.
    const vendor = await Vendor.findById(
  vendorId
)
  .select(
    "user businessName contactName contactEmail " +
    "contactPhone businessAddress status " +

    "commissionRate commissionUpdatedBy " +
    "commissionUpdatedAt commissionUpdateReason " +

    "rejectionReason reviewedBy reviewedAt " +

    "suspensionReason suspendedBy suspendedAt " +

    "reactivationReason reactivatedBy reactivatedAt " +

    "invitationExpiresAt invitationAcceptedAt " +
    "createdAt updatedAt"
  )
  .populate(
    "user",
    "name email role isActive createdAt updatedAt"
  )
  .populate(
    "reviewedBy",
    "name email role"
  )
  .populate(
    "suspendedBy",
    "name email role"
  )
  .populate(
    "reactivatedBy",
    "name email role"
  )
  .populate(
    "commissionUpdatedBy",
    "name email role"
  )
  .lean();
    // Check whether vendor exists.
    if (!vendor) {
      return res.status(404).json({
        success: false,
        message: "Vendor not found",
      });
    }

    // Determine current invitation status.
    let invitationStatus:
      | "pending"
      | "accepted"
      | "expired"
      | "unavailable" = "unavailable";

    if (vendor.invitationAcceptedAt) {
      invitationStatus = "accepted";
    } else if (vendor.invitationExpiresAt) {
      const expiresAt = new Date(
        vendor.invitationExpiresAt
      ).getTime();

      invitationStatus =
        expiresAt <= Date.now()
          ? "expired"
          : "pending";
    }

    // Return vendor details.
    return res.status(200).json({
      success: true,

      message: "Vendor retrieved successfully",

      vendor: {
        ...vendor,
        invitationStatus,
      },
    });
  } catch (error) {
    console.error(
      "Get vendor by ID error:",
      error
    );

    return res.status(500).json({
      success: false,
      message: "Unable to retrieve vendor details",
    });
  }
};

// POST /api/admin/vendors/:vendorId/resend-invitation
// Regenerate and resend an unaccepted vendor invitation.
export const resendVendorInvitation = async (
  req: AuthRequest,
  res: Response
) => {
  try {
    const { vendorId } = req.params;

    // Validate vendor ID.
    if (
      typeof vendorId !== "string" ||
      !mongoose.isValidObjectId(vendorId)
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid vendor ID",
      });
    }

    // Retrieve existing vendor.
    const vendor = await Vendor.findById(vendorId);

    if (!vendor) {
      return res.status(404).json({
        success: false,
        message: "Vendor not found",
      });
    }

    // Only invited vendors can receive another invitation.
    if (vendor.status !== "invited") {
      return res.status(409).json({
        success: false,
        message:
          "Invitations can only be resent to vendors with invited status",
      });
    }

    // Prevent resending an already accepted invitation.
    if (vendor.invitationAcceptedAt) {
      return res.status(409).json({
        success: false,
        message:
          "This vendor has already accepted the invitation",
      });
    }

    // Verify the associated user account.
    const user = await User.findById(
      vendor.user
    ).select("_id role isActive email");

    if (!user || user.role !== "vendor") {
      return res.status(409).json({
        success: false,
        message:
          "Associated vendor account is invalid or unavailable",
      });
    }

    if (!user.isActive) {
      return res.status(403).json({
        success: false,
        message:
          "Cannot resend an invitation to a deactivated account",
      });
    }

    // Validate invitation URL configuration.
    const invitationBaseUrl =
      process.env.VENDOR_INVITATION_URL;

    if (!invitationBaseUrl) {
      throw new Error(
        "VENDOR_INVITATION_URL is missing"
      );
    }

    // Generate a new secure invitation.
    const invitation = generateVendorInvitation();

    // Construct the invitation URL.
    const invitationUrl = new URL(
      invitationBaseUrl
    );

    invitationUrl.searchParams.set(
      "token",
      invitation.token
    );

    // Atomically replace the previous invitation.
    // The conditions prevent overwriting an accepted
    // invitation or a concurrently modified vendor.
    const updatedVendor =
      await Vendor.findOneAndUpdate(
        {
          _id: vendorId,
          status: "invited",
          invitationAcceptedAt: null,
          updatedAt: vendor.updatedAt,
        },
        {
          $set: {
            invitationTokenHash:
              invitation.tokenHash,

            invitationExpiresAt:
              invitation.expiresAt,
          },
        },
        {
          new: true,
          runValidators: true,
        }
      ).select(
        "businessName contactName contactEmail " +
        "status invitationExpiresAt updatedAt"
      );

    // Handle concurrent invitation or status changes.
    if (!updatedVendor) {
      return res.status(409).json({
        success: false,
        message:
          "Vendor information has changed. Refresh and try again.",
      });
    }

    // Send the new invitation email.
    try {
      await sendVendorInvitationEmail({
        email: user.email,
        contactName: updatedVendor.contactName,
        businessName: updatedVendor.businessName,
        invitationUrl: invitationUrl.toString(),
      });
    } catch (emailError) {
  console.error(
    "Vendor invitation resend failed:",
    emailError
  );

  const errorMessage =
    emailError instanceof Error
      ? emailError.message
      : "";

  const errorCode =
    errorMessage === "RESEND_API_KEY is missing"
      ? "API_KEY_MISSING"
      : errorMessage === "EMAIL_FROM is missing"
        ? "SENDER_MISSING"
        : errorMessage === "Unable to send vendor invitation email"
          ? "RESEND_REQUEST_FAILED"
          : "EMAIL_SERVICE_EXCEPTION";

  return res.status(502).json({
    success: false,

    message:
      "Invitation was regenerated, but the email could not be sent.",

    vendorId: String(updatedVendor._id),

    invitationExpiresAt:
      updatedVendor.invitationExpiresAt,

    emailSent: false,

    diagnostic: {
      version: "email-debug-v1",

      errorCode,

      apiKeyConfigured: Boolean(
        process.env.RESEND_API_KEY?.trim()
      ),

      senderConfigured: Boolean(
        process.env.EMAIL_FROM?.trim()
      ),

      senderMatchesExpected:
        process.env.EMAIL_FROM?.trim() ===
        "Bite Ritual <onboarding@biteritual.cv>",

      renderRuntime:
        process.env.RENDER === "true",
    },
  });
}

    // Return successful resend response.
    return res.status(200).json({
      success: true,

      message:
        "Vendor invitation resent successfully",

      vendor: {
        id: String(updatedVendor._id),

        businessName:
          updatedVendor.businessName,

        contactName:
          updatedVendor.contactName,

        contactEmail:
          updatedVendor.contactEmail,

        status:
          updatedVendor.status,

        invitationExpiresAt:
          updatedVendor.invitationExpiresAt,
      },

      emailSent: true,
    });
  } catch (error) {
    console.error(
      "Resend vendor invitation error:",
      error
    );

    return res.status(500).json({
      success: false,
      message:
        "Unable to resend vendor invitation",
    });
  }
};

// PATCH /api/admin/vendors/:vendorId/approve
// Approve a submitted vendor application.
export const approveVendor = async (
  req: AuthRequest,
  res: Response
) => {
  try {
    const adminId = req.userId;

    const vendorId = req.params.vendorId;

    // Verify administrator authentication.
    if (!adminId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    if (req.role !== "admin") {
      return res.status(403).json({
        success: false,
        message: "Administrator access required",
      });
    }

    // Validate vendor ID.
    if (
      typeof vendorId !== "string" ||
      !mongoose.isValidObjectId(vendorId)
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid vendor ID",
      });
    }

    // Validate request body.
    const validation =
      approveVendorSchema.safeParse(
        req.body === undefined ? {} : req.body
      );

    if (!validation.success) {
      return res.status(400).json({
        success: false,
        message:
          "Approval does not accept additional fields",
        errors:
          validation.error.flatten().fieldErrors,
        formErrors:
          validation.error.flatten().formErrors,
      });
    }

    // Retrieve current vendor information.
    const vendor = await Vendor.findById(
      vendorId
    )
      .select(
        "user businessName contactName contactEmail " +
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

    // Only submitted applications can be approved.
    if (vendor.status !== "pending_review") {
      return res.status(409).json({
        success: false,

        message:
          "Only vendors awaiting administrative review can be approved",

        currentStatus: vendor.status,
      });
    }

    // Ensure invitation was accepted.
    if (!vendor.invitationAcceptedAt) {
      return res.status(409).json({
        success: false,

        message:
          "The vendor has not accepted their invitation",
      });
    }

    // Verify associated account.
    const vendorUser = await User.findById(
      vendor.user
    )
      .select("role isActive")
      .lean();

    if (
      !vendorUser ||
      vendorUser.role !== "vendor"
    ) {
      return res.status(409).json({
        success: false,

        message:
          "The associated vendor account is invalid",
      });
    }

    if (!vendorUser.isActive) {
      return res.status(409).json({
        success: false,

        message:
          "A deactivated vendor account cannot be approved",
      });
    }

    // Revalidate the stored business information
    // using the existing onboarding validation rules.
    const profileValidation =
      completeVendorProfileSchema.safeParse({
        businessName:
          vendor.businessName,

        contactName:
          vendor.contactName,

        contactEmail:
          vendor.contactEmail,

        contactPhone:
          vendor.contactPhone,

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

    if (!profileValidation.success) {
      return res.status(409).json({
        success: false,

        message:
          "The vendor's business profile is incomplete or invalid",

        errors:
          profileValidation.error.flatten().fieldErrors,
      });
    }

    // Atomically approve the application.
    const approvedVendor =
      await Vendor.findOneAndUpdate(
        {
          _id: vendorId,

          user: vendor.user,

          status: "pending_review",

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
            status: "approved",

            reviewedBy: adminId,

            reviewedAt: new Date(),
          },

          // Remove any previous rejection reason.
          $unset: {
            rejectionReason: 1,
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
        .select(
          "businessName contactName contactEmail " +
          "status commissionRate reviewedBy " +
          "reviewedAt updatedAt"
        )
        .populate(
          "reviewedBy",
          "name email role"
        )
        .lean();

    // Prevent conflicting administrative decisions.
    if (!approvedVendor) {
      return res.status(409).json({
        success: false,

        message:
          "The vendor application has changed. Refresh the application and try again.",
      });
    }

    return res.status(200).json({
      success: true,

      message:
        "Vendor application approved successfully",

      vendor: approvedVendor,
    });

  } catch (error) {
    console.error(
      "Approve vendor error:",
      error
    );

    return res.status(500).json({
      success: false,

      message:
        "Unable to approve vendor application",
    });
  }
};

// PATCH /api/admin/vendors/:vendorId/reject
// Reject a submitted vendor application.
export const rejectVendor = async (
  req: AuthRequest,
  res: Response
) => {
  try {
    const adminId = req.userId;

    const vendorId = req.params.vendorId;

    // Verify administrator authentication.
    if (!adminId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    if (req.role !== "admin") {
      return res.status(403).json({
        success: false,
        message: "Administrator access required",
      });
    }

    // Validate vendor ID.
    if (
      typeof vendorId !== "string" ||
      !mongoose.isValidObjectId(vendorId)
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid vendor ID",
      });
    }

    // Validate rejection reason.
    const validation =
      rejectVendorSchema.safeParse(req.body);

    if (!validation.success) {
      return res.status(400).json({
        success: false,

        message:
          "Please provide a valid rejection reason",

        errors:
          validation.error.flatten().fieldErrors,

        formErrors:
          validation.error.flatten().formErrors,
      });
    }

    const { rejectionReason } =
      validation.data;

    // Retrieve current vendor.
    const vendor = await Vendor.findById(
      vendorId
    )
      .select(
        "status invitationAcceptedAt __v"
      )
      .lean();

    if (!vendor) {
      return res.status(404).json({
        success: false,
        message: "Vendor profile not found",
      });
    }

    // Only submitted applications can be rejected.
    if (vendor.status !== "pending_review") {
      return res.status(409).json({
        success: false,

        message:
          "Only vendors awaiting administrative review can be rejected",

        currentStatus: vendor.status,
      });
    }

    // Verify invitation acceptance.
    if (!vendor.invitationAcceptedAt) {
      return res.status(409).json({
        success: false,

        message:
          "The vendor has not accepted their invitation",
      });
    }

    // Atomically reject the application.
    const rejectedVendor =
      await Vendor.findOneAndUpdate(
        {
          _id: vendorId,

          status: "pending_review",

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
            status: "rejected",

            rejectionReason,

            reviewedBy: adminId,

            reviewedAt: new Date(),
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
        .select(
          "businessName contactName contactEmail " +
          "status commissionRate rejectionReason " +
          "reviewedBy reviewedAt updatedAt"
        )
        .populate(
          "reviewedBy",
          "name email role"
        )
        .lean();

    if (!rejectedVendor) {
      return res.status(409).json({
        success: false,

        message:
          "The vendor application has changed. Refresh the application and try again.",
      });
    }

    return res.status(200).json({
      success: true,

      message:
        "Vendor application rejected successfully",

      vendor: rejectedVendor,
    });

  } catch (error) {
    console.error(
      "Reject vendor error:",
      error
    );

    return res.status(500).json({
      success: false,

      message:
        "Unable to reject vendor application",
    });
  }
};

// PATCH /api/admin/vendors/:vendorId/suspend
// Temporarily restrict an approved vendor's selling access.
export const suspendVendor = async (
  req: AuthRequest,
  res: Response
) => {
  try {
    const adminId = req.userId;
    const vendorId = req.params.vendorId;

    // Verify administrator authentication.
    if (!adminId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    if (req.role !== "admin") {
      return res.status(403).json({
        success: false,
        message: "Administrator access required",
      });
    }

    // Validate vendor ID.
    if (
      typeof vendorId !== "string" ||
      !/^[a-fA-F0-9]{24}$/.test(vendorId)
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid vendor ID",
      });
    }

    // Validate suspension reason.
    const validation =
      suspendVendorSchema.safeParse(req.body);

    if (!validation.success) {
      return res.status(400).json({
        success: false,
        message: "Please provide a valid suspension reason",
        errors:
          validation.error.flatten().fieldErrors,
        formErrors:
          validation.error.flatten().formErrors,
      });
    }

    const { suspensionReason } =
      validation.data;

    // Retrieve current vendor status.
    const vendor = await Vendor.findById(
      vendorId
    )
      .select("status __v")
      .lean();

    if (!vendor) {
      return res.status(404).json({
        success: false,
        message: "Vendor profile not found",
      });
    }

    // Only approved vendors can be suspended.
    if (vendor.status !== "approved") {
      return res.status(409).json({
        success: false,
        message:
          "Only approved vendors can be suspended",
        currentStatus: vendor.status,
      });
    }

    // Atomically suspend the vendor.
    const suspendedVendor =
      await Vendor.findOneAndUpdate(
        {
          _id: vendorId,

          status: "approved",

          __v:
            typeof vendor.__v === "number"
              ? vendor.__v
              : { $exists: false },
        },
        {
          $set: {
            status: "suspended",

            suspensionReason,

            suspendedBy: adminId,

            suspendedAt: new Date(),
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
        .select(
          "businessName contactName contactEmail " +
          "status commissionRate reviewedBy reviewedAt " +
          "suspensionReason suspendedBy suspendedAt " +
          "reactivationReason reactivatedBy reactivatedAt " +
          "updatedAt"
        )
        .populate(
          "reviewedBy",
          "name email role"
        )
        .populate(
          "suspendedBy",
          "name email role"
        )
        .populate(
          "reactivatedBy",
          "name email role"
        )
        .lean();

    // Handle conflicting administrative operations.
    if (!suspendedVendor) {
      return res.status(409).json({
        success: false,
        message:
          "Vendor information has changed. Refresh and try again.",
      });
    }

    return res.status(200).json({
      success: true,

      message:
        "Vendor suspended successfully. Selling privileges have been restricted.",

      vendor: suspendedVendor,
    });

  } catch (error) {
    console.error(
      "Suspend vendor error:",
      error
    );

    return res.status(500).json({
      success: false,
      message: "Unable to suspend vendor",
    });
  }
};

// PATCH /api/admin/vendors/:vendorId/reactivate
// Restore an eligible suspended vendor's selling access.
export const reactivateVendor = async (
  req: AuthRequest,
  res: Response
) => {
  try {
    const adminId = req.userId;
    const vendorId = req.params.vendorId;

    // Verify administrator authentication.
    if (!adminId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    if (req.role !== "admin") {
      return res.status(403).json({
        success: false,
        message: "Administrator access required",
      });
    }

    // Validate vendor ID.
    if (
      typeof vendorId !== "string" ||
      !/^[a-fA-F0-9]{24}$/.test(vendorId)
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid vendor ID",
      });
    }

    // Validate reactivation reason.
    const validation =
      reactivateVendorSchema.safeParse(req.body);

    if (!validation.success) {
      return res.status(400).json({
        success: false,
        message: "Please provide a valid reactivation reason",
        errors:
          validation.error.flatten().fieldErrors,
        formErrors:
          validation.error.flatten().formErrors,
      });
    }

    const { reactivationReason } =
      validation.data;

    // Retrieve current vendor information.
    const vendor = await Vendor.findById(
      vendorId
    )
      .select(
        "user businessName contactName contactEmail " +
        "contactPhone businessAddress status " +
        "invitationAcceptedAt reviewedAt __v"
      )
      .lean();

    if (!vendor) {
      return res.status(404).json({
        success: false,
        message: "Vendor profile not found",
      });
    }

    // Only suspended vendors can be reactivated.
    if (vendor.status !== "suspended") {
      return res.status(409).json({
        success: false,
        message:
          "Only suspended vendors can be reactivated",
        currentStatus: vendor.status,
      });
    }

    // Verify invitation acceptance.
    if (!vendor.invitationAcceptedAt) {
      return res.status(409).json({
        success: false,
        message:
          "The vendor has not accepted their invitation",
      });
    }

    // Verify previous administrative approval.
    if (!vendor.reviewedAt) {
      return res.status(409).json({
        success: false,
        message:
          "Previous administrative review information is unavailable",
      });
    }

    // Verify associated vendor account.
    const vendorUser = await User.findById(
      vendor.user
    )
      .select("role isActive")
      .lean();

    if (
      !vendorUser ||
      vendorUser.role !== "vendor"
    ) {
      return res.status(409).json({
        success: false,
        message:
          "The associated vendor account is invalid",
      });
    }

    if (vendorUser.isActive !== true) {
      return res.status(409).json({
        success: false,
        message:
          "A deactivated vendor account cannot be reactivated",
      });
    }

    // Revalidate the stored business information.
    const profileValidation =
      completeVendorProfileSchema.safeParse({
        businessName:
          vendor.businessName,

        contactName:
          vendor.contactName,

        contactEmail:
          vendor.contactEmail,

        contactPhone:
          vendor.contactPhone,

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

    if (!profileValidation.success) {
      return res.status(409).json({
        success: false,

        message:
          "The vendor's business profile is incomplete or invalid",

        errors:
          profileValidation.error.flatten().fieldErrors,
      });
    }

    // Atomically restore approved status.
    const reactivatedVendor =
      await Vendor.findOneAndUpdate(
        {
          _id: vendorId,

          user: vendor.user,

          status: "suspended",

          invitationAcceptedAt: {
            $type: "date",
          },

          reviewedAt: {
            $type: "date",
          },

          __v:
            typeof vendor.__v === "number"
              ? vendor.__v
              : { $exists: false },
        },
        {
          $set: {
            status: "approved",

            reactivationReason,

            reactivatedBy: adminId,

            reactivatedAt: new Date(),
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
        .select(
          "businessName contactName contactEmail " +
          "status commissionRate reviewedBy reviewedAt " +
          "suspensionReason suspendedBy suspendedAt " +
          "reactivationReason reactivatedBy reactivatedAt " +
          "updatedAt"
        )
        .populate(
          "reviewedBy",
          "name email role"
        )
        .populate(
          "suspendedBy",
          "name email role"
        )
        .populate(
          "reactivatedBy",
          "name email role"
        )
        .lean();

    if (!reactivatedVendor) {
      return res.status(409).json({
        success: false,

        message:
          "Vendor information has changed. Refresh and try again.",
      });
    }

    return res.status(200).json({
      success: true,

      message:
        "Vendor reactivated successfully. Approved business status has been restored.",

      vendor: reactivatedVendor,
    });

  } catch (error) {
    console.error(
      "Reactivate vendor error:",
      error
    );

    return res.status(500).json({
      success: false,
      message: "Unable to reactivate vendor",
    });
  }
};

// PATCH /api/admin/vendors/:vendorId/commission
// Configure or update a vendor's marketplace commission.
export const updateVendorCommission = async (
  req: AuthRequest,
  res: Response
) => {
  try {
    const adminId = req.userId;
    const vendorId = req.params.vendorId;

    // Verify authentication.
    if (!adminId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    // Verify administrator authorization.
    if (req.role !== "admin") {
      return res.status(403).json({
        success: false,
        message: "Administrator access required",
      });
    }

    // Validate vendor ObjectId.
    if (
      typeof vendorId !== "string" ||
      !/^[a-fA-F0-9]{24}$/.test(vendorId)
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid vendor ID",
      });
    }

    // Validate request body.
    const validation =
      updateVendorCommissionSchema.safeParse(
        req.body
      );

    if (!validation.success) {
      return res.status(400).json({
        success: false,

        message:
          "Please provide valid commission information",

        errors:
          validation.error.flatten().fieldErrors,

        formErrors:
          validation.error.flatten().formErrors,
      });
    }

    const {
      commissionRate,
      commissionUpdateReason,
    } = validation.data;

    // Normalize commission to two decimal places.
    const normalizedCommissionRate =
      Math.round(commissionRate * 100) / 100;

    // Retrieve current vendor information.
    const vendor = await Vendor.findById(
      vendorId
    )
      .select(
        "user status commissionRate " +
        "invitationAcceptedAt reviewedAt __v"
      )
      .lean();

    if (!vendor) {
      return res.status(404).json({
        success: false,
        message: "Vendor profile not found",
      });
    }

    // Commission configuration is available only
    // for approved or suspended vendors.
    if (
      vendor.status !== "approved" &&
      vendor.status !== "suspended"
    ) {
      return res.status(409).json({
        success: false,

        message:
          "Commission can only be configured for approved or suspended vendors",

        currentStatus: vendor.status,
      });
    }

    // Verify invitation acceptance and
    // previous administrative review.
    if (
      !vendor.invitationAcceptedAt ||
      !vendor.reviewedAt
    ) {
      return res.status(409).json({
        success: false,

        message:
          "Vendor onboarding and administrative approval must be completed before configuring commission",
      });
    }

    // Verify associated vendor account.
    const vendorUser = await User.findById(
      vendor.user
    )
      .select("role")
      .lean();

    if (
      !vendorUser ||
      vendorUser.role !== "vendor"
    ) {
      return res.status(409).json({
        success: false,

        message:
          "The associated vendor account is invalid",
      });
    }

    // Prevent unnecessary updates when the
    // requested commission is already configured.
    if (
      vendor.commissionRate ===
      normalizedCommissionRate
    ) {
      return res.status(409).json({
        success: false,

        message:
          "The vendor already has this commission rate configured",
      });
    }

    const previousCommissionRate =
      vendor.commissionRate ?? null;

    // Atomically update commission configuration.
    const updatedVendor =
      await Vendor.findOneAndUpdate(
        {
          _id: vendorId,

          user: vendor.user,

          status: vendor.status,

          invitationAcceptedAt: {
            $type: "date",
          },

          reviewedAt: {
            $type: "date",
          },

          __v:
            typeof vendor.__v === "number"
              ? vendor.__v
              : { $exists: false },
        },
        {
          $set: {
            commissionRate:
              normalizedCommissionRate,

            commissionUpdatedBy:
              adminId,

            commissionUpdatedAt:
              new Date(),

            commissionUpdateReason,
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
        .select(
          "businessName contactName contactEmail " +
          "status commissionRate commissionUpdatedBy " +
          "commissionUpdatedAt commissionUpdateReason " +
          "updatedAt"
        )
        .populate(
          "commissionUpdatedBy",
          "name email role"
        )
        .lean();

    // Handle concurrent administrative changes.
    if (!updatedVendor) {
      return res.status(409).json({
        success: false,

        message:
          "Vendor information has changed. Refresh and try again.",
      });
    }

    return res.status(200).json({
      success: true,

      message:
        previousCommissionRate === null
          ? "Vendor commission configured successfully"
          : "Vendor commission updated successfully",

      previousCommissionRate,

      vendor: updatedVendor,
    });

  } catch (error) {
    console.error(
      "Update vendor commission error:",
      error
    );

    return res.status(500).json({
      success: false,

      message:
        "Unable to update vendor commission",
    });
  }
};