import { test } from "node:test";
import assert from "node:assert";

// server/whapi.ts → server/storage.ts → server/db.ts throws at import unless
// DATABASE_URL is set. Set a dummy (the pool is lazy and these tests never query).
process.env.DATABASE_URL ||= "postgresql://test:test@127.0.0.1:5432/test";

const { getWhapiCatalog, getWhapiProduct, sendWhapiProduct } = await import("./whapi");
const { catalogUnavailableMessage } = await import("./inbox-sync");

function jsonResponse(body: any, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

interface RecordedCall {
  url: string;
  path: string;
  method: string;
  headers: any;
  body: unknown;
}

async function withMockFetch<T>(
  handler: (call: RecordedCall) => Response,
  run: (calls: RecordedCall[]) => Promise<T>
): Promise<T> {
  const originalFetch = globalThis.fetch;
  const calls: RecordedCall[] = [];
  globalThis.fetch = (async (url: any, opts: any) => {
    const parsed = new URL(String(url));
    const call: RecordedCall = {
      url: String(url),
      path: parsed.pathname,
      method: opts?.method ?? "GET",
      headers: opts?.headers,
      body: opts?.body ? JSON.parse(opts.body) : undefined,
    };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;

  try {
    return await run(calls);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function silenceWarnings<T>(run: () => Promise<T>): Promise<T> {
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    return await run();
  } finally {
    console.warn = originalWarn;
  }
}

test("getWhapiCatalog parses products, collections (with backfill) and business info", async () => {
  await withMockFetch(
    (call) => {
      if (call.path === "/business/products") {
        return jsonResponse({
          products: [
            {
              id: "p1",
              product_retailer_id: "sku-1",
              name: "Tea",
              description: "Black tea",
              price: 12.5,
              currency: "USD",
              images: [{ link: "https://cdn.example.test/1.jpg" }],
              availability: "in stock",
            },
            {
              // Duplicate of p1 by id should be dropped.
              id: "p1",
              name: "Tea duplicate",
              price: 1,
              currency: "USD",
              images: [],
              availability: "in stock",
            },
            {
              // No id: falls back to product_retailer_id; string image URL.
              product_retailer_id: "r2",
              name: "Coffee",
              price: "3",
              currency: "USD",
              images: ["https://cdn.example.test/2.jpg"],
              availability: "available",
            },
          ],
        });
      }
      if (call.path === "/business/collections") {
        return jsonResponse({
          collections: [
            {
              id: "c1",
              name: "Drinks",
              products: [
                {
                  id: "p3",
                  name: "Juice",
                  price: 4,
                  currency: "USD",
                  images: [{ url: "https://cdn.example.test/3.jpg" }],
                  availability: "available",
                },
              ],
            },
            { id: "c2", name: "Snacks" },
          ],
        });
      }
      if (call.path === "/business/collections/c2/products") {
        return jsonResponse({
          products: [
            {
              id: "p4",
              name: "Chips",
              price: 2,
              currency: "USD",
              images: [],
              availability: "available",
            },
          ],
        });
      }
      if (call.path === "/business") {
        return jsonResponse({
          name: "Demo Shop",
          description: "Synthetic catalog",
          address: "1 Test Street",
          email: "shop@example.test",
          websites: ["https://shop.example.test"],
          profile_pic: "https://cdn.example.test/logo.png",
        });
      }
      return jsonResponse({ error: { message: "unexpected path" } }, 404);
    },
    async (calls) => {
      const result = await getWhapiCatalog("tok");
      assert.equal(result.status, null);
      assert.equal(result.error, null);
      assert.equal(result.empty, false);

      assert.equal(result.products.length, 2);
      assert.equal(result.products[0].id, "p1");
      assert.equal(result.products[0].name, "Tea");
      assert.equal(result.products[0].price, 12.5);
      assert.equal(result.products[0].imageUrl, "https://cdn.example.test/1.jpg");
      assert.equal(result.products[1].id, "r2");
      assert.equal(result.products[1].price, 3);
      assert.equal(result.products[1].imageUrl, "https://cdn.example.test/2.jpg");

      assert.equal(result.collections.length, 2);
      assert.equal(result.collections[0].products[0].id, "p3");
      assert.equal(
        result.collections[0].products[0].imageUrl,
        "https://cdn.example.test/3.jpg"
      );
      assert.equal(result.collections[1].products.length, 1);
      assert.equal(result.collections[1].products[0].id, "p4");

      assert.equal(result.business?.name, "Demo Shop");
      assert.equal(result.business?.email, "shop@example.test");
      assert.deepEqual(result.business?.websites, ["https://shop.example.test"]);
      assert.equal(result.business?.profilePicUrl, "https://cdn.example.test/logo.png");

      assert.ok(calls.some((call) => call.path === "/business/products"));
      assert.ok(calls.some((call) => call.url.includes("/business/products?count=500")));
      assert.ok(calls.some((call) => call.path === "/business/collections"));
      assert.ok(calls.some((call) => call.path === "/business"));
      assert.ok(
        calls.some(
          (call) =>
            call.path === "/business/collections/c2/products" &&
            call.url.includes("products_count=30")
        )
      );
      for (const call of calls) {
        assert.equal(call.headers.Authorization, "Bearer tok");
      }
    }
  );
});

test("getWhapiCatalog reports 402 quota and catalogUnavailableMessage stays neutral", async () => {
  await silenceWarnings(async () => {
    await withMockFetch(
      () => jsonResponse({ error: { message: "Plan quota exhausted" } }, 402),
      async () => {
        const result = await getWhapiCatalog("tok");
        assert.equal(result.status, 402);
        assert.equal(result.empty, false);
        assert.deepEqual(result.products, []);
        assert.deepEqual(result.collections, []);

        const summary = catalogUnavailableMessage(result.status, result.empty);
        assert.equal(summary.reason, "quota");
        assert.match(summary.message || "", /^Catalog unavailable from provider/);
        assert.equal((summary.message || "").includes("WHAPI"), false);
      }
    );
  });
});

test("getWhapiCatalog marks a successful empty catalog as empty", async () => {
  await withMockFetch(
    (call) => {
      if (call.path === "/business") return jsonResponse({});
      return jsonResponse({ products: [], collections: [] });
    },
    async () => {
      const result = await getWhapiCatalog("tok");
      assert.equal(result.status, null);
      assert.equal(result.empty, true);
      const summary = catalogUnavailableMessage(result.status, result.empty);
      assert.equal(summary.reason, "empty");
      assert.equal(summary.message, "No catalog items found for this channel.");
    }
  );
});

test("getWhapiCatalog keeps collections when only the product list fails", async () => {
  await silenceWarnings(async () => {
    await withMockFetch(
      (call) => {
        if (call.path === "/business/products") {
          return jsonResponse({ error: { message: "Forbidden" } }, 403);
        }
        if (call.path === "/business/collections") {
          return jsonResponse({
            collections: [
              {
                id: "c1",
                name: "Drinks",
                products: [{ id: "p3", name: "Juice", price: 4, currency: "USD" }],
              },
            ],
          });
        }
        return jsonResponse({ name: "Demo Shop" });
      },
      async () => {
        const result = await getWhapiCatalog("tok");
        assert.equal(result.status, null);
        assert.equal(result.empty, false);
        assert.equal(result.collections.length, 1);
        assert.equal(result.collections[0].products[0].id, "p3");
      }
    );
  });
});

test("getWhapiCatalog surfaces collection failure when no products exist", async () => {
  await silenceWarnings(async () => {
    await withMockFetch(
      (call) => {
        if (call.path === "/business/collections") {
          return jsonResponse({ error: { message: "Forbidden" } }, 403);
        }
        if (call.path === "/business") return jsonResponse({});
        return jsonResponse({ products: [] });
      },
      async () => {
        const result = await getWhapiCatalog("tok");
        assert.equal(result.status, 403);
        assert.equal(result.empty, false);
        assert.equal(catalogUnavailableMessage(result.status, result.empty).reason, "permission");
      }
    );
  });
});

test("catalogUnavailableMessage distinguishes permission, auth, rate limit, 404 and 500", () => {
  const cases: Array<[number | null, boolean, string]> = [
    [402, false, "quota"],
    [403, false, "permission"],
    [401, false, "unauthorized"],
    [429, false, "rate_limited"],
    [404, false, "not_found"],
    [500, false, "unavailable"],
    [null, true, "empty"],
    [null, false, "ok"],
  ];
  for (const [status, empty, reason] of cases) {
    const summary = catalogUnavailableMessage(status, empty);
    assert.equal(summary.reason, reason);
    if (summary.message) {
      assert.equal(/WHAPI|WAIA|Meta/i.test(summary.message), false);
      assert.match(summary.message, /^Catalog unavailable from provider|^No catalog items/);
    }
  }
  assert.equal(catalogUnavailableMessage(null, false).message, null);

  const transport = catalogUnavailableMessage(null, false, true);
  assert.equal(transport.reason, "transport");
  assert.equal(/WHAPI|WAIA|Meta/i.test(transport.message || ""), false);
});

test("getWhapiCatalog reports a transport failure without losing the reason", async () => {
  await silenceWarnings(async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    try {
      const result = await getWhapiCatalog("tok");
      assert.equal(result.status, null);
      assert.equal(result.empty, false);
      assert.ok(result.error);
      const summary = catalogUnavailableMessage(
        result.status,
        result.empty,
        Boolean(result.error)
      );
      assert.equal(summary.reason, "transport");
      assert.match(summary.message || "", /^Catalog unavailable from provider/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test("getWhapiProduct returns null on provider 404 so callers can fall back to the catalog", async () => {
  await withMockFetch(
    () => jsonResponse({ error: { message: "Product not found" } }, 404),
    async () => {
      const product = await getWhapiProduct("tok", "26842729658675312");
      assert.equal(product, null);
    }
  );
});

test("sendWhapiProduct POSTs the product id with optional catalog_id", async () => {
  await withMockFetch(
    () => jsonResponse({ sent: true, message: { id: "msg_1" } }),
    async (calls) => {
      const result = await sendWhapiProduct("tok", {
        to: "97333123456@s.whatsapp.net",
        productId: "p1",
        catalogId: "cat-1",
      });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].method, "POST");
      assert.ok(calls[0].url.endsWith("/business/products/p1"));
      assert.equal(calls[0].headers.Authorization, "Bearer tok");
      assert.deepEqual(calls[0].body, {
        to: "97333123456@s.whatsapp.net",
        catalog_id: "cat-1",
      });
      assert.equal(result.sent, true);
    }
  );

  await withMockFetch(
    () => jsonResponse({ sent: true }),
    async (calls) => {
      await sendWhapiProduct("tok", { to: "97333123456", productId: "p 2" });
      assert.ok(calls[0].url.endsWith("/business/products/p%202"));
      assert.deepEqual(calls[0].body, { to: "97333123456" });
    }
  );
});

test("sendWhapiProduct surfaces provider status and sent:false failures", async () => {
  await withMockFetch(
    () => jsonResponse({ error: { message: "Trial limit" } }, 402),
    async () => {
      await assert.rejects(
        () => sendWhapiProduct("tok", { to: "97333123456", productId: "p1" }),
        (error: any) => {
          assert.equal(error.status, 402);
          return true;
        }
      );
    }
  );

  await withMockFetch(
    () => jsonResponse({ sent: false }),
    async () => {
      await assert.rejects(
        () => sendWhapiProduct("tok", { to: "97333123456", productId: "p1" }),
        (error: any) => {
          assert.equal(error.status, 502);
          assert.equal(error.message, "Catalog item was not sent");
          return true;
        }
      );
    }
  );
});
