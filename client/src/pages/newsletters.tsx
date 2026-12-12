import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { format } from "date-fns";
import {
  BarChart3,
  Check,
  ChevronLeft,
  CircleHelp,
  Copy,
  Image as ImageIcon,
  Info,
  Link2,
  Loader2,
  Lock,
  Megaphone,
  MessageCircleQuestion,
  Mic,
  Plus,
  QrCode,
  RefreshCw,
  Send,
  Settings,
  Share2,
  Sticker,
  Trash2,
  Type,
  Video,
  X,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import ContactAvatar from "@/components/contact-avatar";
import { QrCodeSvg } from "@/components/qr-code";
import { useToast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";

/**
 * WhatsApp Channels (newsletters) — broadcast-only feed.
 *
 * Plan-gated by `plans.newsletterAccess` (nav + route guard + 403 on every API
 * call). Documents and contacts are intentionally absent: WhatsApp Channels do
 * not accept them.
 */

type PollOption = { id: string | null; name: string; count: number };

type PollResults = { title: string; options: PollOption[]; total: number };

type Newsletter = {
  id: number;
  channelId: number;
  channelLabel: string | null;
  whapiNewsletterId: string;
  name: string;
  description: string | null;
  subscriberCount: number;
  trackingEnabled: boolean;
  trackingAvailable: boolean;
  createdAt: string | null;
};

type ChannelPost = {
  id: number;
  newsletterId: number;
  providerMessageId: string;
  content: string;
  messageType: string;
  mediaType: string | null;
  mediaUrl: string | null;
  pollResults: PollResults | null;
  isPaidPartnership: boolean;
  fromMe: boolean;
  createdAt: string | null;
};

/** `GET /api/newsletters/:id/meta` — share link, follower count, reactions. */
type ChannelMeta = {
  available: boolean;
  inviteCode: string | null;
  inviteLink: string | null;
  subscriberCount: number | null;
  role: string | null;
  reactions: string | null;
};

const EMPTY_CHANNEL_META: ChannelMeta = {
  available: false,
  inviteCode: null,
  inviteLink: null,
  subscriberCount: null,
  role: null,
  reactions: null,
};

type ComposerKind =
  | "text"
  | "image"
  | "video"
  | "sticker"
  | "voice"
  | "poll"
  | "quiz"
  | "question"
  | "link";

const COMPOSER_KINDS: {
  kind: ComposerKind;
  label: string;
  icon: typeof Type;
  media: boolean;
}[] = [
  { kind: "text", label: "Text", icon: Type, media: false },
  { kind: "image", label: "Image", icon: ImageIcon, media: true },
  { kind: "video", label: "Video", icon: Video, media: true },
  { kind: "sticker", label: "Sticker", icon: Sticker, media: true },
  { kind: "voice", label: "Voice", icon: Mic, media: true },
  { kind: "poll", label: "Poll", icon: BarChart3, media: false },
  { kind: "quiz", label: "Quiz", icon: CircleHelp, media: false },
  { kind: "question", label: "Question", icon: MessageCircleQuestion, media: false },
  { kind: "link", label: "Link", icon: Link2, media: false },
];

const POLL_KINDS = new Set<ComposerKind>(["poll", "quiz", "question"]);
const MAX_POLL_OPTIONS = 12;
const MAX_CHANNEL_NAME = 100;
const MAX_CHANNEL_DESCRIPTION = 512;

/** Shown when the linked account's plan has no poll tracking. */
const TRACKING_PREMIUM_MESSAGE =
  "Poll tracking requires a premium WhatsApp API plan. Upgrade to see who voted.";

/** What each choice post is for — surfaced next to the composer. */
const CHOICE_KIND_HELP: Record<"poll" | "quiz" | "question", { title: string; text: string }> = {
  poll: {
    title: "Poll",
    text: "Multiple choice survey — voters pick one option, or several when you allow it.",
  },
  quiz: {
    title: "Quiz",
    text: "Multiple choice with a correct answer — for tests and trivia.",
  },
  question: {
    title: "Question",
    text: "Open-ended — voters type their own answer, for feedback.",
  },
};

function composerAccept(kind: ComposerKind): string {
  if (kind === "image" || kind === "sticker") return "image/*";
  if (kind === "video") return "video/*";
  if (kind === "voice") return "audio/*";
  return "";
}

class ApiError extends Error {
  code: string | null;

  constructor(message: string, code: string | null = null) {
    super(message);
    this.code = code;
  }
}

async function readJson(res: Response) {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ApiError(data?.error || `Request failed (${res.status})`, data?.code ?? null);
  }
  return data;
}

function mediaUrl(post: ChannelPost): string | null {
  if (!post.mediaUrl) return null;
  return post.mediaUrl;
}

function PollBars({
  results,
  trackingEnabled,
  trackingAvailable,
  onEnableTracking,
  trackingBusy,
}: {
  results: PollResults;
  trackingEnabled: boolean;
  trackingAvailable: boolean;
  onEnableTracking: () => void;
  trackingBusy: boolean;
}) {
  const total =
    results.total || results.options.reduce((sum, option) => sum + option.count, 0);

  return (
    <div className="mt-2 space-y-1.5" data-testid="poll-results">
      <div className="flex items-center justify-between gap-2 text-[11px] font-medium uppercase tracking-wide opacity-70">
        <span>{results.title}</span>
        <span>
          {total} {total === 1 ? "vote" : "votes"}
        </span>
      </div>
      {results.options.map((option, index) => {
        const percent = total > 0 ? Math.round((option.count / total) * 100) : 0;
        return (
          <div key={`${option.name}-${index}`} className="space-y-1">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="truncate">{option.name}</span>
              <span className="shrink-0 tabular-nums opacity-80">
                {option.count} · {percent}%
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-black/10">
              <div
                className="h-full rounded-full bg-primary"
                style={{ width: `${percent}%` }}
              />
            </div>
          </div>
        );
      })}
      {!trackingEnabled && (
        <div
          className="flex flex-wrap items-center gap-2 pt-1 text-[11px] opacity-80"
          data-testid="poll-tracking-hint"
        >
          {trackingAvailable ? (
            <>
              <span>Votes are hidden — enable tracking to receive them.</span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-6 px-2 text-[11px]"
                onClick={onEnableTracking}
                disabled={trackingBusy}
                data-testid="button-enable-tracking"
              >
                {trackingBusy ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
                Enable tracking
              </Button>
            </>
          ) : (
            <span className="inline-flex items-start gap-1 text-amber-700 dark:text-amber-300">
              <Lock className="mt-0.5 h-3 w-3 shrink-0" />
              {TRACKING_PREMIUM_MESSAGE}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

export default function Newsletters() {
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const [selectedId, setSelectedId] = useState<number | null>(null);
  // Below `lg` the two panes cannot both fit, so the list and the channel view
  // take turns (opening a channel hides the list; "All channels" goes back).
  const [showList, setShowList] = useState(true);
  const [kind, setKind] = useState<ComposerKind>("text");
  const [text, setText] = useState("");
  const [attachment, setAttachment] = useState<{
    dataUrl: string;
    mediaType: string;
    fileName: string;
  } | null>(null);
  const [mediaLink, setMediaLink] = useState("");
  const [pollQuestion, setPollQuestion] = useState("");
  const [pollOptions, setPollOptions] = useState<string[]>(["", ""]);
  const [pollMulti, setPollMulti] = useState(false);
  const [paidPartnership, setPaidPartnership] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [createName, setCreateName] = useState("");
  const [createDescription, setCreateDescription] = useState("");
  const [showSettings, setShowSettings] = useState(false);
  const [settingsName, setSettingsName] = useState("");
  const [settingsDescription, setSettingsDescription] = useState("");
  const [showChannelInfo, setShowChannelInfo] = useState(false);
  const [showKindsHelp, setShowKindsHelp] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [settingsReactions, setSettingsReactions] = useState("all");
  const [showShare, setShowShare] = useState(false);
  const [meta, setMeta] = useState<ChannelMeta | null>(null);
  const [metaLoading, setMetaLoading] = useState(false);
  const [showQr, setShowQr] = useState(false);
  const [copied, setCopied] = useState(false);
  const metaCache = useRef(new Map<number, ChannelMeta>());
  const fileInputRef = useRef<HTMLInputElement>(null);

  const listQuery = useQuery<{ newsletters: Newsletter[] }>({
    queryKey: ["/api/newsletters"],
    queryFn: async () => readJson(await fetch("/api/newsletters", { credentials: "include" })),
    retry: false,
  });

  const newsletters = listQuery.data?.newsletters ?? [];
  const accessDenied = listQuery.error instanceof Error && /plan does not include/i.test(listQuery.error.message);
  const selected = useMemo(
    () => newsletters.find((entry) => entry.id === selectedId) ?? null,
    [newsletters, selectedId]
  );

  useEffect(() => {
    if (newsletters.length === 0) return;
    if (selectedId && newsletters.some((entry) => entry.id === selectedId)) return;
    setSelectedId(newsletters[0].id);
  }, [newsletters, selectedId]);

  const postsQuery = useQuery<{ newsletter: Newsletter; posts: ChannelPost[] }>({
    queryKey: ["/api/newsletters/messages", selectedId],
    enabled: selectedId != null,
    queryFn: async () =>
      readJson(
        await fetch(`/api/newsletters/${selectedId}/messages`, { credentials: "include" })
      ),
  });

  const posts = postsQuery.data?.posts ?? [];

  // Metadata belongs to one channel; drop it when the selection changes and
  // warm the cache so the header can show the live follower count.
  useEffect(() => {
    setMeta(null);
    setShowQr(false);
    setCopied(false);
    if (selectedId == null) return;

    const cached = metaCache.current.get(selectedId);
    if (cached) {
      setMeta(cached);
      return;
    }

    let cancelled = false;
    setMetaLoading(true);
    fetch(`/api/newsletters/${selectedId}/meta`, { credentials: "include" })
      .then((res) => readJson(res) as Promise<ChannelMeta>)
      .then((data) => {
        if (cancelled) return;
        metaCache.current.set(selectedId, data);
        setMeta(data);
      })
      .catch(() => {
        if (cancelled) return;
        const fallback = { ...EMPTY_CHANNEL_META };
        metaCache.current.set(selectedId, fallback);
        setMeta(fallback);
      })
      .finally(() => {
        if (!cancelled) setMetaLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [selectedId]);

  /**
   * Channel metadata is stable, so it is fetched once per channel and cached.
   * A failed read must not block the UI: the panels fall back to placeholders.
   */
  const loadMeta = async (id: number): Promise<ChannelMeta> => {
    const cached = metaCache.current.get(id);
    if (cached) {
      setMeta(cached);
      return cached;
    }
    setMetaLoading(true);
    try {
      const data = (await readJson(
        await fetch(`/api/newsletters/${id}/meta`, { credentials: "include" })
      )) as ChannelMeta;
      metaCache.current.set(id, data);
      setMeta(data);
      return data;
    } catch {
      const fallback = { ...EMPTY_CHANNEL_META };
      metaCache.current.set(id, fallback);
      setMeta(fallback);
      return fallback;
    } finally {
      setMetaLoading(false);
    }
  };

  const openChannelSettings = async (id: number) => {
    setSettingsReactions("all");
    setShowSettings(true);
    const data = await loadMeta(id);
    if (data.reactions) setSettingsReactions(data.reactions);
  };

  const copyShareLink = async (link: string) => {
    try {
      await navigator.clipboard.writeText(link);
    } catch {
      // Older/insecure contexts: fall back to a hidden textarea.
      const area = document.createElement("textarea");
      area.value = link;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      try {
        document.execCommand("copy");
      } finally {
        document.body.removeChild(area);
      }
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  };

  const sendLinkViaWhatsApp = async (link: string) => {
    const name = selected?.name ?? "this channel";
    const message = `Follow ${name} on WhatsApp: ${link}`;
    if (typeof navigator.share === "function") {
      try {
        await navigator.share({ title: name, text: message, url: link });
        return;
      } catch (error: any) {
        // A dismissed share sheet must not open a second dialog.
        if (error?.name === "AbortError") return;
      }
    }
    window.open(
      `https://wa.me/?text=${encodeURIComponent(message)}`,
      "_blank",
      "noopener,noreferrer"
    );
  };

  const syncMutation = useMutation({
    mutationFn: async () =>
      readJson(
        await fetch("/api/newsletters/sync", {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
        })
      ),
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/newsletters"] });
      toast({ title: "Channels refreshed", description: `${data?.synced ?? 0} channel(s) synced.` });
    },
    onError: (error: Error) =>
      toast({ title: "Could not refresh", description: error.message, variant: "destructive" }),
  });

  const trackMutation = useMutation({
    mutationFn: async (id: number) =>
      readJson(
        await fetch(`/api/newsletters/${id}/track`, {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
        })
      ),
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/newsletters"] });
      const stopped: string[] = Array.isArray(data?.stoppedTracking) ? data.stoppedTracking : [];
      toast({
        title: "Poll tracking enabled",
        description:
          stopped.length > 0
            ? `Tracking switched from ${stopped.join(", ")} — votes for that channel stop arriving.`
            : "Votes for this channel's polls will now arrive.",
      });
    },
    onError: (error: Error) => {
      const premium = error instanceof ApiError && error.code === "tracking_requires_premium";
      // The plan limitation was just recorded on the channel: reload so the UI
      // stops offering tracking.
      if (premium) queryClient.invalidateQueries({ queryKey: ["/api/newsletters"] });
      toast({
        title: premium ? "Premium plan required" : "Tracking failed",
        description: premium ? TRACKING_PREMIUM_MESSAGE : error.message,
        variant: "destructive",
      });
    },
  });

  const postMutation = useMutation({
    mutationFn: async (payload: Record<string, unknown>) =>
      readJson(
        await fetch(`/api/newsletters/${selectedId}/post`, {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        })
      ),
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/newsletters/messages", selectedId] });
      setText("");
      setAttachment(null);
      setMediaLink("");
      setPollQuestion("");
      setPollOptions(["", ""]);
      setPollMulti(false);
      setPaidPartnership(false);
      setKind("text");
      toast(
        data?.paidPartnershipError
          ? {
              title: "Post published, label failed",
              description: data.paidPartnershipError,
              variant: "destructive",
            }
          : { title: "Post published to the channel" }
      );
    },
    onError: (error: Error) =>
      toast({ title: "Post failed", description: error.message, variant: "destructive" }),
  });

  const partnershipMutation = useMutation({
    mutationFn: async (post: ChannelPost) =>
      readJson(
        await fetch(
          `/api/newsletters/${post.newsletterId}/messages/${encodeURIComponent(
            post.providerMessageId
          )}/paid-partnership`,
          {
            method: "POST",
            credentials: "include",
            headers: { "Content-Type": "application/json" },
          }
        )
      ),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/newsletters/messages", selectedId] });
      toast({ title: "Paid partnership label applied" });
    },
    onError: (error: Error) =>
      toast({ title: "Could not label the post", description: error.message, variant: "destructive" }),
  });

  const createMutation = useMutation({
    mutationFn: async (payload: { name: string; description: string }) =>
      readJson(
        await fetch("/api/newsletters", {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        })
      ),
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/newsletters"] });
      setShowCreate(false);
      setCreateName("");
      setCreateDescription("");
      const created = data?.newsletter;
      if (created?.id) {
        setSelectedId(created.id);
        setShowList(false);
      }
      toast({
        title: "Channel created",
        description: created?.name ? `${created.name} is ready for posts.` : undefined,
      });
    },
    onError: (error: Error) =>
      toast({
        title: "Could not create the channel",
        description: error.message,
        variant: "destructive",
      }),
  });

  const updateChannelMutation = useMutation({
    mutationFn: async ({
      id,
      name,
      description,
      reactions,
    }: {
      id: number;
      name: string;
      description: string;
      reactions: string;
    }) =>
      readJson(
        await fetch(`/api/newsletters/${id}`, {
          method: "PATCH",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, description, reactions }),
        })
      ),
    onSuccess: (data: any, variables) => {
      setShowSettings(false);
      // The saved reactions setting is now authoritative for this channel.
      metaCache.current.delete(variables.id);
      if (data?.reactions) setSettingsReactions(data.reactions);
      queryClient.invalidateQueries({ queryKey: ["/api/newsletters"] });
      queryClient.invalidateQueries({ queryKey: ["/api/newsletters/messages", selectedId] });
      toast({ title: "Channel updated" });
    },
    onError: (error: Error) =>
      toast({
        title: "Could not update the channel",
        description: error.message,
        variant: "destructive",
      }),
  });

  const deletePostMutation = useMutation({
    mutationFn: async (post: ChannelPost) =>
      readJson(
        await fetch(
          `/api/newsletters/${post.newsletterId}/messages/${encodeURIComponent(
            post.providerMessageId
          )}`,
          { method: "DELETE", credentials: "include" }
        )
      ),
    onSuccess: () => {
      setConfirmDeleteId(null);
      queryClient.invalidateQueries({ queryKey: ["/api/newsletters/messages", selectedId] });
      toast({ title: "Post deleted" });
    },
    onError: (error: Error) => {
      setConfirmDeleteId(null);
      toast({
        title: "Could not delete the post",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const handleFileSelect = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      setAttachment({
        dataUrl: String(reader.result),
        mediaType: file.type || "application/octet-stream",
        fileName: file.name,
      });
      setMediaLink("");
    };
    reader.readAsDataURL(file);
    event.target.value = "";
  };

  const isPoll = POLL_KINDS.has(kind);
  const needsMedia = kind === "image" || kind === "video" || kind === "sticker" || kind === "voice";
  const canSend = isPoll
    ? pollQuestion.trim().length > 0 &&
      pollOptions.filter((option) => option.trim()).length >= 2
    : needsMedia
      ? Boolean(attachment || mediaLink.trim())
      : text.trim().length > 0;

  const handleSend = () => {
    if (!selectedId || !canSend) return;

    let payload: Record<string, unknown>;
    if (isPoll) {
      payload = {
        type: "poll",
        poll: {
          title: pollQuestion.trim(),
          options: pollOptions.map((option) => option.trim()).filter(Boolean),
          multi: pollMulti,
        },
        paidPartnership,
      };
    } else if (needsMedia) {
      payload = {
        type: kind,
        media: attachment?.dataUrl || mediaLink.trim(),
        text: text.trim(),
        paidPartnership,
      };
    } else {
      payload = { type: kind, text: text.trim(), paidPartnership };
    }

    postMutation.mutate(payload);
  };

  if (accessDenied) {
    return (
      <div className="mx-auto max-w-xl p-6">
        <Card>
          <CardContent className="space-y-3 p-6 text-center">
            <Megaphone className="mx-auto h-10 w-10 text-muted-foreground" />
            <h2 className="text-lg font-semibold">WhatsApp Channels are not in your plan</h2>
            <p className="text-sm text-muted-foreground">
              Ask an administrator to enable WhatsApp Channels on your plan to list followed
              channels and publish posts.
            </p>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 gap-4 lg:h-[calc(100vh-7rem)] lg:min-h-[520px] lg:grid-cols-[320px_minmax(0,1fr)]">
      {/* Channel list */}
      <div
        className={cn(
          "min-h-0 flex-col rounded-lg border bg-card",
          showList ? "flex" : "hidden lg:flex"
        )}
      >
        <div className="flex items-center justify-between gap-2 border-b px-3 py-2">
          <div>
            <h2 className="text-sm font-semibold">Broadcast Channels</h2>
            <p className="text-[11px] text-muted-foreground">
              {newsletters.length} channel{newsletters.length === 1 ? "" : "s"}
            </p>
          </div>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="h-7 w-7"
            title="Refresh channels"
            onClick={() => syncMutation.mutate()}
            disabled={syncMutation.isPending}
            data-testid="button-sync-channels"
          >
            {syncMutation.isPending ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <RefreshCw className="h-4 w-4" />
            )}
          </Button>
        </div>

        <div className="border-b px-2 py-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-8 w-full gap-1 text-xs"
            onClick={() => setShowCreate(true)}
            data-testid="button-create-channel"
          >
            <Plus className="h-3.5 w-3.5" />
            Create channel
          </Button>
        </div>

        <div className="min-h-0 max-h-[60vh] flex-1 overflow-y-auto p-1.5 lg:max-h-none">
          {listQuery.isLoading && (
            <div className="flex items-center justify-center py-8 text-sm text-muted-foreground">
              <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Loading channels…
            </div>
          )}
          {!listQuery.isLoading && listQuery.isError && (
            <p className="px-2 py-4 text-sm text-destructive">
              {(listQuery.error as Error).message}
            </p>
          )}
          {!listQuery.isLoading && !listQuery.isError && newsletters.length === 0 && (
            <div className="space-y-2 px-2 py-6 text-center text-sm text-muted-foreground">
              <Megaphone className="mx-auto h-8 w-8 opacity-60" />
              <p>No channels found.</p>
              <p className="text-xs">
                Follow a channel in WhatsApp and refresh, or create one above.
              </p>
            </div>
          )}
          {newsletters.map((entry) => (
            <button
              key={entry.id}
              type="button"
              onClick={() => {
                setSelectedId(entry.id);
                setShowList(false);
              }}
              className={cn(
                "flex w-full items-start gap-2 rounded-md px-2 py-2 text-left transition-colors hover:bg-accent",
                entry.id === selectedId && "bg-accent"
              )}
              data-testid={`newsletter-${entry.id}`}
            >
              <ContactAvatar
                name={entry.name}
                phone={entry.whapiNewsletterId}
                src={null}
                className="h-9 w-9 text-sm"
              />
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-sm font-medium">{entry.name}</span>
                  {entry.trackingEnabled && (
                    <Badge variant="secondary" className="shrink-0 px-1.5 py-0 text-[10px]">
                      tracking
                    </Badge>
                  )}
                </div>
                <p
                  className="truncate text-xs text-muted-foreground"
                  title="WhatsApp does not expose channel follower counts to the API"
                >
                  Followers: N/A
                </p>
                {entry.description && (
                  <p className="line-clamp-1 text-xs text-muted-foreground/80">
                    {entry.description}
                  </p>
                )}
              </div>
            </button>
          ))}
        </div>
      </div>

      {/* Channel view */}
      <div
        className={cn(
          "min-h-0 flex-col rounded-lg border bg-card",
          showList ? "hidden lg:flex" : "flex"
        )}
      >
        {!selected ? (
          <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
            Select a channel to see its posts.
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-start justify-between gap-2 border-b px-4 py-3">
              <div className="flex min-w-0 items-start gap-2">
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="h-7 w-7 shrink-0 lg:hidden"
                  title="All channels"
                  onClick={() => setShowList(true)}
                  data-testid="button-back-to-channels"
                >
                  <ChevronLeft className="h-4 w-4" />
                </Button>
                <div className="min-w-0">
                  <h2 className="truncate text-base font-semibold" data-testid="channel-title">
                    {selected.name}
                  </h2>
                  <p
                    className="text-xs text-muted-foreground"
                    title="WhatsApp only reveals follower names for contacts and admins"
                    data-testid="channel-header-followers"
                  >
                    {meta?.subscriberCount != null
                      ? `${meta.subscriberCount.toLocaleString()} follower${
                          meta.subscriberCount === 1 ? "" : "s"
                        }`
                      : metaLoading
                        ? "Loading followers…"
                        : "Follower list unavailable"}{" "}
                    · {selected.channelLabel ?? "channel"}
                  </p>
                  {selected.description && (
                    <p className="mt-1 max-w-2xl text-xs text-muted-foreground">
                      {selected.description}
                    </p>
                  )}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {selected.trackingAvailable && (
                  <Button
                    type="button"
                    size="sm"
                    variant={selected.trackingEnabled ? "secondary" : "outline"}
                    onClick={() => trackMutation.mutate(selected.id)}
                    disabled={trackMutation.isPending || selected.trackingEnabled}
                    data-testid="button-track-channel"
                  >
                    {trackMutation.isPending ? (
                      <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <BarChart3 className="mr-1 h-3.5 w-3.5" />
                    )}
                    {selected.trackingEnabled ? "Tracking polls" : "Track polls"}
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-8 gap-1 px-2 text-xs"
                  title="Share channel link"
                  onClick={() => {
                    setShowQr(false);
                    setCopied(false);
                    setShowShare(true);
                    void loadMeta(selected.id);
                  }}
                  data-testid="button-share-channel"
                >
                  <Share2 className="h-3.5 w-3.5" />
                  Share
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-8 gap-1 px-2 text-xs"
                  title="Channel settings"
                  onClick={() => {
                    setSettingsName(selected.name);
                    setSettingsDescription(selected.description ?? "");
                    void openChannelSettings(selected.id);
                  }}
                  data-testid="button-channel-settings"
                >
                  <Settings className="h-3.5 w-3.5" />
                  Settings
                </Button>
                <Button
                  type="button"
                  size="icon"
                  variant={showChannelInfo ? "secondary" : "ghost"}
                  className="h-8 w-8"
                  title="Channel info"
                  onClick={() => {
                    const next = !showChannelInfo;
                    setShowChannelInfo(next);
                    if (next) void loadMeta(selected.id);
                  }}
                  data-testid="button-channel-info"
                >
                  <Info className="h-4 w-4" />
                </Button>
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="h-8 w-8"
                  title="Reload posts"
                  onClick={() =>
                    queryClient.invalidateQueries({
                      queryKey: ["/api/newsletters/messages", selected.id],
                    })
                  }
                  data-testid="button-reload-posts"
                >
                  <RefreshCw className="h-4 w-4" />
                </Button>
              </div>
            </div>

            {!selected.trackingAvailable && (
              <div
                className="flex items-start gap-1.5 border-b bg-amber-500/10 px-4 py-2 text-[11px] text-amber-800 dark:text-amber-200"
                data-testid="tracking-premium-notice"
              >
                <Lock className="mt-0.5 h-3 w-3 shrink-0" />
                <span>{TRACKING_PREMIUM_MESSAGE}</span>
              </div>
            )}

            {showChannelInfo && (
              <div
                className="grid gap-1.5 border-b bg-muted/40 px-4 py-3 text-xs sm:grid-cols-2"
                data-testid="channel-info"
              >
                <div className="space-y-1 sm:col-span-2">
                  <div>
                    <span className="text-muted-foreground">Followers: </span>
                    <span
                      className="font-medium tabular-nums"
                      data-testid="channel-followers-count"
                    >
                      {meta?.subscriberCount != null
                        ? meta.subscriberCount.toLocaleString()
                        : "N/A"}
                    </span>
                    {metaLoading && (
                      <Loader2 className="ml-1 inline h-3 w-3 animate-spin align-middle" />
                    )}
                  </div>
                  <p
                    className="text-[11px] text-muted-foreground"
                    data-testid="channel-followers-note"
                  >
                    You can only view followers who are contacts or admins.
                  </p>
                </div>
                <div>
                  <span className="text-muted-foreground">Created: </span>
                  <span className="font-medium">
                    {selected.createdAt ? format(new Date(selected.createdAt), "PP") : "Unknown"}
                  </span>
                </div>
                <div>
                  <span className="text-muted-foreground">Connected account: </span>
                  <span className="font-medium">{selected.channelLabel ?? "channel"}</span>
                </div>
                <div className="min-w-0">
                  <span className="text-muted-foreground">Channel id: </span>
                  <span className="truncate font-mono text-[11px]">
                    {selected.whapiNewsletterId}
                  </span>
                </div>
                <div className="sm:col-span-2">
                  <span className="text-muted-foreground">Description: </span>
                  {selected.description || "No description"}
                </div>
              </div>
            )}

            <div className="min-h-0 max-h-[55vh] flex-1 space-y-3 overflow-y-auto bg-muted/30 p-4 lg:max-h-none">
              {postsQuery.isLoading && (
                <div className="flex items-center justify-center py-8 text-sm text-muted-foreground">
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Loading posts…
                </div>
              )}
              {!postsQuery.isLoading && posts.length === 0 && (
                <p className="py-8 text-center text-sm text-muted-foreground">
                  No posts yet. Publish the first update below.
                </p>
              )}
              {posts
                .slice()
                .reverse()
                .map((post) => (
                  <div
                    key={post.id}
                    className="group ml-auto w-full max-w-[560px] rounded-lg border border-border/60 bg-background p-3 shadow-sm"
                    data-testid={`post-${post.id}`}
                  >
                    <div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                      <span className="inline-flex items-center gap-1 font-medium uppercase tracking-wide">
                        <Megaphone className="h-3 w-3" />
                        {post.messageType}
                        {!post.fromMe && " · channel admin"}
                      </span>
                      <span>
                        {post.createdAt ? format(new Date(post.createdAt), "PP p") : ""}
                      </span>
                    </div>

                    {post.mediaUrl && post.messageType === "image" && (
                      <img
                        src={mediaUrl(post)!}
                        alt=""
                        loading="lazy"
                        className="mb-2 max-h-72 w-full rounded object-cover"
                      />
                    )}
                    {post.mediaUrl && post.messageType === "sticker" && (
                      <img
                        src={mediaUrl(post)!}
                        alt=""
                        loading="lazy"
                        className="mb-2 h-32 w-32 object-contain"
                      />
                    )}
                    {post.mediaUrl && post.messageType === "video" && (
                      <video
                        src={mediaUrl(post)!}
                        controls
                        className="mb-2 max-h-72 w-full rounded"
                      />
                    )}
                    {post.mediaUrl && post.messageType === "voice" && (
                      <audio src={mediaUrl(post)!} controls className="mb-2 w-full" />
                    )}

                    {post.content && (
                      <p className="whitespace-pre-wrap break-words text-sm">{post.content}</p>
                    )}

                    {post.pollResults && (
                      <PollBars
                        results={post.pollResults}
                        trackingEnabled={selected.trackingEnabled}
                        trackingAvailable={selected.trackingAvailable}
                        trackingBusy={trackMutation.isPending}
                        onEnableTracking={() => trackMutation.mutate(selected.id)}
                      />
                    )}

                    <div className="mt-2 flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        {post.isPaidPartnership && (
                          <Badge className="bg-amber-500/15 px-1.5 py-0 text-[10px] text-amber-700 hover:bg-amber-500/15 dark:text-amber-300">
                            Paid partnership
                          </Badge>
                        )}
                        {post.mediaUrl && (
                          <a
                            href={post.mediaUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="text-[11px] text-muted-foreground underline underline-offset-2"
                          >
                            open media
                          </a>
                        )}
                      </div>
                      <div className="flex items-center gap-1 opacity-100 transition-opacity lg:opacity-0 lg:group-focus-within:opacity-100 lg:group-hover:opacity-100">
                        {!post.isPaidPartnership && post.providerMessageId && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="h-6 px-2 text-[11px] text-muted-foreground"
                            onClick={() => partnershipMutation.mutate(post)}
                            disabled={partnershipMutation.isPending}
                            data-testid={`button-paid-partnership-${post.id}`}
                          >
                            Mark paid partnership
                          </Button>
                        )}
                        {post.providerMessageId && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className={cn(
                              "h-6 px-2 text-[11px] text-muted-foreground hover:text-destructive",
                              confirmDeleteId === post.id &&
                                "bg-destructive/10 text-destructive hover:bg-destructive/10"
                            )}
                            title="Delete this post for everyone"
                            onClick={() => {
                              if (confirmDeleteId === post.id) deletePostMutation.mutate(post);
                              else setConfirmDeleteId(post.id);
                            }}
                            disabled={
                              deletePostMutation.isPending && confirmDeleteId === post.id
                            }
                            data-testid={`button-delete-post-${post.id}`}
                          >
                            {deletePostMutation.isPending && confirmDeleteId === post.id ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <Trash2 className="h-3 w-3" />
                            )}
                            {confirmDeleteId === post.id ? "Confirm" : "Delete"}
                          </Button>
                        )}
                      </div>
                    </div>
                  </div>
                ))}
            </div>

            {/* Composer */}
            <div className="border-t bg-card p-3">
              <div className="mb-2 flex flex-wrap items-center gap-1">
                {COMPOSER_KINDS.map((entry) => {
                  const Icon = entry.icon;
                  const active = kind === entry.kind;
                  return (
                    <Button
                      key={entry.kind}
                      type="button"
                      size="sm"
                      variant={active ? "default" : "ghost"}
                      className="h-7 gap-1 px-2 text-xs"
                      onClick={() => {
                        setKind(entry.kind);
                        if (!entry.media) setAttachment(null);
                      }}
                      data-testid={`composer-${entry.kind}`}
                    >
                      <Icon className="h-3.5 w-3.5" />
                      {entry.label}
                    </Button>
                  );
                })}
              </div>

              {isPoll && (
                <div
                  className="mb-2 rounded-md border border-dashed bg-muted/40 px-2.5 py-2 text-[11px] text-muted-foreground"
                  data-testid="choice-kind-help"
                >
                  <div className="flex items-start justify-between gap-2">
                    <p>
                      <span className="font-medium text-foreground">
                        {CHOICE_KIND_HELP[kind as "poll" | "quiz" | "question"].title}:
                      </span>{" "}
                      {CHOICE_KIND_HELP[kind as "poll" | "quiz" | "question"].text}
                    </p>
                    <button
                      type="button"
                      className="shrink-0 underline underline-offset-2 hover:text-foreground"
                      onClick={() => setShowKindsHelp((value) => !value)}
                      data-testid="button-choice-help"
                    >
                      {showKindsHelp ? "Hide" : "Compare"}
                    </button>
                  </div>
                  {showKindsHelp && (
                    <ul className="mt-1.5 space-y-1 border-t pt-1.5">
                      {(["poll", "quiz", "question"] as const).map((entry) => (
                        <li key={entry}>
                          <span className="font-medium text-foreground">
                            {CHOICE_KIND_HELP[entry].title}:
                          </span>{" "}
                          {CHOICE_KIND_HELP[entry].text}
                        </li>
                      ))}
                    </ul>
                  )}
                  {kind === "quiz" && (
                    <p className="mt-1.5">Sent as a choice post — no answer is graded.</p>
                  )}
                  {kind === "question" && (
                    <p className="mt-1.5">
                      Sent as a choice post — free-text answers are not collected.
                    </p>
                  )}
                </div>
              )}

              {isPoll ? (
                <div className="space-y-2">
                  <Input
                    value={pollQuestion}
                    onChange={(event) => setPollQuestion(event.target.value)}
                    placeholder="Poll question"
                    maxLength={255}
                    data-testid="input-poll-question"
                  />
                  <div className="space-y-1.5">
                    {pollOptions.map((option, index) => (
                      <div key={index} className="flex items-center gap-2">
                        <Input
                          value={option}
                          onChange={(event) => {
                            const next = [...pollOptions];
                            next[index] = event.target.value;
                            setPollOptions(next);
                          }}
                          placeholder={`Option ${index + 1}`}
                          maxLength={100}
                          data-testid={`input-poll-option-${index}`}
                        />
                        {pollOptions.length > 2 && (
                          <Button
                            type="button"
                            size="icon"
                            variant="ghost"
                            className="h-8 w-8"
                            onClick={() =>
                              setPollOptions(pollOptions.filter((_, i) => i !== index))
                            }
                          >
                            <X className="h-4 w-4" />
                          </Button>
                        )}
                      </div>
                    ))}
                  </div>
                  <div className="flex flex-wrap items-center gap-3">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-7 text-xs"
                      disabled={pollOptions.length >= MAX_POLL_OPTIONS}
                      onClick={() => setPollOptions([...pollOptions, ""])}
                      data-testid="button-add-poll-option"
                    >
                      Add option
                    </Button>
                    <div className="flex items-center gap-2">
                      <Switch
                        id="poll-multi"
                        checked={pollMulti}
                        onCheckedChange={setPollMulti}
                        data-testid="switch-poll-multi"
                      />
                      <Label htmlFor="poll-multi" className="text-xs">
                        Allow multiple answers
                      </Label>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="space-y-2">
                  <Textarea
                    value={text}
                    onChange={(event) => setText(event.target.value)}
                    placeholder={
                      needsMedia
                        ? "Caption (optional)"
                        : kind === "link"
                          ? "Paste the link and any text"
                          : "Write your update…"
                    }
                    rows={needsMedia ? 2 : 3}
                    maxLength={4000}
                    data-testid="input-post-text"
                  />
                  {needsMedia && (
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        ref={fileInputRef}
                        type="file"
                        accept={composerAccept(kind)}
                        className="hidden"
                        onChange={handleFileSelect}
                      />
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-8 text-xs"
                        onClick={() => fileInputRef.current?.click()}
                        data-testid="button-attach-media"
                      >
                        <ImageIcon className="mr-1 h-3.5 w-3.5" />
                        Choose {kind}
                      </Button>
                      <Input
                        value={mediaLink}
                        onChange={(event) => {
                          setMediaLink(event.target.value);
                          if (event.target.value) setAttachment(null);
                        }}
                        placeholder="…or paste a public media URL"
                        className="h-8 flex-1 text-xs"
                        data-testid="input-media-url"
                      />
                      {attachment && (
                        <span className="max-w-[220px] truncate text-xs text-muted-foreground">
                          {attachment.fileName}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              )}

              <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Switch
                    id="paid-partnership"
                    checked={paidPartnership}
                    onCheckedChange={setPaidPartnership}
                    data-testid="switch-paid-partnership"
                  />
                  <Label htmlFor="paid-partnership" className="text-xs">
                    Paid partnership
                  </Label>
                </div>
                <Button
                  type="button"
                  size="sm"
                  onClick={handleSend}
                  disabled={!canSend || postMutation.isPending}
                  data-testid="button-send-post"
                >
                  {postMutation.isPending ? (
                    <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                  ) : (
                    <Send className="mr-1 h-4 w-4" />
                  )}
                  Post update
                </Button>
              </div>
            </div>
          </>
        )}
      </div>

      <Dialog
        open={showCreate}
        onOpenChange={(open) => {
          setShowCreate(open);
          if (!open) {
            setCreateName("");
            setCreateDescription("");
          }
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Create channel</DialogTitle>
            <DialogDescription>
              Creates a broadcast channel on your connected WhatsApp account. People follow it
              from WhatsApp, and every post reaches all subscribers.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="new-channel-name">Name</Label>
              <Input
                id="new-channel-name"
                value={createName}
                onChange={(event) => setCreateName(event.target.value)}
                maxLength={MAX_CHANNEL_NAME}
                placeholder="OmniPlus announcements"
                data-testid="input-create-channel-name"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="new-channel-description">Description (optional)</Label>
              <Textarea
                id="new-channel-description"
                value={createDescription}
                onChange={(event) => setCreateDescription(event.target.value)}
                rows={3}
                maxLength={MAX_CHANNEL_DESCRIPTION}
                placeholder="What will you broadcast?"
                data-testid="input-create-channel-description"
              />
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setShowCreate(false)}>
              Cancel
            </Button>
            <Button
              type="button"
              onClick={() =>
                createMutation.mutate({
                  name: createName.trim(),
                  description: createDescription.trim(),
                })
              }
              disabled={!createName.trim() || createMutation.isPending}
              data-testid="button-submit-create-channel"
            >
              {createMutation.isPending ? (
                <Loader2 className="mr-1 h-4 w-4 animate-spin" />
              ) : (
                <Plus className="mr-1 h-4 w-4" />
              )}
              Create channel
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={showSettings && selected !== null}
        onOpenChange={(open) => setShowSettings(open)}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Channel settings</DialogTitle>
            <DialogDescription>
              Changes are applied to the channel in WhatsApp and seen by subscribers.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="channel-settings-name">Name</Label>
              <Input
                id="channel-settings-name"
                value={settingsName}
                onChange={(event) => setSettingsName(event.target.value)}
                maxLength={MAX_CHANNEL_NAME}
                data-testid="input-channel-settings-name"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="channel-settings-description">Description</Label>
              <Textarea
                id="channel-settings-description"
                value={settingsDescription}
                onChange={(event) => setSettingsDescription(event.target.value)}
                rows={4}
                maxLength={MAX_CHANNEL_DESCRIPTION}
                placeholder="No description"
                data-testid="input-channel-settings-description"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="channel-settings-reactions">
                Which reactions can followers send
              </Label>
              <Select value={settingsReactions} onValueChange={setSettingsReactions}>
                <SelectTrigger
                  id="channel-settings-reactions"
                  data-testid="select-channel-reactions"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Any emoji</SelectItem>
                  <SelectItem value="basic">Default only</SelectItem>
                  <SelectItem value="none">None</SelectItem>
                  {settingsReactions === "blocklist" && (
                    <SelectItem value="blocklist">Custom (blocklist)</SelectItem>
                  )}
                </SelectContent>
              </Select>
              <p className="text-[11px] text-muted-foreground">
                Controls which emoji followers can react with on channel posts.
              </p>
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setShowSettings(false)}>
              Cancel
            </Button>
            <Button
              type="button"
              onClick={() => {
                if (!selected) return;
                updateChannelMutation.mutate({
                  id: selected.id,
                  name: settingsName.trim(),
                  description: settingsDescription.trim(),
                  reactions: settingsReactions,
                });
              }}
              disabled={!settingsName.trim() || updateChannelMutation.isPending}
              data-testid="button-submit-channel-settings"
            >
              {updateChannelMutation.isPending ? (
                <Loader2 className="mr-1 h-4 w-4 animate-spin" />
              ) : (
                <Settings className="mr-1 h-4 w-4" />
              )}
              Save changes
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={showShare && selected !== null}
        onOpenChange={(open) => {
          setShowShare(open);
          if (!open) {
            setShowQr(false);
            setCopied(false);
          }
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Share channel link</DialogTitle>
            <DialogDescription>
              Anyone with this link can open and follow {selected?.name ?? "the channel"}.
            </DialogDescription>
          </DialogHeader>
          {metaLoading ? (
            <div className="flex items-center justify-center py-6 text-sm text-muted-foreground">
              <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Loading link…
            </div>
          ) : meta?.inviteLink ? (
            <div className="space-y-3">
              <div className="flex items-center gap-2">
                <Input
                  readOnly
                  value={meta.inviteLink}
                  onFocus={(event) => event.currentTarget.select()}
                  className="font-mono text-xs"
                  data-testid="input-channel-share-link"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  className="shrink-0"
                  title="Copy link"
                  onClick={() => void copyShareLink(meta.inviteLink!)}
                  data-testid="button-copy-channel-link"
                >
                  {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                </Button>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setShowQr((value) => !value)}
                  data-testid="button-toggle-qr"
                >
                  <QrCode className="mr-1 h-4 w-4" />
                  {showQr ? "Hide QR code" : "QR code"}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void sendLinkViaWhatsApp(meta.inviteLink!)}
                  data-testid="button-send-channel-link"
                >
                  <Send className="mr-1 h-4 w-4" />
                  Send link via WhatsApp
                </Button>
              </div>
              {showQr && (
                <div className="flex justify-center rounded-md border bg-white p-3">
                  <QrCodeSvg value={meta.inviteLink} size={208} />
                </div>
              )}
            </div>
          ) : (
            <p
              className="py-4 text-sm text-muted-foreground"
              data-testid="channel-share-unavailable"
            >
              The channel link is not available right now. Try again when the connected
              account is online.
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setShowShare(false)}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
