import { and, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import { db } from "./db";
import { branches, chatContacts, departments, users } from "@shared/schema";
import {
  resolveEffectiveChatScope,
  type ChatScope,
} from "@shared/chat-scope";

/**
 * Resolved server-side chat visibility for one signed-in identity.
 *
 * Owners/admins (and impersonation contexts that resolve to the tenant itself)
 * are always unrestricted. Agents are constrained by their effective scope and
 * their hierarchy (derived branch comes from the department, never the legacy
 * `users.branch_id` mirror).
 */
export type ChatScopeAccess = {
  identityUserId: number;
  scope: ChatScope;
  unrestricted: boolean;
  departmentId: number | null;
  branchId: number | null;
  // Resolved branch hierarchy for branch scope: every department under the
  // branch and every agent whose department belongs to it. Optional so pure
  // tests/older callers without the lookups still fall back to direct matches.
  branchDepartmentIds?: number[] | null;
  branchAgentIds?: number[] | null;
};

function assertSqlAlias(alias: string): void {
  if (!/^[a-z_][a-z0-9_]*$/i.test(alias)) {
    throw new Error("Invalid SQL alias");
  }
}

/**
 * SQL condition for "this chat belongs to the branch hierarchy":
 * - assigned to the branch itself (`branch_id = :branchId`),
 * - assigned to a department linked to the branch,
 * - assigned to an agent whose department is linked to the branch.
 *
 * Shared by the Inbox branch filter and `chat_scope = 'branch'` so both expand
 * the same hierarchy. `tenant` is the owner account id (or a correlated
 * `<alias>.user_id` expression for existing row predicates).
 */
export function branchHierarchyCondition(
  branchId: number,
  tenant: number | SQL,
  alias = "ct"
): SQL {
  assertSqlAlias(alias);
  const column = (name: string) => sql.raw(`${alias}.${name}`);
  const tenantSql = typeof tenant === "number" ? sql`${tenant}` : tenant;
  return sql`(
    ${column("branch_id")} = ${branchId}
    OR ${column("department_id")} IN (
      SELECT d.id FROM departments d
      WHERE d.branch_id = ${branchId}
        AND d.user_id = ${tenantSql}
    )
    OR ${column("assigned_to")} IN (
      SELECT u.id FROM users u
      JOIN departments d ON d.id = u.department_id
      WHERE d.branch_id = ${branchId}
        AND d.user_id = ${tenantSql}
        AND (u.parent_user_id = ${tenantSql} OR u.id = ${tenantSql})
    )
  )`;
}

export type ChatScopeSubject = {
  assignedTo: number | null;
  departmentId: number | null;
  branchId: number | null;
};

const UNRESTRICTED: Omit<ChatScopeAccess, "identityUserId"> = {
  scope: "all",
  unrestricted: true,
  departmentId: null,
  branchId: null,
};

/**
 * Load the effective chat-scope access for an identity. `tenantId` is the
 * owner account whose data is being read (defaults to the identity's parent,
 * or the identity itself for top-level accounts).
 */
export async function loadChatScopeAccess(
  identityUserId: number,
  tenantId?: number
): Promise<ChatScopeAccess> {
  const [user] = await db
    .select({
      id: users.id,
      role: users.role,
      parentUserId: users.parentUserId,
      chatScope: users.chatScope,
      departmentId: users.departmentId,
    })
    .from(users)
    .where(eq(users.id, identityUserId))
    .limit(1);

  if (!user) {
    // Fail closed: an unknown identity gets the narrowest scope.
    return {
      identityUserId,
      scope: "assigned",
      unrestricted: false,
      departmentId: null,
      branchId: null,
    };
  }

  const ownerId = tenantId ?? user.parentUserId ?? user.id;
  const isOwner =
    identityUserId === ownerId ||
    user.parentUserId == null ||
    user.role === "admin";

  if (isOwner) {
    return { identityUserId, ...UNRESTRICTED };
  }

  let departmentId: number | null = user.departmentId ?? null;
  let branchId: number | null = null;

  if (departmentId != null) {
    const [row] = await db
      .select({
        id: departments.id,
        branchId: branches.id,
      })
      .from(departments)
      .leftJoin(
        branches,
        and(eq(branches.id, departments.branchId), eq(branches.userId, ownerId))
      )
      .where(
        and(eq(departments.id, departmentId), eq(departments.userId, ownerId))
      )
      .limit(1);

    if (row) {
      departmentId = row.id;
      branchId = row.branchId ?? null;
    } else {
      departmentId = null;
    }
  }

  const scope = resolveEffectiveChatScope(user.chatScope, {
    departmentId,
    branchId,
  });

  let branchDepartmentIds: number[] | null = null;
  let branchAgentIds: number[] | null = null;
  if (scope === "branch" && branchId != null) {
    const departmentRows = await db
      .select({ id: departments.id })
      .from(departments)
      .where(and(eq(departments.userId, ownerId), eq(departments.branchId, branchId)));
    branchDepartmentIds = departmentRows.map((row) => row.id);
    if (branchDepartmentIds.length > 0) {
      const agentRows = await db
        .select({ id: users.id })
        .from(users)
        .where(
          and(
            inArray(users.departmentId, branchDepartmentIds),
            or(eq(users.parentUserId, ownerId), eq(users.id, ownerId))
          )
        );
      branchAgentIds = agentRows.map((row) => row.id);
    } else {
      branchAgentIds = [];
    }
  }

  return {
    identityUserId,
    scope,
    unrestricted: false,
    departmentId,
    branchId,
    branchDepartmentIds,
    branchAgentIds,
  };
}

/** Load one conversation's routing subject for a scope check. */
export async function loadChatScopeSubject(
  tenantId: number,
  channelId: number,
  contactPhone: string
): Promise<ChatScopeSubject | null> {
  const [row] = await db
    .select({
      assignedTo: chatContacts.assignedTo,
      departmentId: chatContacts.departmentId,
      branchId: chatContacts.branchId,
    })
    .from(chatContacts)
    .where(
      and(
        eq(chatContacts.userId, tenantId),
        eq(chatContacts.channelId, channelId),
        eq(chatContacts.contactPhone, contactPhone)
      )
    )
    .limit(1);
  if (!row) return null;
  return {
    assignedTo: row.assignedTo ?? null,
    departmentId: row.departmentId ?? null,
    branchId: row.branchId ?? null,
  };
}

/** Pure check: does a conversation fall inside the resolved scope? */
export function chatMatchesScope(
  access: ChatScopeAccess,
  subject: ChatScopeSubject | null | undefined
): boolean {
  if (access.unrestricted || access.scope === "all") return true;
  if (!subject) return false;
  if (subject.assignedTo === access.identityUserId) return true;

  if (access.scope === "department") {
    return (
      access.departmentId != null &&
      subject.departmentId != null &&
      subject.departmentId === access.departmentId
    );
  }

  if (access.scope === "branch") {
    const departmentMatch =
      access.departmentId != null &&
      subject.departmentId != null &&
      subject.departmentId === access.departmentId;
    const branchMatch =
      access.branchId != null &&
      subject.branchId != null &&
      subject.branchId === access.branchId;
    const branchDepartmentMatch =
      subject.departmentId != null &&
      (access.branchDepartmentIds?.includes(subject.departmentId) ?? false);
    const branchAgentMatch =
      subject.assignedTo != null &&
      (access.branchAgentIds?.includes(subject.assignedTo) ?? false);
    return departmentMatch || branchMatch || branchDepartmentMatch || branchAgentMatch;
  }

  return false;
}

/**
 * SQL predicate (prefixed with `AND`) for a `chat_contacts` alias. Returns an
 * empty fragment when the access is unrestricted.
 */
export function chatScopeSql(
  access: ChatScopeAccess,
  alias = "ct"
): SQL {
  if (access.unrestricted || access.scope === "all") return sql``;
  assertSqlAlias(alias);

  const column = (name: string) => sql.raw(`${alias}.${name}`);
  const assigned = sql`${column("assigned_to")} = ${access.identityUserId}`;

  if (access.scope === "assigned") {
    return sql`AND ${assigned}`;
  }

  if (access.scope === "branch" && access.branchId != null) {
    // Same hierarchy expansion as the Inbox Branch filter: direct branch
    // assignment, departments in the branch, or agents in those departments.
    const hierarchy = branchHierarchyCondition(
      access.branchId,
      sql.raw(`${alias}.user_id`),
      alias
    );
    return sql`AND (${assigned} OR ${hierarchy})`;
  }

  const terms: SQL[] = [assigned];
  if (access.departmentId != null) {
    terms.push(sql`${column("department_id")} = ${access.departmentId}`);
  }
  if (access.scope === "branch" && access.branchId != null) {
    terms.push(sql`${column("branch_id")} = ${access.branchId}`);
  }
  return sql`AND (${sql.join(terms, sql` OR `)})`;
}

export function chatScopeForbiddenMessage(): string {
  return "This chat is outside your access scope.";
}
