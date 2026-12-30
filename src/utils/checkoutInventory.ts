import type { ClientSession, Types } from "mongoose";

import Product from "../models/Product";
import User, { type IAddress } from "../models/User";
import Vendor from "../models/Vendor";

import type { IOrder } from "../models/Order";

import type {
  OnlineCheckoutItem,
  OnlineCheckoutAddress,
} from "../models/OnlineCheckout";

import {
  evaluateVendorEligibility,
  isValidCommissionRate,
} from "./vendorEligibility";

export class CheckoutInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CheckoutInputError";
  }
}

interface NormalizedCartItem {
  productId: string;
  quantity: number;
  expectedPricePaise?: number;
}

export interface NormalizedCheckout {
  addressId: string;
  items: NormalizedCartItem[];
}

// Convert monetary values into integer paise.

const toPaise = (value: unknown): number => {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value <= 0
  ) {
    throw new CheckoutInputError("Invalid product price.");
  }

  const scaled = value * 100;
  const rounded = Math.round(scaled);

  if (
    !Number.isSafeInteger(rounded) ||
    Math.abs(scaled - rounded) >= 1e-8
  ) {
    throw new CheckoutInputError(
      "Invalid product price precision."
    );
  }

  return rounded;
};

// Validate and normalize cart contents.

export const normalizeCheckout = (
  body: unknown
): NormalizedCheckout => {
  if (!body || typeof body !== "object") {
    throw new CheckoutInputError("Invalid checkout request.");
  }

  const { items, addressId } = body as {
    items?: unknown;
    addressId?: unknown;
  };

  if (
    typeof addressId !== "string" ||
    !/^[a-fA-F0-9]{24}$/.test(addressId)
  ) {
    throw new CheckoutInputError(
      "Please select a valid shipping address."
    );
  }

  if (!Array.isArray(items) || items.length === 0) {
    throw new CheckoutInputError("Your cart is empty.");
  }

  const normalized = new Map<string, NormalizedCartItem>();

  for (const item of items) {
    if (
      !item ||
      typeof item.productId !== "string" ||
      !/^[a-fA-F0-9]{24}$/.test(item.productId) ||
      !Number.isSafeInteger(item.quantity) ||
      item.quantity < 1 ||
      item.quantity > 10
    ) {
      throw new CheckoutInputError(
        "One or more cart items are invalid."
      );
    }

    const productId = item.productId.toLowerCase();

    const previous = normalized.get(productId);

    const quantity =
      (previous?.quantity || 0) + item.quantity;

    if (quantity > 10) {
      throw new CheckoutInputError(
        "Maximum quantity per product is 10."
      );
    }

    const expectedPricePaise =
      item.expectedUnitPrice !== undefined
        ? toPaise(item.expectedUnitPrice)
        : previous?.expectedPricePaise;

    if (
      previous?.expectedPricePaise !== undefined &&
      expectedPricePaise !== undefined &&
      previous.expectedPricePaise !== expectedPricePaise
    ) {
      throw new CheckoutInputError(
        "Conflicting product prices in your cart."
      );
    }

    normalized.set(productId, {
      productId,
      quantity,
      expectedPricePaise,
    });
  }

  // Consistent ordering for transaction updates
  // and idempotency hashing.

  return {
    addressId: addressId.toLowerCase(),

    items: [...normalized.values()].sort(
      (a, b) => a.productId.localeCompare(b.productId)
    ),
  };
};

export const isVendorCheckoutEnabled = (): boolean => {
  return (
    process.env.VENDOR_CHECKOUT_ENABLED === "true" &&
    process.env.PUBLIC_VENDOR_CATALOGUE_ENABLED === "true"
  );
};

interface ReservedCheckout {
  items: OnlineCheckoutItem[];

  shippingAddress: OnlineCheckoutAddress;

  subtotalPaise: number;
}

// Reserve inventory inside an existing transaction.

export const reserveCheckoutInventory = async (
  userId: string,
  checkout: NormalizedCheckout,
  session: ClientSession
): Promise<ReservedCheckout> => {
  if (!session.inTransaction()) {
    throw new Error(
      "Inventory reservation requires a transaction."
    );
  }

  const user = await User.findOne({
    _id: userId,
    role: "customer",
    isActive: true,
  })
    .select("addresses")
    .session(session);

  if (!user) {
    throw new Error("USER_NOT_FOUND");
  }

  const selectedAddress = user.addresses.find(
  (address: IAddress) =>
    String(address._id) === checkout.addressId
);

  if (!selectedAddress) {
    throw new Error("ADDRESS_NOT_FOUND");
  }

  const vendorCheckoutEnabled =
    isVendorCheckoutEnabled();

  const items: OnlineCheckoutItem[] = [];

  let subtotalPaise = 0;

  for (const entry of checkout.items) {
    const product = await Product.findOneAndUpdate(
      {
        _id: entry.productId,

        approvalStatus: "approved",
        isActive: true,
        isArchived: false,
        isAdminRestricted: false,

        stock: { $gte: entry.quantity },

        price: { $gt: 0 },

        $or: [
          {
            ownershipType: "platform",
            vendor: null,
          },

          ...(vendorCheckoutEnabled
            ? [
                {
                  ownershipType: "vendor" as const,
                  vendor: { $ne: null },
                },
              ]
            : []),
        ],
      },
      {
        $inc: {
          stock: -entry.quantity,
          __v: 1,
        },
      },
      {
        new: true,
        session,
      }
    );

    const unavailable = () =>
      new Error(
        `PRODUCT_UNAVAILABLE:${entry.productId}`
      );

    if (!product) {
      throw unavailable();
    }

    const ownershipType = product.ownershipType;

    if (
      ownershipType !== "platform" &&
      ownershipType !== "vendor"
    ) {
      throw unavailable();
    }

    let vendorId: Types.ObjectId | null = null;

    let commissionRate: number | null = null;

    if (ownershipType === "vendor") {
      if (!product.vendor) {
        throw unavailable();
      }

      const vendor = await Vendor.findById(
        product.vendor
      )
        .session(session)
        .lean();

      if (!vendor) {
        throw unavailable();
      }

      const vendorAccount = await User.findById(
        vendor.user
      )
        .select("role isActive")
        .session(session)
        .lean();

      const eligibility = evaluateVendorEligibility(
        vendor,
        vendorAccount
      );

      if (
        !eligibility.canSell ||
        !isValidCommissionRate(vendor.commissionRate)
      ) {
        throw unavailable();
      }

      vendorId = product.vendor;

      commissionRate = vendor.commissionRate;
    }

    let unitPricePaise: number;

    try {
      unitPricePaise = toPaise(product.price);
    } catch {
      throw unavailable();
    }

    if (
      entry.expectedPricePaise !== undefined &&
      entry.expectedPricePaise !== unitPricePaise
    ) {
      throw new Error("PRODUCT_PRICE_CHANGED");
    }

    const totalPricePaise =
      unitPricePaise * entry.quantity;

    if (
      !Number.isSafeInteger(totalPricePaise) ||
      !Number.isSafeInteger(
        subtotalPaise + totalPricePaise
      )
    ) {
      throw new Error("ORDER_TOTAL_INVALID");
    }

    subtotalPaise += totalPricePaise;

    items.push({
      productId: String(product._id),

      ownershipType,

      vendor: vendorId,

      commissionRate,

      name: product.name,
      slug: product.slug,
      image: product.images?.[0],

      quantity: entry.quantity,

      unitPricePaise,

      totalPricePaise,
    });
  }

  return {
    items,

    subtotalPaise,

    shippingAddress: {
      fullName: selectedAddress.fullName,
      phone: selectedAddress.phone,
      addressLine1: selectedAddress.addressLine1,
      addressLine2: selectedAddress.addressLine2,
      city: selectedAddress.city,
      state: selectedAddress.state,
      postalCode: selectedAddress.postalCode,
      country: selectedAddress.country,
    },
  };
};

// Convert the integer-paise snapshot into
// the existing Order model's rupee-based format.

export const toOrderItems = (
  items: OnlineCheckoutItem[]
): IOrder["items"] => {
  return items.map((item) => ({
    productId: item.productId,

    ownershipType: item.ownershipType,

    vendor: item.vendor,

    commissionRate: item.commissionRate,

    name: item.name,
    slug: item.slug,
    image: item.image,

    quantity: item.quantity,

    unitPrice: item.unitPricePaise / 100,

    totalPrice: item.totalPricePaise / 100,
  }));
};