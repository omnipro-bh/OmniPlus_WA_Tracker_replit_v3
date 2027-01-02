import { test } from "node:test";
import assert from "node:assert";

import {
  agentBranchConflictError,
  agentOptionLabel,
  agentOptionSubLabel,
  buildRoutingFilterGroups,
  departmentOptionLabel,
  derivedBranchLabel,
  routingFilterLabel,
  type RoutingBranch,
  type RoutingDepartment,
} from "../shared/routing";

test("agentOptionLabel shows hierarchy and owner marker", () => {
  assert.equal(
    agentOptionLabel({
      name: "Adnan",
      departmentName: "Support",
      branchName: "Juffair",
    }),
    "Adnan — Support (Juffair)"
  );
  assert.equal(
    agentOptionLabel({ name: "Sara", departmentName: "Sales" }),
    "Sara — Sales"
  );
  assert.equal(
    agentOptionLabel({ name: "Owner", isOwner: true }),
    "Owner (Super Agent)"
  );
});

test("agentOptionSubLabel shows only the routing hierarchy", () => {
  assert.equal(
    agentOptionSubLabel({
      name: "Adnan",
      departmentName: "Support",
      branchName: "Juffair",
    }),
    "Support (Juffair)"
  );
  assert.equal(
    agentOptionSubLabel({ name: "Sara", departmentName: "Sales" }),
    "Sales"
  );
  assert.equal(agentOptionSubLabel({ name: "Omar", branchName: "Manam" }), "Manam");
  assert.equal(agentOptionSubLabel({ name: "Owner", isOwner: true }), "Super Agent");
  assert.equal(agentOptionSubLabel({ name: "Newbie" }), null);
});

test("departmentOptionLabel and derivedBranchLabel include branch context", () => {
  assert.equal(departmentOptionLabel("Support", "Juffair"), "Support (Juffair)");
  assert.equal(departmentOptionLabel("Support", null), "Support");
  assert.equal(derivedBranchLabel("Support", "Juffair"), "Branch: Juffair via Support");
  assert.equal(derivedBranchLabel("Support", null), "Branch: No branch via Support");
  assert.equal(derivedBranchLabel(null, null), null);
});

test("agentBranchConflictError rejects independent branches only when they differ", () => {
  assert.equal(agentBranchConflictError(null, 3), null);
  assert.equal(agentBranchConflictError(3, 3), null);
  assert.equal(agentBranchConflictError(null, null), null);
  assert.match(agentBranchConflictError(4, 3) ?? "", /derived from the assigned department/);
  assert.match(agentBranchConflictError(4, null) ?? "", /derived from the assigned department/);
});

const branches: RoutingBranch[] = [
  { id: 1, name: "Juffair", channelId: null },
  { id: 2, name: "Manam", channelId: 10 },
  { id: 3, name: "Other channel", channelId: 99 },
];

const departments: RoutingDepartment[] = [
  { id: 11, name: "Support", branchId: 1, branchName: "Juffair" },
  { id: 12, name: "Sales", branchId: 1, branchName: "Juffair" },
  { id: 13, name: "Finance", branchId: 2, branchName: "Manam" },
  { id: 14, name: "Ops", branchId: null, branchName: null },
  { id: 15, name: "Scoped", branchId: 3, branchName: "Other channel" },
];

test("buildRoutingFilterGroups groups departments under branches and exposes branch filter options", () => {
  const groups = buildRoutingFilterGroups({ branches, departments, channelId: 10 });
  assert.deepEqual(
    groups.map((group) => ({ key: group.key, label: group.label })),
    [
      { key: "branch:1", label: "Branch: Juffair" },
      { key: "branch:2", label: "Branch: Manam" },
      { key: "branch:3", label: "Branch: Other channel" },
      { key: "unassigned-branch", label: "Unassigned branch" },
    ]
  );

  const juffair = groups[0];
  assert.deepEqual(
    juffair.options.map((option) => ({ value: option.value, label: option.label })),
    [
      { value: "branch:1", label: "All in Branch: Juffair" },
      { value: "department:11", label: "Department: Support" },
      { value: "department:12", label: "Department: Sales" },
    ]
  );

  const manam = groups[1];
  assert.deepEqual(
    manam.options.map((option) => option.value),
    ["branch:2", "department:13"]
  );

  // Branch scoped to another channel is not selectable, but its department is
  // still offered under its branch heading.
  const otherChannel = groups[2];
  assert.deepEqual(
    otherChannel.options.map((option) => option.value),
    ["department:15"]
  );
  assert.equal(otherChannel.options[0].kind, "department");

  const unassigned = groups[3];
  assert.deepEqual(unassigned.options.map((option) => option.value), ["department:14"]);
  assert.equal(unassigned.options[0].branchId, null);
});

test("routingFilterLabel reflects the active branch or department filter", () => {
  assert.equal(routingFilterLabel(null, null, branches, departments), "All");
  assert.equal(routingFilterLabel(1, null, branches, departments), "Branch: Juffair");
  assert.equal(routingFilterLabel(99, null, branches, departments), "Branch: Unavailable");
  assert.equal(
    routingFilterLabel(null, 11, branches, departments),
    "Department: Support (Juffair)"
  );
  assert.equal(routingFilterLabel(null, 14, branches, departments), "Department: Ops");
});
