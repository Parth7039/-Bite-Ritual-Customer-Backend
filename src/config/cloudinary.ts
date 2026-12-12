import { v2 as cloudinary } from "cloudinary";

let isConfigured = false;

// Initialize Cloudinary only after environment
// variables have been loaded.
export const getCloudinary = () => {
  if (isConfigured) {
    return cloudinary;
  }

  const cloudName =
    process.env.CLOUDINARY_CLOUD_NAME?.trim();

  const apiKey =
    process.env.CLOUDINARY_API_KEY?.trim();

  const apiSecret =
    process.env.CLOUDINARY_API_SECRET?.trim();

  if (!cloudName || !apiKey || !apiSecret) {
    throw new Error(
      "Cloudinary environment variables are missing."
    );
  }

  cloudinary.config({
    cloud_name: cloudName,

    api_key: apiKey,

    api_secret: apiSecret,

    secure: true,
  });

  isConfigured = true;

  return cloudinary;
};

// Retrieve the configured product image namespace.
export const getProductImageFolder = (): string => {
  const folder =
    process.env.CLOUDINARY_PRODUCT_FOLDER?.trim() ||
    "bite-ritual/products";

  const normalizedFolder = folder.replace(
    /^\/+|\/+$/g,
    ""
  );

  if (
    !/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(
      normalizedFolder
    )
  ) {
    throw new Error(
      "Invalid Cloudinary product folder configuration."
    );
  }

  return normalizedFolder;
};