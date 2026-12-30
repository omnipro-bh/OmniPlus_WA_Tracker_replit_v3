import {
  normalizeWhapiProduct,
  type WhapiProduct,
} from "./whapi";

/**
 * Product metadata persisted in `chat_messages.payload.product` for outbound
 * catalog sends, so the Inbox bubble can show the real name/price/image and a
 * "View" action without re-fetching the provider for every row.
 */
export type StoredProductPayload = {
  catalogId: string | null;
  productId: string;
  name?: string;
  description?: string;
  price?: number;
  currency?: string;
  imageUrl?: string;
  url?: string;
  availability?: string;
};

/** Index products from the standalone list and every collection by id. */
export function indexCatalogProducts(
  products: WhapiProduct[],
  collections: Array<{ products: WhapiProduct[] }>
): Map<string, WhapiProduct> {
  const byId = new Map<string, WhapiProduct>();
  for (const product of products) {
    if (!byId.has(product.id)) byId.set(product.id, product);
  }
  for (const collection of collections) {
    for (const product of collection.products) {
      if (!byId.has(product.id)) byId.set(product.id, product);
    }
  }
  return byId;
}

/** Find a product by id in the standalone and collection catalog lists. */
export function findCatalogProduct(
  products: WhapiProduct[],
  collections: Array<{ products: WhapiProduct[] }>,
  productId: string
): WhapiProduct | null {
  return indexCatalogProducts(products, collections).get(productId) ?? null;
}

/**
 * Prefer fields returned by the send response, filling any null/missing fields
 * from the catalog fetch (name, url, price, image, etc.).
 */
export function mergeWhapiProduct(
  primary: WhapiProduct | null,
  fallback: WhapiProduct | null
): WhapiProduct | null {
  if (!primary && !fallback) return null;
  if (!primary) return fallback;
  if (!fallback) return primary;
  return {
    id: fallback.id || primary.id,
    name: primary.name ?? fallback.name,
    description: primary.description ?? fallback.description,
    price: primary.price ?? fallback.price,
    currency: primary.currency ?? fallback.currency,
    imageUrl: primary.imageUrl ?? fallback.imageUrl,
    url: primary.url ?? fallback.url,
    availability: primary.availability ?? fallback.availability,
  };
}

/**
 * Extract product details from a provider send response when present. WHAPI
 * often returns only message ids, in which case this returns null and callers
 * fall back to the catalog metadata.
 */
export function extractSentProductInfo(
  result: any,
  productId: string
): WhapiProduct | null {
  if (!result || typeof result !== "object") return null;
  const candidates = [
    result.product,
    result.message?.product,
    result.data?.product,
    result.catalog_product,
    result,
  ];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "object") continue;
    const normalized = normalizeWhapiProduct(candidate, productId);
    if (
      normalized &&
      (normalized.name ||
        normalized.description ||
        normalized.price !== null ||
        normalized.imageUrl ||
        normalized.url ||
        normalized.availability)
    ) {
      return normalized;
    }
  }
  return null;
}

/** Build the compact JSON payload saved on outbound product messages. */
export function buildProductPayload(
  catalogId: string | null,
  productId: string,
  info: Partial<WhapiProduct> | null
): StoredProductPayload {
  const payload: StoredProductPayload = { catalogId, productId };
  if (!info) return payload;
  if (info.name) payload.name = info.name;
  if (info.description) payload.description = info.description;
  if (
    info.price !== null &&
    info.price !== undefined &&
    Number.isFinite(Number(info.price))
  ) {
    payload.price = Number(info.price);
  }
  if (info.currency) payload.currency = info.currency;
  if (info.imageUrl) payload.imageUrl = info.imageUrl;
  if (info.url) payload.url = info.url;
  if (info.availability) payload.availability = info.availability;
  return payload;
}
