import { cn } from "@/lib/utils";
import { userColorFor, initials } from "@/lib/user-colors";

/**
 * Small circular initials badge for an assigned agent (or owner), coloured from
 * the user's `color` (or a deterministic pastel by id). Shared by the Inbox
 * conversation list, the chat header and the profile panel.
 */
export default function UserInitialsBadge({
  id,
  name,
  color,
  className,
}: {
  id: number | null;
  name: string | null;
  color: string | null;
  className?: string;
}) {
  const c = userColorFor({ id: id ?? 0, color });
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-full font-bold",
        "h-6 min-w-6 text-[10px]",
        className
      )}
      style={{ backgroundColor: c.bg, color: c.text }}
      title={name ?? undefined}
      data-testid={name ? `initials-badge-${name.replace(/\s+/g, "-").toLowerCase()}` : undefined}
    >
      {initials(name)}
    </span>
  );
}
