
import { createHash, randomBytes } from "crypto";

const INVITATION_EXPIRY_HOURS = 48;

export const generateVendorInvitation = () => {
  // Generate a cryptographically secure, 256-bit random token.
  const token = randomBytes(32).toString("hex");

  // Store only the SHA-256 hash in MongoDB.
  const tokenHash = createHash("sha256")
    .update(token)
    .digest("hex");

  const expiresAt = new Date(
    Date.now() + INVITATION_EXPIRY_HOURS * 60 * 60 * 1000
  );

  return {
    token,
    tokenHash,
    expiresAt,
  };
};

export const hashVendorInvitationToken = (token: string) => {
  return createHash("sha256")
    .update(token)
    .digest("hex");
};
