import {
  completeVendorProfileSchema,
} from "../validators/vendor.validator";

// Associated vendor account information.
export interface VendorEligibilityAccount {
  role?: string;
  isActive?: boolean;
}

// Business address required for eligibility.
export interface VendorEligibilityAddress {
  addressLine1?: string;
  addressLine2?: string;
  city?: string;
  state?: string;
  postalCode?: string;
  country?: string;
}

// Vendor information required for eligibility.
export interface VendorEligibilityInput {
  businessName?: string;
  contactName?: string;
  contactEmail?: string;
  contactPhone?: string;

  businessAddress?: VendorEligibilityAddress | null;

  status?: string;

  invitationAcceptedAt?: Date | string | null;

  commissionRate?: number | null;
}

// Reasons why selling access is restricted.
export type VendorEligibilityRestriction =
  | "INVALID_VENDOR_ACCOUNT"
  | "INACTIVE_VENDOR_ACCOUNT"
  | "INVITATION_NOT_ACCEPTED"
  | "INCOMPLETE_BUSINESS_PROFILE"
  | "VENDOR_NOT_APPROVED"
  | "VENDOR_SUSPENDED"
  | "COMMISSION_NOT_CONFIGURED";

// Complete eligibility result.
export interface VendorEligibilityResult {
  hasValidVendorAccount: boolean;

  hasActiveAccount: boolean;

  hasAcceptedInvitation: boolean;

  hasBusinessAddress: boolean;

  isBusinessProfileComplete: boolean;

  isApproved: boolean;

  hasConfiguredCommission: boolean;

  canSell: boolean;

  restrictions: VendorEligibilityRestriction[];
}

// Human-readable restriction messages.
export const vendorRestrictionMessages: Record<
  VendorEligibilityRestriction,
  string
> = {
  INVALID_VENDOR_ACCOUNT:
    "The associated vendor account is invalid.",

  INACTIVE_VENDOR_ACCOUNT:
    "Your vendor account is inactive.",

  INVITATION_NOT_ACCEPTED:
    "You must accept your vendor invitation.",

  INCOMPLETE_BUSINESS_PROFILE:
    "Complete your business profile before selling.",

  VENDOR_NOT_APPROVED:
    "Your business must be approved by an administrator before selling.",

  VENDOR_SUSPENDED:
    "Your selling privileges are currently suspended.",

  COMMISSION_NOT_CONFIGURED:
    "Your marketplace commission must be configured before selling.",
};

// Validate marketplace commission.
//
// Zero commission is valid.
// Null, undefined, NaN and invalid percentages
// are not valid commission configurations.
export const isValidCommissionRate = (
  value: unknown
): value is number => {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 100 &&
    Math.abs(
      value * 100 - Math.round(value * 100)
    ) < 1e-8
  );
};

// Evaluate all vendor selling requirements.
export const evaluateVendorEligibility = (
  vendor: VendorEligibilityInput,
  account: VendorEligibilityAccount | null
): VendorEligibilityResult => {
  const hasValidVendorAccount =
    account?.role === "vendor";

  const hasActiveAccount =
    hasValidVendorAccount &&
    account?.isActive === true;

  const acceptedAt =
    vendor.invitationAcceptedAt;

  const hasAcceptedInvitation =
    Boolean(acceptedAt) &&
    (
      acceptedAt instanceof Date ||
      typeof acceptedAt === "string"
    ) &&
    Number.isFinite(
      new Date(acceptedAt as Date | string).getTime()
    );

  const address = vendor.businessAddress;

  const hasBusinessAddress = Boolean(
    address?.addressLine1 &&
    address?.city &&
    address?.state &&
    address?.postalCode &&
    address?.country
  );

  // Reuse our existing onboarding validation schema.
  const profileValidation =
    completeVendorProfileSchema.safeParse({
      businessName: vendor.businessName,

      contactName: vendor.contactName,

      contactEmail: vendor.contactEmail,

      contactPhone: vendor.contactPhone,

      businessAddress: address
        ? {
            addressLine1: address.addressLine1,

            addressLine2:
              address.addressLine2 ?? "",

            city: address.city,

            state: address.state,

            postalCode: address.postalCode,

            country: address.country,
          }
        : undefined,
    });

  const isBusinessProfileComplete =
    profileValidation.success;

  const isApproved =
    vendor.status === "approved";

  const hasConfiguredCommission =
    isValidCommissionRate(
      vendor.commissionRate
    );

  const restrictions:
    VendorEligibilityRestriction[] = [];

  if (!hasValidVendorAccount) {
    restrictions.push(
      "INVALID_VENDOR_ACCOUNT"
    );
  } else if (!hasActiveAccount) {
    restrictions.push(
      "INACTIVE_VENDOR_ACCOUNT"
    );
  }

  if (!hasAcceptedInvitation) {
    restrictions.push(
      "INVITATION_NOT_ACCEPTED"
    );
  }

  if (!isBusinessProfileComplete) {
    restrictions.push(
      "INCOMPLETE_BUSINESS_PROFILE"
    );
  }

  if (vendor.status === "suspended") {
    restrictions.push(
      "VENDOR_SUSPENDED"
    );
  } else if (!isApproved) {
    restrictions.push(
      "VENDOR_NOT_APPROVED"
    );
  }

  if (!hasConfiguredCommission) {
    restrictions.push(
      "COMMISSION_NOT_CONFIGURED"
    );
  }

  return {
    hasValidVendorAccount,

    hasActiveAccount,

    hasAcceptedInvitation,

    hasBusinessAddress,

    isBusinessProfileComplete,

    isApproved,

    hasConfiguredCommission,

    canSell: restrictions.length === 0,

    restrictions,
  };
};