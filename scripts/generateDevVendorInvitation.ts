import "dotenv/config";

import mongoose from "mongoose";


import {
  connectDatabase,
} from "../src/config/database";

import Vendor from "../src/models/Vendor";
import User from "../src/models/User";

import {
  generateVendorInvitation,
} from "../src/utils/vendorInvitation";

async function generateDevInvitation() {
  try {
    // Restrict execution to explicitly enabled
    // development environments.
    if (
      process.env.NODE_ENV !== "development" ||
      process.env.ALLOW_DEV_INVITATIONS !== "true"
    ) {
      throw new Error(
        "Development invitation generation is disabled."
      );
    }

    // Retrieve vendor ID from terminal arguments.
    const vendorId = process.argv[2];

    if (
      !vendorId ||
      !/^[a-fA-F0-9]{24}$/.test(vendorId)
    ) {
      throw new Error(
        "Provide a valid vendor MongoDB ObjectId."
      );
    }

    const invitationBaseUrl =
      process.env.VENDOR_INVITATION_URL;

    if (!invitationBaseUrl) {
      throw new Error(
        "VENDOR_INVITATION_URL is not configured."
      );
    }

    const invitationUrl =
      new URL(invitationBaseUrl);

    // Only permit local vendor portal URLs.
    if (
      invitationUrl.protocol !== "http:" ||
      !["localhost", "127.0.0.1"].includes(
        invitationUrl.hostname
      ) ||
      invitationUrl.port !== "3001" ||
      invitationUrl.pathname !==
        "/vendor/accept-invitation" ||
      invitationUrl.username ||
      invitationUrl.password
    ) {
      throw new Error(
        "Development invitations must point to the local vendor portal."
      );
    }

    // Verify expected development database.
    const expectedDatabase =
      process.env.DEV_INVITATION_DATABASE;

    if (!expectedDatabase) {
      throw new Error(
        "DEV_INVITATION_DATABASE is not configured."
      );
    }

    // Connect to MongoDB.
    await connectDatabase();

    if (
      mongoose.connection.name !==
      expectedDatabase
    ) {
      throw new Error(
        "Connected database does not match the configured development database."
      );
    }

    // Find the existing vendor.
    const vendor = await Vendor.findById(
      vendorId
    )
      .select(
        "user businessName contactEmail status " +
        "invitationAcceptedAt updatedAt"
      )
      .lean();

    if (!vendor) {
      throw new Error(
        "Vendor profile not found."
      );
    }

    // Only invited vendors are eligible.
    if (vendor.status !== "invited") {
      throw new Error(
        "Only vendors with invited status are eligible."
      );
    }

    // Prevent resetting accepted invitations.
    if (vendor.invitationAcceptedAt) {
      throw new Error(
        "This vendor has already accepted an invitation."
      );
    }

    // Verify associated user.
    const user = await User.findById(
      vendor.user
    )
      .select(
        "name email role isActive"
      )
      .lean();

    if (!user) {
      throw new Error(
        "Associated vendor account not found."
      );
    }

    if (
      user.role !== "vendor" ||
      user.isActive !== true
    ) {
      throw new Error(
        "Associated account is not an active vendor."
      );
    }

    // Reuse our existing secure token generator.
    const invitation =
      generateVendorInvitation();

    // Generate local invitation URL.
    invitationUrl.searchParams.set(
      "token",
      invitation.token
    );

    // Atomically replace the invitation.
    const updatedVendor =
      await Vendor.findOneAndUpdate(
        {
          _id: vendorId,

          user: vendor.user,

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
      ).select("_id");

    if (!updatedVendor) {
      throw new Error(
        "Vendor information changed. Please retry."
      );
    }

    console.log(
      "\n========================================"
    );

    console.log(
      "DEVELOPMENT VENDOR INVITATION"
    );

    console.log(
      "========================================\n"
    );

    console.log(
      "Vendor ID:",
      vendor._id.toString()
    );

    console.log(
      "Business:",
      vendor.businessName
    );

    console.log(
      "Account email:",
      user.email
    );

    console.log(
      "Database:",
      mongoose.connection.name
    );

    console.log(
      "Expires at:",
      invitation.expiresAt.toISOString()
    );

    console.log(
      "\nInvitation link:\n"
    );

    console.log(
      invitationUrl.toString()
    );

    console.log(
      "\nOpen this link in your local browser."
    );

    console.log(
      "Do not share this invitation link."
    );

    console.log(
      "\n========================================"
    );

  } catch (error: unknown) {
    console.error(
      "\nInvitation generation failed:",
      error instanceof Error
        ? error.message
        : "Unknown error"
    );

    process.exitCode = 1;

  } finally {
    if (
      mongoose.connection.readyState !== 0
    ) {
      await mongoose.disconnect();
    }
  }
}

void generateDevInvitation();