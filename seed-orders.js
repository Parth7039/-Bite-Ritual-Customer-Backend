
const customer = db.users.findOne({
  email: "parthbhamare7039@gmail.com"
});

if (!customer) {
  throw new Error("Customer not found. Check the email address.");
}

const orders = [
  {
    orderNumber: "BR-TEST-1001",
    user: customer._id,

    items: [
      {
        productId: "toothpaste-tablets",
        name: "Hydroxyapatite Toothpaste Tablets",
        slug: "toothpaste-tablets",
        quantity: 2,
        unitPrice: 499,
        totalPrice: 998
      },
      {
        productId: "bamboo-toothbrush",
        name: "Bamboo Toothbrush",
        slug: "bamboo-toothbrush",
        quantity: 1,
        unitPrice: 199,
        totalPrice: 199
      }
    ],

    shippingAddress: {
      fullName: "Test Customer",
      phone: "9876543210",
      addressLine1: "Flat 201, Green Heights",
      addressLine2: "Near Central Park",
      city: "Mumbai",
      state: "Maharashtra",
      postalCode: "400001",
      country: "India"
    },

    subtotal: 1197,
    shippingCost: 0,
    discount: 100,
    totalAmount: 1097,

    paymentMethod: "UPI",
    paymentStatus: "paid",
    orderStatus: "delivered",

    trackingNumber: "TRK123456789",
    courierName: "Blue Dart",
    trackingUrl: "https://www.bluedart.com/",

    trackingHistory: [
      {
        status: "placed",
        description: "Your order has been successfully placed.",
        timestamp: new Date("2026-11-15T09:00:00Z")
      },
      {
        status: "payment_confirmed",
        description: "Payment received successfully.",
        timestamp: new Date("2026-11-15T09:05:00Z")
      },
      {
        status: "processing",
        description: "Your order is being prepared.",
        timestamp: new Date("2026-11-15T12:00:00Z")
      },
      {
        status: "packed",
        description: "Your package has been packed.",
        timestamp: new Date("2026-11-16T08:00:00Z")
      },
      {
        status: "shipped",
        description: "Your order has been shipped.",
        timestamp: new Date("2026-11-16T14:00:00Z")
      },
      {
        status: "out_for_delivery",
        description: "Your order is out for delivery.",
        timestamp: new Date("2026-11-18T07:00:00Z")
      },
      {
        status: "delivered",
        description: "Your order has been delivered.",
        timestamp: new Date("2026-11-18T13:00:00Z")
      }
    ],

    createdAt: new Date("2026-11-15T09:00:00Z"),
    updatedAt: new Date("2026-11-18T13:00:00Z")
  },

  {
    orderNumber: "BR-TEST-1002",
    user: customer._id,

    items: [
      {
        productId: "tongue-scraper",
        name: "Reusable Tongue Scraper",
        slug: "reusable-tongue-scraper",
        quantity: 2,
        unitPrice: 249,
        totalPrice: 498
      }
    ],

    shippingAddress: {
      fullName: "Test Customer",
      phone: "9876543210",
      addressLine1: "Flat 201, Green Heights",
      addressLine2: "Near Central Park",
      city: "Mumbai",
      state: "Maharashtra",
      postalCode: "400001",
      country: "India"
    },

    subtotal: 498,
    shippingCost: 50,
    discount: 0,
    totalAmount: 548,

    paymentMethod: "UPI",
    paymentStatus: "paid",
    orderStatus: "shipped",

    trackingNumber: "TRK987654321",
    courierName: "Delhivery",
    trackingUrl: "https://www.delhivery.com/",

    trackingHistory: [
      {
        status: "placed",
        description: "Your order has been placed.",
        timestamp: new Date("2026-11-24T08:00:00Z")
      },
      {
        status: "payment_confirmed",
        description: "Payment confirmed.",
        timestamp: new Date("2026-11-24T08:05:00Z")
      },
      {
        status: "processing",
        description: "Your order is being processed.",
        timestamp: new Date("2026-11-24T12:00:00Z")
      },
      {
        status: "packed",
        description: "Your package is ready for dispatch.",
        timestamp: new Date("2026-11-25T09:00:00Z")
      },
      {
        status: "shipped",
        description: "Your order has been shipped.",
        timestamp: new Date("2026-11-25T15:00:00Z")
      }
    ],

    createdAt: new Date("2026-11-24T08:00:00Z"),
    updatedAt: new Date("2026-11-25T15:00:00Z")
  },

  {
    orderNumber: "BR-TEST-1003",
    user: customer._id,

    items: [
      {
        productId: "toothpaste-tablets",
        name: "Hydroxyapatite Toothpaste Tablets",
        slug: "toothpaste-tablets",
        quantity: 1,
        unitPrice: 499,
        totalPrice: 499
      }
    ],

    shippingAddress: {
      fullName: "Test Customer",
      phone: "9876543210",
      addressLine1: "Flat 201, Green Heights",
      addressLine2: "Near Central Park",
      city: "Mumbai",
      state: "Maharashtra",
      postalCode: "400001",
      country: "India"
    },

    subtotal: 499,
    shippingCost: 50,
    discount: 0,
    totalAmount: 549,

    paymentMethod: "COD",
    paymentStatus: "cod_pending",
    orderStatus: "processing",

    trackingHistory: [
      {
        status: "placed",
        description: "Your COD order has been placed.",
        timestamp: new Date("2026-11-26T10:00:00Z")
      },
      {
        status: "processing",
        description: "Your order is being prepared.",
        timestamp: new Date("2026-11-26T13:00:00Z")
      }
    ],

    createdAt: new Date("2026-11-26T10:00:00Z"),
    updatedAt: new Date("2026-11-26T13:00:00Z")
  }
];

const result = db.orders.insertMany(orders);

print("Inserted orders:", result.insertedCount);
