import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { Plus, RefreshCw, Trash2, Loader2, MessageSquareText } from "lucide-react";
import type { Channel, WaiaTemplate } from "@shared/schema";

const LANGUAGES = [
  { value: "en", label: "English" },
  { value: "en_US", label: "English (US)" },
  { value: "en_GB", label: "English (UK)" },
  { value: "ar", label: "Arabic" },
  { value: "es", label: "Spanish" },
  { value: "fr", label: "French" },
  { value: "de", label: "German" },
  { value: "pt_BR", label: "Portuguese (Brazil)" },
  { value: "it", label: "Italian" },
  { value: "tr", label: "Turkish" },
  { value: "ur", label: "Urdu" },
  { value: "hi", label: "Hindi" },
  { value: "zh_CN", label: "Chinese (Simplified)" },
];

function statusClass(status: string): string {
  switch (status) {
    case "APPROVED":
      return "bg-success/10 text-success border-success/20";
    case "PENDING":
    case "IN_REVIEW":
      return "bg-warning/10 text-warning border-warning/20";
    case "REJECTED":
      return "bg-error/10 text-error border-error/20";
    default:
      return "bg-muted/50 text-muted-foreground border-muted";
  }
}

export default function MetaTemplates() {
  const { toast } = useToast();
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [formData, setFormData] = useState({
    channelId: 0,
    name: "",
    language: "en",
    category: "UTILITY",
    headerText: "",
    body: "",
    examples: "",
    footerText: "",
    button1Text: "",
    button1Type: "QUICK_REPLY",
    button1Value: "",
    button2Text: "",
    button2Type: "QUICK_REPLY",
    button2Value: "",
    button3Text: "",
    button3Type: "QUICK_REPLY",
    button3Value: "",
  });

  const { data: channels = [] } = useQuery<Channel[]>({ queryKey: ["/api/channels"] });
  const waiaChannels = channels.filter((c) => c.provider === "waia");

  const { data, isLoading } = useQuery<{ templates: WaiaTemplate[] }>({
    queryKey: ["/api/waia/templates"],
  });
  const templates = data?.templates ?? [];

  const createMutation = useMutation({
    mutationFn: async () => {
      const buttons = [
        formData.button1Text ? { type: formData.button1Type, text: formData.button1Text, ...(formData.button1Type !== "QUICK_REPLY" ? { [formData.button1Type === "URL" ? "url" : "phoneNumber"]: formData.button1Value } : {}) } : null,
        formData.button2Text ? { type: formData.button2Type, text: formData.button2Text, ...(formData.button2Type !== "QUICK_REPLY" ? { [formData.button2Type === "URL" ? "url" : "phoneNumber"]: formData.button2Value } : {}) } : null,
        formData.button3Text ? { type: formData.button3Type, text: formData.button3Text, ...(formData.button3Type !== "QUICK_REPLY" ? { [formData.button3Type === "URL" ? "url" : "phoneNumber"]: formData.button3Value } : {}) } : null,
      ].filter(Boolean);

      const bodyExamples = formData.examples
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);

      const res = await apiRequest("POST", "/api/waia/templates", {
        channelId: formData.channelId,
        name: formData.name,
        language: formData.language,
        category: formData.category,
        headerText: formData.headerText || undefined,
        body: formData.body,
        bodyExamples: bodyExamples.length ? bodyExamples : undefined,
        footerText: formData.footerText || undefined,
        buttons,
      });
      return await res.json();
    },
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/waia/templates"] });
      setIsDialogOpen(false);
      setSubmitError(null);
      toast({
        title: "Template submitted",
        description: `"${data.template.name}" was submitted to Meta for approval. It will appear as Pending until approved.`,
      });
    },
    onError: (error: any) => {
      // Surface the provider's specific reason inline (below the form) for debugging.
      const fieldErrors: string[] = error?.data?.fieldErrors || [];
      let text: string;
      if (fieldErrors.length) {
        text = fieldErrors.map((f) => `Meta Error: ${f}`).join("\n");
      } else {
        const raw = error?.data?.providerMessage || error?.data?.code || "";
        text = raw
          ? `${error.message || "Submission failed"} — ${raw}`
          : (error.message || "Could not submit the template.");
      }
      setSubmitError(text);
      toast({
        title: "Submission failed",
        description: error.message || "Could not submit the template.",
        variant: "destructive",
      });
    },
  });

  const syncMutation = useMutation({
    mutationFn: async (id: number) => {
      const res = await apiRequest("POST", `/api/waia/templates/${id}/sync`, {});
      return await res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/waia/templates"] });
      toast({ title: "Status synced", description: "Approval status refreshed from the provider." });
    },
    onError: (error: any) => {
      toast({ title: "Sync failed", description: error.message || "Could not sync status.", variant: "destructive" });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async (id: number) => {
      await apiRequest("DELETE", `/api/waia/templates/${id}`, {});
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/waia/templates"] });
      toast({ title: "Template deleted" });
    },
    onError: (error: any) => {
      toast({ title: "Delete failed", description: error.message || "Could not delete the template.", variant: "destructive" });
    },
  });

  const canSubmit = formData.channelId && formData.name && formData.body && createMutation.isPending === false;

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <MessageSquareText className="h-8 w-8 text-primary" />
        <div>
          <h1 className="text-2xl font-semibold">Meta Templates</h1>
          <p className="text-muted-foreground">
            Official WhatsApp templates for Coexistence channels. Approved templates are required to send
            interactive messages and to message customers outside the 24-hour window.
          </p>
        </div>
      </div>

      {waiaChannels.length === 0 ? (
        <Card>
          <CardContent className="py-8 text-center text-muted-foreground">
            You need a connected Coexistence (WhatsApp) channel before you can submit Meta templates.
            Connect one from the Channels page first.
          </CardContent>
        </Card>
      ) : (
        <div className="flex justify-end">
          <Button onClick={() => { setSubmitError(null); setIsDialogOpen(true); }} data-testid="button-add-meta-template">
            <Plus className="h-4 w-4 mr-2" />
            New Template
          </Button>
        </div>
      )}

      {isLoading ? (
        <div className="flex items-center justify-center h-32">
          <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
        </div>
      ) : templates.length === 0 ? (
        <Card>
          <CardContent className="py-8 text-center text-muted-foreground">
            No Meta templates yet. Submit your first template to start sending messages to Coexistence channels.
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {templates.map((t) => (
            <Card key={t.id} data-testid={`meta-template-${t.id}`}>
              <CardHeader className="pb-2">
                <div className="flex items-start justify-between">
                  <div className="flex-1 min-w-0">
                    <CardTitle className="text-base truncate">{t.name}</CardTitle>
                    <CardDescription className="text-xs">
                      {t.language} · {t.category}
                    </CardDescription>
                  </div>
                  <Badge variant="outline" className={statusClass(t.status)} data-testid={`meta-template-status-${t.id}`}>
                    {t.status}
                  </Badge>
                </div>
              </CardHeader>
              <CardContent className="space-y-3">
                {t.header && (t.header as any).text && (
                  <p className="text-sm font-medium">{(t.header as any).text}</p>
                )}
                <p className="text-sm text-muted-foreground whitespace-pre-wrap">{t.body}</p>
                {t.footer && <p className="text-xs text-muted-foreground">{t.footer}</p>}
                {Array.isArray(t.buttons) && t.buttons.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {(t.buttons as any[]).map((b, i) => (
                      <span key={i} className="text-xs px-2 py-0.5 rounded bg-muted">
                        {b.text}
                      </span>
                    ))}
                  </div>
                )}
                {t.status === "REJECTED" && t.rejectionReason && (
                  <p className="text-xs text-error" data-testid={`meta-template-rejection-${t.id}`}>
                    Rejected: {t.rejectionReason}
                  </p>
                )}
                <div className="flex gap-2 pt-1">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => syncMutation.mutate(t.id)}
                    disabled={syncMutation.isPending || !t.waiaTemplateId}
                    data-testid={`button-sync-template-${t.id}`}
                  >
                    <RefreshCw className="h-3.5 w-3.5 mr-1" />
                    Sync status
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      if (confirm("Delete this template?")) deleteMutation.mutate(t.id);
                    }}
                    disabled={deleteMutation.isPending}
                  >
                    <Trash2 className="h-3.5 w-3.5 mr-1" />
                    Delete
                  </Button>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      {/* Create template dialog */}
      <Dialog open={isDialogOpen} onOpenChange={setIsDialogOpen}>
        <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>New Meta Template</DialogTitle>
            <DialogDescription>
              This template is submitted to Meta for approval. Interactive and out-of-window messages can only be
              sent once it is <strong>Approved</strong>.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label>Channel</Label>
              <Select value={formData.channelId ? String(formData.channelId) : ""} onValueChange={(v) => setFormData({ ...formData, channelId: parseInt(v) })}>
                <SelectTrigger>
                  <SelectValue placeholder="Select a Coexistence channel" />
                </SelectTrigger>
                <SelectContent>
                  {waiaChannels.map((c) => (
                    <SelectItem key={c.id} value={String(c.id)}>
                      {c.label} ({c.phone})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-2">
                <Label htmlFor="mt-name">Template name</Label>
                <Input
                  id="mt-name"
                  placeholder="e.g. order_confirmation"
                  value={formData.name}
                  onChange={(e) => setFormData({ ...formData, name: e.target.value.replace(/\s+/g, "_").toLowerCase() })}
                />
                <p className="text-xs text-muted-foreground">Lowercase, underscores only.</p>
              </div>
              <div className="space-y-2">
                <Label>Language</Label>
                <Select value={formData.language} onValueChange={(v) => setFormData({ ...formData, language: v })}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {LANGUAGES.map((l) => (
                      <SelectItem key={l.value} value={l.value}>{l.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="space-y-2">
              <Label>Category</Label>
              <Select value={formData.category} onValueChange={(v) => setFormData({ ...formData, category: v })}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="UTILITY">Utility</SelectItem>
                  <SelectItem value="MARKETING">Marketing</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-2">
              <Label htmlFor="mt-header">Header (optional)</Label>
              <Input
                id="mt-header"
                placeholder="e.g. Your appointment"
                value={formData.headerText}
                onChange={(e) => setFormData({ ...formData, headerText: e.target.value })}
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="mt-body">Body</Label>
              <Textarea
                id="mt-body"
                placeholder="Use {{1}}, {{2}} for variables. e.g. Hi {{1}}, your order is ready."
                value={formData.body}
                onChange={(e) => setFormData({ ...formData, body: e.target.value })}
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="mt-examples">Variable examples (optional)</Label>
              <Textarea
                id="mt-examples"
                placeholder={"One sample per line, in order of {{1}}, {{2}}…\ne.g.\nAhmed\nA-1042"}
                value={formData.examples}
                onChange={(e) => setFormData({ ...formData, examples: e.target.value })}
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="mt-footer">Footer (optional)</Label>
              <Input
                id="mt-footer"
                placeholder="e.g. Omni Plus"
                value={formData.footerText}
                onChange={(e) => setFormData({ ...formData, footerText: e.target.value })}
              />
            </div>

            <div className="space-y-2">
              <Label>Buttons (optional, up to 3)</Label>
              {[1, 2, 3].map((n) => {
                const text = (formData as any)[`button${n}Text`];
                const type = (formData as any)[`button${n}Type`];
                const value = (formData as any)[`button${n}Value`];
                return (
                  <div key={n} className="grid grid-cols-[1fr_auto_1fr] gap-2 items-center">
                    <Input
                      placeholder={`Button ${n} text`}
                      value={text}
                      onChange={(e) => setFormData({ ...formData, [`button${n}Text`]: e.target.value } as any)}
                    />
                    <Select value={type} onValueChange={(v) => setFormData({ ...formData, [`button${n}Type`]: v } as any)}>
                      <SelectTrigger className="w-36"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="QUICK_REPLY">Quick reply</SelectItem>
                        <SelectItem value="URL">URL</SelectItem>
                        <SelectItem value="PHONE_NUMBER">Phone</SelectItem>
                      </SelectContent>
                    </Select>
                    <Input
                      placeholder={type === "URL" ? "https://…" : type === "PHONE_NUMBER" ? "+123…" : "—"}
                      value={value}
                      disabled={type === "QUICK_REPLY"}
                      onChange={(e) => setFormData({ ...formData, [`button${n}Value`]: e.target.value } as any)}
                    />
                  </div>
                );
              })}
            </div>

            {submitError && (
              <div className="rounded-md border border-error/30 bg-error/10 p-3 text-sm text-error whitespace-pre-wrap" data-testid="meta-template-submit-error">
                {submitError}
              </div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setIsDialogOpen(false)}>Cancel</Button>
            <Button onClick={() => createMutation.mutate()} disabled={!canSubmit} data-testid="button-submit-meta-template">
              {createMutation.isPending ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : null}
              Submit for approval
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
