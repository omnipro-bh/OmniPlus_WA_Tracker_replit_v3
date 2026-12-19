import test from "node:test";
import assert from "node:assert/strict";

import {
  PROVIDER_ROW_DESCRIPTION_MAX,
  buildProviderListRows,
  providerListDescription,
} from "./booking-provider-rows";

test("uses the provider description for the list row", () => {
  assert.equal(
    providerListDescription({ id: 1, name: "Dr. Abrar Haider", description: "General practitioner" }),
    "General practitioner"
  );
});

test("falls back to specialty when description is empty", () => {
  assert.equal(
    providerListDescription({ id: 1, name: "Dr. Sara Ali", description: "   ", specialty: "Dental surgeon" }),
    "Dental surgeon"
  );
  assert.equal(
    providerListDescription({ id: 1, name: "Dr. Sara Ali", description: null, specialty: "Dental surgeon" }),
    "Dental surgeon"
  );
});

test("leaves the description blank when neither field is present", () => {
  assert.equal(providerListDescription({ id: 1, name: "Dr. Sara Ali" }), "");
});

test("truncates the row description to the WhatsApp limit", () => {
  const long = "x".repeat(PROVIDER_ROW_DESCRIPTION_MAX + 20);
  const description = providerListDescription({ id: 1, name: "Dr. Long", description: long });
  assert.equal(description.length, PROVIDER_ROW_DESCRIPTION_MAX);
  assert.equal(description, "x".repeat(PROVIDER_ROW_DESCRIPTION_MAX));
});

test("builds booking_staff_<id> rows", () => {
  const rows = buildProviderListRows([
    { id: 9101, name: "Demo Provider 1", description: "Senior Specialist" },
    { id: 9102, name: "Demo Provider 2", specialty: "Specialist" },
  ]);
  assert.deepEqual(rows, [
    { id: "booking_staff_9101", title: "Demo Provider 1", description: "Senior Specialist" },
    { id: "booking_staff_9102", title: "Demo Provider 2", description: "Specialist" },
  ]);
});
