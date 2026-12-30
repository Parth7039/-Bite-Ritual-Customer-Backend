import Razorpay from "razorpay";

let razorpayClient: Razorpay | null = null;

export const isRazorpayEnabled = (): boolean => {
  return (
    process.env.RAZORPAY_PAYMENTS_ENABLED === "true"
  );
};

export const getRazorpayClient = (): Razorpay => {

  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;

  if (!keyId || !keySecret) {
    throw new Error(
      "Razorpay credentials are missing."
    );
  }

  // Restrict the current development phase
  // to Razorpay test credentials.
  if (!keyId.startsWith("rzp_test_")) {
    throw new Error(
      "Only Razorpay test mode is currently supported."
    );
  }

  if (!razorpayClient) {
    razorpayClient = new Razorpay({
      key_id: keyId,
      key_secret: keySecret,
    });
  }

  return razorpayClient;
};