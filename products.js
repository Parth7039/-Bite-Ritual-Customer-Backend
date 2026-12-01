
const products = [
  {
    name: "Toothpaste Tablets",
    slug: "toothpaste-tablets",
    description: "A temporary product listing for toothpaste tablets.",
    category: "toothpaste",
    images: [],
    price: 499,
    stock: 50,
    isActive: true,
    isFeatured: true
  },
  {
    name: "Bamboo Toothbrush",
    slug: "bamboo-toothbrush",
    description: "A temporary product listing for a bamboo toothbrush.",
    category: "toothbrush",
    images: [],
    price: 199,
    stock: 50,
    isActive: true,
    isFeatured: true
  },
  {
    name: "Reusable Tongue Scraper",
    slug: "reusable-tongue-scraper",
    description: "A temporary product listing for a reusable tongue scraper.",
    category: "tongue-care",
    images: [],
    price: 249,
    stock: 50,
    isActive: true,
    isFeatured: false
  }
];

products.forEach((product) => {
  db.products.updateOne(
    { slug: product.slug },
    { $set: product },
    { upsert: true }
  );
});

print("Temporary products inserted or updated successfully!");
