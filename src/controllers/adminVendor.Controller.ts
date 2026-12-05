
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
