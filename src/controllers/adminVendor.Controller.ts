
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
    const vendor = await Vendor.findById(vendorId)
      .select(
        "user businessName contactName contactEmail " +
        "contactPhone businessAddress status " +
        "commissionRate rejectionReason reviewedBy " +
        "reviewedAt invitationExpiresAt " +
        "invitationAcceptedAt createdAt updatedAt"
      )
      .populate(
        "user",
        "name email role isActive createdAt updatedAt"
      )
      .populate(
        "reviewedBy",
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

      return res.status(502).json({
        success: false,
        message:
          "Invitation was regenerated, but the email could not be sent. Please retry delivery.",

        vendorId: String(updatedVendor._id),

        invitationExpiresAt:
          updatedVendor.invitationExpiresAt,

        emailSent: false,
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