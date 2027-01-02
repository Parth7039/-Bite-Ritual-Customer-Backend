import OnlineFulfillmentCollection from "../models/OnlineFulfillmentCollection";
import { verifyOnlineCollectionStorage } from "./verifyOnlineCollectionStorage";

// Run before any future eligibility write transaction. Index creation and
// inspection must never be performed inside that transaction.
export const verifyOnlineFulfillmentCollectionStorage = async (): Promise<void> => {
  try {
    await verifyOnlineCollectionStorage();
    await OnlineFulfillmentCollection.init();
    const indexes = await OnlineFulfillmentCollection.collection.indexes();
    for (const field of ["fulfillment", "earning"]) {
      if (!indexes.some((index) =>
        index.unique === true &&
        Object.keys(index.key).length === 1 &&
        index.key[field] === 1 &&
        !index.sparse &&
        !index.partialFilterExpression
      )) throw new Error("A mandatory earning funding index is missing.");
    }
  } catch {
    throw new Error("ONLINE_FULFILLMENT_COLLECTION_STORAGE_NOT_READY");
  }
};
