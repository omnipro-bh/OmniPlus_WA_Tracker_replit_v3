import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, RefreshCcw, RefreshCw } from "lucide-react";
import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import type { WaiaHealthTone, WaiaMetaHealth } from "@shared/waia-health";

interface HealthResponse {
  health: WaiaMetaHealth;
  refreshed: boolean | null;
  nextRefreshAt: string | null;
  rateLimited: boolean;
  retryAfterSeconds: number | null;
}

const toneClass: Record<WaiaHealthTone, string> = {
  success: "bg-success/10 text-success border-success/20",
  warning: "bg-warning/10 text-warning border-warning/20",
  error: "bg-error/10 text-error border-error/20",
  muted: "bg-muted/50 text-muted-foreground border-muted",
};

// Shown even before the health call resolves (or if it fails): the generic
// Meta pages always work, and the health response upgrades them with the
// business/waba ids when available.
const DEFAULT_META_LINKS = {
  paymentSettings: "https://business.facebook.com/billing_hub/payment_settings",
  businessVerification: "https://business.facebook.com/settings/security",
  templates: "https://business.facebook.com/wa/manage/message-templates/",
  numbers: "https://business.facebook.com/wa/manage/phone-numbers",
};

function toneForCanSend(canSend: string): WaiaHealthTone {
  switch (canSend) {
    case "available":
      return "success";
    case "limited":
      return "warning";
    case "blocked":
      return "error";
    default:
      return "muted";
  }
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="text-muted-foreground">{label}</span>
      <span className="text-right">{children}</span>
    </div>
  );
}

export function WaiaMetaStatus({
  channelId,
  connectionId,
}: {
  channelId: number;
  connectionId?: string | null;
}) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const queryKey = [`/api/channels/${channelId}/health`];

  const { data, isLoading, isError, error } = useQuery<HealthResponse>({
    queryKey,
    enabled: !!connectionId,
  });

  const refreshMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("GET", `/api/channels/${channelId}/health?refresh=true`);
      return (await res.json()) as HealthResponse;
    },
    onSuccess: (result) => {
      queryClient.setQueryData(queryKey, result);
    },
  });

  // Asks Meta to re-read the number's sending status instead of showing the
  // cached read. Meta allows one forced read every 10 minutes.
  const forceSyncMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", `/api/channels/${channelId}/refresh-waia-health`);
      return await res.json();
    },
    onSuccess: () => {
      toast({
        title: "Status sync requested",
        description: "Please wait up to 10 minutes for Meta to update.",
      });
      queryClient.invalidateQueries({ queryKey });
    },
    onError: (err: any) => {
      toast({
        variant: "destructive",
        title: "Could not request a status sync",
        description: err?.message || "Please try again later.",
      });
    },
  });

  const health = data?.health;
  const links = health?.links ?? DEFAULT_META_LINKS;
  const errorMessage =
    (error as any)?.message || "Could not load Meta status.";

  return (
    <div className="space-y-2 pt-2 border-t" data-testid={`waia-meta-status-${channelId}`}>
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-xs font-semibold text-muted-foreground uppercase">Meta Status</h4>
        <div className="flex flex-wrap items-center justify-end gap-1">
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs"
            onClick={() => refreshMutation.mutate()}
            disabled={!connectionId || refreshMutation.isPending}
            data-testid={`button-refresh-meta-${channelId}`}
          >
            <RefreshCw className={`h-3 w-3 mr-1 ${refreshMutation.isPending ? "animate-spin" : ""}`} />
            Refresh Status
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="h-7 px-2 text-xs"
            onClick={() => forceSyncMutation.mutate()}
            disabled={!connectionId || forceSyncMutation.isPending}
            data-testid={`button-force-sync-health-${channelId}`}
          >
            <RefreshCcw className={`h-3 w-3 mr-1 ${forceSyncMutation.isPending ? "animate-spin" : ""}`} />
            Force Sync Health
          </Button>
        </div>
      </div>

      {refreshMutation.isError && (
        <p className="text-xs text-error">
          {(refreshMutation.error as any)?.message || "Could not refresh Meta status."}
        </p>
      )}
      {data?.rateLimited && (
        <p className="text-xs text-muted-foreground">
          Refreshed recently — Meta can be re-read once every 10 minutes.
          {data.retryAfterSeconds ? ` Try again in ${data.retryAfterSeconds}s.` : ""}
        </p>
      )}
      {data?.refreshed === false && !data?.rateLimited && (
        <p className="text-xs text-muted-foreground">Meta did not answer the refresh; showing the last read.</p>
      )}

      {!connectionId ? (
        <p className="text-xs text-muted-foreground">Meta status is available after the signup completes.</p>
      ) : isLoading ? (
        <p className="text-xs text-muted-foreground">Loading Meta status…</p>
      ) : isError ? (
        <div className="space-y-1">
          <p className="text-xs text-error">{errorMessage}</p>
          <Button
            variant="outline"
            size="sm"
            className="h-7 px-2 text-xs"
            onClick={() => refreshMutation.mutate()}
            disabled={refreshMutation.isPending}
          >
            Try again
          </Button>
        </div>
      ) : health ? (
        <div className="grid gap-1.5 text-xs">
          <Row label="Quality">
            <Badge variant="outline" className={toneClass[health.qualityTone]} data-testid={`badge-quality-${channelId}`}>
              {health.qualityLabel}
            </Badge>
          </Row>
          <Row label="Messaging Limit">
            <span className="font-medium" data-testid={`text-messaging-limit-${channelId}`}>
              {health.messagingLimit.label}
            </span>
          </Row>
          <Row label="Business Verification">
            <Badge
              variant="outline"
              className={toneClass[health.businessVerification.tone]}
              data-testid={`badge-business-verification-${channelId}`}
            >
              {health.businessVerification.label}
            </Badge>
          </Row>
          <Row label="Display Name">
            <Badge
              variant="outline"
              className={toneClass[health.displayName.tone]}
              data-testid={`badge-display-name-${channelId}`}
            >
              {health.displayName.label}
            </Badge>
          </Row>
          <Row label="Sending">
            <Badge
              variant="outline"
              className={toneClass[toneForCanSend(health.canSend)]}
              data-testid={`badge-can-send-${channelId}`}
            >
              {health.canSend}
            </Badge>
          </Row>
          {health.canSend === "limited" && (
            <p
              className="text-[11px] text-muted-foreground"
              data-testid={`text-can-send-delay-${channelId}`}
            >
              This status may be delayed. If messages are being sent normally, you can ignore it.
            </p>
          )}
          {health.payment.status === "missing" && (
            health.canSend === "blocked" ? (
              <p className="text-error" data-testid={`text-payment-missing-${channelId}`}>
                Meta payment method missing — sending is blocked until it is added.
              </p>
            ) : (
              <div className="space-y-0.5" data-testid={`text-payment-missing-${channelId}`}>
                <p className="text-warning">Meta payment method may be missing.</p>
                <p className="text-[11px] text-muted-foreground">
                  The system may take some time to sync Meta's payment updates. If you are sending
                  messages successfully, please ignore this.
                </p>
              </div>
            )
          )}
          {health.readAt && (
            <p className="text-[11px] text-muted-foreground">
              Last read: {new Date(health.readAt).toLocaleString()}
            </p>
          )}
        </div>
      ) : null}

      {connectionId && (
        <div className="pt-1">
          <h5 className="text-xs font-semibold text-muted-foreground uppercase mb-1">Shortcuts to Meta</h5>
          <ul className="grid gap-1 text-xs" data-testid={`waia-meta-links-${channelId}`}>
            <li>
              <a
                href={links.paymentSettings}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-primary hover:underline"
                data-testid={`link-meta-payment-${channelId}`}
              >
                <ExternalLink className="h-3 w-3" />
                Add Card in Meta
              </a>
            </li>
            <li>
              <a
                href={links.businessVerification}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-primary hover:underline"
                data-testid={`link-meta-verify-${channelId}`}
              >
                <ExternalLink className="h-3 w-3" />
                Verify in Meta
              </a>
            </li>
            <li>
              <a
                href={links.templates}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-primary hover:underline"
                data-testid={`link-meta-templates-${channelId}`}
              >
                <ExternalLink className="h-3 w-3" />
                Templates in Meta
              </a>
            </li>
            <li>
              <a
                href={links.numbers}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-primary hover:underline"
                data-testid={`link-meta-numbers-${channelId}`}
              >
                <ExternalLink className="h-3 w-3" />
                Numbers and Display Name
              </a>
            </li>
          </ul>
        </div>
      )}
    </div>
  );
}
