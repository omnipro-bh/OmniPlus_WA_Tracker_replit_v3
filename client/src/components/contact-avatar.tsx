import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";

/** WhatsApp avatar with an initials fallback (shared by Inbox and Contacts). */
export default function ContactAvatar({
  name,
  phone,
  src,
  className,
  onError,
}: {
  name: string | null;
  phone: string;
  src: string | null;
  className?: string;
  onError?: () => void;
}) {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  if (src && !failed) {
    return (
      <img
        src={src}
        alt={name?.trim() || `+${phone}`}
        loading="lazy"
        onError={() => {
          setFailed(true);
          onError?.();
        }}
        className={cn("shrink-0 rounded-full bg-muted object-cover", className)}
        data-testid={`avatar-${phone}`}
      />
    );
  }

  const initial = (name?.trim() || `+${phone}`).charAt(0).toUpperCase();
  return (
    <div
      className={cn(
        "flex shrink-0 items-center justify-center rounded-full bg-primary/10 font-semibold text-primary",
        className
      )}
      data-testid={`avatar-${phone}`}
    >
      {initial}
    </div>
  );
}
