export type MentionToken =
  | { type: "text"; text: string }
  | { type: "mention"; raw: string; name: string | null; digits: string | null };

/**
 * Split message text into plain-text and mention segments.
 *
 * WhatsApp delivers a mention as `@` followed by the mentioned number — either
 * a phone number or the numeric part of a LID (e.g. `@97339959545` or
 * `@151530791522455`). Some clients also emit a name-based `@~Name` form. We
 * match both; ordinary text that happens to contain an `@` (email addresses,
 * handles) is left untouched.
 */
export function tokenizeMentions(content: string): MentionToken[] {
  const tokens: MentionToken[] = [];
  // Name mention (`@~Name`) or numeric mention (`@<5-20 digits>`).
  const regex = /@~([^\s@]+)|@(\d{5,20})/g;
  let last = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(content)) !== null) {
    if (match.index > last) {
      tokens.push({ type: "text", text: content.slice(last, match.index) });
    }
    if (match[1] != null) {
      tokens.push({ type: "mention", raw: match[0], name: match[1], digits: null });
    } else {
      tokens.push({ type: "mention", raw: match[0], name: null, digits: match[2] });
    }
    last = regex.lastIndex;
  }

  if (last < content.length) {
    tokens.push({ type: "text", text: content.slice(last) });
  }

  return tokens;
}
