import OnlineCollectionBatch from "../models/OnlineCollectionBatch";
import OnlineCollection from "../models/OnlineCollection";

// No collection confirmation or allocation can proceed unless the database
// enforces all mandatory uniqueness constraints.
export const verifyOnlineCollectionStorage = async (): Promise<void> => {
  try {
    await OnlineCollectionBatch.init();
    await OnlineCollection.init();

    const [batchIndexes, collectionIndexes] = await Promise.all([
      OnlineCollectionBatch.collection.indexes(),
      OnlineCollection.collection.indexes(),
    ]);

    const required = [
      { indexes: batchIndexes, fields: ["gatewaySettlementId", "utr"] },
      {
        indexes: collectionIndexes,
        fields: ["checkout", "order", "gatewayPaymentId", "gatewayOrderId"],
      },
    ];

    for (const { indexes, fields } of required) {
      for (const field of fields) {
        const exists = indexes.some(
          (index) =>
            index.unique === true &&
            Object.keys(index.key).length === 1 &&
            index.key[field] === 1 &&
            !index.sparse &&
            !index.partialFilterExpression
        );

        if (!exists) throw new Error("Required online collection index is missing.");
      }
    }
  } catch {
    // Do not log financial references or credentials.
    throw new Error("ONLINE_COLLECTION_STORAGE_NOT_READY");
  }
};
