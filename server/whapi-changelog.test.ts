import { test } from "node:test";
import assert from "node:assert";

// server/whapi.ts → server/storage.ts → server/db.ts throws at import unless
// DATABASE_URL is set. Set a dummy (the pool is lazy and these tests never query).
process.env.DATABASE_URL ||= "postgresql://test:test@127.0.0.1:5432/test";

const {
  syncWhapiContacts,
  getWhapiReachoutTimelock,
  getWhapiGroup,
  getWhapiGroupResult,
  getWhapiContactProfile,
} = await import("./whapi");

function jsonResponse(body: any, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

interface RecordedCall {
  url: string;
  method: string;
  headers: any;
  body: unknown;
}

async function withMockFetch<T>(
  handler: (url: string, opts: any) => Response,
  run: (calls: RecordedCall[]) => Promise<T>
): Promise<T> {
  const originalFetch = globalThis.fetch;
  const calls: RecordedCall[] = [];
  globalThis.fetch = (async (url: any, opts: any) => {
    const call: RecordedCall = {
      url: String(url),
      method: opts?.method ?? "GET",
      headers: opts?.headers,
      body: opts?.body ? JSON.parse(opts.body) : undefined,
    };
    calls.push(call);
    return handler(call.url, opts);
  }) as typeof fetch;

  try {
    return await run(calls);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("POST /contacts/sync returns parsed counts", async () => {
  await withMockFetch(
    () => jsonResponse({ received: 12, created: 3, updated: 2, skipped: 1 }),
    async (calls) => {
      const result = await syncWhapiContacts("tok");
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, "https://gate.whapi.cloud/contacts/sync");
      assert.equal(calls[0].method, "POST");
      assert.equal(calls[0].headers.Authorization, "Bearer tok");
      assert.deepEqual(result, {
        ok: true,
        received: 12,
        created: 3,
        updated: 2,
        skipped: 1,
        status: null,
      });
    }
  );
});

test("POST /contacts/sync degrades softly on 409 (sync already running)", async () => {
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    await withMockFetch(
      () =>
        jsonResponse(
          { error: { code: 409, message: "Contact sync is already in progress" } },
          409
        ),
      async () => {
        const result = await syncWhapiContacts("tok");
        assert.deepEqual(result, {
          ok: false,
          received: 0,
          created: 0,
          updated: 0,
          skipped: 0,
          status: 409,
        });
      }
    );
  } finally {
    console.warn = originalWarn;
  }
});

test("GET /business/limits/reachout_timelock parses bulk_messaging restriction", async () => {
  await withMockFetch(
    () =>
      jsonResponse({
        is_restricted: true,
        restricted_until: 1767225600,
        restriction_type: "bulk_messaging",
      }),
    async (calls) => {
      const result = await getWhapiReachoutTimelock("tok");
      assert.equal(calls.length, 1);
      assert.equal(
        calls[0].url,
        "https://gate.whapi.cloud/business/limits/reachout_timelock"
      );
      assert.equal(calls[0].method, "GET");
      assert.equal(calls[0].headers.Authorization, "Bearer tok");
      assert.deepEqual(result, {
        ok: true,
        isRestricted: true,
        restrictedUntil: 1767225600,
        restrictionType: "bulk_messaging",
        status: null,
      });
    }
  );
});

test("reachout timelock check treats a failed request as unrestricted/advisory", async () => {
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    await withMockFetch(
      () => jsonResponse({ error: { code: 500, message: "Upstream failure" } }, 500),
      async () => {
        const result = await getWhapiReachoutTimelock("tok");
        assert.equal(result.ok, false);
        assert.equal(result.isRestricted, false);
        assert.equal(result.restrictionType, null);
        assert.equal(result.status, 500);
      }
    );
  } finally {
    console.warn = originalWarn;
  }
});

test("getWhapiGroup adds resync=true only when requested", async () => {
  await withMockFetch(
    () =>
      jsonResponse({
        id: "120363000000000001@g.us",
        subject: "Synthetic Group",
        pic: "https://example.invalid/group.jpg",
        participants: [],
      }),
    async (calls) => {
      const resynced = await getWhapiGroup("tok", "120363000000000001@g.us", null, {
        resync: true,
      });
      assert.ok(resynced);
      assert.equal(resynced?.name, "Synthetic Group");
      assert.equal(resynced?.profilePicUrl, "https://example.invalid/group.jpg");
      assert.equal(calls[0].url.endsWith("/groups/120363000000000001@g.us?resync=true"), true);

      await getWhapiGroup("tok", "120363000000000001@g.us");
      assert.equal(calls[1].url.endsWith("/groups/120363000000000001@g.us"), true);
      assert.equal(calls[1].url.includes("resync"), false);
    }
  );
});

test("getWhapiGroupResult parses synthetic group subject/avatar/description", async () => {
  await withMockFetch(
    () =>
      jsonResponse({
        id: "120363040833382310@g.us",
        subject: "Synthetic Group Subject",
        pic: "https://example.invalid/group-avatar.jpg",
        description: "Synthetic group description",
        participants: [{ id: "97339116526@s.whatsapp.net", rank: "admin" }],
      }),
    async (calls) => {
      const result = await getWhapiGroupResult(
        "tok",
        "120363040833382310@g.us",
        null,
        { resync: true }
      );
      assert.equal(
        calls[0].url,
        "https://gate.whapi.cloud/groups/120363040833382310@g.us?resync=true"
      );
      assert.equal(result.status, null);
      assert.equal(result.error, null);
      assert.equal(result.empty, false);
      assert.equal(result.group?.name, "Synthetic Group Subject");
      assert.equal(result.group?.profilePicUrl, "https://example.invalid/group-avatar.jpg");
      assert.equal(result.group?.description, "Synthetic group description");
      assert.equal(result.group?.participants.length, 1);
    }
  );
});

test("getWhapiGroupResult surfaces quota failures and empty payloads", async () => {
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    await withMockFetch(
      () => jsonResponse({ error: { code: 402, message: "Trial limit exceeded" } }, 402),
      async () => {
        const result = await getWhapiGroupResult("tok", "120363040833382310@g.us");
        assert.equal(result.group, null);
        assert.equal(result.status, 402);
        assert.equal(result.error, "Trial limit exceeded");
        assert.equal(result.empty, false);
      }
    );

    await withMockFetch(
      () => jsonResponse({}),
      async () => {
        const result = await getWhapiGroupResult("tok", "120363040833382310@g.us");
        assert.equal(result.group?.name, null);
        assert.equal(result.status, null);
        assert.equal(result.empty, true);
      }
    );
  } finally {
    console.warn = originalWarn;
  }
});

test("getWhapiContactProfile requests the contact id and parses name/avatar/about", async () => {
  await withMockFetch(
    () =>
      jsonResponse({
        push_name: "Synthetic Contact",
        about: "Synthetic about",
        icon: "https://example.invalid/small.jpg",
        icon_full: "https://example.invalid/full.jpg",
      }),
    async (calls) => {
      const result = await getWhapiContactProfile("tok", "97339116526");
      assert.deepEqual(result, {
        profile: {
          name: "Synthetic Contact",
          about: "Synthetic about",
          profilePicUrl: "https://example.invalid/full.jpg",
        },
        status: null,
        error: null,
        empty: false,
      });
      assert.equal(calls[0].url.endsWith("/contacts/97339116526/profile"), true);
    }
  );
});

test("getWhapiContactProfile supports pushname and reports failure/empty diagnostics", async () => {
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    await withMockFetch(
      () =>
        jsonResponse({
          pushname: "Synthetic Push Name",
          icon: "https://example.invalid/icon.jpg",
        }),
      async () => {
        const result = await getWhapiContactProfile("tok", "123456789012345@lid");
        assert.equal(result.profile?.name, "Synthetic Push Name");
        assert.equal(result.profile?.profilePicUrl, "https://example.invalid/icon.jpg");
        assert.equal(result.status, null);
        assert.equal(result.empty, false);
      }
    );

    await withMockFetch(
      () => jsonResponse({ error: { code: 402, message: "Trial limit exceeded" } }, 402),
      async () => {
        const result = await getWhapiContactProfile("tok", "97339116526");
        assert.equal(result.profile, null);
        assert.equal(result.status, 402);
        assert.equal(result.error, "Trial limit exceeded");
        assert.equal(result.empty, false);
      }
    );

    await withMockFetch(
      () => jsonResponse({}),
      async () => {
        const result = await getWhapiContactProfile("tok", "97339116526");
        assert.equal(result.profile, null);
        assert.equal(result.status, null);
        assert.equal(result.empty, true);
      }
    );
  } finally {
    console.warn = originalWarn;
  }
});
