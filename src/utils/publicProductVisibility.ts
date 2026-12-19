import { Types } from "mongoose";

import type { QueryFilter } from "mongoose";

import type { IProduct } from "../models/Product";

import Vendor from "../models/Vendor";
import User from "../models/User";

import {
  evaluateVendorEligibility,
} from "./vendorEligibility";

import type {
  VendorEligibilityInput,
  VendorEligibilityAccount,
} from "./vendorEligibility";

// Vendor fields required for selling eligibility.

interface PublicVendorCandidate
  extends VendorEligibilityInput {
  _id: Types.ObjectId;

  user: Types.ObjectId;
}

// Associated vendor account fields.

interface PublicVendorAccount
  extends VendorEligibilityAccount {
  _id: Types.ObjectId;
}

// Retrieve all currently eligible vendor IDs.

export const getEligiblePublicVendorIds =
  async (): Promise<Types.ObjectId[]> => {

    // Retrieve approved vendor profiles.

    const vendors: PublicVendorCandidate[] =
      await Vendor.find({
        status: "approved",
      })
        .select(
          "_id user businessName contactName " +
          "contactEmail contactPhone businessAddress " +
          "status invitationAcceptedAt commissionRate"
        )
        .lean();

    if (vendors.length === 0) {
      return [];
    }

    // Retrieve associated account IDs.

    const userIds = vendors.map(
      (vendor) => vendor.user
    );

    // Retrieve active vendor user accounts.

    const accounts: PublicVendorAccount[] =
      await User.find({
        _id: {
          $in: userIds,
        },

        role: "vendor",

        isActive: true,
      })
        .select("_id role isActive")
        .lean();

    // Create an account lookup map.

    const accountMap =
      new Map<string, PublicVendorAccount>();

    for (const account of accounts) {
      accountMap.set(
        String(account._id),
        account
      );
    }

    // Evaluate full vendor selling eligibility.

    const eligibleVendorIds: Types.ObjectId[] = [];

    for (const vendor of vendors) {
      const account =
        accountMap.get(
          String(vendor.user)
        ) ?? null;

      const eligibility =
        evaluateVendorEligibility(
          vendor,
          account
        );

      if (eligibility.canSell) {
        eligibleVendorIds.push(
          vendor._id
        );
      }
    }

    return eligibleVendorIds;
  };

// Options for building public product filters.

export interface PublicProductVisibilityOptions {
  includeVendorProducts?: boolean;
}

// Build reusable public catalogue filter.

export const buildPublicProductFilter = async (
  options: PublicProductVisibilityOptions = {}
): Promise<QueryFilter<IProduct>> => {

  const {
    includeVendorProducts = false,
  } = options;

  // All permitted ownership conditions.

  const ownershipFilters: QueryFilter<IProduct>[] = [
    {
      ownershipType: "platform",

      vendor: null,
    },
  ];

  // Include third-party vendor products only
  // when marketplace catalogue access is enabled.

  if (includeVendorProducts) {
    const eligibleVendorIds =
      await getEligiblePublicVendorIds();

    if (eligibleVendorIds.length > 0) {
      ownershipFilters.push({
        ownershipType: "vendor",

        vendor: {
          $in: eligibleVendorIds,
        },
      });
    }
  }

  // Common public visibility requirements.

  return {
    isActive: true,

    approvalStatus: "approved",

    isArchived: false,

    isAdminRestricted: false,

    price: {
      $gt: 0,

      $lte: Number.MAX_SAFE_INTEGER / 100,
    },

    $or: ownershipFilters,
  };
};