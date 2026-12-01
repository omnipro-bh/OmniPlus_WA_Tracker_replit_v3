import assert from "node:assert/strict";
import test from "node:test";

import {
  MAPPABLE_STANDARD_COLUMNS,
  buildMappedParams,
  buildWaiaTemplatePayload,
  collectMappableColumns,
  extractCustomColumns,
  isStandardCsvColumn,
  normalizeColumnName,
  normalizeTemplateMapping,
  renderTemplateBody,
  resolveContactColumn,
  templateVariableIndexes,
} from "../shared/waia-mapping";

test("normalizeColumnName lowercases, trims and underscores headers", () => {
  assert.equal(normalizeColumnName("Order ID"), "order_id");
  assert.equal(normalizeColumnName("  order_id  "), "order_id");
  assert.equal(normalizeColumnName(undefined), "");
  assert.equal(normalizeColumnName(null), "");
});

test("isStandardCsvColumn knows the import-handled columns", () => {
  assert.equal(isStandardCsvColumn("phone_number"), true);
  assert.equal(isStandardCsvColumn("Name"), true);
  assert.equal(isStandardCsvColumn("button1_text"), true);
  assert.equal(isStandardCsvColumn("order_id"), false);
});

test("extractCustomColumns keeps only extra columns, trimmed and bounded", () => {
  const custom = extractCustomColumns({
    phone_number: "+97312345678",
    name: "John",
    body: "Hello",
    order_id: "  A-1042 ",
    city: "Manama",
    empty: "   ",
    nothing: null,
  });

  assert.deepEqual(custom, { order_id: "A-1042", city: "Manama" });

  const long = extractCustomColumns({ note: "x".repeat(5000) });
  assert.equal(long.note.length, 1000);

  // The column chosen as the phone-number source is not duplicated into data.
  assert.deepEqual(
    extractCustomColumns(
      { phone: "+97312345678", phone_number: "+97312345678", order_id: "A-1042" },
      ["phone"]
    ),
    { order_id: "A-1042" }
  );
});

test("templateVariableIndexes returns unique indexes in order", () => {
  assert.deepEqual(templateVariableIndexes("Hi {{1}}, order {{2}} and again {{1}}"), [1, 2]);
  assert.deepEqual(templateVariableIndexes("No variables"), []);
  assert.deepEqual(templateVariableIndexes(null), []);
  assert.deepEqual(templateVariableIndexes("{{ 3 }} {{1}}"), [1, 3]);
});

test("resolveContactColumn reads standard fields and custom data", () => {
  const contact = {
    phone: "+97312345678",
    name: "John Doe",
    email: "john@example.com",
    data: { order_id: "A-1042", city: "Manama" },
  };

  assert.equal(resolveContactColumn(contact, "name"), "John Doe");
  assert.equal(resolveContactColumn(contact, "email"), "john@example.com");
  assert.equal(resolveContactColumn(contact, "phone_number"), "+97312345678");
  assert.equal(resolveContactColumn(contact, "order_id"), "A-1042");
  assert.equal(resolveContactColumn(contact, "city"), "Manama");
  // Unknown column / null data degrade to an empty string, never "null".
  assert.equal(resolveContactColumn(contact, "missing"), "");
  assert.equal(resolveContactColumn({ name: "Only name" }, "order_id"), "");
});

test("collectMappableColumns merges stored headers and contact data", () => {
  const columns = collectMappableColumns(
    ["order_id", "City", "name"],
    [{ data: { order_id: "A-1", city: "Manama" } }, { data: { loyalty_tier: "gold" } }]
  );

  assert.deepEqual(columns.slice(0, MAPPABLE_STANDARD_COLUMNS.length), [...MAPPABLE_STANDARD_COLUMNS]);
  assert.deepEqual(columns.slice(MAPPABLE_STANDARD_COLUMNS.length), [
    "order_id",
    "city",
    "loyalty_tier",
  ]);
  // Standard columns are not repeated as custom options.
  assert.equal(columns.filter((c) => c === "name").length, 1);
});

test("buildMappedParams resolves per contact and reports missing values", () => {
  const contact = { phone: "+9731", name: "John", data: { order_id: "A-1042" } };

  const ok = buildMappedParams(
    [1, 2],
    { "1": { type: "column", value: "name" }, "2": { type: "column", value: "order_id" } },
    contact
  );
  assert.deepEqual(ok.params, ["John", "A-1042"]);
  assert.deepEqual(ok.missing, []);

  const partial = buildMappedParams(
    [1, 2],
    { "1": { type: "column", value: "name" }, "2": { type: "column", value: "city" } },
    contact
  );
  assert.deepEqual(partial.params, ["John", ""]);
  assert.deepEqual(partial.missing, [{ index: 2, column: "city" }]);
});

test("buildMappedParams uses static values for every contact", () => {
  const mapping = {
    "1": { type: "static" as const, value: "A-1042" },
    "2": { type: "column" as const, value: "name" },
  };

  const first = buildMappedParams([1, 2], mapping, { name: "John", data: {} });
  assert.deepEqual(first.params, ["A-1042", "John"]);
  assert.deepEqual(first.missing, []);

  const second = buildMappedParams([1, 2], mapping, { name: "Jane", data: {} });
  assert.deepEqual(second.params, ["A-1042", "Jane"]);

  // A static value is never reported as missing, even when the contact has no data.
  const noData = buildMappedParams([1], mapping, { phone: "+9731" });
  assert.deepEqual(noData.params, ["A-1042"]);
  assert.deepEqual(noData.missing, []);
});

test("normalizeTemplateMapping accepts object and legacy string forms", () => {
  assert.deepEqual(
    normalizeTemplateMapping({
      "1": { type: "static", value: "  A-1042 " },
      "2": { type: "column", value: "Order ID" },
      "3": "name",
    }),
    {
      "1": { type: "static", value: "A-1042" },
      "2": { type: "column", value: "order_id" },
      "3": { type: "column", value: "name" },
    }
  );

  assert.deepEqual(normalizeTemplateMapping({ "{{1}}": { type: "static", value: "hi" } }), {
    "1": { type: "static", value: "hi" },
  });
  // Empty values and junk keys are dropped.
  assert.deepEqual(normalizeTemplateMapping({ "1": { type: "static", value: "   " } }), {});
  assert.deepEqual(normalizeTemplateMapping({ "1": "" }), {});
  assert.deepEqual(normalizeTemplateMapping({ zero: "name" }), {});
  assert.deepEqual(normalizeTemplateMapping(null), {});
  assert.deepEqual(normalizeTemplateMapping(["name"]), {});
});

test("renderTemplateBody fills positional values and keeps missing placeholders", () => {
  assert.equal(
    renderTemplateBody("Your order {{1}} is ready", ["A-1042"]),
    "Your order A-1042 is ready"
  );
  assert.equal(renderTemplateBody("Hi {{1}}, {{2}}!", ["John", "Manama"]), "Hi John, Manama!");
  assert.equal(renderTemplateBody("{{ 2 }} / {{1}}", ["a", "b"]), "b / a");
  // Empty or absent parameters stay visible instead of leaving a hole.
  assert.equal(renderTemplateBody("Hi {{1}}, {{2}}!", ["John", ""]), "Hi John, {{2}}!");
  assert.equal(renderTemplateBody("Hi {{1}}!", []), "Hi {{1}}!");
  assert.equal(renderTemplateBody(null), "");
});

test("buildWaiaTemplatePayload builds the stored template request", () => {
  assert.deepEqual(
    buildWaiaTemplatePayload({
      to: "97313300393",
      name: "your_en",
      language: "en",
      params: ["A-1042", "John"],
    }),
    {
      to: "97313300393",
      type: "template",
      template: {
        name: "your_en",
        language: "en",
        components: [
          {
            type: "body",
            parameters: [
              { type: "text", text: "A-1042" },
              { type: "text", text: "John" },
            ],
          },
        ],
      },
    }
  );

  assert.deepEqual(
    buildWaiaTemplatePayload({ to: "+973 1330 0393", name: "hello", params: [] }).template,
    { name: "hello", language: "en", components: [] }
  );
  assert.equal(
    buildWaiaTemplatePayload({ to: "+973 1330 0393", name: "hello", params: [] }).to,
    "97313300393"
  );
});
