import {
  Request,
  Response,
  NextFunction,
} from "express";

import multer from "multer";

// Maximum original file size: 5 MiB.
export const MAX_PRODUCT_IMAGE_SIZE =
  5 * 1024 * 1024;

// Maximum images associated with one product.
export const MAX_PRODUCT_IMAGES = 5;

// Accepted browser-reported MIME types.
const allowedMimeTypes = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
]);

// Custom error for unsupported image formats.
class UnsupportedImageTypeError extends Error {
  constructor() {
    super(
      "Only JPEG, PNG and WebP images are supported."
    );

    this.name = "UnsupportedImageTypeError";
  }
}

// Configure Multer.
const upload = multer({
  // Store uploaded files temporarily in memory.
  // Nothing is written to the local filesystem.
  storage: multer.memoryStorage(),

  limits: {
    fileSize: MAX_PRODUCT_IMAGE_SIZE,

    files: 1,

    // This endpoint only accepts an image file.
    fields: 0,

    parts: 2,

    fieldNameSize: 100,

    headerPairs: 100,
  },

  fileFilter: (_req, file, callback) => {
    if (!allowedMimeTypes.has(file.mimetype)) {
      return callback(
        new UnsupportedImageTypeError()
      );
    }

    return callback(null, true);
  },
});

// Only accept one file named "image".
const uploadSingleImage = upload.single("image");

// Process multipart product image requests.
export const uploadProductImage = (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  if (!req.is("multipart/form-data")) {
    return res.status(415).json({
      success: false,

      code: "INVALID_CONTENT_TYPE",

      message:
        "Image uploads must use multipart/form-data.",
    });
  }

  uploadSingleImage(req, res, (error: unknown) => {
    // Handle unsupported MIME types.
    if (error instanceof UnsupportedImageTypeError) {
      return res.status(415).json({
        success: false,

        code: "UNSUPPORTED_IMAGE_TYPE",

        message: error.message,
      });
    }

    // Handle Multer-specific errors.
    if (error instanceof multer.MulterError) {
      if (error.code === "LIMIT_FILE_SIZE") {
        return res.status(413).json({
          success: false,

          code: "IMAGE_TOO_LARGE",

          message:
            "Product images cannot exceed 5 MB.",
        });
      }

      if (
        error.code === "LIMIT_FILE_COUNT" ||
        error.code === "LIMIT_UNEXPECTED_FILE"
      ) {
        return res.status(400).json({
          success: false,

          code: "INVALID_IMAGE_UPLOAD",

          message:
            "Upload exactly one file using the image field.",
        });
      }

      return res.status(400).json({
        success: false,

        code: "INVALID_MULTIPART_REQUEST",

        message:
          "Invalid product image upload request.",
      });
    }

    // Handle malformed multipart requests.
    if (error) {
      console.error(
        "Product image upload error:",
        error instanceof Error
          ? error.message
          : "Unknown upload error"
      );

      return res.status(400).json({
        success: false,

        code: "IMAGE_UPLOAD_FAILED",

        message:
          "Unable to process the uploaded image.",
      });
    }

    // Verify that a file was actually provided.
    if (!req.file || req.file.size === 0) {
      return res.status(400).json({
        success: false,

        code: "IMAGE_REQUIRED",

        message:
          "Please select an image to upload.",
      });
    }

    return next();
  });
};