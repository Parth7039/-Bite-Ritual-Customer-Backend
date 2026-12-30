class EnvironmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EnvironmentError";
  }
}

export { EnvironmentError };

const required = (name: string): string => {
  const value = process.env[name];

  if (!value?.trim()) {
    throw new EnvironmentError(`${name} is missing.`);
  }

  return value;
};

const parseOrigin = (value: string): string => {
  try {
    const url = new URL(value.trim());

    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    ) {
      throw new Error();
    }

    if (
      process.env.NODE_ENV === "production" &&
      url.protocol !== "https:"
    ) {
      throw new Error();
    }

    return url.origin;
  } catch {
    throw new EnvironmentError(
      "Invalid frontend origin configuration."
    );
  }
};

export const getAllowedOrigins = (): string[] => {
  const production =
    process.env.NODE_ENV === "production";

  const configuredOrigins = [
    process.env.CLIENT_URL,
    process.env.VENDOR_CLIENT_URL,
    process.env.ADMIN_CLIENT_URL,
    ...(process.env.ADDITIONAL_ALLOWED_ORIGINS || "")
      .split(","),
  ];

  const localOrigins = production
    ? []
    : [
        "http://localhost:3000",
        "http://localhost:3001",
        "http://localhost:3002",
      ];

  return [
    ...new Set(
      [...localOrigins, ...configuredOrigins]
        .filter((value): value is string =>
          Boolean(value?.trim())
        )
        .map(parseOrigin)
    ),
  ];
};

export const validateEnvironment = (): {
  port: number;
} => {
  const environment =
    process.env.NODE_ENV || "development";

  if (
    !["development", "production", "test"]
      .includes(environment)
  ) {
    throw new EnvironmentError("Invalid NODE_ENV.");
  }

  const port = Number(process.env.PORT || 5000);

  if (
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    throw new EnvironmentError("Invalid PORT.");
  }

  const mongoUri = required("MONGODB_URI");

  if (!/^mongodb(?:\+srv)?:\/\//.test(mongoUri)) {
    throw new EnvironmentError("Invalid MONGODB_URI.");
  }

  if (required("JWT_SECRET").trim().length < 32) {
    throw new EnvironmentError(
      "JWT_SECRET must contain at least 32 characters."
    );
  }

  const flags = [
    "ALLOW_DEV_INVITATIONS",
    "ALLOW_PRODUCT_MIGRATION",
    "PUBLIC_VENDOR_CATALOGUE_ENABLED",
    "VENDOR_CHECKOUT_ENABLED",
    "COD_PAYMENT_CONFIRMATION_ENABLED",
    "VENDOR_SETTLEMENTS_ENABLED",
    "RAZORPAY_PAYMENTS_ENABLED",
  ];

  for (const flag of flags) {
    const value = process.env[flag];

    if (
      value !== undefined &&
      value !== "true" &&
      value !== "false"
    ) {
      throw new EnvironmentError(
        `${flag} must be true or false.`
      );
    }
  }

  if (environment === "production") {
    [
      "CLIENT_URL",
      "VENDOR_CLIENT_URL",
      "ADMIN_CLIENT_URL",
      "RESEND_API_KEY",
      "EMAIL_FROM",
      "VENDOR_INVITATION_URL",
      "CLOUDINARY_CLOUD_NAME",
      "CLOUDINARY_API_KEY",
      "CLOUDINARY_API_SECRET",
    ].forEach(required);

    if (
      process.env.ALLOW_DEV_INVITATIONS === "true" ||
      process.env.ALLOW_PRODUCT_MIGRATION === "true"
    ) {
      throw new EnvironmentError(
        "Development operations must be disabled in production."
      );
    }

    let invitationUrl: URL;

    try {
      invitationUrl = new URL(
        required("VENDOR_INVITATION_URL")
      );
    } catch {
      throw new EnvironmentError(
        "Invalid VENDOR_INVITATION_URL."
      );
    }

    if (
      invitationUrl.protocol !== "https:" ||
      invitationUrl.origin !==
        parseOrigin(required("VENDOR_CLIENT_URL")) ||
      invitationUrl.pathname !==
        "/vendor/accept-invitation" ||
      invitationUrl.username ||
      invitationUrl.password ||
      invitationUrl.search ||
      invitationUrl.hash
    ) {
      throw new EnvironmentError(
        "Invalid production vendor invitation URL."
      );
    }
  }

  if (
  process.env.RAZORPAY_PAYMENTS_ENABLED === "true"
) {
  const razorpayKeyId = required("RAZORPAY_KEY_ID");

  required("RAZORPAY_KEY_SECRET");

  if (!razorpayKeyId.startsWith("rzp_test_")) {
    throw new EnvironmentError(
      "Only Razorpay test credentials are currently supported."
    );
  }
}

  getAllowedOrigins();

  return { port };
};