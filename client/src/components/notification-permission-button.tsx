import { useState } from "react";
import { Bell, BellOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

function notificationSupport(): NotificationPermission | "unsupported" {
  if (typeof window === "undefined" || !("Notification" in window)) return "unsupported";
  return Notification.permission;
}

/**
 * Small header affordance to opt into native desktop notifications. The
 * watcher only ever *reads* permission; asking is explicit, here.
 */
export function NotificationPermissionButton() {
  const [permission, setPermission] = useState<NotificationPermission | "unsupported">(
    notificationSupport
  );

  if (permission === "unsupported") return null;

  if (permission === "granted") {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span
            className="flex h-9 w-9 items-center justify-center text-muted-foreground"
            aria-label="Desktop notifications are on"
            data-testid="status-notifications-on"
          >
            <Bell className="h-4 w-4" />
          </span>
        </TooltipTrigger>
        <TooltipContent>Desktop notifications are on</TooltipContent>
      </Tooltip>
    );
  }

  if (permission === "denied") {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span
            className="flex h-9 w-9 items-center justify-center text-muted-foreground"
            aria-label="Desktop notifications are blocked"
            data-testid="status-notifications-blocked"
          >
            <BellOff className="h-4 w-4" />
          </span>
        </TooltipTrigger>
        <TooltipContent>Notifications are blocked in your browser settings</TooltipContent>
      </Tooltip>
    );
  }

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Enable desktop notifications"
          data-testid="button-enable-notifications"
          onClick={async () => {
            try {
              const result = await Notification.requestPermission();
              setPermission(result);
            } catch {
              // Permission request can reject (e.g. insecure context); leave the
              // button in place so the user can try again.
            }
          }}
        >
          <Bell className="h-4 w-4" />
        </Button>
      </TooltipTrigger>
      <TooltipContent>Enable desktop notifications</TooltipContent>
    </Tooltip>
  );
}
