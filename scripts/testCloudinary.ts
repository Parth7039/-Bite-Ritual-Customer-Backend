import "dotenv/config";

import {
  getCloudinary,
  getProductImageFolder,
} from "../src/config/cloudinary";

const testCloudinary = async () => {
  try {
    const cloudinary = getCloudinary();

    console.log("Checking Cloudinary connection...");

    const result = await cloudinary.api.ping();

    console.log("Cloudinary response:", result);

    console.log(
      "Product image namespace:",
      getProductImageFolder()
    );

    console.log(
      "Cloudinary connection successful."
    );

  } catch (error) {
    console.error(
      "Cloudinary connection failed."
    );

    console.error(
      error instanceof Error
        ? error.message
        : "Check your Cloudinary configuration."
    );

    process.exitCode = 1;
  }
};

void testCloudinary();