
import { Request, Response } from "express";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import { z } from "zod";

import Vendor from "../models/Vendor";
import User from "../models/User";

import { hashVendorInvitationToken } from "../utils/vendorInvitation";
import { generateToken, setAuthCookie } from "../utils/token";

const acceptInvitationSchema = z.object({
  token: z.string().regex(/^[a-f0-9]{64}$/i),
  password: z
  .string()
  .min(8, "Password must contain at least 8 characters")
  .max(128)
  .refine(
    (password) => Buffer.byteLength(password, "utf8") <= 72,
    {
      message: "Password must not exceed 72 bytes",
    }
  ),
});

export const acceptVendorInvitation = async (
  req: Request,
  res: Response
) => {
  const parsed = acceptInvitationSchema.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      message: "Invalid invitation details",
      errors: parsed.error.flatten().fieldErrors,
    });
  }

  const { token, password } = parsed.data;
  const tokenHash = hashVendorInvitationToken(token);

  const session = await mongoose.startSession();

  try {
    session.startTransaction();

    // Find a valid, unused invitation.
    const vendor = await Vendor.findOne({
      invitationTokenHash: tokenHash,
      invitationExpiresAt: { $gt: new Date() },
      invitationAcceptedAt: { $exists: false },
      status: "invited",
    })
      .select("+invitationTokenHash")
      .session(session);

    if (!vendor) {
      await session.abortTransaction();

      return res.status(400).json({
        success: false,
        message: "Invitation is invalid, expired, or already used",
      });
    }

    // Hash the password before saving it.
    const hashedPassword = await bcrypt.hash(password, 12);

    // Atomically claim the invitation.
    const claimedVendor = await Vendor.findOneAndUpdate(
      {
        _id: vendor._id,
        invitationTokenHash: tokenHash,
        invitationExpiresAt: { $gt: new Date() },
        invitationAcceptedAt: { $exists: false },
        status: "invited",
      },
      {
        $set: {
          invitationAcceptedAt: new Date(),
        },
        $unset: {
          invitationTokenHash: 1,
          invitationExpiresAt: 1,
        },
      },
      {
        new: true,
        session,
      }
    );

    if (!claimedVendor) {
      await session.abortTransaction();

      return res.status(400).json({
        success: false,
        message: "Invitation is invalid, expired, or already used",
      });
    }

    // Update the corresponding vendor login account.
    const user = await User.findOneAndUpdate(
      {
        _id: claimedVendor.user,
        role: "vendor",
        isActive: true,
      },
      {
        $set: {
          password: hashedPassword,
        },
      },
      {
        new: true,
        session,
      }
    );

    if (!user) {
      await session.abortTransaction();

      return res.status(400).json({
        success: false,
        message: "Unable to activate vendor account",
      });
    }

    // Both changes are committed together.
    await session.commitTransaction();

    const authToken = generateToken(String(user._id));
    setAuthCookie(res, authToken, "vendor");

    return res.status(200).json({
      success: true,
      message: "Invitation accepted successfully",
      user: {
        id: String(user._id),
        name: user.name,
        email: user.email,
        role: user.role,
        isActive: user.isActive,
      },
      vendor: {
        id: String(claimedVendor._id),
        businessName: claimedVendor.businessName,
        status: claimedVendor.status,
      },
    });
  } catch (error) {
    if (session.inTransaction()) {
      await session.abortTransaction();
    }

    console.error("Vendor invitation acceptance error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to accept vendor invitation",
    });
  } finally {
    await session.endSession();
  }
};
