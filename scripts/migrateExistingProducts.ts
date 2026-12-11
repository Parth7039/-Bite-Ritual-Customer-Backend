import "dotenv/config";

import mongoose from "mongoose";

import { connectDatabase } from "../src/config/database";
import Product from "../src/models/Product";

const migrateExistingProducts = async () => {
  try {
    // Restrict this migration to explicitly
    // authorized development environments.
    if (process.env.NODE_ENV !== "development") {
      throw new Error(
        "This migration is restricted to development environments."
      );
    }

    if (
      process.env.ALLOW_PRODUCT_MIGRATION !== "true"
    ) {
      throw new Error(
        "Product migration has not been authorized."
      );
    }

    const expectedDatabase =
      process.env.PRODUCT_MIGRATION_DATABASE;

    if (!expectedDatabase) {
      throw new Error(
        "PRODUCT_MIGRATION_DATABASE must be configured."
      );
    }

    await connectDatabase();

    const databaseName = mongoose.connection.name;

    if (databaseName !== expectedDatabase) {
      throw new Error(
        `Database mismatch. Connected to "${databaseName}".`
      );
    }

    console.log(
      `Connected database: ${databaseName}`
    );

    // Use the underlying collection so that
    // schema defaults do not affect detection.
    const collection = Product.collection;

    // Only migrate legacy products without
    // ownership or an assigned vendor.
    const filter = {
      ownershipType: {
        $exists: false,
      },

      vendor: null,

      approvalStatus: {
        $exists: false,
      },
    };

    const products =
      await collection
        .find(filter)
        .project({
          name: 1,
          slug: 1,
          price: 1,
          stock: 1,
          isActive: 1,
        })
        .toArray();

    console.log(
      `Legacy products found: ${products.length}`
    );

    if (products.length === 0) {
      console.log(
        "No legacy products require migration."
      );

      return;
    }

    console.table(products);

    // Preview mode is the default.
    if (!process.argv.includes("--apply")) {
      console.log(
        "Preview completed. No documents were modified."
      );

      console.log(
        "Run again with --apply to execute the migration."
      );

      return;
    }

    // Limit updates to the products included
    // in this execution's candidate list.
    const productIds = products.map(
      (product) => product._id
    );

    const result = await collection.updateMany(
      {
        ...filter,

        _id: {
          $in: productIds,
        },
      },

      {
        $set: {
          ownershipType: "platform",
          vendor: null,
          approvalStatus: "approved",
          isArchived: false,
          isAdminRestricted: false,
        },

        $inc: {
          __v: 1,
        },
      }
    );

    console.log("Product migration completed.");

    console.log(
      `Matched documents: ${result.matchedCount}`
    );

    console.log(
      `Modified documents: ${result.modifiedCount}`
    );

    const remaining =
      await collection.countDocuments(filter);

    console.log(
      `Remaining legacy products: ${remaining}`
    );

  } catch (error) {
    console.error(
      "Product migration failed:",
      error
    );

    process.exitCode = 1;

  } finally {
    await mongoose.disconnect();
  }
};

void migrateExistingProducts();