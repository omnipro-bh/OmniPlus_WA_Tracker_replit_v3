import { useState, useEffect } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useToast } from "@/hooks/use-toast";
import { Settings, TestTube, Loader2, Copy, Check, Webhook } from "lucide-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";

interface CoexistenceSettings {
  apiKey?: string;
  webhookSecret?: string;
  baseUrl?: string;
  hasApiKey?: boolean;
  hasWebhookSecret?: boolean;
  webhookEndpoint?: string;
}

export default function CoexistenceSettings() {
  const { toast } = useToast();
  const [apiKey, setApiKey] = useState("");
  const [webhookSecret, setWebhookSecret] = useState("");
  const [baseUrl, setBaseUrl] = useState("https://api.waiaconnect.com/v1");
  const [copied, setCopied] = useState(false);

  const { data: settings, isLoading } = useQuery<CoexistenceSettings>({
    queryKey: ["/api/admin/waia/settings"],
  });

  useEffect(() => {
    if (settings) {
      setBaseUrl(settings.baseUrl || "https://api.waiaconnect.com/v1");
    }
  }, [settings]);

  const saveMutation = useMutation({
    mutationFn: async () => {
      const response = await apiRequest("PUT", "/api/admin/waia/settings", {
        apiKey: apiKey || undefined,
        webhookSecret: webhookSecret || undefined,
        baseUrl: baseUrl || undefined,
      });
      return await response.json();
    },
    onSuccess: () => {
      toast({
        title: "Settings saved",
        description: "WhatsApp Coexistence configuration updated successfully.",
      });
      queryClient.invalidateQueries({ queryKey: ["/api/admin/waia/settings"] });
      setApiKey("");
      setWebhookSecret("");
    },
    onError: (error: any) => {
      toast({
        title: "Save failed",
        description: error.message || "Failed to save settings",
        variant: "destructive",
      });
    },
  });

  const testMutation = useMutation({
    mutationFn: async () => {
      const response = await apiRequest("POST", "/api/admin/waia/test", {});
      return await response.json();
    },
    onSuccess: (data: any) => {
      if (data.ok) {
        toast({
          title: "Connection successful",
          description: "The API key is valid.",
        });
      } else {
        toast({
          title: "Connection failed",
          description: data.error || "Could not connect",
          variant: "destructive",
        });
      }
    },
    onError: (error: any) => {
      toast({
        title: "Test failed",
        description: error.message || "Failed to test the connection",
        variant: "destructive",
      });
    },
  });

  const webhookMutation = useMutation({
    mutationFn: async () => {
      const response = await apiRequest("POST", "/api/admin/waia/webhook", {});
      return await response.json();
    },
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/waia/settings"] });
      if (data.hasSecret) {
        toast({
          title: "Webhook created",
          description: "The signing secret was stored automatically.",
        });
      } else {
        toast({
          title: "Webhook created",
          description:
            "The provider did not return a new secret. Paste the signing secret manually if this is a new endpoint.",
        });
      }
    },
    onError: (error: any) => {
      toast({
        title: "Webhook creation failed",
        description: error.message || "Failed to create the webhook endpoint",
        variant: "destructive",
      });
    },
  });

  const webhookEndpoint =
    settings?.webhookEndpoint || `${window.location.origin}/webhooks/waia`;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(webhookEndpoint);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast({
        title: "Copy failed",
        description: "Could not copy the webhook URL",
        variant: "destructive",
      });
    }
  };

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-64">
        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
      </div>
    );
  }

  return (
    <div className="space-y-6 max-w-2xl">
      <div className="flex items-center gap-3">
        <Settings className="h-8 w-8 text-primary" />
        <div>
          <h1 className="text-3xl font-semibold">WhatsApp Coexistence</h1>
          <p className="text-muted-foreground">
            Configure the connection service used for Coexistence signup and messaging.
          </p>
        </div>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Connection Service</CardTitle>
          <CardDescription>
            Credentials are stored in the settings table and take effect immediately — no restart
            required.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="coexistence-base-url">API Base URL</Label>
            <Input
              id="coexistence-base-url"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="https://api.waiaconnect.com/v1"
              data-testid="input-coexistence-base-url"
            />
            <p className="text-xs text-muted-foreground">The connection service API endpoint.</p>
          </div>

          <div className="space-y-2">
            <Label htmlFor="coexistence-api-key">API Key</Label>
            <Input
              id="coexistence-api-key"
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder="Enter new key (leave blank to keep current)"
              data-testid="input-coexistence-api-key"
            />
            <p className="text-xs text-muted-foreground">
              Current: {settings?.apiKey || "Not set"}
            </p>
          </div>

          <div className="space-y-2">
            <Label htmlFor="coexistence-webhook-secret">Webhook Signing Secret</Label>
            <Input
              id="coexistence-webhook-secret"
              type="password"
              value={webhookSecret}
              onChange={(e) => setWebhookSecret(e.target.value)}
              placeholder="Enter new secret (leave blank to keep current)"
              data-testid="input-coexistence-webhook-secret"
            />
            <p className="text-xs text-muted-foreground">
              Current: {settings?.webhookSecret || "Not set"}
            </p>
          </div>

          <div className="flex flex-wrap gap-2">
            <Button
              onClick={() => saveMutation.mutate()}
              disabled={saveMutation.isPending}
              data-testid="button-save-coexistence-settings"
            >
              {saveMutation.isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
              Save Settings
            </Button>
            <Button
              variant="outline"
              onClick={() => testMutation.mutate()}
              disabled={testMutation.isPending}
              data-testid="button-test-coexistence-connection"
            >
              {testMutation.isPending ? (
                <Loader2 className="h-4 w-4 mr-2 animate-spin" />
              ) : (
                <TestTube className="h-4 w-4 mr-2" />
              )}
              Test Connection
            </Button>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Webhook Endpoint</CardTitle>
          <CardDescription>
            Receives <code>connection.created</code> and message events. Every delivery is verified
            with the signing secret above.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex items-center gap-2">
            <code className="flex-1 text-sm bg-muted px-3 py-2 rounded-md break-all">
              {webhookEndpoint}
            </code>
            <Button
              variant="outline"
              size="icon"
              onClick={handleCopy}
              data-testid="button-copy-coexistence-webhook"
            >
              {copied ? <Check className="h-4 w-4 text-success" /> : <Copy className="h-4 w-4" />}
            </Button>
          </div>
          <Button
            variant="outline"
            onClick={() => webhookMutation.mutate()}
            disabled={webhookMutation.isPending || !settings?.hasApiKey}
            data-testid="button-create-coexistence-webhook"
          >
            {webhookMutation.isPending ? (
              <Loader2 className="h-4 w-4 mr-2 animate-spin" />
            ) : (
              <Webhook className="h-4 w-4 mr-2" />
            )}
            Create Webhook Endpoint
          </Button>
          <p className="text-xs text-muted-foreground">
            Creates the account-wide webhook and stores the signing secret returned once by the
            provider. If a webhook already exists, paste its secret above instead.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
