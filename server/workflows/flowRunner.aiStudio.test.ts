/**
 * AI Studio gating for workflow execution.
 *
 * The flowRunner must fail an `action.ai_agent` node cleanly (status `stopped`,
 * `stopReason: 'error'`, exact message) when the host's `checkAiStudioAccess`
 * resolves `false` — regardless of `errorPolicy` — without ever calling `runAi`.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  AI_STUDIO_REQUIRED_MESSAGE,
  runFlow,
  type FlowHost,
} from "./flowRunner";

function aiGraph(): { nodes: any[]; edges: any[] } {
  return {
    nodes: [
      {
        id: "start",
        data: { type: "message.text", label: "Start", config: {} },
      },
      {
        id: "ai",
        data: { type: "action.ai_agent", label: "AI", config: {} },
      },
    ],
    edges: [
      { id: "e1", source: "start", target: "ai", sourceHandle: null, targetHandle: null },
    ],
  };
}

function makeHost(opts: {
  allowed: boolean | "throw" | "omit";
  errorPolicy?: "throw" | "stop";
  runAiCalls?: { count: number };
}): { host: FlowHost } {
  const runAiCalls = opts.runAiCalls ?? { count: 0 };
  const host: FlowHost = {
    errorPolicy: opts.errorPolicy ?? "stop",
    maxSteps: 25,
    sendMessage: async () => ({ ok: true, payload: {} }),
    runHttp: async () => ({ ok: true, nextHandle: "success", context: {} }),
    runAi: async () => {
      runAiCalls.count += 1;
      return { ok: true, nextHandle: "success", context: {} };
    },
    persist: async () => {},
  };

  if (opts.allowed === "omit") {
    // no checkAiStudioAccess — legacy permissive host
  } else if (opts.allowed === "throw") {
    (host as any).checkAiStudioAccess = async () => {
      throw new Error("db down");
    };
  } else {
    (host as any).checkAiStudioAccess = async () => opts.allowed;
  }

  return { host };
}

test("denies the AI node when access is false (stop policy)", async () => {
  const calls = { count: 0 };
  const { host } = makeHost({ allowed: false, runAiCalls: calls });

  const result = await runFlow({
    definition: aiGraph(),
    startNodeId: "ai",
    context: {},
    host,
  });

  assert.equal(result.status, "stopped");
  assert.equal(result.stopReason, "error");
  assert.equal(result.error?.message, AI_STUDIO_REQUIRED_MESSAGE);
  assert.equal(result.error?.nodeId, "ai");
  assert.equal(calls.count, 0);
});

test("denies the AI node when access is false (throw policy) without calling runAi", async () => {
  const calls = { count: 0 };
  const { host } = makeHost({ allowed: false, errorPolicy: "throw", runAiCalls: calls });

  const result = await runFlow({
    definition: aiGraph(),
    startNodeId: "ai",
    context: {},
    host,
  });

  // A clean in-runner failure, not a thrown exception — throw policy only
  // rethrows host node errors, and this is a pre-flight gate.
  assert.equal(result.status, "stopped");
  assert.equal(result.stopReason, "error");
  assert.equal(result.error?.message, AI_STUDIO_REQUIRED_MESSAGE);
  assert.equal(calls.count, 0);
});

test("fails closed when the access check itself throws", async () => {
  const calls = { count: 0 };
  const { host } = makeHost({ allowed: "throw", runAiCalls: calls });

  const result = await runFlow({
    definition: aiGraph(),
    startNodeId: "ai",
    context: {},
    host,
  });

  assert.equal(result.status, "stopped");
  assert.equal(result.stopReason, "error");
  assert.equal(result.error?.message, AI_STUDIO_REQUIRED_MESSAGE);
  assert.equal(calls.count, 0);
});

test("runs the AI node when access is granted", async () => {
  const calls = { count: 0 };
  const { host } = makeHost({ allowed: true, runAiCalls: calls });

  const result = await runFlow({
    definition: aiGraph(),
    startNodeId: "ai",
    context: {},
    host,
  });

  assert.equal(calls.count, 1);
  assert.notEqual(result.stopReason, "error");
  assert.equal(result.error, undefined);
});

test("legacy hosts without a check stay permissive", async () => {
  const calls = { count: 0 };
  const { host } = makeHost({ allowed: "omit", runAiCalls: calls });

  const result = await runFlow({
    definition: aiGraph(),
    startNodeId: "ai",
    context: {},
    host,
  });

  assert.equal(calls.count, 1);
  assert.equal(result.error, undefined);
});
