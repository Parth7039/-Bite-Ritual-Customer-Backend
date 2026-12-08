import mongoose from "mongoose";

export const connectDatabase = async () => {
  try {
    if (!process.env.MONGODB_URI) {
      throw new Error("MONGODB_URI is missing");
    }

    await mongoose.connect(process.env.MONGODB_URI);

    console.log("MongoDB connected successfully");
  } catch (error) {
      console.error("MongoDB connection failed:");
      console.dir(error, {
        depth: null,
        colors: true,
      });
    process.exit(1);
  }
};