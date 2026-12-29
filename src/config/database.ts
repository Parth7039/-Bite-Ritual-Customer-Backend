import mongoose from "mongoose";

export const connectDatabase = async (): Promise<void> => {
  const uri = process.env.MONGODB_URI;

  if (!uri) {
    throw new Error("MONGODB_URI is missing.");
  }

  await mongoose.connect(uri, {
    serverSelectionTimeoutMS: 15000,
  });

  console.log("MongoDB connected successfully");
};

export const disconnectDatabase =
  async (): Promise<void> => {
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
      console.log("MongoDB disconnected successfully");
    }
  };

mongoose.connection.on("disconnected", () => {
  console.warn("MongoDB connection disconnected");
});

mongoose.connection.on("reconnected", () => {
  console.log("MongoDB connection restored");
});

mongoose.connection.on("error", () => {
  console.error("MongoDB connection error");
});