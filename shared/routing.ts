/**
 * Branch -> Department -> Agent routing hierarchy helpers shared by the server
 * and the client. Kept free of runtime dependencies so both bundles can import
 * the exact same label/grouping logic.
 */

export type AgentHierarchy = {
  name: string;
  isOwner?: boolean;
  departmentName?: string | null;
  branchName?: string | null;
};

/** "Adnan — Support (Juffair)" (or just the name when unrouted). */
export function agentOptionLabel(agent: AgentHierarchy): string {
  const base = agent.isOwner ? `${agent.name} (Super Agent)` : agent.name;
  const department = agent.departmentName?.trim();
  const branch = agent.branchName?.trim();
  if (department && branch) return `${base} — ${department} (${branch})`;
  if (department) return `${base} — ${department}`;
  if (branch) return `${base} — ${branch}`;
  return base;
}

/**
 * Second-line hierarchy for compact pickers: "Support (Juffair)" or
 * "Support", null when the agent has no routing context.
 */
export function agentOptionSubLabel(agent: AgentHierarchy): string | null {
  const department = agent.departmentName?.trim();
  const branch = agent.branchName?.trim();
  if (department && branch) return `${department} (${branch})`;
  if (department) return department;
  if (branch) return branch;
  if (agent.isOwner) return "Super Agent";
  return null;
}

/** "Support (Juffair)" when a branch is present, otherwise "Support". */
export function departmentOptionLabel(name: string, branchName?: string | null): string {
  const branch = branchName?.trim();
  return branch ? `${name} (${branch})` : name;
}

/** Read-only derived branch text: "Branch: Juffair via Support". */
export function derivedBranchLabel(
  departmentName?: string | null,
  branchName?: string | null
): string | null {
  const department = departmentName?.trim();
  const branch = branchName?.trim();
  if (!department) return branch ? `Branch: ${branch}` : null;
  return `Branch: ${branch || "No branch"} via ${department}`;
}

/**
 * Agent branches are derived from their department. An explicit independent
 * branch is accepted only when it matches the derived branch (null means the
 * caller did not request an independent branch).
 */
export function agentBranchConflictError(
  requestedBranchId: number | null,
  derivedBranchId: number | null
): string | null {
  if (requestedBranchId == null || requestedBranchId === derivedBranchId) return null;
  return "Agent branch is derived from the assigned department and cannot be set independently. Change the department's branch or assign a different department.";
}

export type RoutingBranch = {
  id: number;
  name: string;
  channelId?: number | null;
};

export type RoutingDepartment = {
  id: number;
  name: string;
  branchId?: number | null;
  branchName?: string | null;
};

export type RoutingFilterOption = {
  value: string;
  kind: "branch" | "department";
  branchId: number | null;
  departmentId: number | null;
  label: string;
};

export type RoutingFilterGroup = {
  key: string;
  label: string;
  options: RoutingFilterOption[];
};

/**
 * Build the grouped options for the Inbox "Routing" filter. Only branches
 * compatible with the selected channel can be selected as a branch filter (the
 * same rule as the old Branch dropdown); departments remain selectable and are
 * grouped under Branch: <name> or "Unassigned branch".
 */
export function buildRoutingFilterGroups(args: {
  branches: RoutingBranch[];
  departments: RoutingDepartment[];
  channelId: number | null;
}): RoutingFilterGroup[] {
  const { branches, departments, channelId } = args;
  const branchById = new Map(branches.map((branch) => [branch.id, branch]));
  const visibleBranches = branches.filter(
    (branch) => branch.channelId == null || branch.channelId === channelId
  );

  const groups: RoutingFilterGroup[] = [];
  const groupByBranchId = new Map<number, RoutingFilterGroup>();

  for (const branch of visibleBranches) {
    const group: RoutingFilterGroup = {
      key: `branch:${branch.id}`,
      label: `Branch: ${branch.name}`,
      options: [
        {
          value: `branch:${branch.id}`,
          kind: "branch",
          branchId: branch.id,
          departmentId: null,
          label: `All in Branch: ${branch.name}`,
        },
      ],
    };
    groups.push(group);
    groupByBranchId.set(branch.id, group);
  }

  const unassignedOptions: RoutingFilterOption[] = [];

  for (const department of departments) {
    const branchId = department.branchId ?? null;
    if (branchId == null) {
      unassignedOptions.push({
        value: `department:${department.id}`,
        kind: "department",
        branchId: null,
        departmentId: department.id,
        label: `Department: ${department.name}`,
      });
      continue;
    }

    const branch = branchById.get(branchId);
    const branchName =
      branch?.name ?? department.branchName?.trim() ?? "Unavailable";
    let group = groupByBranchId.get(branchId);
    if (!group) {
      // Department belongs to a branch not selectable on this channel: still
      // offer the department under its branch heading, without a branch option.
      group = {
        key: `branch:${branchId}`,
        label: `Branch: ${branchName}`,
        options: [],
      };
      groups.push(group);
      groupByBranchId.set(branchId, group);
    }
    group.options.push({
      value: `department:${department.id}`,
      kind: "department",
      branchId,
      departmentId: department.id,
      label: `Department: ${department.name}`,
    });
  }

  if (unassignedOptions.length > 0) {
    groups.push({
      key: "unassigned-branch",
      label: "Unassigned branch",
      options: unassignedOptions,
    });
  }

  return groups.filter((group) => group.options.length > 0);
}

/** Trigger label for the unified Routing filter. */
export function routingFilterLabel(
  branchId: number | null,
  departmentId: number | null,
  branches: RoutingBranch[],
  departments: RoutingDepartment[]
): string {
  if (branchId != null) {
    const branch = branches.find((item) => item.id === branchId);
    return `Branch: ${branch?.name ?? "Unavailable"}`;
  }
  if (departmentId != null) {
    const department = departments.find((item) => item.id === departmentId);
    if (!department) return "Department";
    const branchName =
      department.branchName ??
      (department.branchId != null
        ? branches.find((item) => item.id === department.branchId)?.name ?? null
        : null);
    return `Department: ${department.name}${branchName ? ` (${branchName})` : ""}`;
  }
  return "All";
}
