import { useState, useEffect } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useToast } from "@/hooks/use-toast";
import { Settings, TestTube, Loader2, Copy, Check } from "lucide-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";

export default function ZernioSettings() {
  const { toast } = useToast();
  const [apiKey, setApiKey] = useState("");
  const [webhookSecret, setWebhookSecret] = useState("");
  const [baseUrl, setBaseUrl] = useState("https://zernio.com/api/v1");
  const [copied, setCopied] = useState(false);

  const { data: settings, isLoading } = useQuery<{
    apiKey?: string;
    webhookSecret?: string;
    baseUrl?: string;
    hasApiKey?: boolean;
    hasWebhookSecret?: boolean;
  }>({
    queryKey: ["/api/admin/zernio/settings"],
  });

  useEffect(() => {
    if (settings) {
      setBaseUrl(settings.baseUrl || "https://zernio.com/api/v1");
    }
  }, [settings]);

  const saveMutation = useMutation({
    mutationFn: async () => {
      const response = await apiRequest("PUT", "/api/admin/zernio/settings", {
        apiKey: apiKey || undefined,
        webhookSecret: webhookSecret || undefined,
        baseUrl: baseUrl || undefined,
      });
      return await response.json();
    },
    onSuccess: () => {
      toast({ title: "Settings saved", description: "Zernio configuration updated successfully." });
      queryClient.invalidateQueries({ queryKey: ["/api/admin/zernio/settings"] });
      setApiKey("");
      setWebhookSecret("");
    },
    onError: (error: any) => {
      toast({ title: "Save failed", description: error.message || "Failed to save settings", variant: "destructive" });
    },
  });

  const testMutation = useMutation({
    mutationFn: async () => {
      const response = await apiRequest("POST", "/api/admin/zernio/test", {});
      return await response.json();
    },
    onSuccess: (data: any) => {
      if (data.ok) {
        toast({ title: "Connection successful", description: "Zernio API key is valid." });
      } else {
        toast({ title: "Connection failed", description: data.error || "Could not connect", variant: "destructive" });
      }
    },
    onError: (error: any) => {
      toast({ title: "Test failed", description: error.message || "Failed to test connection", variant: "destructive" });
    },
  });

  const webhookEndpoint = `${window.location.origin}/webhooks/zernio`;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(webhookEndpoint);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast({ title: "Copy failed", description: "Could not copy the webhook URL", variant: "destructive" });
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
          <h1 className="text-3xl font-semibold">Zernio Settings</h1>
          <p className="text-muted-foreground">Configure the Zernio WhatsApp Coexistence integration</p>
        </div>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Zernio Configuration</CardTitle>
          <CardDescription>
            Manage the Zernio API credentials used for WhatsApp Coexistence signup and messaging.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="zernio-base-url">Zernio Base URL</Label>
            <Input
              id="zernio-base-url"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="https://zernio.com/api/v1"
              data-testid="input-zernio-base-url"
            />
            <p className="text-xs text-muted-foreground">The Zernio API endpoint</p>
          </div>

          <div className="space-y-2">
            <Label htmlFor="zernio-api-key">API Key</Label>
            <Input
              id="zernio-api-key"
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder="Enter new key (leave blank to keep current)"
              data-testid="input-zernio-api-key"
            />
            <p className="text-xs text-muted-foreground">
              Current: {settings?.apiKey || "Not set"}
            </p>
          </div>

          <div className="space-y-2">
            <Label htmlFor="zernio-webhook-secret">Webhook Secret</Label>
            <Input
              id="zernio-webhook-secret"
              type="password"
              value={webhookSecret}
              onChange={(e) => setWebhookSecret(e.target.value)}
              placeholder="Enter new secret (leave blank to keep current)"
              data-testid="input-zernio-webhook-secret"
            />
            <p className="text-xs text-muted-foreground">
              Current: {settings?.webhookSecret || "Not set"}
            </p>
          </div>

          <div className="flex gap-2">
            <Button onClick={() => saveMutation.mutate()} disabled={saveMutation.isPending} data-testid="button-save-zernio-settings">
              {saveMutation.isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
              Save Settings
            </Button>
            <Button variant="outline" onClick={() => testMutation.mutate()} disabled={testMutation.isPending} data-testid="button-test-zernio-connection">
              {testMutation.isPending ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <TestTube className="h-4 w-4 mr-2" />}
              Test Connection
            </Button>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Webhook Endpoint</CardTitle>
          <CardDescription>
            Configure this URL in Zernio to receive WhatsApp events.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          <div className="flex items-center gap-2">
            <code className="flex-1 text-sm bg-muted px-3 py-2 rounded-md break-all">{webhookEndpoint}</code>
            <Button variant="outline" size="icon" onClick={handleCopy} data-testid="button-copy-zernio-webhook">
              {copied ? <Check className="h-4 w-4 text-success" /> : <Copy className="h-4 w-4" />}
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
