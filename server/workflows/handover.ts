import { and, eq, or, inArray } from "drizzle-orm";
import { db } from "../db";
import { branches, channels, chatContacts, chatLabels, departments, labels, users } from "@shared/schema";

/**
 * Handover side-effect shared by the Inbox and the Workflow "Handover" node.
 *
 * Applies, in a single transaction: a label, an agent assignment, a department
 * routing and an optional resolve — and clears `is_bot_active` because the chat
 * is now with a human. Every target is validated against the tenant.
 */

export type HandoverActions = {
  labelId?: number | null;
  agentId?: number | null;
  departmentId?: number | null;
  branchId?: number | null;
  resolved?: boolean;
};

export type HandoverResult = {
  contactId: number;
  assignedTo: number | null;
  departmentId: number | null;
  branchId: number | null;
  labelApplied: boolean;
  resolved: boolean;
};

/** Parse a positive integer id, or null. */
function idOrNull(value: unknown): number | null {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** Error surfaced to the caller as a 400 with a clear message. */
export class HandoverError extends Error {}

/**
 * Mark every `chat_contacts` row for a (user, phone) as bot-handled or not.
 * Used to drive the Inbox "Chatbot" filter: a workflow sets it true, a human
 * agent reply (or a handover) sets it false.
 */
export async function setChatBotActive(
  userId: number,
  phone: string,
  active: boolean
): Promise<void> {
  const rows = await db
    .select({ id: channels.id })
    .from(channels)
    .where(eq(channels.userId, userId));
  const channelIds = rows.map((row) => row.id);
  if (channelIds.length === 0 || !phone) return;

  await db
    .update(chatContacts)
    .set({ isBotActive: active, updatedAt: new Date() })
    .where(and(inArray(chatContacts.channelId, channelIds), eq(chatContacts.contactPhone, phone)));
}

export async function applyHandover(
  userId: number,
  channelId: number,
  phone: string,
  actions: HandoverActions
): Promise<HandoverResult> {
  const labelId = idOrNull(actions.labelId);
  const agentId = idOrNull(actions.agentId);
  const departmentId = idOrNull(actions.departmentId);
  const branchId = idOrNull(actions.branchId);
  const resolved = actions.resolved === true;
  const now = new Date();

  // Validate routing targets using the same hierarchy as the chat assign
  // endpoint: agent implies its department + derived branch, department implies
  // its branch, and branch-only clears the more specific routing.
  let agentDepartmentId: number | null = null;
  let agentBranchId: number | null = null;
  if (agentId != null) {
    const [assignee] = await db
      .select({
        id: users.id,
        // Agent branch is derived from the department only.
        departmentId: departments.id,
        branchId: branches.id,
      })
      .from(users)
      .leftJoin(
        departments,
        and(eq(departments.id, users.departmentId), eq(departments.userId, userId))
      )
      .leftJoin(
        branches,
        and(eq(branches.id, departments.branchId), eq(branches.userId, userId))
      )
      .where(
        and(
          eq(users.id, agentId),
          inArray(users.status, ["active", "expired"]),
          or(eq(users.id, userId), eq(users.parentUserId, userId))
        )
      )
      .limit(1);
    if (!assignee) throw new HandoverError("Assignee is not an active member of this team");
    agentDepartmentId = assignee.departmentId ?? null;
    agentBranchId = assignee.branchId ?? null;
  }
  let departmentBranchId: number | null = null;
  if (departmentId != null) {
    const [department] = await db
      .select({
        id: departments.id,
        channelId: departments.channelId,
        branchId: branches.id,
      })
      .from(departments)
      .leftJoin(
        branches,
        and(eq(branches.id, departments.branchId), eq(branches.userId, userId))
      )
      .where(and(eq(departments.id, departmentId), eq(departments.userId, userId)))
      .limit(1);
    if (!department) throw new HandoverError("Department not found");
    if (department.channelId != null && department.channelId !== channelId) {
      throw new HandoverError("This department is scoped to a different channel");
    }
    departmentBranchId = department.branchId ?? null;
  }
  if (branchId != null) {
    const [branch] = await db
      .select({ id: branches.id, channelId: branches.channelId })
      .from(branches)
      .where(and(eq(branches.id, branchId), eq(branches.userId, userId)))
      .limit(1);
    if (!branch) throw new HandoverError("Branch not found");
    if (branch.channelId != null && branch.channelId !== channelId) {
      throw new HandoverError("This branch is scoped to a different channel");
    }
  }
  if (labelId != null) {
    const [label] = await db
      .select({ id: labels.id })
      .from(labels)
      .where(and(eq(labels.id, labelId), eq(labels.userId, userId)))
      .limit(1);
    if (!label) throw new HandoverError("Label not found");
  }

  if (agentId != null) {
    if (departmentId != null && departmentId !== agentDepartmentId) {
      throw new HandoverError("The selected agent does not belong to the selected department");
    }
    if (branchId != null && branchId !== agentBranchId) {
      throw new HandoverError("This branch conflicts with the selected agent's department");
    }
  } else if (departmentId != null && branchId != null && branchId !== departmentBranchId) {
    throw new HandoverError("This branch conflicts with the selected department");
  }

  // Compute the routing patch once: selecting a more specific target clears any
  // conflicting value, while omitting all routing targets leaves routing alone.
  let routingPatch: {
    assignedTo?: number | null;
    assignedAt?: Date | null;
    departmentId?: number | null;
    branchId?: number | null;
  } = {};
  if (agentId != null) {
    routingPatch = {
      assignedTo: agentId,
      assignedAt: now,
      departmentId: agentDepartmentId,
      branchId: agentBranchId,
    };
  } else if (departmentId != null) {
    routingPatch = {
      assignedTo: null,
      assignedAt: null,
      departmentId,
      branchId: departmentBranchId,
    };
  } else if (branchId != null) {
    routingPatch = {
      assignedTo: null,
      assignedAt: null,
      departmentId: null,
      branchId,
    };
  }

  return db.transaction(async (tx) => {
    // Upsert the chat row so the handover works even when the contact row is
    // missing (e.g. the workflow started before the inbox sync created it).
    const [contact] = await tx
      .insert(chatContacts)
      .values({
        userId,
        channelId,
        provider: "whapi",
        contactPhone: phone,
        contactName: null,
        isBotActive: false,
        ...routingPatch,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [chatContacts.channelId, chatContacts.contactPhone],
        set: {
          isBotActive: false,
          ...routingPatch,
          ...(resolved ? { status: "resolved" } : {}),
          updatedAt: now,
        },
      })
      .returning({
        id: chatContacts.id,
        assignedTo: chatContacts.assignedTo,
        departmentId: chatContacts.departmentId,
        branchId: chatContacts.branchId,
        status: chatContacts.status,
      });

    let labelApplied = false;
    if (labelId != null) {
      const inserted = await tx
        .insert(chatLabels)
        .values({ chatContactId: contact.id, labelId })
        .onConflictDoNothing({ target: [chatLabels.chatContactId, chatLabels.labelId] })
        .returning({ id: chatLabels.id });
      labelApplied = inserted.length > 0;
    }

    return {
      contactId: contact.id,
      assignedTo: contact.assignedTo,
      departmentId: contact.departmentId,
      branchId: contact.branchId,
      labelApplied,
      resolved: contact.status === "resolved",
    };
  });
}
