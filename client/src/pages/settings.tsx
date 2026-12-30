import { useEffect, useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useToast } from "@/hooks/use-toast";
import { useEffectiveUser } from "@/hooks/use-effective-user";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useMutation, useQuery } from "@tanstack/react-query";
import LabelsManager from "@/components/labels-manager";
import { pushSupported, permissionState, isSubscribed, enablePush, disablePush, type PushState } from "@/lib/push";
import { Lock, XCircle, Calendar, Clock, KeyRound, Copy, Check, ShieldAlert, ExternalLink, Bell } from "lucide-react";
import { format } from "date-fns";
import { Link } from "wouter";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

type ApiKeyRow = {
  id: number;
  name: string;
  masked: string;
  createdAt: string;
  lastUsedAt: string | null;
};

type ApiKeysResponse = {
  apiAccess: boolean;
  keys: ApiKeyRow[];
};

const CURL_EXAMPLE = `curl -X POST "https://wt.omniplus-bh.com/api/v1/messages/send" \\
  -H "Authorization: Bearer omni_live_your_key_here" \\
  -H "Content-Type: application/json" \\
  -d '{
    "channelId": 12,
    "to": "97333123456",
    "type": "text",
    "body": "Hello from our CRM"
  }'`;

export default function Settings() {
  const { toast } = useToast();
  const { user } = useEffectiveUser();
  const [passwords, setPasswords] = useState({
    newPassword: "",
    confirmPassword: "",
  });
  const [isCancelDialogOpen, setIsCancelDialogOpen] = useState(false);
  const [newKeyName, setNewKeyName] = useState("");
  const [generatedKey, setGeneratedKey] = useState<string | null>(null);
  const [keyCopied, setKeyCopied] = useState(false);
  const [revokeKeyId, setRevokeKeyId] = useState<number | null>(null);

  // PWA push notifications state.
  const [pushState, setPushState] = useState<PushState>("unsupported");
  const [pushBusy, setPushBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    async function refresh() {
      if (!pushSupported()) {
        setPushState("unsupported");
        return;
      }
      const perm = permissionState();
      if (perm !== "granted") {
        setPushState(perm);
        return;
      }
      const subscribed = await isSubscribed();
      if (!cancelled) setPushState(subscribed ? "subscribed" : "granted");
    }
    refresh();
    return () => {
      cancelled = true;
    };
  }, []);

  const handleTogglePush = async () => {
    if (pushBusy) return;
    setPushBusy(true);
    try {
      if (pushState === "subscribed") {
        await disablePush();
        setPushState("granted");
        toast({ title: "Notifications disabled", description: "You will no longer receive push notifications." });
      } else {
        const next = await enablePush();
        setPushState(next);
        if (next === "subscribed") {
          toast({ title: "Notifications enabled", description: "You'll get notified when a new WhatsApp message arrives." });
        } else if (next === "denied") {
          toast({ title: "Notifications blocked", description: "Enable notifications in your browser settings and try again.", variant: "destructive" });
        }
      }
    } finally {
      setPushBusy(false);
    }
  };

  const { data: apiKeysData } = useQuery<ApiKeysResponse>({
    queryKey: ["/api/api-keys"],
  });
  const apiAccess = apiKeysData?.apiAccess ?? false;
  const apiKeys = apiKeysData?.keys ?? [];

  const createApiKeyMutation = useMutation({
    mutationFn: async (name: string) => {
      const res = await apiRequest("POST", "/api/api-keys", { name });
      return (await res.json()) as { key: string; masked: string; name: string };
    },
    onSuccess: (data) => {
      setGeneratedKey(data.key);
      setKeyCopied(false);
      setNewKeyName("");
      queryClient.invalidateQueries({ queryKey: ["/api/api-keys"] });
      toast({
        title: "API key created",
        description: "Copy it now — it will not be shown again.",
      });
    },
    onError: (error: any) => {
      toast({
        title: "Could not create API key",
        description: error.error || "Please try again.",
        variant: "destructive",
      });
    },
  });

  const revokeApiKeyMutation = useMutation({
    mutationFn: async (id: number) => {
      await apiRequest("DELETE", `/api/api-keys/${id}`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/api-keys"] });
      toast({
        title: "API key revoked",
        description: "Requests using this key will now be rejected.",
      });
    },
    onError: (error: any) => {
      toast({
        title: "Could not revoke API key",
        description: error.error || "Please try again.",
        variant: "destructive",
      });
    },
  });

  const copyGeneratedKey = async () => {
    if (!generatedKey) return;
    try {
      await navigator.clipboard.writeText(generatedKey);
      setKeyCopied(true);
    } catch {
      toast({
        title: "Copy failed",
        description: "Select the key and copy it manually.",
        variant: "destructive",
      });
    }
  };

  const resetPasswordMutation = useMutation({
    mutationFn: async (data: { newPassword: string }) => {
      return await apiRequest("POST", "/api/me/reset-password", data);
    },
    onSuccess: () => {
      setPasswords({ newPassword: "", confirmPassword: "" });
      toast({
        title: "Password updated",
        description: "Your password has been changed successfully.",
      });
    },
    onError: (error: any) => {
      toast({
        title: "Failed to update password",
        description: error.error || "Could not update password",
        variant: "destructive",
      });
    },
  });

  const cancelSubscriptionMutation = useMutation({
    mutationFn: async () => {
      return await apiRequest("POST", "/api/me/cancel-subscription", {});
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/me"] });
      toast({
        title: "Subscription cancelled",
        description: "Your subscription has been cancelled. You'll have access until the end of your billing period.",
      });
    },
    onError: (error: any) => {
      toast({
        title: "Failed to cancel subscription",
        description: error.error || "Could not cancel subscription",
        variant: "destructive",
      });
    },
  });

  // Fetch user's channels to get actual expiration date
  const { data: channels = [] } = useQuery<Array<{ id: number; expiresAt: string | null; status: string }>>({
    queryKey: ["/api/channels"],
  });

  // Find the channel with the latest expiration date
  const latestExpirationDate = channels
    .filter((channel) => channel.status === "ACTIVE" && channel.expiresAt)
    .map((channel) => new Date(channel.expiresAt!))
    .sort((a, b) => b.getTime() - a.getTime())[0];

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    
    if (passwords.newPassword !== passwords.confirmPassword) {
      toast({
        title: "Passwords don't match",
        description: "Please make sure both passwords are identical",
        variant: "destructive",
      });
      return;
    }

    if (passwords.newPassword.length < 8) {
      toast({
        title: "Password too short",
        description: "Password must be at least 8 characters long",
        variant: "destructive",
      });
      return;
    }

    resetPasswordMutation.mutate({ newPassword: passwords.newPassword });
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-3xl font-bold">Account Settings</h1>
        <p className="text-muted-foreground mt-2">
          Manage your account settings and preferences
        </p>
      </div>

      <Tabs defaultValue="account" className="space-y-6">
        <TabsList>
          <TabsTrigger value="account" data-testid="tab-account-settings">
            Account
          </TabsTrigger>
          {user?.inboxAccess === true && (
            <TabsTrigger value="labels" data-testid="tab-labels-settings">
              Labels
            </TabsTrigger>
          )}
        </TabsList>

        <TabsContent value="account" className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Lock className="h-5 w-5" />
            Change Password
          </CardTitle>
          <CardDescription>
            Update your password to keep your account secure
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="new-password">New Password</Label>
              <Input
                id="new-password"
                type="password"
                value={passwords.newPassword}
                onChange={(e) => setPasswords({ ...passwords, newPassword: e.target.value })}
                placeholder="Enter new password"
                data-testid="input-new-password"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="confirm-password">Confirm New Password</Label>
              <Input
                id="confirm-password"
                type="password"
                value={passwords.confirmPassword}
                onChange={(e) => setPasswords({ ...passwords, confirmPassword: e.target.value })}
                placeholder="Confirm new password"
                data-testid="input-confirm-password"
              />
            </div>
            <Button
              type="submit"
              disabled={resetPasswordMutation.isPending}
              data-testid="button-reset-password"
            >
              {resetPasswordMutation.isPending ? "Updating..." : "Update Password"}
            </Button>
          </form>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <KeyRound className="h-5 w-5" />
            API Access
          </CardTitle>
          <CardDescription>
            Send WhatsApp messages from your CRM, ERP or any external system using a secure API key.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          {!apiKeysData ? (
            <p className="text-sm text-muted-foreground">Loading API access…</p>
          ) : !apiAccess ? (
            <div className="flex flex-col items-start gap-3 rounded-lg border border-dashed p-4">
              <div className="flex items-center gap-2 text-sm font-medium">
                <ShieldAlert className="h-4 w-4 text-muted-foreground" />
                API access is not included in your current plan.
              </div>
              <p className="text-sm text-muted-foreground">
                Upgrade to a plan with API access to generate keys and send messages
                from your own software.
              </p>
              <Link href="/pricing">
                <Button data-testid="button-upgrade-api-access">
                  Upgrade Plan
                  <ExternalLink className="ml-2 h-4 w-4" />
                </Button>
              </Link>
            </div>
          ) : (
            <>
              <div className="space-y-2">
                <Label htmlFor="api-key-name">Key name</Label>
                <div className="flex flex-col gap-2 sm:flex-row">
                  <Input
                    id="api-key-name"
                    value={newKeyName}
                    onChange={(e) => setNewKeyName(e.target.value)}
                    placeholder="e.g. CRM production"
                    maxLength={80}
                    data-testid="input-api-key-name"
                  />
                  <Button
                    onClick={() => createApiKeyMutation.mutate(newKeyName.trim() || "API key")}
                    disabled={createApiKeyMutation.isPending || apiKeys.length >= 10}
                    data-testid="button-generate-api-key"
                  >
                    {createApiKeyMutation.isPending ? "Generating…" : "Generate New API Key"}
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">
                  Up to 10 active keys. The key is shown once, at creation.
                </p>
              </div>

              {generatedKey && (
                <div className="space-y-2 rounded-lg border border-primary/40 bg-muted/50 p-3">
                  <p className="text-sm font-medium">Your new API key</p>
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                    <code
                      className="flex-1 break-all rounded bg-background px-2 py-1.5 font-mono text-xs"
                      data-testid="text-generated-api-key"
                    >
                      {generatedKey}
                    </code>
                    <Button variant="outline" size="sm" onClick={copyGeneratedKey}>
                      {keyCopied ? (
                        <>
                          <Check className="mr-2 h-4 w-4" /> Copied
                        </>
                      ) : (
                        <>
                          <Copy className="mr-2 h-4 w-4" /> Copy
                        </>
                      )}
                    </Button>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Store it somewhere safe. For security, it cannot be displayed again.
                  </p>
                </div>
              )}

              <div className="space-y-2">
                <Label>Active keys</Label>
                {apiKeys.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    No API keys yet. Generate one to start sending.
                  </p>
                ) : (
                  <div className="divide-y rounded-md border">
                    {apiKeys.map((key) => (
                      <div
                        key={key.id}
                        className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center sm:justify-between"
                        data-testid={`row-api-key-${key.id}`}
                      >
                        <div className="space-y-0.5">
                          <p className="text-sm font-medium">{key.name}</p>
                          <code className="font-mono text-xs text-muted-foreground">
                            {key.masked}
                          </code>
                          <p className="text-xs text-muted-foreground">
                            Created {format(new Date(key.createdAt), "MMM dd, yyyy")}
                            {" · "}
                            {key.lastUsedAt
                              ? `Last used ${format(new Date(key.lastUsedAt), "MMM dd, yyyy HH:mm")}`
                              : "Never used"}
                          </p>
                        </div>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => setRevokeKeyId(key.id)}
                          data-testid={`button-revoke-api-key-${key.id}`}
                        >
                          Revoke
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="space-y-2">
                <Label>API documentation</Label>
                <p className="text-sm text-muted-foreground">
                  Send a message with a single authenticated request. Use{" "}
                  <code className="font-mono text-xs">type: "template"</code> for
                  business-initiated messages (Coexistence channels), or{" "}
                  <code className="font-mono text-xs">type: "text"</code> for replies.
                </p>
                <pre className="overflow-x-auto rounded-md bg-muted p-3 text-xs leading-relaxed">
                  <code>{CURL_EXAMPLE}</code>
                </pre>
                <details className="rounded-md border p-3 text-sm">
                  <summary className="cursor-pointer font-medium">
                    Template message payload
                  </summary>
                  <pre className="mt-2 overflow-x-auto text-xs leading-relaxed">
                    <code>{`{
  "channelId": 12,
  "to": "97333123456",
  "type": "template",
  "templateName": "order_update",
  "language": "en",
  "parameters": ["Ahmed", "ORD-1024"]
}`}</code>
                  </pre>
                  <p className="mt-2 text-xs text-muted-foreground">
                    Template messages require an approved Meta template on a Coexistence channel.
                  </p>
                </details>
                <p className="text-xs text-muted-foreground">
                  Full reference: <code className="font-mono">docs/API.md</code> in the
                  project repository.
                </p>
              </div>
            </>
          )}
        </CardContent>
      </Card>

      {user?.inboxAccess === true && (
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Bell className="h-5 w-5" />
            Notifications
          </CardTitle>
          <CardDescription>
            Get a push notification when a new WhatsApp message arrives, even when
            the app is closed.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {pushState === "unsupported" ? (
            <p className="text-sm text-muted-foreground">
              Push notifications are not supported by this browser.
            </p>
          ) : (
            <>
              <p className="text-sm text-muted-foreground">
                {pushState === "subscribed"
                  ? "This device is subscribed. You'll be notified on new inbox messages."
                  : pushState === "denied"
                  ? "Notifications are blocked in this browser. Allow them in your browser settings, then try again."
                  : "Turn on notifications to be alerted when a customer replies."}
              </p>
              <Button
                onClick={handleTogglePush}
                disabled={pushBusy || pushState === "denied"}
                data-testid="button-toggle-push"
              >
                {pushBusy
                  ? "Please wait…"
                  : pushState === "subscribed"
                  ? "Disable Notifications"
                  : "Enable Notifications"}
              </Button>
            </>
          )}
        </CardContent>
      </Card>
      )}

      {user?.currentSubscription?.status === "ACTIVE" && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <XCircle className="h-5 w-5" />
              Cancel Subscription
            </CardTitle>
            <CardDescription>
              Cancel your current subscription plan
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-3">
              <p className="text-sm text-muted-foreground">
                You are currently subscribed to the <span className="font-semibold">{user.currentPlan?.name}</span> plan.
              </p>
              
              {typeof user.daysBalance === 'number' && user.daysBalance >= 0 && (
                <div className="flex flex-wrap items-center gap-6 p-4 bg-muted/50 rounded-lg">
                  <div className="flex items-center gap-2">
                    <Clock className="h-4 w-4 text-muted-foreground" />
                    <div>
                      <p className="text-xs text-muted-foreground">Days Remaining</p>
                      <p className="text-lg font-semibold" data-testid="text-days-remaining">
                        {user.daysBalance} days
                      </p>
                    </div>
                  </div>
                  
                  {latestExpirationDate && (
                    <div className="flex items-center gap-2">
                      <Calendar className="h-4 w-4 text-muted-foreground" />
                      <div>
                        <p className="text-xs text-muted-foreground">Expires On</p>
                        <p className="text-lg font-semibold" data-testid="text-expiration-date">
                          {format(latestExpirationDate, "MMM dd, yyyy")}
                        </p>
                      </div>
                    </div>
                  )}
                </div>
              )}

              <p className="text-sm text-muted-foreground">
                Canceling will stop future billing (both PayPal and offline payments), but you'll retain access until the end of your current billing period.
              </p>
            </div>
            
            <Button
              variant="destructive"
              onClick={() => setIsCancelDialogOpen(true)}
              data-testid="button-cancel-subscription"
            >
              Cancel Subscription
            </Button>
          </CardContent>
        </Card>
      )}

      <AlertDialog
        open={revokeKeyId !== null}
        onOpenChange={(open) => {
          if (!open) setRevokeKeyId(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Revoke API key?</AlertDialogTitle>
            <AlertDialogDescription>
              Any external system using this key will immediately stop working.
              This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep Key</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (revokeKeyId !== null) revokeApiKeyMutation.mutate(revokeKeyId);
                setRevokeKeyId(null);
              }}
              className="bg-destructive text-destructive-foreground hover-elevate"
              data-testid="button-revoke-api-key-confirm"
            >
              Revoke Key
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={isCancelDialogOpen} onOpenChange={setIsCancelDialogOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Cancel Subscription?</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to cancel your subscription? You'll continue to have access until the end of your current billing period, but you won't be charged again.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel data-testid="button-cancel-dialog-cancel">
              Keep Subscription
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                cancelSubscriptionMutation.mutate();
                setIsCancelDialogOpen(false);
              }}
              data-testid="button-cancel-dialog-confirm"
              className="bg-destructive text-destructive-foreground hover-elevate"
            >
              Yes, Cancel Subscription
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
        </TabsContent>

        {user?.inboxAccess === true && (
          <TabsContent value="labels" className="space-y-6">
            <LabelsManager />
          </TabsContent>
        )}
      </Tabs>
    </div>
  );
}
