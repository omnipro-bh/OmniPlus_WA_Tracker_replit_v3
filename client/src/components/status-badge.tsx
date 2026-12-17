import { cn } from "@/lib/utils";

type Status =
  | "ACTIVE"
  | "PAUSED"
  | "PENDING_AUTH"
  | "QUEUED"
  | "PENDING"
  | "PROCESSING"
  | "SENT"
  | "DELIVERED"
  | "READ"
  | "FAILED"
  | "REPLIED"
  | "PARTIAL"
  | "COMPLETED"
  | "EXPIRED"
  | "CANCELLED"
  | "APPROVED"
  | "REJECTED"
  | "DISABLED"
  | "SUSPENDED"
  | "BANNED";

interface StatusBadgeProps {
  status: Status;
  className?: string;
}

const statusStyles: Record<
  Status,
  { bg: string; text: string; border: string }
> = {
  // Soft badges: pale background + dark text (helpdesk style).
  ACTIVE: { bg: "bg-green-100", text: "text-green-800", border: "border-green-200" },
  DELIVERED: { bg: "bg-sky-100", text: "text-sky-800", border: "border-sky-200" },
  READ: { bg: "bg-sky-100", text: "text-sky-800", border: "border-sky-200" },
  SENT: { bg: "bg-sky-100", text: "text-sky-800", border: "border-sky-200" },
  APPROVED: { bg: "bg-green-100", text: "text-green-800", border: "border-green-200" },
  PENDING: { bg: "bg-amber-100", text: "text-amber-800", border: "border-amber-200" },
  PENDING_AUTH: { bg: "bg-amber-100", text: "text-amber-800", border: "border-amber-200" },
  QUEUED: { bg: "bg-amber-100", text: "text-amber-800", border: "border-amber-200" },
  PROCESSING: { bg: "bg-sky-100", text: "text-sky-800", border: "border-sky-200" },
  COMPLETED: { bg: "bg-green-100", text: "text-green-800", border: "border-green-200" },
  PAUSED: { bg: "bg-slate-100", text: "text-slate-600", border: "border-slate-200" },
  CANCELLED: { bg: "bg-slate-100", text: "text-slate-600", border: "border-slate-200" },
  EXPIRED: { bg: "bg-red-100", text: "text-red-800", border: "border-red-200" },
  FAILED: { bg: "bg-red-100", text: "text-red-800", border: "border-red-200" },
  REJECTED: { bg: "bg-red-100", text: "text-red-800", border: "border-red-200" },
  PARTIAL: { bg: "bg-amber-100", text: "text-amber-800", border: "border-amber-200" },
  REPLIED: { bg: "bg-green-100", text: "text-green-800", border: "border-green-200" },
  DISABLED: { bg: "bg-slate-100", text: "text-slate-600", border: "border-slate-200" },
  SUSPENDED: { bg: "bg-red-100", text: "text-red-800", border: "border-red-200" },
  BANNED: { bg: "bg-red-100", text: "text-red-800", border: "border-red-200" },
};

export function StatusBadge({ status, className }: StatusBadgeProps) {
  const style = statusStyles[status] || statusStyles.PENDING;

  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full border px-3 py-1 text-xs font-semibold",
        style.bg,
        style.text,
        style.border,
        className
      )}
      data-testid={`badge-status-${status.toLowerCase()}`}
    >
      {status.replace(/_/g, " ")}
    </span>
  );
}
