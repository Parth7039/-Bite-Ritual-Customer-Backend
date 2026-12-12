import { randomBytes } from "crypto";

// Convert a product name into a URL-friendly value.
export const createSlugBase = (
  name: string
): string => {
  const slug = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 200)
    .replace(/-+$/g, "");

  return slug || "product";
};

// Generate a product slug with a random suffix.
//
// The database unique index provides the final
// guarantee against duplicate slugs.
export const generateProductSlug = (
  name: string
): string => {
  const base = createSlugBase(name);

  const suffix = randomBytes(6).toString("hex");

  return `${base}-${suffix}`;
};