import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";

import User, { UserRole } from "../models/User";
import { clearAuthCookie } from "../utils/token";

export interface AuthRequest extends Request {
  userId?: string;
  role?: UserRole;
}

// Verify the user's authentication token and account status.
export const protect = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const token = req.cookies?.auth_token;

    if (!token) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    const secret = process.env.JWT_SECRET;

    if (!secret) {
      console.error("JWT_SECRET is missing");

      return res.status(500).json({
        success: false,
        message: "Authentication configuration error",
      });
    }

    let decoded: jwt.JwtPayload & { userId: string };

    try {
      decoded = jwt.verify(token, secret) as jwt.JwtPayload & {
        userId: string;
      };
    } catch {
      clearAuthCookie(res);

      return res.status(401).json({
        success: false,
        message: "Invalid or expired session",
      });
    }

    if (!decoded.userId) {
      clearAuthCookie(res);

      return res.status(401).json({
        success: false,
        message: "Invalid authentication token",
      });
    }

    // Fetch the current account status and role from MongoDB.
    const user = await User.findById(decoded.userId).select(
      "_id role isActive"
    );

    if (!user) {
      clearAuthCookie(res);

      return res.status(401).json({
        success: false,
        message: "Account not found",
      });
    }

    if (!user.isActive) {
      clearAuthCookie(res);

      return res.status(403).json({
        success: false,
        message: "Your account has been deactivated",
      });
    }

    req.userId = String(user._id);
    req.role = user.role;

    next();
  } catch (error) {
    console.error("Authentication middleware error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to authenticate request",
    });
  }
};

// Restrict access to specific user roles.
export const authorize = (...allowedRoles: UserRole[]) => {
  return (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.userId || !req.role) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    if (!allowedRoles.includes(req.role)) {
      return res.status(403).json({
        success: false,
        message: "You are not authorized to access this resource",
      });
    }

    next();
  };
};