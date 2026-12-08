
import dotenv from "dotenv";
import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import readline from "readline/promises";
import { stdin as input, stdout as output } from "process";

import { connectDatabase } from "../src/config/database";
import User from "../src/models/User";

dotenv.config();

const rl = readline.createInterface({ input, output });

const createFirstAdmin = async () => {
  try {
    console.log("\n=== First Admin Account Setup ===\n");

    const name = (await rl.question("Admin name: ")).trim();
    const email = (await rl.question("Admin email: "))
      .trim()
      .toLowerCase();
    const password = await rl.question("Admin password: ");

    if (!name || !email || !password) {
      throw new Error("All fields are required.");
    }

    if (password.length < 12 || password.length > 128) {
      throw new Error(
        "Password must contain between 12 and 128 characters."
      );
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new Error("Please enter a valid email address.");
    }

    await connectDatabase();

    const existingAdmin = await User.exists({ role: "admin" });

    if (existingAdmin) {
      throw new Error(
        "An admin account already exists. Bootstrap operation stopped."
      );
    }

    const existingUser = await User.findOne({ email });

    if (existingUser) {
      throw new Error(
        "This email already belongs to an account. Use a different email."
      );
    }

    const hashedPassword = await bcrypt.hash(password, 12);

    await User.create({
      name,
      email,
      password: hashedPassword,
      role: "admin",
      isActive: true,
    });

    console.log("\nAdmin account created successfully.");
    console.log(`Admin email: ${email}`);
    console.log("Role: admin");
    console.log("\nYou can now use this account to access admin APIs.");
  } catch (error) {
    console.error(
      "\nAdmin creation failed:",
      error instanceof Error ? error.message : error
    );
    process.exitCode = 1;
  } finally {
    rl.close();
    await mongoose.disconnect();
  }
};

createFirstAdmin();
