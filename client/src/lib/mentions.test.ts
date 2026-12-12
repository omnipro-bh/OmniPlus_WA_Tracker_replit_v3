import assert from "node:assert/strict";
import test from "node:test";

import { tokenizeMentions } from "./mentions";

test("tokenizeMentions splits numeric and name mentions", () => {
  assert.deepEqual(tokenizeMentions("Hello @97339959545 and @151530791522455 bye"), [
    { type: "text", text: "Hello " },
    { type: "mention", raw: "@97339959545", name: null, digits: "97339959545" },
    { type: "text", text: " and " },
    { type: "mention", raw: "@151530791522455", name: null, digits: "151530791522455" },
    { type: "text", text: " bye" },
  ]);
});

test("tokenizeMentions handles @~Name mentions", () => {
  assert.deepEqual(tokenizeMentions("Please check @~Remya thanks"), [
    { type: "text", text: "Please check " },
    { type: "mention", raw: "@~Remya", name: "Remya", digits: null },
    { type: "text", text: " thanks" },
  ]);
});

test("tokenizeMentions leaves emails and short numbers alone", () => {
  assert.deepEqual(tokenizeMentions("mail me at sanaullah@excelaccountancy.net or @772"), [
    { type: "text", text: "mail me at sanaullah@excelaccountancy.net or @772" },
  ]);
});

test("tokenizeMentions returns plain text when there are no mentions", () => {
  assert.deepEqual(tokenizeMentions("just a normal message"), [
    { type: "text", text: "just a normal message" },
  ]);
});
