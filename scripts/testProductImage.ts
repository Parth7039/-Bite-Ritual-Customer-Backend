import "dotenv/config";

import { readFile, writeFile } from "fs/promises";

import {
  optimizeProductImage,
  ProductImageError,
} from "../src/services/productImage.service";

const testProductImage = async () => {
  try {
    const inputPath = process.argv[2];

    if (!inputPath) {
      throw new Error(
        "Please provide an image file path."
      );
    }

    const original = await readFile(inputPath);

    console.log(
      "Original image size:",
      (original.length / 1024).toFixed(2),
      "KB"
    );

    const optimized =
      await optimizeProductImage(original);

    console.log(
      "Optimized image size:",
      (optimized.bytes / 1024).toFixed(2),
      "KB"
    );

    console.log(
      "Dimensions:",
      `${optimized.width} × ${optimized.height}`
    );

    console.log(
      "Format:",
      optimized.format
    );

    const reduction =
      (
        1 - optimized.bytes / original.length
      ) * 100;

    console.log(
      "File size reduction:",
      `${reduction.toFixed(2)}%`
    );

    await writeFile(
      "optimized-product.webp",
      optimized.buffer
    );

    console.log(
      "Optimized image saved successfully."
    );

  } catch (error) {
    if (error instanceof ProductImageError) {
      console.error(
        error.code,
        error.message
      );

    } else {
      console.error(error);
    }

    process.exitCode = 1;
  }
};

void testProductImage();