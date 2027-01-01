import "dotenv/config";

import type { Server } from "node:http";

import app from "./app";

import {
  validateEnvironment,
  EnvironmentError,
} from "./config/env";

import {
  connectDatabase,
  disconnectDatabase,
} from "./config/database";

let server: Server | undefined;

let stopRazorpayWebhookWorker:
  | (() => Promise<void>)
  | undefined;

let stopOnlineCheckoutRecoveryWorker:
  | (() => Promise<void>)
  | undefined;

  let stopOnlineRefundRecoveryWorker:
  | (() => Promise<void>)
  | undefined;

let shuttingDown = false;

const shutdown = async (
  exitCode = 0
): Promise<void> => {
  if (shuttingDown) return;

  shuttingDown = true;

  console.log("Graceful shutdown started");

  const timeout = setTimeout(() => {
    console.error("Graceful shutdown timed out");
    process.exit(1);
  }, 25000);

  try {
    const httpServer = server;

    if (httpServer?.listening) {
      await new Promise<void>((resolve, reject) => {
        httpServer.close((error) => {
          if (error) {
            reject(error);
            return;
          }

          resolve();
        });
      });

      console.log("HTTP server closed");
    }

    await stopRazorpayWebhookWorker?.();

    await stopOnlineCheckoutRecoveryWorker?.();

    await stopOnlineRefundRecoveryWorker?.();

    await disconnectDatabase();

    clearTimeout(timeout);

    console.log("Graceful shutdown completed");

    process.exit(exitCode);
  } catch {
    clearTimeout(timeout);

    console.error("Graceful shutdown failed");

    process.exit(1);
  }
};

const startServer = async (): Promise<void> => {
  try {
    const { port } = validateEnvironment();

    await connectDatabase();
    const {
      startRazorpayWebhookWorker,
    } = await import(
      "./workers/razorpayWebhook.worker.js"
    );

    stopRazorpayWebhookWorker =
      startRazorpayWebhookWorker();

    const {
      startOnlineCheckoutRecoveryWorker,
    } = await import(
      "./workers/onlineCheckoutRecovery.worker.js"
    );

    stopOnlineCheckoutRecoveryWorker =
      startOnlineCheckoutRecoveryWorker();

    const {
      startOnlineRefundRecoveryWorker,
    } = await import(
      "./workers/onlineRefundRecovery.worker.js"
    );

    stopOnlineRefundRecoveryWorker =
      startOnlineRefundRecoveryWorker();

    const httpServer = app.listen(
      port,
      "0.0.0.0",
      () => {
        console.log(`Server running on port ${port}`);

        console.log(
          `Environment: ${
            process.env.NODE_ENV || "development"
          }`
        );
      }
    );

    server = httpServer;

    httpServer.on("error", () => {
      console.error("HTTP server error");

      void shutdown(1);
    });

    process.once("SIGTERM", () => {
      void shutdown();
    });

    process.once("SIGINT", () => {
      void shutdown();
    });
  } catch (error: unknown) {
    if (error instanceof EnvironmentError) {
      console.error(
        "Configuration error:",
        error.message
      );
    } else {
      console.error("Unable to start the backend.");
    }

    await shutdown(1);
  }
};

void startServer();