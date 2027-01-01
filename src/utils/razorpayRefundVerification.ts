import {
  getRazorpayClient,
} from "../config/razorpay";

import type {
  IOnlineRefund,
} from "../models/OnlineRefund";

export interface VerifiedGatewayRefund {
  gatewayRefundId: string;

  status:
    | "pending"
    | "processed"
    | "failed";
}

const asObject = (
  value: unknown
): Record<string, unknown> | null => {
  if (
    typeof value !== "object" ||

    value === null ||

    Array.isArray(value)
  ) {
    return null;
  }

  return value as Record<string, unknown>;
};

// Verify the refund against the original ledger.

const validateGatewayRefund = (
  raw: unknown,

  refund: IOnlineRefund
): VerifiedGatewayRefund => {
  const entity = asObject(raw);

  const refundId = entity?.id;

  const status = entity?.status;

  if (
    !entity ||

    entity.entity !== "refund" ||

    typeof refundId !== "string" ||

    !/^rfnd_[a-zA-Z0-9]{1,100}$/.test(
      refundId
    ) ||

    entity.payment_id !==
      refund.gatewayPaymentId ||

    entity.amount !==
      refund.amountPaise ||

    entity.currency !== "INR" ||

    entity.receipt !== refund.receipt ||

    (
      refund.gatewayRefundId &&

      refund.gatewayRefundId !== refundId
    ) ||

    (
      status !== "pending" &&

      status !== "processed" &&

      status !== "failed"
    )
  ) {
    throw new Error(
      "GATEWAY_REFUND_DETAILS_MISMATCH"
    );
  }

  return {
    gatewayRefundId: refundId,

    status,
  };
};

// Retrieve and independently verify a refund.

export const fetchVerifiedGatewayRefund =
  async (
    refund: IOnlineRefund
  ): Promise<VerifiedGatewayRefund | null> => {
    const razorpay = getRazorpayClient();

    // Verify an already-known refund reference.

    if (refund.gatewayRefundId) {
      const result =
        await razorpay.refunds.fetch(
          refund.gatewayRefundId
        );

      return validateGatewayRefund(
        result,

        refund
      );
    }

    // Recover a refund whose identifier
    // was not persisted locally.

    const collection =
      await razorpay.payments.fetchMultipleRefund(
        refund.gatewayPaymentId,

        {
          count: 100,

          skip: 0,
        }
      );

    if (
      !Array.isArray(collection.items) ||

      collection.items.length >= 100
    ) {
      throw new Error(
        "REFUND_SEARCH_INCOMPLETE"
      );
    }

    // Match the exact original receipt.

    const matchingRefunds =
      collection.items.filter(
        (entry) =>
          asObject(entry)?.receipt ===
          refund.receipt
      );

    if (matchingRefunds.length === 0) {
      return null;
    }

    if (matchingRefunds.length !== 1) {
      throw new Error(
        "AMBIGUOUS_GATEWAY_REFUND"
      );
    }

    const verified =
      validateGatewayRefund(
        matchingRefunds[0],

        refund
      );

    // Independently fetch the recovered refund.

    const result =
      await razorpay.refunds.fetch(
        verified.gatewayRefundId
      );

    const confirmed =
      validateGatewayRefund(
        result,

        refund
      );

    if (
      confirmed.gatewayRefundId !==
        verified.gatewayRefundId
    ) {
      throw new Error(
        "RECOVERED_REFUND_REFERENCE_MISMATCH"
      );
    }

    return confirmed;
  };