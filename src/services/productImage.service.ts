import { randomBytes } from "crypto";

import sharp from "sharp";

import type {
  UploadApiResponse,
} from "cloudinary";

import type {
  IProductImageAsset,
} from "../models/Product";

import {
  getCloudinary,
  getProductImageFolder,
} from "../config/cloudinary";

// Image processing configuration.
const MAX_IMAGE_SIZE = 5 * 1024 * 1024;

const MAX_INPUT_WIDTH = 6000;

const MAX_INPUT_HEIGHT = 6000;

const MAX_INPUT_PIXELS = 25_000_000;

const MAX_OUTPUT_WIDTH = 1600;

const MAX_OUTPUT_HEIGHT = 1600;

const OUTPUT_QUALITY = 85;

// Accepted decoded image formats.
const allowedImageFormats = new Set([
  "jpeg",
  "png",
  "webp",
]);

// Supported error codes.
export type ProductImageErrorCode =
  | "IMAGE_REQUIRED"
  | "IMAGE_TOO_LARGE"
  | "INVALID_IMAGE_CONTENT"
  | "UNSUPPORTED_IMAGE_FORMAT"
  | "ANIMATED_IMAGE_NOT_SUPPORTED"
  | "IMAGE_DIMENSIONS_EXCEEDED"
  | "CLOUDINARY_UPLOAD_FAILED"
  | "CLOUDINARY_DELETE_FAILED";

// Structured image processing errors.
export class ProductImageError extends Error {
  constructor(
    public readonly code: ProductImageErrorCode,

    message: string,

    public readonly statusCode: number
  ) {
    super(message);

    this.name = "ProductImageError";
  }
}

// Optimized image result.
export interface OptimizedProductImage {
  buffer: Buffer;

  width: number;

  height: number;

  format: "webp";

  bytes: number;
}

// Validate JPEG, PNG and WebP file signatures
// before passing the buffer to Sharp.
const hasSupportedImageSignature = (
  buffer: Buffer
): boolean => {
  // JPEG signature.
  const isJpeg =
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff;

  // PNG signature.
  const isPng =
    buffer.length >= 8 &&
    buffer.subarray(0, 8).equals(
      Buffer.from([
        0x89,
        0x50,
        0x4e,
        0x47,
        0x0d,
        0x0a,
        0x1a,
        0x0a,
      ])
    );

  // WebP signature.
  const isWebp =
    buffer.length >= 12 &&
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WEBP";

  return isJpeg || isPng || isWebp;
};

// Detect the animation control chunk in APNG.
const isAnimatedPng = (buffer: Buffer): boolean => {
  let offset = 8;

  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);

    const end = offset + length + 12;

    if (end > buffer.length) {
      break;
    }

    const type = buffer.toString(
      "ascii",
      offset + 4,
      offset + 8
    );

    if (type === "acTL") {
      return true;
    }

    if (type === "IEND") {
      break;
    }

    offset = end;
  }

  return false;
};

// Validate and optimize an uploaded image.
export const optimizeProductImage = async (
  buffer: Buffer
): Promise<OptimizedProductImage> => {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new ProductImageError(
      "IMAGE_REQUIRED",
      "Please provide an image.",
      400
    );
  }

  if (buffer.length > MAX_IMAGE_SIZE) {
    throw new ProductImageError(
      "IMAGE_TOO_LARGE",
      "Product images cannot exceed 5 MB.",
      413
    );
  }

  if (!hasSupportedImageSignature(buffer)) {
    throw new ProductImageError(
      "UNSUPPORTED_IMAGE_FORMAT",
      "Only valid JPEG, PNG and WebP images are supported.",
      415
    );
  }

  try {
    // Initialize Sharp with strict input limits.
    const image = sharp(buffer, {
      failOn: "warning",

      limitInputPixels: MAX_INPUT_PIXELS,
    });

    // Retrieve actual image metadata.
    const metadata = await image.metadata();

    if (
      !metadata.format ||
      !allowedImageFormats.has(metadata.format)
    ) {
      throw new ProductImageError(
        "UNSUPPORTED_IMAGE_FORMAT",
        "The uploaded file is not a supported image.",
        415
      );
    }

    // Reject animated or multi-frame images.
    if (
      (metadata.pages ?? 1) > 1 ||
      (
        metadata.format === "png" &&
        isAnimatedPng(buffer)
      )
    ) {
      throw new ProductImageError(
        "ANIMATED_IMAGE_NOT_SUPPORTED",
        "Animated product images are not supported.",
        400
      );
    }

    // Verify valid image dimensions.
    const width = metadata.width;

    const height = metadata.height;

    if (!width || !height) {
      throw new ProductImageError(
        "INVALID_IMAGE_CONTENT",
        "Unable to determine image dimensions.",
        400
      );
    }

    // Prevent excessively large images.
    if (
      width > MAX_INPUT_WIDTH ||
      height > MAX_INPUT_HEIGHT ||
      width * height > MAX_INPUT_PIXELS
    ) {
      throw new ProductImageError(
        "IMAGE_DIMENSIONS_EXCEEDED",
        "Images must not exceed 6000 × 6000 pixels or 25 megapixels.",
        400
      );
    }

    // Decode, correct orientation, resize
    // and re-encode the image.
    const { data, info } = await image
      .rotate()

      .resize({
        width: MAX_OUTPUT_WIDTH,

        height: MAX_OUTPUT_HEIGHT,

        fit: "inside",

        withoutEnlargement: true,
      })

      .webp({
        quality: OUTPUT_QUALITY,

        effort: 4,
      })

      .toBuffer({
        resolveWithObject: true,
      });

    // Apply the same size limit to the output.
    if (data.length > MAX_IMAGE_SIZE) {
      throw new ProductImageError(
        "IMAGE_TOO_LARGE",
        "The processed image exceeds the supported size.",
        413
      );
    }

    return {
      buffer: data,

      width: info.width,

      height: info.height,

      format: "webp",

      bytes: data.length,
    };

  } catch (error) {
    if (error instanceof ProductImageError) {
      throw error;
    }

    throw new ProductImageError(
      "INVALID_IMAGE_CONTENT",
      "The image is corrupted, invalid or exceeds the supported processing limits.",
      400
    );
  }
};

// Generate a server-controlled Cloudinary public ID.
//
// Each vendor and product receives its own namespace.
export const generateProductImagePublicId = (
  vendorId: string,

  productId: string
): string => {
  const objectIdPattern = /^[a-fA-F0-9]{24}$/;

  if (
    !objectIdPattern.test(vendorId) ||
    !objectIdPattern.test(productId)
  ) {
    throw new Error(
      "Invalid vendor or product identifier."
    );
  }

  const folder = getProductImageFolder();

  const imageId = randomBytes(16).toString("hex");

  return (
    `${folder}/` +
    `${vendorId.toLowerCase()}/` +
    `${productId.toLowerCase()}/` +
    imageId
  );
};

// Verify that a public ID belongs to
// the expected product namespace.
const verifyProductImagePublicId = (
  publicId: string,

  vendorId: string,

  productId: string
): boolean => {
  const objectIdPattern = /^[a-fA-F0-9]{24}$/;

  if (
    !objectIdPattern.test(vendorId) ||
    !objectIdPattern.test(productId)
  ) {
    return false;
  }

  const prefix =
    `${getProductImageFolder()}/` +
    `${vendorId.toLowerCase()}/` +
    `${productId.toLowerCase()}/`;

  if (!publicId.startsWith(prefix)) {
    return false;
  }

  const suffix = publicId.slice(prefix.length);

  return /^[a-f0-9]{32}$/.test(suffix);
};

// Upload an optimized image to Cloudinary.
export const uploadProductImageToCloudinary =
  async (
    image: OptimizedProductImage,

    vendorId: string,

    productId: string
  ): Promise<IProductImageAsset> => {
    const cloudinary = getCloudinary();

    const publicId =
      generateProductImagePublicId(
        vendorId,
        productId
      );

    try {
      const result =
        await new Promise<UploadApiResponse>(
          (resolve, reject) => {
            const stream =
              cloudinary.uploader.upload_stream(
                {
                  resource_type: "image",

                  type: "upload",

                  public_id: publicId,

                  format: "webp",

                  overwrite: false,

                  use_filename: false,

                  unique_filename: false,

                  timeout: 60_000,
                },

                (error, result) => {
                  if (error) {
                    return reject(error);
                  }

                  if (!result) {
                    return reject(
                      new Error(
                        "Empty Cloudinary upload response."
                      )
                    );
                  }

                  return resolve(result);
                }
              );

            stream.on("error", reject);

            stream.end(image.buffer);
          }
        );

      // Verify the returned asset information.
      if (
        !result.asset_id ||
        !result.secure_url ||
        result.public_id !== publicId ||
        result.format !== "webp" ||
        result.resource_type !== "image" ||
        !result.width ||
        !result.height ||
        !result.bytes
      ) {
        throw new Error(
          "Invalid Cloudinary upload response."
        );
      }

      return {
        assetId: result.asset_id,

        publicId: result.public_id,

        secureUrl: result.secure_url,

        width: result.width,

        height: result.height,

        format: result.format,

        bytes: result.bytes,

        uploadedAt: new Date(),
      };

    } catch (error) {
      console.error(
        "Cloudinary upload failed for:",
        publicId,
        error instanceof Error
          ? error.message
          : "Cloudinary request failed"
      );

      // Best-effort cleanup of this newly generated
      // asset ID if the upload completed remotely.
      try {
        await deleteProductImageFromCloudinary(
          publicId,
          vendorId,
          productId
        );

      } catch (cleanupError) {
        console.error(
          "Cloudinary cleanup required:",
          publicId
        );
      }

      throw new ProductImageError(
        "CLOUDINARY_UPLOAD_FAILED",
        "Unable to upload the product image. Please try again.",
        502
      );
    }
  };

// Delete a Cloudinary asset associated
// with the expected product namespace.
//
// Controllers must additionally verify database
// ownership and the stored image asset record.
export const deleteProductImageFromCloudinary =
  async (
    publicId: string,

    vendorId: string,

    productId: string
  ): Promise<void> => {
    if (
      !verifyProductImagePublicId(
        publicId,
        vendorId,
        productId
      )
    ) {
      throw new ProductImageError(
        "CLOUDINARY_DELETE_FAILED",
        "Invalid product image identifier.",
        400
      );
    }

    try {
      const cloudinary = getCloudinary();

      const result =
        await cloudinary.uploader.destroy(
          publicId,
          {
            resource_type: "image",

            type: "upload",

            invalidate: true,
          }
        );

      if (
        result.result !== "ok" &&
        result.result !== "not found"
      ) {
        throw new Error(
          "Unexpected Cloudinary deletion response."
        );
      }

    } catch (error) {
      console.error(
        "Cloudinary deletion failed for:",
        publicId
      );

      throw new ProductImageError(
        "CLOUDINARY_DELETE_FAILED",
        "Unable to remove the stored product image.",
        502
      );
    }
  };