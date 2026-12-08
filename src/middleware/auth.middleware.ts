import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";

import User, { UserRole } from "../models/User";

import {
  clearAuthCookie,
  getAuthCookieName,
  getClientRole,
} from "../utils/token";

export interface AuthRequest extends Request {
  userId?: string;
  role?: UserRole;
}

// Verify authentication token and account status
export const protect = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    // Identify the requesting platform
    const clientRole = getClientRole(req);

    if (!clientRole) {
      return res.status(400).json({
        success: false,
        message: "Invalid client platform",
      });
    }

    // Identify the corresponding authentication cookie
    const cookieName = getAuthCookieName(clientRole);

    const token = req.cookies?.[cookieName];

    if (!token) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    const clearCurrentCookie = () => {
  clearAuthCookie(res, clientRole);
};

    // Retrieve JWT secret
    const secret = process.env.JWT_SECRET;

    if (!secret) {
      console.error("JWT_SECRET is missing");

      return res.status(500).json({
        success: false,
        message: "Authentication configuration error",
      });
    }

    // Verify JWT
    let decoded: jwt.JwtPayload;

    try {
      const payload = jwt.verify(token, secret, {
        algorithms: ["HS256"],
      });

      if (typeof payload === "string") {
        throw new Error("Invalid token payload");
      }

      decoded = payload;
    } catch {
      clearCurrentCookie();

      return res.status(401).json({
        success: false,
        message: "Invalid or expired session",
      });
    }

    // Validate user ID
    if (
      typeof decoded.userId !== "string" ||
      !mongoose.isValidObjectId(decoded.userId)
    ) {
      clearCurrentCookie();

      return res.status(401).json({
        success: false,
        message: "Invalid authentication token",
      });
    }

    // Retrieve actual user information from MongoDB
    const user = await User.findById(
      decoded.userId
    ).select("_id role isActive");

    if (!user) {
      clearCurrentCookie();

      return res.status(401).json({
        success: false,
        message: "Account not found",
      });
    }

    // Verify account status
    if (!user.isActive) {
      clearCurrentCookie();

      return res.status(403).json({
        success: false,
        message: "Your account has been deactivated",
      });
    }

    // Verify that the account belongs to the requested platform
    if (user.role !== clientRole) {
      return res.status(403).json({
        success: false,
        message: "This account cannot access this platform",
      });
    }

    // Attach verified user details to the request
    req.userId = String(user._id);
    req.role = user.role;

    next();
  } catch (error) {
    console.error(
      "Authentication middleware error:",
      error
    );

    return res.status(500).json({
      success: false,
      message: "Unable to authenticate request",
    });
  }
};

// Restrict access to permitted user roles
export const authorize = (
  ...allowedRoles: UserRole[]
) => {
  return (
    req: AuthRequest,
    res: Response,
    next: NextFunction
  ) => {
    if (!req.userId || !req.role) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    if (!allowedRoles.includes(req.role)) {
      return res.status(403).json({
        success: false,
        message:
          "You are not authorized to access this resource",
      });
    }

    next();
  };
};