import { useState, useRef, useEffect } from "react";
import { useEffectiveUser } from "@/hooks/use-effective-user";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Checkbox } from "@/components/ui/checkbox";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { Send as SendIcon, Loader2, Smile, Info } from "lucide-react";
import type { Channel, Template, WaiaTemplate } from "@shared/schema";
import { templateVariableIndexes, normalizeTemplateMapping } from "@shared/waia-mapping";
import { Link } from "wouter";
import { WhatsAppPreview } from "@/components/whatsapp-preview";
import data from "@emoji-mart/data";
import Picker from "@emoji-mart/react";

type Phonebook = {
  id: number;
  userId: number;
  name: string;
  description: string | null;
  createdAt: string;
  /** Template + variable mapping chosen during CSV import, if any. */
  defaultTemplateId: number | null;
  defaultTemplateMapping: Record<string, unknown> | null;
};

// Dropdown sentinel: selecting it switches the variable to a typed static value.
const WAIA_CUSTOM_VALUE_OPTION = "__custom_value__";

/** Format the provider's Unix-seconds timelock end for a toast, or null if absent. */
function formatTimelockUntil(value: unknown): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  const date = new Date(value * 1000);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export default function Send() {
  const { user } = useEffectiveUser();
  const { toast } = useToast();
  const bodyTextareaRef = useRef<HTMLTextAreaElement>(null);

  const [sendMode, setSendMode] = useState<"single" | "bulk">("single");
  const [bulkStrategy, setBulkStrategy] = useState<"phonebook_fields" | "single_message">("phonebook_fields");
  const [phonebookId, setPhonebookId] = useState("");
  const [emojiPickerOpen, setEmojiPickerOpen] = useState(false);
  const [enableSubscriberTracking, setEnableSubscriberTracking] = useState(false);

  const [formData, setFormData] = useState({
    channelId: "",
    templateId: "",
    to: "",
    name: "",
    email: "",
    header: "",
    body: "",
    footer: "",
    messageType: "text_buttons",
    mediaUrl: "",
    button1Text: "",
    button1Type: "quick_reply",
    button1Value: "",
    button1Id: "",
    button2Text: "",
    button2Type: "quick_reply",
    button2Value: "",
    button2Id: "",
    button3Text: "",
    button3Type: "quick_reply",
    button3Value: "",
    button3Id: "",
  });

  const [uploadingFile, setUploadingFile] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);

  const { data: channels = [] } = useQuery<Channel[]>({
    queryKey: ["/api/channels"],
    enabled: !!user,
  });

  const { data: templates = [] } = useQuery<Template[]>({
    queryKey: ["/api/templates"],
    enabled: !!user,
  });

  const { data: phonebooks = [] } = useQuery<Phonebook[]>({
    queryKey: ["/api/phonebooks"],
    enabled: !!user && sendMode === "bulk",
  });

  // Handler for subscriber tracking checkbox
  const handleSubscriberTrackingToggle = (checked: boolean) => {
    setEnableSubscriberTracking(checked);
    if (checked) {
      // Automatically populate button 1 and 2 with Subscribe/Unsubscribe
      setFormData({
        ...formData,
        button1Text: "Subscribe",
        button1Type: "quick_reply",
        button2Text: "Unsubscribe",
        button2Type: "quick_reply",
      });
    }
  };

  const sendMutation = useMutation({
    mutationFn: async (data: any) => {
      if (isWaia && sendMode === "bulk" && bulkStrategy !== "single_message") {
        throw new Error(
          "Coexistence channels send one approved Meta template per contact. Choose “Use One Message for All”."
        );
      }

      // Build buttons array from enhanced button configuration
      const buttons = [];
      for (let i = 1; i <= 3; i++) {
        const text = data[`button${i}Text`];
        if (text && text.trim()) {
          buttons.push({
            title: text.trim(),
            type: data[`button${i}Type`],
            value: data[`button${i}Value`] || null,
            id: data[`button${i}Id`] || `btn${i}`,
          });
        }
      }

      // Handle bulk mode
      if (sendMode === "bulk") {
        if (!phonebookId) {
          throw new Error("Please select a phonebook");
        }

        // For "single_message" strategy, send the same message to all contacts
        if (bulkStrategy === "single_message") {
          if (isWaia) {
            // Coexistence: one approved Meta template for the whole phonebook.
            if (waiaVariables.length > 0) {
              const unmapped = waiaVariables.filter((index) => !isWaiaVariableFilled(index));
              if (unmapped.length > 0) {
                throw new Error(
                  `Fill ${unmapped.map((index) => `{{${index}}}`).join(", ")} with a phonebook column or a custom value before sending.`
                );
              }
              return await apiRequest("POST", `/api/phonebooks/${phonebookId}/send-uniform`, {
                channelId: parseInt(data.channelId),
                templateId: parseInt(waiaTemplateId),
                templateMapping: buildWaiaTemplateMapping(),
              });
            }
            return await apiRequest("POST", `/api/phonebooks/${phonebookId}/send-uniform`, {
              channelId: parseInt(data.channelId),
              templateId: parseInt(waiaTemplateId),
              templateParams: [],
            });
          }
          return await apiRequest("POST", `/api/phonebooks/${phonebookId}/send-uniform`, {
            channelId: parseInt(data.channelId),
            header: data.header || null,
            body: data.body,
            footer: data.footer || null,
            messageType: data.messageType,
            mediaUrl: data.mediaUrl || null,
            buttons,
          });
        } else {
          // For "phonebook_fields" strategy, use each contact's own message
          return await apiRequest("POST", `/api/phonebooks/${phonebookId}/send`, {
            channelId: parseInt(data.channelId),
          });
        }
      }

      // Handle single mode
      if (isWaia) {
        // Coexistence (Meta) channels require an approved template.
        const params = waiaTemplateParams
          .split("\n")
          .map((s) => s.trim())
          .filter(Boolean);
        return await apiRequest("POST", "/api/messages/send", {
          channelId: parseInt(data.channelId),
          to: data.to,
          templateId: parseInt(waiaTemplateId),
          templateParams: params,
        });
      }
      return await apiRequest("POST", "/api/messages/send", {
        ...data,
        buttons,
        channelId: parseInt(data.channelId),
      });
    },
    onSuccess: () => {
      setSendError(null);
      queryClient.invalidateQueries({ queryKey: ["/api/jobs"] });
      queryClient.invalidateQueries({ queryKey: ["/api/me"] });
      toast({
        title: "Message queued",
        description: "Track delivery in Outbox → Job Details.",
      });
      setFormData({
        channelId: formData.channelId,
        templateId: "",
        to: "",
        name: "",
        email: "",
        header: "",
        body: "",
        footer: "",
        messageType: "text_buttons",
        mediaUrl: "",
        button1Text: "",
        button1Type: "quick_reply",
        button1Value: "",
        button1Id: "",
        button2Text: "",
        button2Type: "quick_reply",
        button2Value: "",
        button2Id: "",
        button3Text: "",
        button3Type: "quick_reply",
        button3Value: "",
        button3Id: "",
      });
    },
    onError: (error: any) => {
      // Keep the provider's own reason visible in the form, not only in a toast.
      const parts = [error?.message, error?.data?.providerMessage, error?.data?.code]
        .filter((v: any) => typeof v === "string" && v.trim())
        .filter((v: string, i: number, arr: string[]) => arr.indexOf(v) === i);
      setSendError(parts.join(" — ") || "Could not send message");

      const isLimitReached = error.message?.includes("limit reached") || error.message?.includes("Daily bulk");
      const isRunningCampaign = error.message?.includes("running bulk campaign") || error.message?.includes("running campaign");
      const isBulkTimelock =
        error?.data?.code === "BULK_MESSAGING_TIMELOCK" ||
        error?.data?.restrictionType === "bulk_messaging";
      
      if (isBulkTimelock) {
        const until = formatTimelockUntil(error?.data?.restrictedUntil);
        toast({
          title: "Bulk messaging temporarily restricted",
          description: until
            ? `WhatsApp has temporarily limited bulk messaging on this number until ${until}. Individual messages still work; try the campaign again after that.`
            : "WhatsApp has temporarily limited bulk messaging on this number. Individual messages still work; try again later.",
          variant: "destructive",
        });
      } else if (isRunningCampaign) {
        toast({
          title: "Campaign Already Running",
          description: "You already have a bulk campaign in progress. Please wait for it to complete, or stop it from the Outbox before starting a new one.",
          variant: "destructive",
        });
      } else if (isLimitReached) {
        toast({
          title: "Daily Limit Reached",
          description: "You have reached your daily bulk message limit. Please try again tomorrow or upgrade your plan.",
          variant: "destructive",
        });
      } else {
        toast({
          title: "Failed to send",
          description: error.message || "Could not send message",
          variant: "destructive",
        });
      }
    },
  });

  const activeChannels = channels.filter((c) => c.status === "ACTIVE");
  const authorizedChannels = activeChannels.filter((c) => c.authStatus === "AUTHORIZED");
  // Check if user has any active, non-expired channels
  const hasNonExpiredChannels = authorizedChannels.some(c => {
    if (!c.expiresAt) return true;
    return new Date(c.expiresAt) > new Date();
  });
  const canSend = hasNonExpiredChannels && authorizedChannels.length > 0;

  // Coexistence (WAIA) channel detection + approved templates for the selected channel.
  const selectedChannel = channels.find((c) => c.id === parseInt(formData.channelId || "0"));
  const isWaia = selectedChannel?.provider === "waia";
  const [waiaTemplateId, setWaiaTemplateId] = useState("");
  const [waiaTemplateParams, setWaiaTemplateParams] = useState("");
  const { data: waiaTemplatesData } = useQuery<{ templates: WaiaTemplate[] }>({
    queryKey: ["/api/waia/templates"],
    enabled: !!user,
  });
  const waiaTemplates = (waiaTemplatesData?.templates ?? []).filter(
    (t) => t.status === "APPROVED" && t.channelId === parseInt(formData.channelId || "0")
  );
  const selectedWaiaTemplate = waiaTemplates.find((t) => t.id === parseInt(waiaTemplateId || "0"));

  // Bulk Coexistence sends fill the template variables from CSV columns stored
  // on the phonebook's contacts (e.g. {{1}} → "name") or from a static value the
  // user types for the whole campaign (e.g. "A-1042").
  const [waiaVariableMapping, setWaiaVariableMapping] = useState<
    Record<string, { source: "column" | "static"; value: string }>
  >({});
  const waiaVariables = templateVariableIndexes(selectedWaiaTemplate?.body);
  const waiaVariableKey = waiaVariables.join(",");
  const isWaiaBulkMapping =
    isWaia && sendMode === "bulk" && bulkStrategy === "single_message" && waiaVariables.length > 0;
  const { data: waiaColumnData } = useQuery<{
    columns: string[];
    contacts: number;
    hasCustomColumns: boolean;
  }>({
    queryKey: [`/api/phonebooks/${phonebookId}/columns`],
    enabled: !!user && isWaiaBulkMapping && !!phonebookId,
  });
  const waiaColumns = waiaColumnData?.columns ?? [];

  // The mapping is saved with the CSV import, so selecting that phonebook and
  // the same template pre-fills the dropdowns. Any later edit is kept: the
  // prefill only runs when the phonebook/template pair changes.
  const [waiaPrefilledFromImport, setWaiaPrefilledFromImport] = useState(false);
  const waiaPrefillKeyRef = useRef("");

  const isWaiaVariableFilled = (index: number) => {
    const entry = waiaVariableMapping[String(index)];
    if (!entry) return false;
    return entry.source === "static" ? entry.value.trim().length > 0 : !!entry.value;
  };

  const setWaiaVariableSource = (
    index: number,
    source: "column" | "static",
    value: string = ""
  ) => {
    setWaiaPrefilledFromImport(false);
    setWaiaVariableMapping((prev) => ({ ...prev, [String(index)]: { source, value } }));
  };

  const buildWaiaTemplateMapping = () => {
    const mapping: Record<string, { type: "static" | "column"; value: string }> = {};
    for (const index of waiaVariables) {
      const entry = waiaVariableMapping[String(index)];
      if (!entry) continue;
      const value = entry.source === "static" ? entry.value.trim() : entry.value;
      if (value) mapping[String(index)] = { type: entry.source, value };
    }
    return mapping;
  };

  useEffect(() => {
    if (!isWaiaBulkMapping || !phonebookId || !waiaTemplateId) {
      // Keep the ref in sync so re-entering the same pair re-evaluates.
      if (!isWaiaBulkMapping) waiaPrefillKeyRef.current = "";
      return;
    }

    const key = `${phonebookId}:${waiaTemplateId}`;
    if (waiaPrefillKeyRef.current === key) return;
    waiaPrefillKeyRef.current = key;

    const phonebook = phonebooks.find((pb) => pb.id === parseInt(phonebookId, 10));
    const matchesDefault =
      !!phonebook?.defaultTemplateId &&
      phonebook.defaultTemplateId === parseInt(waiaTemplateId, 10) &&
      !!phonebook.defaultTemplateMapping;

    if (!matchesDefault) {
      setWaiaPrefilledFromImport(false);
      setWaiaVariableMapping({});
      return;
    }

    const saved = normalizeTemplateMapping(phonebook!.defaultTemplateMapping);
    const prefilled: Record<string, { source: "column" | "static"; value: string }> = {};
    for (const index of waiaVariables) {
      const entry = saved[String(index)];
      if (entry) prefilled[String(index)] = { source: entry.type, value: entry.value };
    }
    setWaiaVariableMapping(prefilled);
    setWaiaPrefilledFromImport(Object.keys(prefilled).length > 0);
  }, [isWaiaBulkMapping, phonebookId, waiaTemplateId, waiaVariableKey, phonebooks]);

  // A template is scoped to one channel, so clear the selection whenever the
  // channel changes — otherwise a template from the previous channel could be
  // submitted and rejected as "not found".
  useEffect(() => {
    setWaiaTemplateId("");
  }, [formData.channelId]);

  // Coexistence channels can only send one approved template per contact, so a
  // per-contact body from the phonebook is not sendable.
  useEffect(() => {
    if (isWaia) setBulkStrategy("single_message");
  }, [isWaia]);

  const handleTemplateSelect = (templateId: string) => {
    const template = templates.find((t) => t.id === parseInt(templateId));
    if (template) {
      // Parse buttons - handle both old text[] format and new structured format
      let button1Text = "", button1Type = "quick_reply", button1Value = "", button1Id = "";
      let button2Text = "", button2Type = "quick_reply", button2Value = "", button2Id = "";
      let button3Text = "", button3Type = "quick_reply", button3Value = "", button3Id = "";
      
      if (Array.isArray(template.buttons)) {
        template.buttons.forEach((button: any, index: number) => {
          if (typeof button === "string") {
            // Old format: simple text strings
            if (index === 0) button1Text = button;
            if (index === 1) button2Text = button;
            if (index === 2) button3Text = button;
          } else if (button && typeof button === "object") {
            // New format: structured button objects
            if (index === 0) {
              button1Text = button.text || "";
              button1Type = button.type || "quick_reply";
              button1Value = button.value || "";
              button1Id = button.id || "";
            }
            if (index === 1) {
              button2Text = button.text || "";
              button2Type = button.type || "quick_reply";
              button2Value = button.value || "";
              button2Id = button.id || "";
            }
            if (index === 2) {
              button3Text = button.text || "";
              button3Type = button.type || "quick_reply";
              button3Value = button.value || "";
              button3Id = button.id || "";
            }
          }
        });
      }
      
      setFormData({
        ...formData,
        templateId,
        header: template.header || "",
        body: template.body,
        footer: template.footer || "",
        messageType: (template as any).messageType || "text_buttons",
        mediaUrl: (template as any).mediaUrl || "",
        button1Text,
        button1Type,
        button1Value,
        button1Id,
        button2Text,
        button2Type,
        button2Value,
        button2Id,
        button3Text,
        button3Type,
        button3Value,
        button3Id,
      });
    }
  };

  const handleEmojiSelect = (emoji: any) => {
    // Guard: Check if textarea ref is available
    const textarea = bodyTextareaRef.current;
    if (!textarea) {
      // Fallback: Just append emoji to body if textarea not mounted
      const currentBody = formData.body || "";
      setFormData({ ...formData, body: currentBody + emoji.native });
      setEmojiPickerOpen(false);
      return;
    }

    const start = textarea.selectionStart || 0;
    const end = textarea.selectionEnd || 0;
    const text = formData.body || "";
    const newText = text.substring(0, start) + emoji.native + text.substring(end);

    setFormData({ ...formData, body: newText });
    setEmojiPickerOpen(false);

    // Restore cursor position
    setTimeout(() => {
      if (textarea) {
        textarea.focus();
        const newPosition = start + emoji.native.length;
        textarea.setSelectionRange(newPosition, newPosition);
      }
    }, 0);
  };

  const handleFileUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    // Check if channel is selected
    if (!formData.channelId) {
      toast({
        title: "Channel required",
        description: "Please select a channel first before uploading files",
        variant: "destructive",
      });
      return;
    }

    setUploadingFile(true);
    try {
      // Determine file type
      let fileType = "document";
      if (file.type.startsWith("image/")) {
        fileType = "image";
      } else if (file.type.startsWith("video/")) {
        fileType = "video";
      }

      // Convert file to base64
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });

      const response = await fetch("/api/media/upload", {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          file: base64,
          fileType: fileType,
          channelId: formData.channelId,
        }),
      });

      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || "Upload failed");
      }

      const result = await response.json();
      setFormData({ ...formData, mediaUrl: result.url });
      toast({
        title: "File uploaded",
        description: "Media file ready to send",
      });
    } catch (error: any) {
      toast({
        title: "Upload failed",
        description: error.message,
        variant: "destructive",
      });
    } finally {
      setUploadingFile(false);
    }
  };

  return (
    <div className="grid gap-6 lg:grid-cols-2">
      {/* Form */}
      <div className="space-y-6">
        <Card>
          <CardHeader>
            <CardTitle>Send Message</CardTitle>
            <CardDescription>Compose and send a WhatsApp message</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {/* Send Mode Selector */}
            <div className="space-y-2">
              <Label htmlFor="send-mode">Send Mode</Label>
              <Select
                value={sendMode}
                onValueChange={(value: "single" | "bulk") => setSendMode(value)}
              >
                <SelectTrigger id="send-mode" data-testid="select-send-mode">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="single">Single Message</SelectItem>
                  <SelectItem value="bulk">Bulk Message</SelectItem>
                </SelectContent>
              </Select>
            </div>

            {/* Phonebook Selector (Bulk Mode Only) */}
            {sendMode === "bulk" && (
              <>
                <div className="space-y-2">
                  <Label htmlFor="phonebook">Select Phonebook *</Label>
                  <Select
                    value={phonebookId}
                    onValueChange={setPhonebookId}
                  >
                    <SelectTrigger id="phonebook" data-testid="select-phonebook">
                      <SelectValue placeholder="Choose phonebook" />
                    </SelectTrigger>
                    <SelectContent>
                      {phonebooks.map((phonebook) => (
                        <SelectItem key={phonebook.id} value={phonebook.id.toString()}>
                          {phonebook.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-2">
                  <Label htmlFor="bulk-strategy">Bulk Send Strategy</Label>
                  <Select
                    value={bulkStrategy}
                    onValueChange={(value: "phonebook_fields" | "single_message") => setBulkStrategy(value)}
                  >
                    <SelectTrigger id="bulk-strategy" data-testid="select-bulk-strategy">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="phonebook_fields" disabled={isWaia}>
                        Use Phonebook Fields per Contact{isWaia ? " (not available on this channel)" : ""}
                      </SelectItem>
                      <SelectItem value="single_message">Use One Message for All</SelectItem>
                    </SelectContent>
                  </Select>
                  <p className="text-xs text-muted-foreground">
                    {isWaia
                      ? "Coexistence channels send one approved Meta template to every contact in the phonebook."
                      : bulkStrategy === "phonebook_fields"
                        ? "Each contact will receive their personalized message from the phonebook"
                        : "All contacts will receive the same message you compose below"}
                  </p>
                </div>
              </>
            )}

            <div className="space-y-2">
              <Label htmlFor="channel">Sender Channel *</Label>
              <Select
                value={formData.channelId}
                onValueChange={(value) => setFormData({ ...formData, channelId: value })}
              >
                <SelectTrigger id="channel" data-testid="select-channel">
                  <SelectValue placeholder="Select channel" />
                </SelectTrigger>
                <SelectContent>
                  {activeChannels.map((channel) => (
                    <SelectItem key={channel.id} value={channel.id.toString()}>
                      {channel.label} ({channel.phone})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {!isWaia && (
            <div className="space-y-2">
              <Label htmlFor="template">Select Template (Optional)</Label>
              <Select value={formData.templateId} onValueChange={handleTemplateSelect}>
                <SelectTrigger id="template" data-testid="select-template">
                  <SelectValue placeholder="Choose template" />
                </SelectTrigger>
                <SelectContent>
                  {templates.map((template) => (
                    <SelectItem key={template.id} value={template.id.toString()}>
                      {template.title}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            )}

            {/* Recipient fields (Single Mode Only) */}
            {sendMode === "single" && (
              <div className="grid gap-4 md:grid-cols-3">
                <div className="space-y-2">
                  <Label htmlFor="phone">Phone Number *</Label>
                  <Input
                    id="phone"
                    placeholder="+1234567890"
                    value={formData.to}
                    onChange={(e) => setFormData({ ...formData, to: e.target.value })}
                    data-testid="input-phone"
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="name">Name</Label>
                  <Input
                    id="name"
                    placeholder="Recipient name"
                    value={formData.name}
                    onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                    data-testid="input-name"
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="email">Email</Label>
                  <Input
                    id="email"
                    type="email"
                    placeholder="email@example.com"
                    value={formData.email}
                    onChange={(e) => setFormData({ ...formData, email: e.target.value })}
                    data-testid="input-email"
                  />
                </div>
              </div>
            )}

            {/* Message fields - Hidden when using phonebook fields in bulk mode */}
            {!(sendMode === "bulk" && bulkStrategy === "phonebook_fields") && isWaia && (
              <div className="space-y-4">
                <div className="p-3 rounded-md bg-muted/50 text-sm text-muted-foreground">
                  Coexistence (WhatsApp API) channels send through approved Meta templates. Create and manage them in{" "}
                  <Link href="/meta-templates">
                    <a className="text-primary hover:underline">Meta Templates</a>
                  </Link>
                  {sendMode === "bulk" &&
                    " In bulk mode the template goes to every contact in the phonebook, one message at a time."}
                </div>
                <div className="space-y-2">
                  <Label htmlFor="waia-template">Approved Meta Template *</Label>
                  <Select
                    value={waiaTemplateId}
                    onValueChange={(v) => { setWaiaTemplateId(v); setWaiaTemplateParams(""); }}
                  >
                    <SelectTrigger data-testid="select-waia-template">
                      <SelectValue placeholder="Choose an approved template" />
                    </SelectTrigger>
                    <SelectContent>
                      {waiaTemplates.map((t) => (
                        <SelectItem key={t.id} value={String(t.id)}>{t.name}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {waiaTemplates.length === 0 && (
                    <p className="text-xs text-warning">
                      No approved templates for this channel yet. Submit one in Meta Templates and wait for approval.
                    </p>
                  )}
                </div>
                {selectedWaiaTemplate && waiaVariables.length > 0 && (
                  isWaiaBulkMapping ? (
                    <div className="space-y-3" data-testid="waia-variable-mapping">
                      <div>
                        <Label>Template variables</Label>
                        <p className="text-xs text-muted-foreground">
                          Fill each variable from a phonebook column, or choose “Custom value” to type the same value for every contact.
                        </p>
                        {waiaPrefilledFromImport && (
                          <p className="text-xs text-success" data-testid="text-waia-prefilled">
                            Pre-filled from this phonebook’s CSV import. You can change any variable for this send.
                          </p>
                        )}
                      </div>

                      {!phonebookId ? (
                        <p className="text-xs text-warning">Select a phonebook to load its columns.</p>
                      ) : !waiaColumnData ? (
                        <p className="text-xs text-muted-foreground">Loading phonebook columns…</p>
                      ) : (
                        <div className="space-y-3">
                          {waiaVariables.map((index) => {
                            const entry = waiaVariableMapping[String(index)];
                            const isStatic = entry?.source === "static";

                            return (
                              <div key={index} className="space-y-1">
                                <div className="flex items-center gap-3">
                                  <code className="w-14 shrink-0 rounded bg-muted px-2 py-1 text-center text-sm">
                                    {`{{${index}}}`}
                                  </code>
                                  {isStatic ? (
                                    <Input
                                      className="flex-1"
                                      placeholder="Value for every contact (e.g. A-1042)"
                                      value={entry?.value ?? ""}
                                      onChange={(e) =>
                                        setWaiaVariableSource(index, "static", e.target.value)
                                      }
                                      data-testid={`input-waia-static-${index}`}
                                    />
                                  ) : (
                                    <Select
                                      value={entry?.value ?? ""}
                                      onValueChange={(value) =>
                                        value === WAIA_CUSTOM_VALUE_OPTION
                                          ? setWaiaVariableSource(index, "static")
                                          : setWaiaVariableSource(index, "column", value)
                                      }
                                    >
                                      <SelectTrigger className="flex-1" data-testid={`select-waia-map-${index}`}>
                                        <SelectValue placeholder="Choose a column" />
                                      </SelectTrigger>
                                      <SelectContent>
                                        {waiaColumns.map((column) => (
                                          <SelectItem key={column} value={column}>
                                            {column}
                                          </SelectItem>
                                        ))}
                                        <SelectItem value={WAIA_CUSTOM_VALUE_OPTION}>
                                          Custom value…
                                        </SelectItem>
                                      </SelectContent>
                                    </Select>
                                  )}
                                </div>
                                {isStatic && (
                                  <button
                                    type="button"
                                    className="ml-[4.25rem] text-xs text-primary hover:underline"
                                    onClick={() => setWaiaVariableSource(index, "column")}
                                  >
                                    Use a phonebook column instead
                                  </button>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}

                      <p className="text-xs text-muted-foreground">
                        Contacts with an empty value for a mapped column are marked failed; the rest are sent.
                      </p>
                    </div>
                  ) : (
                    <div className="space-y-2">
                      <Label htmlFor="waia-params">Variable values (one per line, in order)</Label>
                      <Textarea
                        id="waia-params"
                        placeholder={"Value for {{1}}\nValue for {{2}}"}
                        value={waiaTemplateParams}
                        onChange={(e) => setWaiaTemplateParams(e.target.value)}
                        data-testid="input-waia-params"
                      />
                    </div>
                  )
                )}
              </div>
            )}

            {!(sendMode === "bulk" && bulkStrategy === "phonebook_fields") && !isWaia && (
              <>
            {/* Message Type Selector */}
            <div className="space-y-2">
              <Label htmlFor="messageType">Message Type *</Label>
              <Select
                value={formData.messageType}
                onValueChange={(value) => setFormData({ ...formData, messageType: value, mediaUrl: "" })}
              >
                <SelectTrigger data-testid="select-message-type">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="text_buttons">Text + Buttons</SelectItem>
                  <SelectItem value="image">Image Only</SelectItem>
                  <SelectItem value="image_buttons">Image + Buttons</SelectItem>
                  <SelectItem value="video_buttons">Video + Buttons</SelectItem>
                  <SelectItem value="document">Document</SelectItem>
                </SelectContent>
              </Select>
            </div>

            {/* File Upload (for media types) */}
            {["image", "image_buttons", "video_buttons", "document"].includes(formData.messageType) && (
              <div className="space-y-2">
                <Label htmlFor="file">Upload File *</Label>
                <div className="flex items-center gap-2">
                  <Input
                    id="file"
                    type="file"
                    accept={
                      formData.messageType.includes("image") ? "image/*" :
                      formData.messageType.includes("video") ? "video/*" :
                      "*/*"
                    }
                    onChange={handleFileUpload}
                    disabled={uploadingFile}
                    data-testid="input-file-upload"
                  />
                  {uploadingFile && <Loader2 className="h-4 w-4 animate-spin" />}
                </div>
                {formData.mediaUrl && (
                  <p className="text-xs text-green-600">File uploaded successfully</p>
                )}
              </div>
            )}

            <div className="space-y-2">
              <Label htmlFor="header">Header</Label>
              <Input
                id="header"
                placeholder="Message header"
                value={formData.header}
                onChange={(e) => setFormData({ ...formData, header: e.target.value })}
                data-testid="input-header"
              />
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <Label htmlFor="body">Body *</Label>
                <Popover open={emojiPickerOpen} onOpenChange={setEmojiPickerOpen}>
                  <PopoverTrigger asChild>
                    <Button 
                      type="button" 
                      variant="ghost" 
                      size="sm"
                      data-testid="button-emoji-picker"
                    >
                      <Smile className="h-4 w-4 mr-1" />
                      Add Emoji
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent className="w-full p-0 border-none" align="end">
                    <Picker 
                      data={data} 
                      onEmojiSelect={handleEmojiSelect}
                      theme="auto"
                      previewPosition="none"
                    />
                  </PopoverContent>
                </Popover>
              </div>
              <Textarea
                ref={bodyTextareaRef}
                id="body"
                placeholder="Message body"
                rows={6}
                value={formData.body}
                onChange={(e) => setFormData({ ...formData, body: e.target.value })}
                data-testid="input-body"
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="footer">Footer</Label>
              <Input
                id="footer"
                placeholder="Message footer"
                value={formData.footer}
                onChange={(e) => setFormData({ ...formData, footer: e.target.value })}
                data-testid="input-footer"
              />
            </div>

            {/* Enhanced Button Configuration */}
            {!["image", "document"].includes(formData.messageType) && (
              <div className="space-y-3">
                <Label>Buttons (Optional - up to 3)</Label>
                
                {/* Subscriber Tracking Checkbox */}
                <div className="flex items-start gap-2 bg-blue-500/10 border border-blue-500/20 rounded-md p-3">
                  <Checkbox
                    id="enable-subscriber-tracking"
                    checked={enableSubscriberTracking}
                    onCheckedChange={handleSubscriberTrackingToggle}
                    data-testid="checkbox-subscriber-tracking"
                  />
                  <div className="flex-1 flex items-start gap-1">
                    <Label htmlFor="enable-subscriber-tracking" className="text-sm font-normal cursor-pointer leading-relaxed">
                      Allow recipients to opt out of future campaigns
                    </Label>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Info className="w-4 h-4 text-blue-600 dark:text-blue-400 cursor-help flex-shrink-0" />
                      </TooltipTrigger>
                      <TooltipContent className="max-w-xs">
                        <p className="text-xs">
                          By enabling this feature, you can easily allow recipients to opt in/out of campaign messages in the future. 
                          Button clicks matching your configured keywords will automatically track subscriber status. Reach out to support team if you need to use different opt out words.
                        </p>
                      </TooltipContent>
                    </Tooltip>
                  </div>
                </div>
                
                {/* Button 1 */}
                <div className="border rounded-lg p-3 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-medium">Button 1</span>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <Input
                      placeholder="Button Text"
                      value={formData.button1Text}
                      onChange={(e) => setFormData({ ...formData, button1Text: e.target.value })}
                      data-testid="input-button1-text"
                    />
                    <Select
                      value={formData.button1Type}
                      onValueChange={(value) => setFormData({ ...formData, button1Type: value })}
                    >
                      <SelectTrigger data-testid="select-button1-type">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="quick_reply">Quick Reply</SelectItem>
                        <SelectItem value="url">URL</SelectItem>
                        <SelectItem value="call">Call</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  {formData.button1Type !== "quick_reply" && (
                    <Input
                      placeholder={formData.button1Type === "url" ? "https://example.com" : "+1234567890"}
                      value={formData.button1Value}
                      onChange={(e) => setFormData({ ...formData, button1Value: e.target.value })}
                      data-testid="input-button1-value"
                    />
                  )}
                  <Input
                    placeholder="Button ID (optional)"
                    value={formData.button1Id}
                    onChange={(e) => setFormData({ ...formData, button1Id: e.target.value })}
                    data-testid="input-button1-id"
                  />
                </div>

                {/* Button 2 */}
                <div className="border rounded-lg p-3 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-medium">Button 2</span>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <Input
                      placeholder="Button Text"
                      value={formData.button2Text}
                      onChange={(e) => setFormData({ ...formData, button2Text: e.target.value })}
                      data-testid="input-button2-text"
                    />
                    <Select
                      value={formData.button2Type}
                      onValueChange={(value) => setFormData({ ...formData, button2Type: value })}
                    >
                      <SelectTrigger data-testid="select-button2-type">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="quick_reply">Quick Reply</SelectItem>
                        <SelectItem value="url">URL</SelectItem>
                        <SelectItem value="call">Call</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  {formData.button2Type !== "quick_reply" && (
                    <Input
                      placeholder={formData.button2Type === "url" ? "https://example.com" : "+1234567890"}
                      value={formData.button2Value}
                      onChange={(e) => setFormData({ ...formData, button2Value: e.target.value })}
                      data-testid="input-button2-value"
                    />
                  )}
                  <Input
                    placeholder="Button ID (optional)"
                    value={formData.button2Id}
                    onChange={(e) => setFormData({ ...formData, button2Id: e.target.value })}
                    data-testid="input-button2-id"
                  />
                </div>

                {/* Button 3 */}
                <div className="border rounded-lg p-3 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-medium">Button 3</span>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <Input
                      placeholder="Button Text"
                      value={formData.button3Text}
                      onChange={(e) => setFormData({ ...formData, button3Text: e.target.value })}
                      data-testid="input-button3-text"
                    />
                    <Select
                      value={formData.button3Type}
                      onValueChange={(value) => setFormData({ ...formData, button3Type: value })}
                    >
                      <SelectTrigger data-testid="select-button3-type">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="quick_reply">Quick Reply</SelectItem>
                        <SelectItem value="url">URL</SelectItem>
                        <SelectItem value="call">Call</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  {formData.button3Type !== "quick_reply" && (
                    <Input
                      placeholder={formData.button3Type === "url" ? "https://example.com" : "+1234567890"}
                      value={formData.button3Value}
                      onChange={(e) => setFormData({ ...formData, button3Value: e.target.value })}
                      data-testid="input-button3-value"
                    />
                  )}
                  <Input
                    placeholder="Button ID (optional)"
                    value={formData.button3Id}
                    onChange={(e) => setFormData({ ...formData, button3Id: e.target.value })}
                    data-testid="input-button3-id"
                  />
                </div>
              </div>
            )}
              </>
            )}

            <Button
              className="w-full"
              onClick={() => { setSendError(null); sendMutation.mutate(formData); }}
              disabled={
                !canSend || 
                !formData.channelId || 
                (sendMode === "single" && !formData.to) || 
                (sendMode === "bulk" && !phonebookId) ||
                (sendMode === "bulk" && bulkStrategy === "single_message" && !isWaia && !formData.body) ||
                (isWaia && !waiaTemplateId) ||
                (isWaiaBulkMapping && waiaVariables.some((index) => !isWaiaVariableFilled(index))) ||
                sendMutation.isPending
              }
              data-testid="button-send-message"
            >
              {sendMutation.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              <SendIcon className="h-4 w-4 mr-2" />
              Send Message
            </Button>

            {sendError && (
              <div
                className="rounded-md border border-error/30 bg-error/10 p-3 text-sm text-error whitespace-pre-wrap"
                data-testid="send-error"
              >
                {sendError}
              </div>
            )}

            {!canSend && (
              <p className="text-sm text-muted-foreground text-center">
                {activeChannels.length === 0 ? (
                  <>
                    No active channels. Please{" "}
                    <Link href="/channels">
                      <a className="text-primary hover:underline">add and activate a channel</a>
                    </Link>
                  </>
                ) : authorizedChannels.length === 0 ? (
                  <>
                    No authorized channels. Please{" "}
                    <Link href="/channels">
                      <a className="text-primary hover:underline">authorize your channels</a>
                    </Link>
                    {" "}by scanning the QR code.
                  </>
                ) : !hasNonExpiredChannels ? (
                  <>
                    All channels have expired. Please{" "}
                    <Link href="/channels">
                      <a className="text-primary hover:underline">add days to your channels</a>
                    </Link>
                    {" "}to continue sending messages.
                  </>
                ) : null}
              </p>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Preview */}
      <div className="space-y-6">
        <Card>
          <CardHeader>
            <CardTitle>Preview</CardTitle>
            <CardDescription>How your message will look on WhatsApp</CardDescription>
          </CardHeader>
          <CardContent>
            {isWaia ? (
              <div className="space-y-2 text-sm">
                <p className="font-medium">Meta template: {selectedWaiaTemplate?.name || "—"}</p>
                <p className="text-muted-foreground whitespace-pre-wrap">
                  {selectedWaiaTemplate?.body || "Select an approved template to preview it here."}
                </p>
              </div>
            ) : (
            <WhatsAppPreview
              header={formData.header}
              body={formData.body}
              footer={formData.footer}
              messageType={formData.messageType}
              mediaUrl={formData.mediaUrl}
              buttons={[
                formData.button1Text.trim() ? {
                  text: formData.button1Text,
                  type: formData.button1Type,
                  value: formData.button1Value,
                } : null,
                formData.button2Text.trim() ? {
                  text: formData.button2Text,
                  type: formData.button2Type,
                  value: formData.button2Value,
                } : null,
                formData.button3Text.trim() ? {
                  text: formData.button3Text,
                  type: formData.button3Type,
                  value: formData.button3Value,
                } : null,
              ].filter(Boolean) as Array<{text: string; type: string; value?: string}>}
              uploadingFile={uploadingFile}
            />
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
