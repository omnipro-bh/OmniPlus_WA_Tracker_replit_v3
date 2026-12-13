import assert from "node:assert/strict";
import test from "node:test";
import type { NextFunction, Request, Response } from "express";

import { createLoadShedder, LOAD_SHED_RETRY_AFTER_SECONDS } from "../server/load-shed";

type FakeResponse = Response & {
  statusCode: number;
  headers: Record<string, string>;
  body: unknown;
};

function fakeResponse(): FakeResponse {
  const res = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    body: undefined as unknown,
    set(name: string, value: string) {
      res.headers[name] = value;
      return res;
    },
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      res.body = payload;
      return res;
    },
  };
  return res as unknown as FakeResponse;
}

test("load shedder passes through when the pool has capacity", () => {
  const shed = createLoadShedder(() => false);
  const res = fakeResponse();
  let nextCalls = 0;

  shed({} as Request, res, (() => {
    nextCalls += 1;
  }) as NextFunction);

  assert.equal(nextCalls, 1);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body, undefined);
});

test("load shedder returns 503 with Retry-After when saturated", () => {
  const shed = createLoadShedder(() => true);
  const res = fakeResponse();
  let nextCalls = 0;

  shed({} as Request, res, (() => {
    nextCalls += 1;
  }) as NextFunction);

  assert.equal(nextCalls, 0, "next() must not run when shedding");
  assert.equal(res.statusCode, 503);
  assert.equal(res.headers["Retry-After"], String(LOAD_SHED_RETRY_AFTER_SECONDS));
  assert.deepEqual(res.body, {
    error: "Service is busy. Please retry in a few seconds.",
    code: "DB_POOL_SATURATED",
  });
});
