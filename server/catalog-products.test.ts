import { test } from "node:test";
import assert from "node:assert";

// server/catalog-products.ts → server/whapi.ts → lazy DB pool (not queried).
process.env.DATABASE_URL ||= "postgresql://test:test@127.0.0.1:5432/test";

const {
  indexCatalogProducts,
  findCatalogProduct,
  mergeWhapiProduct,
  extractSentProductInfo,
  buildProductPayload,
} = await import("./catalog-products");

function product(overrides: Record<string, unknown> = {}) {
  return {
    id: "p1",
    name: null as string | null,
    description: null as string | null,
    price: null as number | null,
    currency: null as string | null,
    imageUrl: null as string | null,
    url: null as string | null,
    availability: null as string | null,
    ...overrides,
  };
}

test("indexCatalogProducts indexes standalone products and collection items", () => {
  const byId = indexCatalogProducts(
    [product({ id: "p1", name: "Standalone" })],
    [
      { products: [product({ id: "p1", name: "Duplicate hidden" })] },
      { products: [product({ id: "p2", name: "In collection" })] },
    ]
  );
  assert.equal(byId.get("p1")?.name, "Standalone");
  assert.equal(byId.get("p2")?.name, "In collection");
});

test("findCatalogProduct resolves products from standalone list and collections", () => {
  const standalone = product({ id: "26842729658675312", name: "Omni pro" });
  const inCollection = product({ id: "p2", name: "Collection item" });
  assert.equal(
    findCatalogProduct([standalone], [{ products: [inCollection] }], "26842729658675312")?.name,
    "Omni pro"
  );
  assert.equal(
    findCatalogProduct([standalone], [{ products: [inCollection] }], "p2")?.name,
    "Collection item"
  );
  assert.equal(findCatalogProduct([standalone], [], "missing"), null);
});

test("catalog fallback resolves an existing id-only row when direct lookup is empty", () => {
  const catalogProduct = product({
    id: "26842729658675312",
    name: "Omni pro",
    price: 25,
    currency: "USD",
  });
  const fromCatalog = findCatalogProduct([catalogProduct], [], "26842729658675312");
  const merged = mergeWhapiProduct(null, fromCatalog);
  const payload = buildProductPayload(null, "26842729658675312", merged);
  assert.equal(payload.name, "Omni pro");
  assert.equal(payload.price, 25);
  assert.equal(payload.currency, "USD");
});

test("extractSentProductInfo returns null when the send response only has ids", () => {
  assert.equal(
    extractSentProductInfo({ sent: true, message: { id: "msg_1" } }, "p1"),
    null
  );
  assert.equal(extractSentProductInfo(null, "p1"), null);
  assert.equal(extractSentProductInfo({}, "p1"), null);
});

test("extractSentProductInfo reads product metadata from send response shapes", () => {
  const nested = extractSentProductInfo(
    {
      sent: true,
      message: {
        id: "msg_1",
        product: {
          id: "p1",
          name: "Omni pro",
          url: "https://shop.example.test/products/omni-pro",
        },
      },
    },
    "p1"
  );
  assert.equal(nested?.name, "Omni pro");
  assert.equal(nested?.url, "https://shop.example.test/products/omni-pro");

  const flat = extractSentProductInfo(
    { name: "Omni pro", price: 25, currency: "USD" },
    "p1"
  );
  assert.equal(flat?.name, "Omni pro");
  assert.equal(flat?.price, 25);

  const retailerId = extractSentProductInfo(
    { product: { product_retailer_id: "sku-9", name: "Fallback id" } },
    "p1"
  );
  assert.equal(retailerId?.name, "Fallback id");
});

test("mergeWhapiProduct prefers send response fields and fills gaps from catalog", () => {
  const sent = product({
    id: "p1",
    name: "Omni pro",
    url: "https://shop.example.test/products/omni-pro",
  });
  const catalog = product({
    id: "p1",
    name: "Old catalog name",
    description: "Catalog description",
    price: 12.5,
    currency: "USD",
    imageUrl: "https://cdn.example.test/omni-pro.jpg",
    url: "https://shop.example.test/old",
    availability: "in stock",
  });
  const merged = mergeWhapiProduct(sent, catalog);
  assert.equal(merged?.name, "Omni pro");
  assert.equal(merged?.url, "https://shop.example.test/products/omni-pro");
  assert.equal(merged?.description, "Catalog description");
  assert.equal(merged?.price, 12.5);
  assert.equal(merged?.currency, "USD");
  assert.equal(merged?.imageUrl, "https://cdn.example.test/omni-pro.jpg");
  assert.equal(merged?.availability, "in stock");

  assert.equal(mergeWhapiProduct(null, catalog), catalog);
  assert.equal(mergeWhapiProduct(sent, null), sent);
  assert.equal(mergeWhapiProduct(null, null), null);
});

test("buildProductPayload saves name/url/price and omits empty fields", () => {
  assert.deepEqual(buildProductPayload(null, "p1", null), {
    catalogId: null,
    productId: "p1",
  });

  const payload = buildProductPayload("cat-1", "p1", {
    ...product({
      name: "Omni pro",
      description: "Great product",
      price: 25,
      currency: "USD",
      imageUrl: "https://cdn.example.test/omni-pro.jpg",
      url: "https://shop.example.test/products/omni-pro",
      availability: "in stock",
    }),
  });
  assert.deepEqual(payload, {
    catalogId: "cat-1",
    productId: "p1",
    name: "Omni pro",
    description: "Great product",
    price: 25,
    currency: "USD",
    imageUrl: "https://cdn.example.test/omni-pro.jpg",
    url: "https://shop.example.test/products/omni-pro",
    availability: "in stock",
  });

  const sparse = buildProductPayload(null, "p1", {
    ...product({ name: "Omni pro" }),
  });
  assert.deepEqual(sparse, { catalogId: null, productId: "p1", name: "Omni pro" });
});

test("id-only send response still saves catalog name/url in the payload", () => {
  const catalogInfo = product({
    id: "p1",
    name: "Omni pro",
    url: "https://shop.example.test/products/omni-pro",
    price: 12.5,
    currency: "USD",
  });
  const sentInfo = extractSentProductInfo(
    { sent: true, message: { id: "msg_1" } },
    "p1"
  );
  const merged = mergeWhapiProduct(sentInfo, catalogInfo);
  const payload = buildProductPayload(null, "p1", merged);
  assert.equal(payload.name, "Omni pro");
  assert.equal(payload.url, "https://shop.example.test/products/omni-pro");
  assert.equal(payload.price, 12.5);
});
