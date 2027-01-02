import { test } from "node:test";
import assert from "node:assert";
import { sql } from "drizzle-orm";

import {
  DEFAULT_CHAT_SCOPE,
  chatScopeAvailability,
  chatScopeOptions,
  chatScopeShortLabel,
  chatScopeValidationError,
  normalizeChatScope,
  parseChatScope,
  resolveEffectiveChatScope,
} from "../shared/chat-scope";

// server/chat-scope.ts -> db.ts needs DATABASE_URL at import. The pool is lazy
// and these tests only exercise matching/fallback helpers.
process.env.DATABASE_URL ||= "postgresql://test:test@127.0.0.1:5432/test";

const { branchHierarchyCondition, chatMatchesScope, chatScopeSql } = await import(
  "./chat-scope"
);

test("parseChatScope accepts only the four scopes", () => {
  assert.equal(parseChatScope("assigned"), "assigned");
  assert.equal(parseChatScope(" DEPARTMENT "), "department");
  assert.equal(parseChatScope("branch"), "branch");
  assert.equal(parseChatScope("all"), "all");
  assert.equal(parseChatScope("everything"), null);
  assert.equal(parseChatScope(null), null);
  assert.equal(normalizeChatScope("nonsense"), DEFAULT_CHAT_SCOPE);
});

test("chatScopeAvailability disables department and branch without a department", () => {
  assert.deepEqual(chatScopeAvailability({}), {
    assigned: true,
    department: false,
    branch: false,
    all: true,
  });
  assert.deepEqual(chatScopeAvailability({ departmentId: 4, branchId: null }), {
    assigned: true,
    department: true,
    branch: false,
    all: true,
  });
  // Branch without department is never available.
  assert.equal(chatScopeAvailability({ departmentId: null, branchId: 7 }).branch, false);
  assert.equal(
    chatScopeAvailability({ departmentId: 4, branchId: 7 }).branch,
    true
  );
});

test("resolveEffectiveChatScope degrades stale scopes safely", () => {
  assert.equal(
    resolveEffectiveChatScope("branch", { departmentId: 4, branchId: 7 }),
    "branch"
  );
  // Branch removed but department remains -> department.
  assert.equal(
    resolveEffectiveChatScope("branch", { departmentId: 4, branchId: null }),
    "department"
  );
  // Department removed -> assigned.
  assert.equal(resolveEffectiveChatScope("branch", {}), "assigned");
  assert.equal(resolveEffectiveChatScope("department", {}), "assigned");
  assert.equal(resolveEffectiveChatScope("all", {}), "all");
  assert.equal(resolveEffectiveChatScope(undefined, {}), "assigned");
});

test("chatScopeValidationError rejects explicit unavailable scopes", () => {
  assert.equal(chatScopeValidationError("assigned", {}), null);
  assert.equal(chatScopeValidationError("all", {}), null);
  assert.match(chatScopeValidationError("department", {}) ?? "", /assigned department/);
  assert.match(chatScopeValidationError("branch", {}) ?? "", /derived branch/);
  assert.match(
    chatScopeValidationError("branch", { departmentId: 4 }) ?? "",
    /linked to a branch/
  );
  assert.equal(
    chatScopeValidationError("branch", { departmentId: 4, branchId: 7 }),
    null
  );
});

test("chatScopeOptions include derived context and disabled state", () => {
  const options = chatScopeOptions({
    departmentId: 2,
    departmentName: "Finance",
    branchId: 5,
    branchName: "Manam Branch",
  });
  assert.deepEqual(options.map((o) => o.value), [
    "assigned",
    "department",
    "branch",
    "all",
  ]);
  assert.equal(options[0].disabled, false);
  assert.equal(options[1].label, "Assigned to their department — Finance");
  assert.equal(options[1].disabled, false);
  assert.equal(options[2].label, "Assigned to their branch — Manam Branch");
  assert.equal(options[2].disabled, false);
  assert.equal(options[3].disabled, false);
  assert.equal(chatScopeShortLabel("branch"), "Branch chats");

  const noDept = chatScopeOptions({});
  assert.equal(noDept[1].disabled, true);
  assert.equal(noDept[2].disabled, true);
  assert.equal(noDept[0].disabled, false);
  assert.equal(noDept[3].disabled, false);
});

test("chatMatchesScope follows assigned -> department -> branch -> all hierarchy", () => {
  const agentId = 22;
  const base = {
    identityUserId: agentId,
    unrestricted: false,
    departmentId: 4 as number | null,
    branchId: 9 as number | null,
  };
  const owned = { assignedTo: agentId, departmentId: null, branchId: null };
  const ownDept = { assignedTo: 99, departmentId: 4, branchId: null };
  const ownBranch = { assignedTo: null, departmentId: null, branchId: 9 };
  const unrelated = { assignedTo: 99, departmentId: 5, branchId: 8 };

  const assigned = { ...base, scope: "assigned" as const };
  assert.equal(chatMatchesScope(assigned, owned), true);
  assert.equal(chatMatchesScope(assigned, ownDept), false);
  assert.equal(chatMatchesScope(assigned, ownBranch), false);

  const department = { ...base, scope: "department" as const };
  assert.equal(chatMatchesScope(department, owned), true);
  assert.equal(chatMatchesScope(department, ownDept), true);
  assert.equal(chatMatchesScope(department, ownBranch), false);
  assert.equal(chatMatchesScope(department, unrelated), false);

  const branch = { ...base, scope: "branch" as const };
  assert.equal(chatMatchesScope(branch, owned), true);
  assert.equal(chatMatchesScope(branch, ownDept), true);
  assert.equal(chatMatchesScope(branch, ownBranch), true);
  assert.equal(chatMatchesScope(branch, unrelated), false);

  const all = { ...base, scope: "all" as const };
  assert.equal(chatMatchesScope(all, unrelated), true);
  assert.equal(chatMatchesScope(all, null), true);

  // Restricted agents cannot see conversations with no contact row.
  assert.equal(chatMatchesScope(assigned, null), false);
  const owner = {
    identityUserId: 1,
    scope: "all" as const,
    unrestricted: true,
    departmentId: null,
    branchId: null,
  };
  assert.equal(chatMatchesScope(owner, null), true);
});

test("chatScopeSql is empty only for unrestricted access", () => {
  const unrestricted = {
    identityUserId: 1,
    scope: "all" as const,
    unrestricted: true,
    departmentId: null,
    branchId: null,
  };
  assert.equal(chatScopeSql(unrestricted).queryChunks.length, 0);

  const restricted = {
    identityUserId: 22,
    scope: "branch" as const,
    unrestricted: false,
    departmentId: 4,
    branchId: 9,
  };
  const chunks = chatScopeSql(restricted).queryChunks;
  assert.ok(chunks.length > 0);
  assert.throws(() => chatScopeSql(restricted, "ct; DROP TABLE x"), /Invalid SQL alias/);
});

test("branchHierarchyCondition validates its alias and accepts numeric/SQL tenants", () => {
  assert.ok(branchHierarchyCondition(9, 1, "ct").queryChunks.length > 0);
  assert.ok(branchHierarchyCondition(9, sql.raw("ct.user_id"), "ct").queryChunks.length > 0);
  assert.throws(
    () => branchHierarchyCondition(9, 1, "ct; DROP TABLE x"),
    /Invalid SQL alias/
  );
});

test("branch scope matches departments and agents anywhere in its hierarchy", () => {
  const branch = {
    identityUserId: 22,
    scope: "branch" as const,
    unrestricted: false,
    departmentId: 4,
    branchId: 9,
    branchDepartmentIds: [4, 6],
    branchAgentIds: [22, 30],
  };

  // Agent assigned in a sibling department under the same branch.
  assert.equal(
    chatMatchesScope(branch, { assignedTo: 30, departmentId: 6, branchId: 6 }),
    true
  );
  // Department-level assignment under the same branch.
  assert.equal(
    chatMatchesScope(branch, { assignedTo: null, departmentId: 6, branchId: null }),
    true
  );
  // Explicit branch assignment is always included.
  assert.equal(
    chatMatchesScope(branch, { assignedTo: null, departmentId: null, branchId: 9 }),
    true
  );
  // Department-less agent is excluded unless the chat itself is branch-assigned.
  assert.equal(
    chatMatchesScope(branch, { assignedTo: 40, departmentId: null, branchId: null }),
    false
  );
  assert.equal(
    chatMatchesScope(branch, { assignedTo: 40, departmentId: null, branchId: 11 }),
    false
  );
});
