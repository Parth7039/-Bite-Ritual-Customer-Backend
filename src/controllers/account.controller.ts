
import { Request, Response } from "express";
import { z } from "zod";
import mongoose from "mongoose";
import User, { IAddress } from "../models/User";
import { AuthRequest } from "../middleware/auth.middleware";

const profileSchema = z.object({
  name: z.string().trim().min(2).max(80),
  email: z.string().trim().email().max(254),
});

const addressSchema = z.object({
  fullName: z.string().trim().min(2).max(80),
  phone: z.string().trim().regex(/^[0-9+\-\s()]{8,20}$/),
  addressLine1: z.string().trim().min(3).max(150),
  addressLine2: z.string().trim().max(150).optional().default(""),
  city: z.string().trim().min(2).max(80),
  state: z.string().trim().min(2).max(80),
  postalCode: z.string().trim().regex(/^[A-Za-z0-9 -]{4,12}$/),
  country: z.string().trim().min(2).max(80).default("India"),
  isDefault: z.boolean().default(false),
});

const getCustomer = (user: any) => ({
  id: String(user._id),
  name: user.name,
  email: user.email,
  addresses: user.addresses,
  createdAt: user.createdAt,
});

export const getAccount = async (req: AuthRequest, res: Response) => {
  try {
    const user = await User.findById(req.userId);

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "Customer account not found",
      });
    }

    return res.json({
      success: true,
      user: getCustomer(user),
    });
  } catch (error) {
    console.error("Get account error:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to retrieve account",
    });
  }
};

export const updateProfile = async (req: AuthRequest, res: Response) => {
  try {
    const parsed = profileSchema.safeParse(req.body);

    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: "Please provide valid profile details",
        errors: parsed.error.flatten().fieldErrors,
      });
    }

    const email = parsed.data.email.toLowerCase();

    const existingUser = await User.findOne({
      email,
      _id: { $ne: req.userId },
    });

    if (existingUser) {
      return res.status(409).json({
        success: false,
        message: "This email address is already in use",
      });
    }

    const user = await User.findByIdAndUpdate(
      req.userId,
      {
        name: parsed.data.name,
        email,
      },
      { new: true, runValidators: true }
    );

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "Customer account not found",
      });
    }

    return res.json({
      success: true,
      message: "Profile updated successfully",
      user: getCustomer(user),
    });
  } catch (error) {
    console.error("Update profile error:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to update profile",
    });
  }
};

export const addAddress = async (req: AuthRequest, res: Response) => {
  try {
    const parsed = addressSchema.safeParse(req.body);

    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: "Please provide valid address details",
        errors: parsed.error.flatten().fieldErrors,
      });
    }

    const user = await User.findById(req.userId);

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "Customer account not found",
      });
    }

    const shouldBeDefault =
      parsed.data.isDefault || user.addresses.length === 0;

    if (shouldBeDefault) {
      user.addresses.forEach((address: IAddress) => {
        address.isDefault = false;
      });
    }

    user.addresses.push({
      ...parsed.data,
      isDefault: shouldBeDefault,
    });

    await user.save();

    return res.status(201).json({
      success: true,
      message: "Address added successfully",
      addresses: user.addresses,
    });
  } catch (error) {
    console.error("Add address error:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to add address",
    });
  }
};

export const updateAddress = async (req: AuthRequest, res: Response) => {
  try {
    const { addressId } = req.params;

    if (!mongoose.isValidObjectId(addressId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid address ID",
      });
    }

    const parsed = addressSchema.safeParse(req.body);

    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: "Please provide valid address details",
        errors: parsed.error.flatten().fieldErrors,
      });
    }

    const user = await User.findById(req.userId);

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "Customer account not found",
      });
    }

    const address = user.addresses.find(
      (item: IAddress) => String(item._id) === addressId
    );

    if (!address) {
      return res.status(404).json({
        success: false,
        message: "Address not found",
      });
    }

    const shouldBeDefault = parsed.data.isDefault;

    if (shouldBeDefault) {
      user.addresses.forEach((item: IAddress) => {
        item.isDefault = false;
      });
    }

    Object.assign(address, parsed.data, {
      isDefault: shouldBeDefault,
    });

    await user.save();

    return res.json({
      success: true,
      message: "Address updated successfully",
      addresses: user.addresses,
    });
  } catch (error) {
    console.error("Update address error:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to update address",
    });
  }
};

export const deleteAddress = async (req: AuthRequest, res: Response) => {
  try {
    const { addressId } = req.params;

    if (!mongoose.isValidObjectId(addressId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid address ID",
      });
    }

    const user = await User.findById(req.userId);

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "Customer account not found",
      });
    }

    const address = user.addresses.find(
      (item: IAddress) => String(item._id) === addressId
    );

    if (!address) {
      return res.status(404).json({
        success: false,
        message: "Address not found",
      });
    }

    const wasDefault = address.isDefault;

    user.addresses = user.addresses.filter(
      (item: IAddress) => String(item._id) !== addressId
    ) as typeof user.addresses;

    if (wasDefault && user.addresses.length > 0) {
      user.addresses[0].isDefault = true;
    }

    await user.save();

    return res.json({
      success: true,
      message: "Address deleted successfully",
      addresses: user.addresses,
    });
  } catch (error) {
    console.error("Delete address error:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to delete address",
    });
  }
};

export const setDefaultAddress = async (
  req: AuthRequest,
  res: Response
) => {
  try {
    const { addressId } = req.params;

    if (!mongoose.isValidObjectId(addressId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid address ID",
      });
    }

    const user = await User.findById(req.userId);

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "Customer account not found",
      });
    }

    const address = user.addresses.find(
      (item: IAddress) => String(item._id) === addressId
    );

    if (!address) {
      return res.status(404).json({
        success: false,
        message: "Address not found",
      });
    }

    user.addresses.forEach((item: IAddress) => {
      item.isDefault = String(item._id) === addressId;
    });

    await user.save();

    return res.json({
      success: true,
      message: "Default address updated",
      addresses: user.addresses,
    });
  } catch (error) {
    console.error("Set default address error:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to set default address",
    });
  }
};
