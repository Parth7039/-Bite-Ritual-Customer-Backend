import jwt from "jsonwebtoken";
import { Request, Response, CookieOptions } from "express";

import type { UserRole } from "../models/User";

const AUTH_COOKIE_NAMES: Record<UserRole, string> = {
  customer: "customer_auth_token",
  vendor: "vendor_auth_token",
  admin: "admin_auth_token",
};

// Retrieve JWT secret
const getSecret = () => {
  const secret = process.env.JWT_SECRET;

  if (!secret) {
    throw new Error("JWT_SECRET is missing");
  }

  return secret;
};

// Common cookie security configuration
const getCookieOptions = (): CookieOptions => ({
  httpOnly: true,
secure: process.env.NODE_ENV === "production",
sameSite:
  process.env.NODE_ENV === "production"
    ? "none"
    : "lax",
  path: "/",
});

// Retrieve role-specific cookie name
export const getAuthCookieName = (
  role: UserRole
): string => {
  return AUTH_COOKIE_NAMES[role];
};

// Identify the requesting platform
export const getClientRole = (
  req: Request
): UserRole | null => {
  const role = req.get("X-Client-Role");

  if (
    role === "customer" ||
    role === "vendor" ||
    role === "admin"
  ) {
    return role;
  }

  return null;
};

// Generate JWT
export const generateToken = (
  userId: string
) => {
  return jwt.sign(
    { userId },
    getSecret(),
    {
      algorithm: "HS256",
      expiresIn: "7d",
    }
  );
};

// Set role-specific authentication cookie
export const setAuthCookie = (
  res: Response,
  token: string,
  role: UserRole
) => {
  res.cookie(getAuthCookieName(role), token, {
    ...getCookieOptions(),
    maxAge: 7 * 24 * 60 * 60 * 1000,
  });
};

// Clear role-specific authentication cookie
export const clearAuthCookie = (
  res: Response,
  role: UserRole
) => {
  res.clearCookie(
    getAuthCookieName(role),
    getCookieOptions()
  );
};