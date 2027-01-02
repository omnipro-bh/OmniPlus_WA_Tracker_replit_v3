/**
 * Agent chat visibility scopes shared by the server and the client.
 *
 * The hierarchy is additive: `branch` includes `department` and `assigned`;
 * `department` includes `assigned`. Kept dependency-free so unit tests and
 * both bundles can import the same availability/fallback rules.
 */

export const CHAT_SCOPES = ["assigned", "department", "branch", "all"] as const;

export type ChatScope = (typeof CHAT_SCOPES)[number];

export const DEFAULT_CHAT_SCOPE: ChatScope = "assigned";

export type ChatScopeContext = {
  departmentId?: number | null;
  departmentName?: string | null;
  branchId?: number | null;
  branchName?: string | null;
};

export type ChatScopeOption = {
  value: ChatScope;
  label: string;
  description: string;
  disabled: boolean;
};

export function isChatScope(value: unknown): value is ChatScope {
  return typeof value === "string" && (CHAT_SCOPES as readonly string[]).includes(value);
}

/** Parse an explicitly supplied scope. Returns null for anything unrecognised. */
export function parseChatScope(value: unknown): ChatScope | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return isChatScope(normalized) ? normalized : null;
}

/** Normalise a stored value, falling back to the least-privileged default. */
export function normalizeChatScope(value: unknown): ChatScope {
  return parseChatScope(value) ?? DEFAULT_CHAT_SCOPE;
}

function hasDepartment(context: ChatScopeContext): boolean {
  return context.departmentId != null && Number.isInteger(context.departmentId) && context.departmentId > 0;
}

function hasDerivedBranch(context: ChatScopeContext): boolean {
  // An agent's branch is derived from their department. A branch without a
  // department is not a valid hierarchy and must not unlock branch scope.
  return (
    hasDepartment(context) &&
    context.branchId != null &&
    Number.isInteger(context.branchId) &&
    context.branchId > 0
  );
}

/** Which scopes are selectable for an agent with this hierarchy context. */
export function chatScopeAvailability(
  context: ChatScopeContext
): Record<ChatScope, boolean> {
  return {
    assigned: true,
    department: hasDepartment(context),
    branch: hasDerivedBranch(context),
    all: true,
  };
}

/**
 * Resolve the scope actually enforced for an agent. Stale/removed hierarchy
 * degrades safely: branch -> department (when a department remains) -> assigned.
 */
export function resolveEffectiveChatScope(
  stored: unknown,
  context: ChatScopeContext
): ChatScope {
  const requested = normalizeChatScope(stored);
  const availability = chatScopeAvailability(context);
  if (requested === "all" || requested === "assigned") return requested;
  if (requested === "branch") {
    if (availability.branch) return "branch";
    if (availability.department) return "department";
    return "assigned";
  }
  // department
  return availability.department ? "department" : "assigned";
}

/** Validation for an explicit scope selection/save (rejects unavailable scopes). */
export function chatScopeValidationError(
  scope: ChatScope,
  context: ChatScopeContext
): string | null {
  const availability = chatScopeAvailability(context);
  if (scope === "department" && !availability.department) {
    return "Department chat visibility requires an assigned department.";
  }
  if (scope === "branch" && !availability.branch) {
    if (!availability.department) {
      return "Branch chat visibility requires an assigned department with a derived branch.";
    }
    return "Branch chat visibility requires the agent's department to be linked to a branch.";
  }
  return null;
}

/** Options for the Agent Access dialog, with derived department/branch context. */
export function chatScopeOptions(context: ChatScopeContext): ChatScopeOption[] {
  const availability = chatScopeAvailability(context);
  const department = context.departmentName?.trim();
  const branch = context.branchName?.trim();

  const departmentOption: ChatScopeOption = {
    value: "department",
    label: department
      ? `Assigned to their department — ${department}`
      : "Assigned to their department",
    description: availability.department
      ? `Chats assigned directly to this agent or to ${department}.`
      : "Requires a department. Assign a department to this agent first.",
    disabled: !availability.department,
  };

  const branchOption: ChatScopeOption = {
    value: "branch",
    label: branch
      ? `Assigned to their branch — ${branch}`
      : "Assigned to their branch",
    description: availability.branch
      ? `Chats assigned directly to this agent, to ${department}, or anywhere in ${branch}.`
      : availability.department
        ? "The agent's department is not linked to a branch."
        : "Requires an assigned department linked to a branch.",
    disabled: !availability.branch,
  };

  return [
    {
      value: "assigned",
      label: "Assigned to them only",
      description: "Only chats assigned directly to this agent.",
      disabled: false,
    },
    departmentOption,
    branchOption,
    {
      value: "all",
      label: "All chats",
      description: "Every chat on the team's accessible channels.",
      disabled: false,
    },
  ];
}

/** Short badge label for agent list rows. */
export function chatScopeShortLabel(scope: ChatScope): string {
  switch (scope) {
    case "all":
      return "All chats";
    case "branch":
      return "Branch chats";
    case "department":
      return "Department chats";
    default:
      return "Assigned chats";
  }
}
