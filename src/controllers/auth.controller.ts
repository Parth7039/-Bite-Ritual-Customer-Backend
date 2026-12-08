import { Request, Response } from "express";
import bcrypt from "bcryptjs";
import { z } from "zod";

import User, { UserRole } from "../models/User";

import {
  generateToken,
  setAuthCookie,
  clearAuthCookie,
  getClientRole,
} from "../utils/token";

import { AuthRequest } from "../middleware/auth.middleware";

// Registration validation
const registerSchema = z.object({
  name: z.string().trim().min(2).max(80),
  email: z.string().trim().email().max(254),
  password: z.string().min(8).max(128),
});

// Login validation
const loginSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(1).max(128),
});

// Return only safe user information
const publicUser = (user: {
  _id: unknown;
  name: string;
  email: string;
  role: UserRole;
  isActive: boolean;
}) => ({
  id: String(user._id),
  name: user.name,
  email: user.email,
  role: user.role,
  isActive: user.isActive,
});

// POST /api/auth/register
export const register = async (
  req: Request,
  res: Response
) => {
  try {
    const clientRole = getClientRole(req);

    // Public registration is available only to customers
    if (clientRole !== "customer") {
      return res.status(403).json({
        success: false,
        message:
          "Public registration is only available for customers",
      });
    }

    const parsed = registerSchema.safeParse(req.body);

    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid registration details",
        errors: parsed.error.flatten().fieldErrors,
      });
    }

    const name = parsed.data.name;
    const email = parsed.data.email.toLowerCase();
    const password = parsed.data.password;

    // bcrypt supports at most 72 password bytes
    if (Buffer.byteLength(password, "utf8") > 72) {
      return res.status(400).json({
        success: false,
        message: "Password must not exceed 72 bytes",
      });
    }

    const existingUser = await User.findOne({
      email,
    });

    if (existingUser) {
      return res.status(409).json({
        success: false,
        message:
          "An account with this email already exists",
      });
    }

    const hashedPassword = await bcrypt.hash(
      password,
      12
    );

    const user = await User.create({
      name,
      email,
      password: hashedPassword,
      role: "customer",
      isActive: true,
    });

    const token = generateToken(String(user._id));

    // Create customer-specific session
    setAuthCookie(res, token, "customer");

    return res.status(201).json({
      success: true,
      message: "Account created successfully",
      user: publicUser(user),
    });
  } catch (error) {
    if ((error as { code?: number })?.code === 11000) {
      return res.status(409).json({
        success: false,
        message:
          "An account with this email already exists",
      });
    }

    console.error("Registration error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to create account",
    });
  }
};

// POST /api/auth/login
export const login = async (
  req: Request,
  res: Response
) => {
  try {
    // Identify the requesting frontend platform
    const clientRole = getClientRole(req);

    if (!clientRole) {
      return res.status(400).json({
        success: false,
        message: "Invalid client platform",
      });
    }

    const parsed = loginSchema.safeParse(req.body);

    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid email or password",
      });
    }

    const email = parsed.data.email.toLowerCase();

    const user = await User.findOne({
      email,
    }).select("+password");

    if (!user) {
      return res.status(401).json({
        success: false,
        message: "Invalid email or password",
      });
    }

    const passwordMatches = await bcrypt.compare(
      parsed.data.password,
      user.password
    );

    if (!passwordMatches) {
      return res.status(401).json({
        success: false,
        message: "Invalid email or password",
      });
    }

    // Verify account status
    if (!user.isActive) {
      return res.status(403).json({
        success: false,
        message: "Your account has been deactivated",
      });
    }

    // Prevent cross-platform login
    if (user.role !== clientRole) {
      return res.status(403).json({
        success: false,
        message:
          "This account is not authorized to access this platform",
      });
    }

    // Generate authentication token
    const token = generateToken(String(user._id));

    // Create role-specific authentication cookie
    setAuthCookie(res, token, user.role);

    return res.status(200).json({
      success: true,
      message: "Login successful",
      user: publicUser(user),
    });
  } catch (error) {
    console.error("Login error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to log in",
    });
  }
};

// POST /api/auth/logout
export const logout = (
  req: Request,
  res: Response
) => {
  const clientRole = getClientRole(req);

  if (!clientRole) {
    return res.status(400).json({
      success: false,
      message: "Invalid client platform",
    });
  }

  // Clear only the selected platform's cookie
  clearAuthCookie(res, clientRole);

  return res.status(200).json({
    success: true,
    message: "Logged out successfully",
  });
};

// GET /api/auth/me
export const getMe = async (
  req: AuthRequest,
  res: Response
) => {
  try {
    const clientRole = getClientRole(req);

    if (!clientRole) {
      return res.status(400).json({
        success: false,
        message: "Invalid client platform",
      });
    }

    const user = await User.findById(req.userId);

    if (!user) {
      clearAuthCookie(res, clientRole);

      return res.status(404).json({
        success: false,
        message: "Account not found",
      });
    }

    if (!user.isActive) {
      clearAuthCookie(res, clientRole);

      return res.status(403).json({
        success: false,
        message: "Your account has been deactivated",
      });
    }

    if (user.role !== clientRole) {
      return res.status(403).json({
        success: false,
        message:
          "This account cannot access this platform",
      });
    }

    return res.status(200).json({
      success: true,
      user: publicUser(user),
    });
  } catch (error) {
    console.error("Profile retrieval error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to retrieve account profile",
    });
  }
};