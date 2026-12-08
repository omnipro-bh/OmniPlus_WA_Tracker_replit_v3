/**
 * One-off backfill: populate `chat_contacts.device_type` from the customer's
 * most recent inbound WHAPI message `source`.
 *
 * WHAPI's `source` enum is `web | mobile | api | system | business_api |
 * unknown`; it separates WhatsApp Web ("web") from the phone app ("mobile") but
 * does not distinguish iPhone from Android. See `normalizeDeviceType`.
 *
 * Usage (on the container):
 *   cd /home/instapod/app && npx tsx scripts/backfill-device-types.ts [channelId]
 *
 * Pass an optional channel id to limit the run (e.g. `28`). Otherwise every
 * active WHAPI channel with a token is processed. Read-only on the WhatsApp
 * side (GET /messages/list); it never sends anything.
 */
import "dotenv/config";
import { eq, and, isNull, isNotNull } from "drizzle-orm";
import { db } from "../server/db";
import { chatContacts, channels } from "@shared/schema";
import { listWhapiChatMessages } from "../server/whapi";
import { normalizeDeviceType } from "../server/inbox-helpers";

const DELAY_MS = 120;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const channelIdArg = process.argv[2] ? Number(process.argv[2]) : null;

  const channelWhere = channelIdArg
    ? and(eq(channels.provider, "whapi"), eq(channels.id, channelIdArg))
    : eq(channels.provider, "whapi");

  const channelRows = await db.select().from(channels).where(channelWhere);
  console.log(`Processing ${channelRows.length} WHAPI channel(s).`);

  let checked = 0;
  let updated = 0;
  let failed = 0;

  for (const channel of channelRows) {
    const token = channel.whapiChannelToken;
    if (!token) {
      console.log(`  channel ${channel.id} "${channel.label}": no token, skip`);
      continue;
    }

    const contacts = await db
      .select()
      .from(chatContacts)
      .where(
        and(
          eq(chatContacts.channelId, channel.id),
          eq(chatContacts.isGroup, false),
          isNull(chatContacts.deviceType),
          isNotNull(chatContacts.lastMessageAt)
        )
      );

    console.log(
      `  channel ${channel.id} "${channel.label}": ${contacts.length} contact(s) missing device`
    );

    for (const contact of contacts) {
      checked += 1;
      try {
        const { messages } = await listWhapiChatMessages(
          token,
          `${contact.contactPhone}@s.whatsapp.net`,
          { count: 30 }
        );
        const inbound = messages.find((m: any) => m?.from_me !== true && m?.source);
        const deviceType = inbound ? normalizeDeviceType(inbound.source) : null;
        if (deviceType) {
          await db
            .update(chatContacts)
            .set({ deviceType, updatedAt: new Date() })
            .where(eq(chatContacts.id, contact.id));
          updated += 1;
        }
      } catch (error: any) {
        failed += 1;
        console.log(`    ! ${contact.contactPhone}: ${error?.message ?? error}`);
      }
      await sleep(DELAY_MS);
    }
  }

  console.log(
    `\nDone: ${checked} checked, ${updated} updated, ${failed} failed.`
  );
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
