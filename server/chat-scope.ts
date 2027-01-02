import { and, eq, sql, type SQL } from "drizzle-orm";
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
};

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

  return {
    identityUserId,
    scope,
    unrestricted: false,
    departmentId,
    branchId,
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
    return departmentMatch || branchMatch;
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
  if (!/^[a-z_][a-z0-9_]*$/i.test(alias)) {
    throw new Error("Invalid SQL alias");
  }

  const column = (name: string) => sql.raw(`${alias}.${name}`);
  const assigned = sql`${column("assigned_to")} = ${access.identityUserId}`;

  if (access.scope === "assigned") {
    return sql`AND ${assigned}`;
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
