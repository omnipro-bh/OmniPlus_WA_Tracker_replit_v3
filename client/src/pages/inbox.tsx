import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { format, isToday, isYesterday } from "date-fns";
import {
  AlertCircle,
  AtSign,
  BarChart3,
  BellOff,
  Bold,
  CalendarDays,
  Camera,
  Check,
  CheckCheck,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Code,
  FileText,
  Forward,
  GitBranch,
  HelpCircle,
  History,
  Image as ImageIcon,
  Info,
  Italic,
  Link2,
  LayoutTemplate,
  ListChecks,
  Loader2,
  MapPin,
  MessageSquare,
  MessageSquareText,
  Mic,
  Phone,
  Pencil,
  Pin,
  Plus,
  Quote,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Settings,
  ShoppingBag,
  Smile,
  Star,
  Sticker,
  StickyNote,
  Strikethrough,
  Tag,
  Trash2,
  UserRound,
  Users,
  Video,
  X,
  type LucideIcon,
} from "lucide-react";
import { Link } from "wouter";
import data from "@emoji-mart/data";
import Picker from "@emoji-mart/react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import ContactAvatar from "@/components/contact-avatar";
import UserInitialsBadge from "@/components/user-initials-badge";
import GroupManagerDialog from "@/components/group-manager-dialog";
import {
  CallRow,
  MediaAttachment,
  MessagePayloadCards,
  type InboxMessageLike,
} from "@/components/inbox-message-bubbles";
import QuickRepliesDialog from "@/components/quick-replies-settings";
import { useToast } from "@/hooks/use-toast";
import { useEffectiveUser } from "@/hooks/use-effective-user";
import { useInboxPresence } from "@/lib/inbox-presence";
import { labelColorFor, LABEL_COLORS, DEFAULT_LABEL_COLOR } from "@/lib/label-colors";
import { userColorFor, initials } from "@/lib/user-colors";import { tokenizeMentions } from "@/lib/mentions";
import { apiRequest } from "@/lib/queryClient";
import {
  agentOptionLabel,
  agentOptionSubLabel,
  buildRoutingFilterGroups,
  departmentOptionLabel,
  routingFilterLabel,
} from "@shared/routing";
import { cn } from "@/lib/utils";

type InboxChannel = {
  id: number;
  label: string;
  phone: string;
  provider: "whapi" | "waia";
  status: string;
  authStatus: string;
  expiresAt: string | null;
};

type ChatFilter = "all" | "unread" | "mine" | "unassigned" | "resolved" | "groups" | "chatbot";
type ChatStatus = "open" | "resolved";

/** Progress of a full-channel sync (GET /api/chats/sync/:jobId). */
type SyncJob = {
  id: string;
  status: "running" | "done" | "error";
  total: number;
  done: number;
  messages: number;
  chatsWithHistory: number;
  emptyChats: number;
  missingHistory: number;
  fullHistory: boolean | null;
  errors: number;
  currentPhone: string | null;
  failures: Array<{ phone: string; name: string | null; reason: string }>;
  error: string | null;
};

type ChatCounts = {
  all: number;
  unread: number;
  mine: number;
  unassigned: number;
  resolved: number;
  groups: number;
  chatbot: number;
};

type Assignee = {
  id: number;
  name: string;
  email: string;
  role: string;
  isOwner: boolean;
  departmentId?: number | null;
  departmentName?: string | null;
  branchId?: number | null;
  branchName?: string | null;
  pendingCount?: number;
};

function AssigneeMenuLabel({ assignee }: { assignee: Assignee }) {
  const sub = agentOptionSubLabel(assignee);
  return (
    <span
      className="flex min-w-0 flex-1 flex-col py-0.5 text-left"
      title={agentOptionLabel(assignee)}
    >
      <span className="truncate">{assignee.name}</span>
      {sub && (
        <span className="truncate text-[11px] leading-tight text-muted-foreground">
          {sub}
        </span>
      )}
    </span>
  );
}

type Department = {
  id: number;
  name: string;
  branchId?: number | null;
  branchName?: string | null;
  channelId?: number | null;
  createdAt: string;
  updatedAt: string;
  pendingCount?: number;
};

type Branch = {
  id: number;
  name: string;
  channelId?: number | null;
  createdAt: string;
  updatedAt: string;
  pendingCount?: number;
};

type Conversation = {
  channelId: number;
  channelLabel: string;
  contactPhone: string;
  contactName: string | null;
  isGroup: boolean;
  lastMessage: string;
  lastDirection: "in" | "out";
  lastIsPrivate: boolean;
  lastMessageAt: string | null;
  unreadCount: number;
  notes: string | null;
  tags: string[] | null;
  profilePicUrl: string | null;
  about: string | null;
  assignedTo: number | null;
  assignedAt: string | null;
  assignedToName: string | null;
  assignedToColor: string | null;
  lastAssignedTo: number | null;
  lastAssignedToName: string | null;
  deviceType: string | null;
  createdAt: string | null;
  status: ChatStatus;
  contactId: number | null;
  labels: Label[];
  pinned: boolean;
  mutedUntil: string | null;
  ephemeral: string | null;
  departmentId: number | null;
  departmentName: string | null;
  branchId: number | null;
  branchName: string | null;
  isBotActive: boolean;
  lastSender: string;
};

type Label = {
  id: number;
  name: string;
  color: string;
};

type InboxPayload = {
  header: string | null;
  footer: string | null;
  buttons: Array<{ id: string; text: string }> | null;
  sections: Array<{
    title: string;
    rows: Array<{ id: string; title: string; description: string | null }>;
  }> | null;
  quoted: {
    id: string;
    type: string;
    text: string;
  } | null;
  sender?: {
    phone: string | null;
  } | null;
  location?: {
    latitude: number;
    longitude: number;
    name?: string | null;
    address?: string | null;
    url?: string | null;
  } | null;
  liveLocation?: {
    latitude: number;
    longitude: number;
    caption?: string | null;
    accuracy?: number | null;
    sequenceNumber?: number | null;
  } | null;
  poll?: {
    question: string;
    options: string[];
    count?: number | null;
    counts?: number[] | null;
    total?: number | null;
    endTime?: number | null;
    multiSelect?: boolean;
    closed?: boolean;
    correctAnswer?: string | null;
  } | null;
  contact?: {
    name: string;
    phone: string;
  } | null;
  contacts?: Array<{ name: string; phone: string }> | null;
  event?: {
    title: string;
    description?: string | null;
    startTime: number;
    endTime?: number | null;
    locationName?: string | null;
    locationAddress?: string | null;
    joinLink?: string | null;
    isCanceled?: boolean;
    responses?: Array<{
      participant: string;
      name?: string | null;
      response: "GOING" | "NOT_GOING" | "UNKNOWN";
      timestamp: number | null;
    }> | null;
  } | null;
  product?: {
    catalogId: string | null;
    productId: string;
    name?: string | null;
    description?: string | null;
    price?: number | null;
    currency?: string | null;
    imageUrl?: string | null;
    url?: string | null;
    availability?: string | null;
  } | null;
  catalog?: { title: string | null; body: string | null; url: string | null } | null;
  order?: {
    orderId: string | null;
    title: string | null;
    currency: string | null;
    totalPrice: number | null;
    itemCount: number | null;
    status: string | null;
  } | null;
  media?: { viewOnce: boolean; animated: boolean; seconds: number | null } | null;
  call?: {
    status: string;
    videoCall: boolean;
    groupCall: boolean;
    offlineCall: boolean;
    timestamp: number | null;
  } | null;
};

type InboxMessage = {
  id: number;
  channelId: number;
  contactPhone: string;
  contactName: string | null;
  providerMessageId: string | null;
  direction: "in" | "out";
  content: string;
  messageType: string;
  sender: string | null;
  senderName: string | null;
  mediaId: string | null;
  mediaUrl: string | null;
  mediaType: string | null;
  mediaMimeType: string | null;
  mediaFileName: string | null;
  caption: string | null;
  payload: InboxPayload | null;
  status: string | null;
  /** Client-only: why a locally failed send failed (shown on hover). */
  failureReason?: string | null;
  reaction: string | null;
  starred: boolean;
  pinned: boolean;
  isPrivate: boolean;
  createdAt: string;
  readAt: string | null;
};

type MessagesResponse = { messages: InboxMessage[]; hasMore: boolean };

type CatalogProduct = {
  id: string;
  name: string | null;
  description: string | null;
  price: number | null;
  currency: string | null;
  imageUrl: string | null;
  url: string | null;
  availability: string | null;
};

type CatalogCollection = {
  id: string;
  name: string;
  status: string | null;
  products: CatalogProduct[];
};

type CatalogBusinessInfo = {
  name: string | null;
  description: string | null;
  address: string | null;
  email: string | null;
  websites: string[];
  profilePicUrl: string | null;
};

type CatalogResponse = {
  products: CatalogProduct[];
  collections: CatalogCollection[];
  business: CatalogBusinessInfo | null;
  empty: boolean;
  status: number | null;
  reason: string;
  message: string | null;
};

type QuickReply = {
  id: number;
  shortcut: string;
  content: string;
};

/** A WHAPI template from the Templates tab (bulk/campaign templates). */
type WhapiTemplate = {
  id: number;
  title: string;
  header: string | null;
  body: string;
  footer: string | null;
  buttons: Array<{
    text?: string;
    title?: string;
    type?: string;
    value?: string | null;
    id?: string;
  }> | null;
  messageType: string;
};

type GroupMember = {
  id: string;
  name: string | null;
  phone: string | null;
  isAdmin: boolean;
  role: "admin" | "member";
};

type ChatsResponse = {
  chats: Conversation[];
  filter: ChatFilter;
  counts: ChatCounts;
  /** Global unread across every channel; also fed by the activity poller. */
  unreadTotal?: number;
  identityId: number;
  limit?: number;
  offset?: number;
  hasMore?: boolean;
  nextOffset?: number | null;
};

// Conversation list: 5s is plenty for a sidebar preview and cuts the heaviest
// aggregate query by 20%. The open thread stays at 3s so replies still feel
// instant (and inbound messages arrive via the activity feed anyway).
const CHATS_POLL_MS = 5000;
const MESSAGES_POLL_MS = 3000;
const CHATS_PAGE_SIZE = 50;

/**
 * Apply an optimistic conversation edit to cached chat-list queries,
 * supporting both the paginated infinite-query shape ({ pages }) and plain
 * { chats } payloads without touching unrelated `/api/chats/...` caches.
 */
function updateChatConversations(
  old: unknown,
  updater: (conversation: Conversation) => Conversation
): unknown {
  if (!old || typeof old !== "object") return old;
  const data = old as { chats?: Conversation[]; pages?: ChatsResponse[] };
  if (Array.isArray(data.pages)) {
    return {
      ...data,
      pages: data.pages.map((page) =>
        page && Array.isArray(page.chats)
          ? { ...page, chats: page.chats.map(updater) }
          : page
      ),
    };
  }
  if (Array.isArray(data.chats)) {
    return { ...data, chats: data.chats.map(updater) };
  }
  return old;
}

/** Quick reactions offered in the message hover menu. */
const QUICK_REACTIONS = ["👍", "❤️", "😂", "😮", "😢", "🙏"];

type MessageAction = "react" | "star" | "pin" | "delete" | "forward";

type MessageActionPayload = {
  message: InboxMessage;
  action: MessageAction;
  emoji?: string;
  value?: boolean;
  to?: string;
};

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { credentials: "include" });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error((data as any).error || res.statusText);
  }
  return (await res.json()) as T;
}

function displayName(conversation: { contactName: string | null; contactPhone: string }): string {
  return conversation.contactName?.trim() || `+${conversation.contactPhone}`;
}

function formatCatalogPrice(amount: number | null, currency: string | null): string | null {
  if (amount === null || !Number.isFinite(amount)) return null;
  const value = amount.toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return currency ? `${value} ${currency}` : value;
}

/** Tabs that stay visible; the rest live behind the "More" menu. */
const FILTER_TABS: Array<{ key: ChatFilter; label: string; testId: string }> = [
  { key: "all", label: "All", testId: "tab-inbox-all" },
  { key: "unread", label: "Unread", testId: "tab-inbox-unread" },
  { key: "mine", label: "Mine", testId: "tab-inbox-mine" },
];

const MORE_FILTER_TABS: Array<{ key: ChatFilter; label: string; testId: string }> = [
  { key: "unassigned", label: "Unassigned", testId: "tab-inbox-unassigned" },
  { key: "chatbot", label: "Chatbot", testId: "tab-inbox-chatbot" },
  { key: "resolved", label: "Resolved", testId: "tab-inbox-resolved" },
  { key: "groups", label: "Groups", testId: "tab-inbox-groups" },
];

/** Today "14:30", yesterday "Yesterday, 14:30", older "Dec 02, 14:30". */
function messageTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  if (isToday(date)) return format(date, "HH:mm");
  if (isYesterday(date)) return `Yesterday, ${format(date, "HH:mm")}`;
  return format(date, "MMM dd, HH:mm");
}

/** Display an event RSVP participant (prefer their name, else phone/JID). */
function eventParticipantLabel(participant: string, name?: string | null): string {
  const trimmedName = (name ?? "").trim();
  if (trimmedName) return trimmedName;
  const value = participant.trim();
  if (!value) return "Unknown";
  if (/^\d+$/.test(value)) return `+${value}`;
  return value.replace(/@s\.whatsapp\.net$/, "");
}

/** Short initials for an event participant (no profile photo available). */
function eventParticipantInitials(participant: string, name?: string | null): string {
  const label = eventParticipantLabel(participant, name);
  const parts = label.trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
  return label.replace(/[^a-zA-Z0-9]/g, "").slice(0, 2).toUpperCase() || "?";
}

/** How long after sending an outbound message it can still be edited. */
const EDIT_WINDOW_MS = 15 * 60 * 1000;
const EDITABLE_MEDIA_TYPES = new Set(["image", "document", "video", "audio", "sticker"]);

/**
 * WhatsApp-style delivery ticks for an outbound message:
 * ✓ sent/pending, ✓✓ delivered, ✓✓ (blue) read/played.
 */
function MessageReceipt({ status }: { status: string | null }) {
  const value = (status || "").toLowerCase();
  if (value === "failed" || value === "error") return null;
  if (value === "read" || value === "played") {
    return (
      <CheckCheck
        className="h-3.5 w-3.5 text-sky-400"
        aria-label="Read"
        data-testid="message-receipt-read"
      />
    );
  }
  if (value === "delivered") {
    return (
      <CheckCheck
        className="h-3.5 w-3.5 opacity-70"
        aria-label="Delivered"
        data-testid="message-receipt-delivered"
      />
    );
  }
  return (
    <Check
      className="h-3.5 w-3.5 opacity-70"
      aria-label="Sent"
      data-testid="message-receipt-sent"
    />
  );
}

/** True when the hover menu should offer "Edit" for this message. */
function isEditable(message: InboxMessage): boolean {
  if (message.direction !== "out" || message.isPrivate) return false;
  if (!message.providerMessageId) return false;
  if (Date.now() - Date.parse(message.createdAt) > EDIT_WINDOW_MS) return false;
  const type = (message.messageType || "").toLowerCase();
  if (type === "text") return true;
  return EDITABLE_MEDIA_TYPES.has(type);
}

/** Friendly device label for the contact information panel. */
function deviceLabel(deviceType: string | null): string {
  switch (deviceType) {
    case "web":
      return "Web";
    case "mobile":
      return "Mobile";
    case "business_api":
      return "Business API";
    case "unknown":
      return "Unknown";
    default:
      return "—";
  }
}

// Curated country calling code → IANA timezone. Accurate for GCC/MENA and a few
// major codes; unknown codes fall back to server time. Phone numbers are stored
// digits-only, so we match the longest known prefix.
const COUNTRY_CODE_TIMEZONES: Array<[string, string]> = [
  ["973", "Asia/Bahrain"],
  ["966", "Asia/Riyadh"],
  ["971", "Asia/Dubai"],
  ["974", "Asia/Qatar"],
  ["965", "Asia/Kuwait"],
  ["968", "Asia/Muscat"],
  ["20", "Africa/Cairo"],
  ["961", "Asia/Beirut"],
  ["962", "Asia/Amman"],
  ["963", "Asia/Damascus"],
  ["964", "Asia/Baghdad"],
  ["90", "Europe/Istanbul"],
  ["91", "Asia/Kolkata"],
  ["92", "Asia/Karachi"],
  ["44", "Europe/London"],
  ["33", "Europe/Paris"],
  ["49", "Europe/Berlin"],
  ["1", "America/New_York"],
];

function countryCodeTimeZone(phone: string): string | null {
  const digits = String(phone ?? "").replace(/[^0-9]/g, "");
  let bestTz: string | null = null;
  let bestLen = -1;
  for (const [code, tz] of COUNTRY_CODE_TIMEZONES) {
    if (digits.startsWith(code) && code.length > bestLen) {
      bestTz = tz;
      bestLen = code.length;
    }
  }
  return bestTz;
}

/** Customer's local time, estimated from their country code; server time otherwise. */
function customerLocalTime(phone: string): string {
  const timeZone = countryCodeTimeZone(phone);
  if (timeZone) {
    try {
      return new Intl.DateTimeFormat(undefined, {
        timeZone,
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }).format(new Date());
    } catch {
      // fall through to server time
    }
  }
  return format(new Date(), "HH:mm");
}

// Placeholders produced by the server for media without a caption; the bubble
// renders the attachment itself, so the text would be redundant.
const MEDIA_PLACEHOLDER = /^\[(Image|Video|GIF|Audio|Voice message|Sticker|Document)\]/;

/** One row of the WhatsApp-style "+" attachment menu. */
function AttachMenuItem({
  icon: Icon,
  label,
  onClick,
  testId,
}: {
  icon: LucideIcon;
  label: string;
  onClick: () => void;
  testId: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex items-center gap-2 rounded-md px-2 py-2 text-left text-sm transition-colors hover:bg-accent"
      data-testid={testId}
    >
      <Icon className="h-4 w-4 shrink-0 text-muted-foreground" />
      <span className="truncate">{label}</span>
    </button>
  );
}

/** One selectable catalog product inside the "Share catalog" dialog. */
function CatalogProductRow({
  product,
  checked,
  onToggle,
}: {
  product: CatalogProduct;
  checked: boolean;
  onToggle: (checked: boolean) => void;
}) {
  const price = formatCatalogPrice(product.price, product.currency);
  return (
    <div
      className="flex items-start gap-2 rounded-md p-1.5 transition-colors hover:bg-accent/50"
      data-testid={`catalog-product-row-${product.id}`}
    >
      <Checkbox
        checked={checked}
        onCheckedChange={(value) => onToggle(value === true)}
        className="mt-0.5"
        data-testid={`catalog-product-checkbox-${product.id}`}
      />
      <button
        type="button"
        className="flex min-w-0 flex-1 items-start gap-2 text-left"
        onClick={() => onToggle(!checked)}
      >
        {product.imageUrl ? (
          <img
            src={product.imageUrl}
            alt={product.name || "Product"}
            className="h-10 w-10 shrink-0 rounded object-cover"
            loading="lazy"
          />
        ) : (
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded bg-muted">
            <ShoppingBag className="h-4 w-4 text-muted-foreground" />
          </span>
        )}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium">
            {product.name || product.id}
          </span>
          {price && <span className="block text-xs text-muted-foreground">{price}</span>}
          {product.description && (
            <span className="block truncate text-xs text-muted-foreground">
              {product.description}
            </span>
          )}
        </span>
      </button>
    </div>
  );
}

/** Below-`lg` (1024px) viewport detection for the Inbox's list/chat switching. */
function useIsBelowLg() {
  const [below, setBelow] = useState(false);
  useEffect(() => {
    const mql = window.matchMedia("(max-width: 1023px)");
    const onChange = () => setBelow(mql.matches);
    onChange();
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);
  return below;
}

export default function Inbox() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { user } = useEffectiveUser();
  // Owners and the platform admin can delete labels; agents cannot.
  const canDeleteLabels = user?.isAdmin === true || !user?.isAgent;
  const { setActiveChat } = useInboxPresence();
  const isBelowLg = useIsBelowLg();
  const [selectedChannelId, setSelectedChannelId] = useState<number | null>(null);
  const [selectedPhone, setSelectedPhone] = useState<string | null>(null);
  const [quickRepliesOpen, setQuickRepliesOpen] = useState(false);
  const [noteMode, setNoteMode] = useState(false);
  const [draft, setDraft] = useState("");
  const [search, setSearch] = useState("");
  // The list is filtered by the server (it understands label:/agent:/message:),
  // so the typed value is debounced before it reaches the query key.
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [filter, setFilter] = useState<ChatFilter>("all");
  const [departmentFilter, setDepartmentFilter] = useState<number | null>(null);
  const [branchFilter, setBranchFilter] = useState<number | null>(null);
  const [messageLimit, setMessageLimit] = useState(100);
  const [emojiPickerOpen, setEmojiPickerOpen] = useState(false);
  const [quickReplyIndex, setQuickReplyIndex] = useState(0);
  const [quickReplyDismissed, setQuickReplyDismissed] = useState(false);
  const [labelsOpen, setLabelsOpen] = useState(false);
  const [newLabelName, setNewLabelName] = useState("");
  const [newLabelColor, setNewLabelColor] = useState(DEFAULT_LABEL_COLOR.bg);
  const [forwardMessage, setForwardMessage] = useState<InboxMessage | null>(null);
  const [forwardTo, setForwardTo] = useState("");
  const [chatSettingsOpen, setChatSettingsOpen] = useState(false);
  const [markUnreadDraft, setMarkUnreadDraft] = useState(false);
  const [highlightMessageId, setHighlightMessageId] = useState<number | null>(null);
  const [membersOpen, setMembersOpen] = useState(false);
  const [groupsManagerOpen, setGroupsManagerOpen] = useState(false);
  // Bulk-selection state: the set of `contactId` values currently selected.
  const [selectedChatIds, setSelectedChatIds] = useState<Set<number>>(new Set());
  const selectionMode = selectedChatIds.size > 0;
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [previewTemplate, setPreviewTemplate] = useState<WhapiTemplate | null>(null);
  const [editingMessage, setEditingMessage] = useState<InboxMessage | null>(null);
  const [attachment, setAttachment] = useState<{
    dataUrl: string;
    mediaType: "image" | "document" | "video" | "audio" | "sticker";
    fileName: string;
  } | null>(null);
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const [formatBar, setFormatBar] = useState<{ top: number; left: number } | null>(null);
  const [enterToSend, setEnterToSend] = useState<boolean>(() => {
    try {
      return localStorage.getItem("inbox-enter-to-send") !== "false";
    } catch {
      return true;
    }
  });
  const toggleEnterToSend = (value: boolean) => {
    setEnterToSend(value);
    try {
      localStorage.setItem("inbox-enter-to-send", String(value));
    } catch {
      // Ignore storage failures (private mode etc.).
    }
  };
  const [locationDialogOpen, setLocationDialogOpen] = useState(false);
  const [locationForm, setLocationForm] = useState({
    latitude: "",
    longitude: "",
    name: "",
    address: "",
  });
  const [pollDialogOpen, setPollDialogOpen] = useState(false);
  const [pollForm, setPollForm] = useState<{ question: string; options: string[] }>({
    question: "",
    options: ["", ""],
  });
  const [eventDialogOpen, setEventDialogOpen] = useState(false);
  const [eventForm, setEventForm] = useState({
    title: "",
    description: "",
    startTime: "",
    endTime: "",
    locationName: "",
    locationAddress: "",
  });
  // Event management (RSVP viewer + edit) for the card actions.
  const [eventViewerMessage, setEventViewerMessage] = useState<InboxMessageLike | null>(null);
  const [eventEditMessage, setEventEditMessage] = useState<InboxMessageLike | null>(null);
  const [eventEditForm, setEventEditForm] = useState({
    title: "",
    description: "",
    startTime: "",
    endTime: "",
    locationName: "",
    locationAddress: "",
  });
  const [contactDialogOpen, setContactDialogOpen] = useState(false);
  const [contactForm, setContactForm] = useState({ name: "", phone: "" });
  const [catalogDialogOpen, setCatalogDialogOpen] = useState(false);
  const [catalogForm, setCatalogForm] = useState({ url: "", message: "" });
  const [selectedCatalogIds, setSelectedCatalogIds] = useState<string[]>([]);
  const [contactNotes, setContactNotes] = useState("");
  const [contactTags, setContactTags] = useState<string[]>([]);
  const [profileNotice, setProfileNotice] = useState<string | null>(null);
  // Collapsible contact-panel sections. `null` = use the data-driven default
  // (expanded when the contact has notes/polls/events, collapsed otherwise);
  // any explicit value is the user's toggle. Reset on contact change.
  const [notesManual, setNotesManual] = useState<boolean | null>(null);
  const [pollsManual, setPollsManual] = useState<boolean | null>(null);
  const [eventsManual, setEventsManual] = useState<boolean | null>(null);
  const [syncProgress, setSyncProgress] = useState<{
    done: number;
    total: number;
    currentPhone: string | null;
  } | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const [fileAccept, setFileAccept] = useState("image/*");
  // Stickers are chosen from an image picker but must be sent as sticker media.
  const forcedMediaTypeRef = useRef<"sticker" | null>(null);
  const messagesContentRef = useRef<HTMLDivElement>(null);
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  // True while the user is (or should stay) at the newest message. Cleared when
  // they scroll up, so late-loading images do not yank them back down.
  const stickToBottomRef = useRef(true);
  // Guards delayed scroll attempts from a previous chat/message list.
  const scrollTokenRef = useRef(0);

  const { data: channels = [] } = useQuery<InboxChannel[]>({
    queryKey: ["/api/channels"],
  });

  const whapiChannels = useMemo(
    () => channels.filter((channel) => channel.provider === "whapi"),
    [channels]
  );

  useEffect(() => {
    if (selectedChannelId !== null || whapiChannels.length === 0) return;
    // Default to a channel that is actually connected, so agents (and owners)
    // land on a channel they can reply from — even when a PENDING/expired
    // channel happens to sort first. Fall back to the first channel if none is
    // authorized yet (read-only view).
    const active = whapiChannels.find(
      (channel) => channel.authStatus === "AUTHORIZED" && channel.status === "ACTIVE"
    );
    setSelectedChannelId((active ?? whapiChannels[0]).id);
  }, [whapiChannels, selectedChannelId]);

  // Tell the global watcher which conversation is on screen, so a message in
  // this thread does not toast over the conversation the agent is reading.
  useEffect(() => {
    setActiveChat(
      selectedPhone !== null && selectedChannelId !== null
        ? { channelId: selectedChannelId, phone: selectedPhone }
        : null
    );
    return () => setActiveChat(null);
  }, [selectedPhone, selectedChannelId, setActiveChat]);

  // Debounce the typed query before it enters the query key: every keystroke
  // would otherwise trigger a fresh server search (label:/message: hit the DB).
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search.trim()), 250);
    return () => clearTimeout(timer);
  }, [search]);

  const {
    data: chatsPages,
    isLoading: chatsLoading,
    hasNextPage: hasMoreConversations,
    fetchNextPage: fetchMoreConversations,
    isFetchingNextPage: isFetchingMoreConversations,
  } = useInfiniteQuery<ChatsResponse>({
    // One cached paginated list per channel + tab + department/branch + search.
    // Filters, search syntax and tab counts are evaluated server-side; "Load
    // more" appends the next page at the bottom of the list.
    queryKey: [
      "/api/chats",
      selectedChannelId,
      filter,
      departmentFilter,
      branchFilter,
      debouncedSearch,
    ],
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({
        channelId: String(selectedChannelId),
        filter,
        limit: String(CHATS_PAGE_SIZE),
        offset: String(pageParam),
      });
      if (departmentFilter != null) params.set("departmentId", String(departmentFilter));
      if (branchFilter != null) params.set("branchId", String(branchFilter));
      if (debouncedSearch) params.set("search", debouncedSearch);
      return getJson(`/api/chats?${params.toString()}`);
    },
    initialPageParam: 0,
    getNextPageParam: (lastPage) =>
      lastPage.hasMore
        ? lastPage.nextOffset ?? (lastPage.offset ?? 0) + lastPage.chats.length
        : undefined,
    enabled: selectedChannelId !== null,
    placeholderData: keepPreviousData,
    refetchInterval: selectedChannelId !== null ? CHATS_POLL_MS : false,
    refetchOnWindowFocus: true,
  });

  const allConversations = useMemo(() => {
    // Offset pages can briefly overlap when a new message shifts the list while
    // "Load more" is appending; keep the first occurrence of each conversation.
    const byKey = new Map<string, Conversation>();
    for (const page of chatsPages?.pages ?? []) {
      for (const conversation of page.chats) {
        const key = `${conversation.channelId}-${conversation.contactPhone}`;
        if (!byKey.has(key)) byKey.set(key, conversation);
      }
    }
    return Array.from(byKey.values());
  }, [chatsPages]);
  const latestChatsPage = chatsPages?.pages[chatsPages.pages.length - 1];
  const identityId = latestChatsPage?.identityId ?? null;

  const conversations = useMemo(() => {
    // Pinned chats float to the top, then newest activity first (the server
    // orders pages the same way; this keeps appended/optimistic rows stable).
    return [...allConversations].sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      const aTime = a.lastMessageAt ? Date.parse(a.lastMessageAt) : 0;
      const bTime = b.lastMessageAt ? Date.parse(b.lastMessageAt) : 0;
      return bTime - aTime;
    });
  }, [allConversations]);

  const counts: ChatCounts = latestChatsPage?.counts ?? {
    all: 0,
    unread: 0,
    mine: 0,
    unassigned: 0,
    resolved: 0,
    groups: 0,
    chatbot: 0,
  };

  const { data: assigneesData } = useQuery<{ assignees: Assignee[] }>({
    queryKey: ["/api/chats/assignees"],
  });
  const assignees = assigneesData?.assignees ?? [];
  const assigneeIds = useMemo(() => new Set(assignees.map((a) => a.id)), [assignees]);

  // Departments (Stage 2 CRM). Available to every inbox user; only owners can
  // create/edit them (Settings → Team → Departments).
  const { data: departmentsData } = useQuery<{
    departments: Department[];
    departmentLimit: number;
    inboxAccess: boolean;
  }>({
    queryKey: ["/api/departments"],
  });
  const departments = departmentsData?.departments ?? [];
  const departmentsEnabled = (departmentsData?.departmentLimit ?? 0) > 0;

  // Branches (optional routing layer above departments).
  const { data: branchesData } = useQuery<{
    branches: Branch[];
    branchLimit: number;
    inboxAccess: boolean;
  }>({
    queryKey: ["/api/branches"],
  });
  const branches = branchesData?.branches ?? [];
  const branchesEnabled = (branchesData?.branchLimit ?? 0) > 0;

  const { data: quickRepliesData } = useQuery<{ quickReplies: QuickReply[] }>({
    queryKey: ["/api/quick-replies"],
  });
  const quickReplies = quickRepliesData?.quickReplies ?? [];

  // The picker only appears while the whole draft is "/xxx" — never for a
  // normal message that happens to contain a slash (URLs, paths, dates).
  const quickReplyPrefix = /^\/([a-z0-9_-]*)$/i.exec(draft)?.[1]?.toLowerCase() ?? null;
  const quickReplyMatches = useMemo(() => {
    if (quickReplyPrefix === null) return [];
    const matches = quickReplyPrefix
      ? quickReplies.filter((reply) => reply.shortcut.startsWith(quickReplyPrefix))
      : quickReplies;
    return matches.slice(0, 8);
  }, [quickReplies, quickReplyPrefix]);
  const quickReplyOpen = quickReplyMatches.length > 0 && !quickReplyDismissed;
  const activeQuickReplyIndex = Math.min(
    quickReplyIndex,
    Math.max(quickReplyMatches.length - 1, 0)
  );

  const { data: labelsData } = useQuery<{
    labels: Array<Label & { chatCount: number }>;
  }>({
    queryKey: ["/api/labels"],
  });
  const allLabels = labelsData?.labels ?? [];

  // Whether the currently selected conversation is a group — used to prefetch
  // its members for mention resolution (and the Members modal).
  const selectedIsGroup = useMemo(
    () => allConversations.some((c) => c.contactPhone === selectedPhone && c.isGroup),
    [allConversations, selectedPhone]
  );

  // Group members are fetched whenever a group is selected (mentions + modal).
  const { data: membersData, isLoading: membersLoading } = useQuery<{
    members: GroupMember[];
    name: string | null;
    available?: boolean;
  }>({
    queryKey: ["/api/chats", selectedPhone, "members", selectedChannelId],
    queryFn: () =>
      getJson(
        `/api/chats/${encodeURIComponent(selectedPhone!)}/members?channelId=${selectedChannelId}`
      ),
    enabled:
      (membersOpen || selectedIsGroup) && selectedPhone !== null && selectedChannelId !== null,
  });
  const groupMembers = membersData?.members ?? [];

  // Mention resolution: map a mentioned phone (or the numeric part of a LID) to
  // a group member's display name.
  const memberNameByDigits = useMemo(() => {
    const map = new Map<string, string>();
    for (const member of groupMembers) {
      const digits = member.phone ?? member.id.split("@")[0].replace(/\D/g, "");
      if (!digits) continue;
      const label = member.name?.trim() || (member.phone ? member.phone : digits);
      if (!map.has(digits)) map.set(digits, label);
    }
    return map;
  }, [groupMembers]);

  const renderMentions = (content: string) => {
    const tokens = tokenizeMentions(content);
    if (tokens.length === 1 && tokens[0].type === "text") return content;
    return tokens.map((token, index) => {
      if (token.type === "text") return <span key={index}>{token.text}</span>;
      const label = token.name ?? memberNameByDigits.get(token.digits ?? "") ?? token.digits ?? token.raw;
      return (
        <span
          key={index}
          className="font-semibold text-blue-600 dark:text-blue-400"
          data-testid="mention-badge"
        >
          @{label}
        </span>
      );
    });
  };

  const insertMention = (member: GroupMember) => {
    const label = member.name?.trim() || (member.phone ? `+${member.phone}` : member.id);
    const mention = `@${label}`;
    const textarea = textareaRef.current;
    const start = textarea?.selectionStart ?? draft.length;
    const end = textarea?.selectionEnd ?? draft.length;
    const next = draft.slice(0, start) + mention + draft.slice(end);
    setDraft(next);
    requestAnimationFrame(() => {
      if (!textarea) return;
      textarea.focus();
      const caret = start + mention.length;
      textarea.selectionStart = textarea.selectionEnd = caret;
    });
  };

  // WHAPI templates (the "Templates" tab), loaded on demand for the composer.
  const { data: whapiTemplates = [], isLoading: templatesLoading } = useQuery<
    WhapiTemplate[]
  >({
    queryKey: ["/api/templates"],
    enabled: templatesOpen,
  });

  // The list is already narrowed by the server (name / label / agent / message),
  // so no client-side text filtering happens here any more.
  const filteredConversations = conversations;

  // Pinned chats render above the scroll area so they never scroll out of view.
  const pinnedConversations = useMemo(
    () => filteredConversations.filter((conversation) => conversation.pinned),
    [filteredConversations]
  );
  const otherConversations = useMemo(
    () => filteredConversations.filter((conversation) => !conversation.pinned),
    [filteredConversations]
  );

  // Conversations eligible for bulk selection (only rows with a chat_contacts id).
  const selectableContacts = useMemo(
    () => filteredConversations.filter((conversation) => conversation.contactId != null),
    [filteredConversations]
  );

  // Keep the last known snapshot for the open chat so switching tabs/filters
  // (which can drop the open chat from the loaded page) doesn't blank the header.
  const selectedConversationMatch = selectedPhone
    ? conversations.find((conversation) => conversation.contactPhone === selectedPhone)
    : undefined;
  const selectedConversationSnapshotRef = useRef<{
    phone: string;
    channelId: number | null;
    conversation: Conversation;
  } | null>(null);
  if (selectedConversationMatch && selectedPhone) {
    selectedConversationSnapshotRef.current = {
      phone: selectedPhone,
      channelId: selectedChannelId,
      conversation: selectedConversationMatch,
    };
  }
  const selectedSnapshot = selectedConversationSnapshotRef.current;
  const selectedConversation =
    selectedConversationMatch ??
    (selectedPhone &&
    selectedSnapshot &&
    selectedSnapshot.phone === selectedPhone &&
    selectedSnapshot.channelId === selectedChannelId
      ? selectedSnapshot.conversation
      : undefined);

  const selectedAssignee =
    selectedConversation?.assignedTo != null
      ? assignees.find((a) => a.id === selectedConversation.assignedTo)
      : undefined;
  const selectedConversationLabel = selectedAssignee
    ? agentOptionLabel(selectedAssignee)
    : selectedConversation?.assignedTo != null
      ? `${selectedConversation.assignedToName ?? "Former agent"} (former)`
      : selectedConversation?.departmentName
        ? branchesEnabled
          ? departmentOptionLabel(
              selectedConversation.departmentName,
              selectedConversation.branchName
            )
          : selectedConversation.departmentName
        : selectedConversation?.branchName
          ? `Branch: ${selectedConversation.branchName}`
          : "Unassigned";

  // Departments available for the currently selected chat's channel (a department
  // scoped to another channel must not be offered here).
  const departmentsForSelectedChannel = useMemo(
    () =>
      departments.filter(
        (department) =>
          department.channelId == null ||
          department.channelId === selectedConversation?.channelId
      ),
    [departments, selectedConversation?.channelId]
  );

  // Branches available for the selected chat's channel.
  const branchesForSelectedChannel = useMemo(
    () =>
      branches.filter(
        (branch) =>
          branch.channelId == null || branch.channelId === selectedConversation?.channelId
      ),
    [branches, selectedConversation?.channelId]
  );

  // Branches offered in the sidebar filter for the chosen channel.
  const branchesForSelectedFilter = useMemo(
    () =>
      branches.filter(
        (branch) =>
          branch.channelId == null || branch.channelId === selectedChannelId
      ),
    [branches, selectedChannelId]
  );

  // Grouped Routing filter: Branch groups with their departments + unassigned.
  const routingFilterGroups = useMemo(
    () =>
      buildRoutingFilterGroups({
        branches,
        departments,
        channelId: selectedChannelId,
      }),
    [branches, departments, selectedChannelId]
  );

  const routingFilterValue =
    branchFilter != null
      ? `branch:${branchFilter}`
      : departmentFilter != null
        ? `department:${departmentFilter}`
        : "all";

  const setRoutingFilterValue = (value: string) => {
    if (value.startsWith("branch:")) {
      setBranchFilter(Number(value.slice("branch:".length)));
      setDepartmentFilter(null);
      return;
    }
    if (value.startsWith("department:")) {
      setDepartmentFilter(Number(value.slice("department:".length)));
      setBranchFilter(null);
      return;
    }
    setDepartmentFilter(null);
    setBranchFilter(null);
  };

  const isChatMuted = Boolean(
    selectedConversation?.mutedUntil && new Date(selectedConversation.mutedUntil) > new Date()
  );

  const selectedLabels = selectedConversation?.labels ?? [];
  const selectedLabelIds = useMemo(
    () => new Set(selectedLabels.map((label) => label.id)),
    [selectedLabels]
  );

  // Sync the contact panel's notes/tags whenever the open conversation changes.
  useEffect(() => {
    setContactNotes(selectedConversation?.notes ?? "");
    setContactTags(selectedConversation?.tags ?? []);
    setAttachment(null);
    setEditingMessage(null);
    setEmojiPickerOpen(false);
    setHighlightMessageId(null);
  }, [selectedPhone, selectedConversation?.notes, selectedConversation?.tags]);

  // Reset the collapsible-section toggles when switching contacts, so each
  // contact gets the data-driven default (expanded when it has content).
  useEffect(() => {
    setNotesManual(null);
    setPollsManual(null);
    setEventsManual(null);
    setProfileNotice(null);
  }, [selectedPhone]);

  const messagesKey = [
    "/api/chats",
    selectedPhone,
    "messages",
    selectedChannelId,
    messageLimit,
  ] as const;

  const { data: messagesData, isLoading: messagesLoading } = useQuery<MessagesResponse>({
    queryKey: messagesKey,
    queryFn: () =>
      getJson(
        `/api/chats/${encodeURIComponent(selectedPhone!)}/messages?channelId=${selectedChannelId}&limit=${messageLimit}`
      ),
    enabled: selectedPhone !== null && selectedChannelId !== null,
    refetchInterval: selectedPhone !== null ? MESSAGES_POLL_MS : false,
    refetchOnWindowFocus: true,
  });

  const messages = messagesData?.messages ?? [];
  const newestMessageId = messages.length > 0 ? messages[messages.length - 1].id : null;

  // The selected conversation's channel catalog, fetched only while the
  // "Share catalog" dialog is open.
  const catalogQuery = useQuery<CatalogResponse>({
    queryKey: ["/api/chats", selectedPhone, "catalog", selectedChannelId],
    queryFn: () =>
      getJson(
        `/api/chats/${encodeURIComponent(selectedPhone!)}/catalog?channelId=${selectedChannelId}`
      ),
    enabled: catalogDialogOpen && selectedPhone !== null && selectedChannelId !== null,
    staleTime: 60_000,
    retry: false,
  });

  useEffect(() => {
    if (!catalogDialogOpen) {
      setSelectedCatalogIds([]);
      setCatalogForm({ url: "", message: "" });
    }
  }, [catalogDialogOpen]);

  // Polls and events in this chat, newest first, for the contact panel sections.
  const pollMessages = useMemo(
    () =>
      messages
        .filter(
          (message) =>
            (message.messageType || "").toLowerCase() === "poll" && message.payload?.poll
        )
        .reverse(),
    [messages]
  );
  const eventMessages = useMemo(
    () =>
      messages
        .filter(
          (message) =>
            (message.messageType || "").toLowerCase() === "event" && message.payload?.event
        )
        .reverse(),
    [messages]
  );

  // Data-driven defaults: a section is open by default only when it has content.
  const notesOpen = notesManual ?? Boolean((selectedConversation?.notes ?? "").trim());
  const pollsOpen = pollsManual ?? pollMessages.length > 0;
  const eventsOpen = eventsManual ?? eventMessages.length > 0;

  // Collapse consecutive live-location updates (WhatsApp ships one per ping)
  // into a single moving card. Only messages from the same sender within a
  // 10-minute window are grouped; the newest one survives with an update count.
  const liveLocationGroups = useMemo(() => {
    const hidden = new Set<number>();
    const updates = new Map<number, number>();
    let previous: InboxMessage | null = null;
    for (const message of messages) {
      const isLive = (message.messageType || "").toLowerCase() === "live_location";
      if (
        isLive &&
        previous &&
        (previous.messageType || "").toLowerCase() === "live_location" &&
        previous.direction === message.direction &&
        Math.abs(Date.parse(message.createdAt) - Date.parse(previous.createdAt)) <= 10 * 60 * 1000
      ) {
        hidden.add(previous.id);
        updates.set(message.id, (updates.get(previous.id) ?? 1) + 1);
        updates.delete(previous.id);
      }
      previous = message;
    }
    return { hidden, updates };
  }, [messages]);

  // WhatsApp-style pinned banner: the most recent pinned message in this chat.
  const pinnedMessage = useMemo(() => {
    let latest: InboxMessage | null = null;
    for (const message of messages) {
      if (!message.pinned) continue;
      if (!latest || Date.parse(message.createdAt) >= Date.parse(latest.createdAt)) {
        latest = message;
      }
    }
    return latest;
  }, [messages]);

  const pinnedPreview = pinnedMessage
    ? pinnedMessage.content && !MEDIA_PLACEHOLDER.test(pinnedMessage.content)
      ? pinnedMessage.content
      : pinnedMessage.caption ||
        (pinnedMessage.mediaType ? `[${pinnedMessage.mediaType}]` : "Attachment")
    : "";

  const highlightTimerRef = useRef<number | null>(null);

  const scrollToMessage = useCallback((messageId: number) => {
    const container = messagesContainerRef.current;
    const element = document.getElementById(`inbox-message-${messageId}`);
    if (!container || !element) return;
    // A deliberate jump should not be undone by the "stick to bottom" effect.
    stickToBottomRef.current = false;
    const containerRect = container.getBoundingClientRect();
    const elementRect = element.getBoundingClientRect();
    const target =
      elementRect.top -
      containerRect.top +
      container.scrollTop -
      container.clientHeight / 2 +
      elementRect.height / 2;
    container.scrollTo({ top: Math.max(0, target), behavior: "smooth" });
    setHighlightMessageId(messageId);
    if (highlightTimerRef.current) window.clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = window.setTimeout(() => setHighlightMessageId(null), 2000);
  }, []);

  useEffect(
    () => () => {
      if (highlightTimerRef.current) window.clearTimeout(highlightTimerRef.current);
    },
    []
  );

  // Reset the loaded-window size whenever the open chat changes.
  useEffect(() => {
    setMessageLimit(100);
  }, [selectedPhone]);

  // Scroll the message pane itself rather than relying on scrollIntoView: the
  // pane is the scroll container, and images/rich blocks grow it after the
  // first paint. Setting scrollTop after a frame (and again after a short
  // delay) guarantees we land on the newest message, not mid-conversation.
  const scrollMessagesToBottom = useCallback(() => {
    const container = messagesContainerRef.current;
    if (!container) return;
    // Assigning the scrollTop is enough and, unlike scrollIntoView, it cannot
    // move any ancestor (page) scroll container.
    container.scrollTop = container.scrollHeight;
  }, []);

  const handleMediaLoad = useCallback(() => {
    if (stickToBottomRef.current) scrollMessagesToBottom();
  }, [scrollMessagesToBottom]);

  const handleMessagesScroll = useCallback(() => {
    const container = messagesContainerRef.current;
    if (!container) return;
    const distanceFromBottom =
      container.scrollHeight - container.scrollTop - container.clientHeight;
    // "Parked at the bottom" means new messages may follow. Scrolling up to read
    // history switches this off so an incoming message never yanks the pane.
    stickToBottomRef.current = distanceFromBottom < 100;
  }, []);

  useEffect(() => {
    // Opening a chat always lands on the newest message.
    stickToBottomRef.current = true;
    const token = ++scrollTokenRef.current;
    const apply = () => {
      if (scrollTokenRef.current === token) scrollMessagesToBottom();
    };

    // Paint first, then scroll. The extra passes catch late layout from images,
    // video controls and rich/interactive message blocks.
    const frame = requestAnimationFrame(apply);
    const timers = [
      window.setTimeout(apply, 50),
      window.setTimeout(apply, 200),
      window.setTimeout(apply, 500),
    ];

    return () => {
      cancelAnimationFrame(frame);
      timers.forEach((timer) => window.clearTimeout(timer));
    };
  }, [selectedPhone, scrollMessagesToBottom]);

  // A message that arrives while the agent is reading history must not move the
  // pane. Follow it only when the pane was already parked at the bottom before
  // the poll delivered it (the scroll handler owns that flag), and key on the
  // newest id because a full page keeps the array length constant.
  useEffect(() => {
    if (stickToBottomRef.current) scrollMessagesToBottom();
  }, [newestMessageId, scrollMessagesToBottom]);

  // Images, videos and rich blocks grow the list after the first paint. While
  // the reader is parked at the bottom, follow that growth so the newest
  // message never ends up a few pixels (or a screen) below the fold.
  const hasMessages = messages.length > 0;
  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const content = messagesContentRef.current;
    const pane = messagesContainerRef.current;
    if (!content && !pane) return;
    const observer = new ResizeObserver(() => {
      if (stickToBottomRef.current) scrollMessagesToBottom();
    });
    if (content) observer.observe(content);
    if (pane) observer.observe(pane);
    return () => observer.disconnect();
  }, [selectedPhone, hasMessages, scrollMessagesToBottom]);

  // Layout can also shift without a resize we observe (for example a media
  // element finishing decode). Every successful refetch re-anchors the pane
  // when the reader is at the bottom; react-query keeps the same data object
  // when nothing changed, so this stays quiet on idle polls.
  useEffect(() => {
    if (stickToBottomRef.current) scrollMessagesToBottom();
  }, [messagesData, scrollMessagesToBottom]);

  type SendPayload = {
    phone: string;
    channelId: number;
    body: string;
    media?: string;
    mediaType?: "image" | "document" | "video" | "audio" | "sticker";
    caption?: string;
    fileName?: string;
    kind?: "location" | "poll" | "event" | "contact";
    note?: boolean;
    /** Provider message ID to edit in place (text or media caption). */
    edit?: string;
    location?: { latitude: number; longitude: number; name?: string; address?: string };
    poll?: { title: string; options: string[]; count?: number };
    contact?: { name: string; phone: string };
    event?: {
      title: string;
      description?: string;
      startTime: number;
      endTime?: number;
      locationName?: string;
      locationAddress?: string;
    };
  };

  type SendContext = {
    previous?: MessagesResponse;
    /** Client id of the optimistic bubble, when one was inserted. */
    optimisticId?: number;
  };

  const sendMutation = useMutation<InboxMessage, any, SendPayload, SendContext>({
    mutationFn: async (payload: SendPayload) => {
      const res = await apiRequest(
        "POST",
        `/api/chats/${encodeURIComponent(payload.phone)}/send`,
        {
          channelId: payload.channelId,
          body: payload.body,
          media: payload.media,
          mediaType: payload.mediaType,
          caption: payload.caption,
          kind: payload.kind,
          note: payload.note,
          edit: payload.edit,
          location: payload.location,
          poll: payload.poll,
          contact: payload.contact,
          event: payload.event,
        }
      );
      const data = (await res.json()) as { success: boolean; message: InboxMessage };
      return data.message;
    },
    onMutate: async (payload) => {
      await queryClient.cancelQueries({ queryKey: messagesKey });
      const previous = queryClient.getQueryData<MessagesResponse>(messagesKey);

      const isRich =
        payload.kind === "location" ||
        payload.kind === "poll" ||
        payload.kind === "event" ||
        payload.kind === "contact";
      if (isRich) {
        return { previous };
      }

      if (payload.note) {
        const optimistic: InboxMessage = {
          id: -Date.now(),
          channelId: payload.channelId,
          contactPhone: payload.phone,
          contactName: null,
          providerMessageId: null,
          direction: "out",
          content: payload.body,
          messageType: "note",
          sender: "agent",
          senderName: user?.name ?? null,
          mediaId: null,
          mediaUrl: null,
          mediaType: null,
          mediaMimeType: null,
          mediaFileName: null,
          caption: null,
          payload: null,
          status: null,
          reaction: null,
          starred: false,
          pinned: false,
          isPrivate: true,
          createdAt: new Date().toISOString(),
          readAt: new Date().toISOString(),
        };
        queryClient.setQueryData<MessagesResponse>(messagesKey, (old) => ({
          messages: [...(old?.messages ?? []), optimistic],
          hasMore: old?.hasMore ?? false,
        }));
        return { previous, optimisticId: optimistic.id };
      }

      const isMedia = payload.mediaType !== undefined;
      const optimistic: InboxMessage = {
        id: -Date.now(),
        channelId: payload.channelId,
        contactPhone: payload.phone,
        contactName: null,
        providerMessageId: null,
        direction: "out",
        content: isMedia ? payload.caption ?? "" : payload.body,
        messageType: isMedia ? payload.mediaType! : "text",
        sender: "agent",
        senderName: user?.name ?? null,
        mediaId: null,
        mediaUrl: isMedia && payload.mediaType === "image" ? payload.media ?? null : null,
        mediaType: isMedia ? payload.mediaType! : null,
        mediaMimeType: null,
        mediaFileName: isMedia ? payload.fileName ?? null : null,
        caption: isMedia ? payload.caption ?? null : null,
        payload: null,
        status: "pending",
        reaction: null,
        starred: false,
        pinned: false,
        isPrivate: false,
        createdAt: new Date().toISOString(),
        readAt: new Date().toISOString(),
      };

      queryClient.setQueryData<MessagesResponse>(messagesKey, (old) => ({
        messages: [...(old?.messages ?? []), optimistic],
        hasMore: old?.hasMore ?? false,
      }));

      return { previous, optimisticId: optimistic.id };
    },
    onSuccess: (saved, payload) => {
      if (payload.edit) {
        // Editing in place: replace the existing row rather than appending a
        // duplicate (the server returns the updated row with the same id).
        queryClient.setQueryData<MessagesResponse>(messagesKey, (old) => ({
          messages: (old?.messages ?? []).map((message) =>
            message.id === saved.id ? saved : message
          ),
          hasMore: old?.hasMore ?? false,
        }));
      } else {
        queryClient.setQueryData<MessagesResponse>(messagesKey, (old) => ({
          messages: [
            ...(old?.messages ?? []).filter(
              // Drop the optimistic bubble, but keep locally failed sends so the
              // agent still sees the red "!" until they reload.
              (message) => message.id > 0 || message.status === "failed"
            ),
            saved,
          ],
          hasMore: old?.hasMore ?? false,
        }));
      }
      queryClient.invalidateQueries({ queryKey: ["/api/chats"] });
      setAttachment(null);
    },
    onError: (error: any, payload, context) => {
      const reason = error?.error || error?.message || "Please try again.";
      const failedId = context?.optimisticId;

      if (failedId && !payload.note) {
        // Keep the bubble on screen and flag it failed, so the agent can see
        // exactly which message did not go out (WhatsApp shows a red "!").
        queryClient.setQueryData<MessagesResponse>(messagesKey, (old) => ({
          messages: (old?.messages ?? []).map((message) =>
            message.id === failedId
              ? { ...message, status: "failed", failureReason: reason }
              : message
          ),
          hasMore: old?.hasMore ?? false,
        }));
      } else if (context?.previous) {
        queryClient.setQueryData(messagesKey, context.previous);
      }

      // Rich sends (location/poll/event) originate from a dialog, so keep any
      // text the agent had already typed in the composer. A failed plain send
      // keeps its bubble instead of re-filling the composer.
      if (!payload.kind && !failedId) setDraft(payload.body);

      toast({
        title: "Message not sent",
        description: reason,
        variant: "destructive",
      });
    },
  });

  const catalogSendMutation = useMutation<
    { success: boolean; sent: number },
    any,
    { phone: string; channelId: number; productIds: string[]; message: string }
  >({
    mutationFn: async (payload) => {
      const res = await apiRequest(
        "POST",
        `/api/chats/${encodeURIComponent(payload.phone)}/catalog/send`,
        {
          channelId: payload.channelId,
          productIds: payload.productIds,
          message: payload.message || undefined,
        }
      );
      return (await res.json()) as { success: boolean; sent: number };
    },
    onSuccess: (result) => {
      const count = result.sent ?? 0;
      toast({
        title: "Catalog sent",
        description: `${count} message${count === 1 ? "" : "s"} sent.`,
      });
      setCatalogDialogOpen(false);
      queryClient.invalidateQueries({ queryKey: messagesKey });
      queryClient.invalidateQueries({ queryKey: ["/api/chats"] });
    },
    onError: (error: any) => {
      toast({
        title: "Catalog not sent",
        description: error?.error || error?.message || "Please try again.",
        variant: "destructive",
      });
      queryClient.invalidateQueries({ queryKey: messagesKey });
      queryClient.invalidateQueries({ queryKey: ["/api/chats"] });
    },
  });

  const startEdit = (message: InboxMessage) => {
    const type = (message.messageType || "").toLowerCase();
    const isMedia = EDITABLE_MEDIA_TYPES.has(type);
    setEditingMessage(message);
    setNoteMode(false);
    setAttachment(null);
    setAttachMenuOpen(false);
    setDraft(isMedia ? (message.caption ?? "") : message.content);
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const cancelEdit = () => {
    setEditingMessage(null);
    setDraft("");
  };

  const handleSend = () => {
    if (!selectedPhone || !selectedChannelId || sendMutation.isPending) return;
    const body = draft.trim();

    // Editing an outbound message in place (text or media caption).
    if (editingMessage) {
      const edit = editingMessage.providerMessageId;
      if (!edit) {
        toast({
          title: "This message cannot be edited",
          description: "No provider message id is stored for it.",
          variant: "destructive",
        });
        return;
      }
      if (!body) return;
      const type = (editingMessage.messageType || "").toLowerCase();
      const isMedia = EDITABLE_MEDIA_TYPES.has(type);
      setDraft("");
      setEditingMessage(null);
      sendMutation.mutate({
        phone: selectedPhone,
        channelId: selectedChannelId,
        body: isMedia ? "" : body,
        mediaType: isMedia
          ? ((editingMessage.mediaType || editingMessage.messageType) as SendPayload["mediaType"])
          : undefined,
        caption: isMedia ? body : undefined,
        edit,
      });
      return;
    }

    if (noteMode) {
      if (!body) return;
      setDraft("");
      sendMutation.mutate({
        phone: selectedPhone,
        channelId: selectedChannelId,
        body,
        note: true,
      });
      return;
    }

    if (attachment) {
      const att = attachment;
      setDraft("");
      setAttachment(null);
      sendMutation.mutate({
        phone: selectedPhone,
        channelId: selectedChannelId,
        body,
        media: att.dataUrl,
        mediaType: att.mediaType,
        caption: body || undefined,
        fileName: att.fileName,
      });
      return;
    }

    if (!body) return;
    setDraft("");
    sendMutation.mutate({
      phone: selectedPhone,
      channelId: selectedChannelId,
      body,
    });
  };

  const syncMutation = useMutation({
    mutationFn: async (channelId: number) => {
      const res = await apiRequest("POST", "/api/chats/sync", { channelId });
      const started = (await res.json()) as { success: boolean; job: SyncJob };
      let job = started.job;
      setSyncProgress({ done: job.done, total: job.total, currentPhone: job.currentPhone });

      // The server runs the sync as a job; poll it so the UI can show real
      // progress ("Syncing 37 of 92 chats…") instead of blocking one request
      // for minutes. A transient poll failure keeps the job alive server-side.
      while (job.status === "running") {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        const poll = await getJson<{ success: boolean; job: SyncJob }>(
          `/api/chats/sync/${job.id}`
        );
        job = poll.job;
        setSyncProgress({ done: job.done, total: job.total, currentPhone: job.currentPhone });
      }
      return job;
    },
    onSuccess: (job) => {
      // Prefix match also refetches the open conversation's messages, so the
      // history that just landed appears without a manual reload.
      queryClient.invalidateQueries({ queryKey: ["/api/chats"] });
      queryClient.invalidateQueries({ queryKey: ["/api/chat-contacts"] });

      const withoutHistory = job.failures.length;
      toast({
        title: job.status === "error" ? "Sync stopped early" : "Channel sync complete",
        description:
          `${job.chatsWithHistory}/${job.total} chats with history · ` +
          `${job.messages} new message${job.messages === 1 ? "" : "s"}` +
          (withoutHistory > 0
            ? ` · ${withoutHistory} chat${withoutHistory === 1 ? "" : "s"} without history`
            : ""),
        variant: job.status === "error" ? "destructive" : undefined,
      });

      if (job.failures.length > 0) {
        console.warn("[Inbox] Chats without history:", job.failures);
        toast({
          title: "Chats with no history",
          description: job.failures
            .slice(0, 3)
            .map((failure) => `${failure.name || failure.phone}: ${failure.reason}`)
            .join(" · "),
          duration: 8000,
        });
      }

      // Some chats have activity but no cached history. That is a channel-wide
      // setting, not a per-chat problem, so explain it instead of listing them
      // as failures. If full history is already on, do not ask for another
      // reconnect — the messages simply were not cached before it was enabled.
      if (job.missingHistory > 0) {
        const chats = `${job.missingHistory} chat${job.missingHistory === 1 ? "" : "s"}`;
        toast({
          title: "Some older messages are unavailable",
          description:
            job.fullHistory === true
              ? `Some older messages are not available from the provider for ${chats} ` +
                `(they were not cached before full history was enabled).`
              : `${chats} show recent activity but no cached history. Enable full ` +
                `history for this channel and reconnect it to load older messages.`,
          duration: 10000,
        });
      }
    },
    onError: (error: any) => {
      toast({
        title: "Sync failed",
        description: error?.error || error?.message || "Please try again.",
        variant: "destructive",
      });
    },
    onSettled: () => {
      setSyncProgress(null);
    },
  });

  const handleSyncHistory = () => {
    if (!selectedChannelId || syncMutation.isPending) return;
    syncMutation.mutate(selectedChannelId);
  };

  // Fetch older messages for the open chat: backfill its history from WHAPI,
  // then widen the message window so the newly-synced rows appear.
  const loadMoreMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest(
        "POST",
        `/api/chats/${encodeURIComponent(selectedPhone!)}/sync`,
        { channelId: selectedChannelId }
      );
      return (await res.json()) as { success: boolean; messages: number };
    },
    onSuccess: (result) => {
      setMessageLimit((limit) => limit + 100);
      queryClient.invalidateQueries({ queryKey: ["/api/chats"] });
      if (result.messages > 0) {
        toast({
          title: "Older messages loaded",
          description: `${result.messages} message${result.messages === 1 ? "" : "s"} fetched.`,
        });
      }
    },
    onError: (error: any) => {
      toast({
        title: "Load failed",
        description: error?.error || error?.message || "Please try again.",
        variant: "destructive",
      });
    },
  });

  const handleLoadMore = () => {
    if (!selectedPhone || !selectedChannelId || loadMoreMutation.isPending) return;
    loadMoreMutation.mutate();
  };

  const updateContactMutation = useMutation({
    mutationFn: async (payload: { notes: string; tags: string[] }) => {
      const res = await apiRequest(
        "PATCH",
        `/api/chats/${encodeURIComponent(selectedPhone!)}/contact`,
        { channelId: selectedChannelId, notes: payload.notes, tags: payload.tags }
      );
      return (await res.json()) as { success: boolean };
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/chats"] });
    },
    onError: (error: any) => {
      toast({
        title: "Failed to save contact",
        description: error?.error || error?.message || "Please try again.",
        variant: "destructive",
      });
    },
  });

  const saveContact = (notes: string, tags: string[]) => {
    if (!selectedPhone || !selectedChannelId) return;
    updateContactMutation.mutate({ notes, tags });
  };

  const assignMutation = useMutation({
    mutationFn: async (payload: {
      assignedTo?: number | null;
      departmentId?: number | null;
      branchId?: number | null;
    }) => {
      const res = await apiRequest(
        "PATCH",
        `/api/chats/${encodeURIComponent(selectedPhone!)}/assign`,
        { channelId: selectedChannelId, ...payload }
      );
      return (await res.json()) as {
        success: boolean;
        assignedTo: number | null;
        assignedToName: string | null;
        departmentId: number | null;
        departmentName: string | null;
        branchId: number | null;
        branchName: string | null;
      };
    },
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ["/api/chats"] });
      const departmentName =
        result.departmentName ?? departments.find((d) => d.id === result.departmentId)?.name;
      const branchName =
        result.branchName ?? branches.find((b) => b.id === result.branchId)?.name;
      if (result.assignedTo) {
        toast({
          title: "Conversation assigned",
          description: result.assignedToName ?? "Assigned.",
        });
      } else if (result.departmentId) {
        toast({
          title: "Routed to department",
          description: departmentName ?? "Department.",
        });
      } else if (result.branchId) {
        toast({
          title: "Routed to branch",
          description: branchName ?? "Branch.",
        });
      } else {
        toast({
          title: "Conversation unassigned",
          description: "The chat is now in the unassigned queue.",
        });
      }
    },
    onError: (error: any) => {
      toast({
        title: "Failed to update assignment",
        description: error?.error || error?.message || "Please try again.",
        variant: "destructive",
      });
    },
  });

  const statusMutation = useMutation({
    mutationFn: async (status: ChatStatus) => {
      const res = await apiRequest(
        "PATCH",
        `/api/chats/${encodeURIComponent(selectedPhone!)}/status`,
        { channelId: selectedChannelId, status }
      );
      return (await res.json()) as { success: boolean; status: ChatStatus };
    },
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ["/api/chats"] });
      toast({
        title: result.status === "resolved" ? "Conversation resolved" : "Conversation reopened",
        description:
          result.status === "resolved"
            ? "It moved to the Resolved tab."
            : "It is back in the open inbox.",
      });
    },
    onError: (error: any) => {
      toast({
        title: "Failed to update status",
        description: error?.error || error?.message || "Please try again.",
        variant: "destructive",
      });
    },
  });

  // Bulk selection: apply one action to every selected conversation at once.
  type BulkAction =
    | "assign"
    | "assign_department"
    | "assign_branch"
    | "resolve"
    | "unresolve"
    | "unassign"
    | "apply_label";
  const toggleChatSelection = (contactId: number) => {
    setSelectedChatIds((previous) => {
      const next = new Set(previous);
      if (next.has(contactId)) next.delete(contactId);
      else next.add(contactId);
      return next;
    });
  };
  const clearSelection = () => setSelectedChatIds(new Set());

  // "Select all" reflects every selectable conversation in the current filter.
  const allSelected =
    selectableContacts.length > 0 &&
    selectableContacts.every((conversation) =>
      selectedChatIds.has(conversation.contactId as number)
    );
  const selectAll = () =>
    setSelectedChatIds(
      new Set(selectableContacts.map((conversation) => conversation.contactId as number))
    );

  const bulkActionMutation = useMutation({
    mutationFn: async ({
      action,
      targetId,
      labelId,
    }: {
      action: BulkAction;
      targetId?: number | null;
      labelId?: number | null;
    }) => {
      const res = await apiRequest("POST", "/api/chats/bulk-action", {
        chatIds: Array.from(selectedChatIds),
        action,
        ...(targetId != null ? { targetId } : {}),
        ...(labelId != null ? { labelId } : {}),
      });
      return (await res.json()) as { success: boolean; updated: number };
    },
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ["/api/chats"] });
      queryClient.invalidateQueries({ queryKey: ["/api/labels"] });
      clearSelection();
      toast({
        title: "Bulk update applied",
        description: `${result.updated} conversation${result.updated === 1 ? "" : "s"} updated.`,
      });
    },
    onError: (error: any) => {
      toast({
        title: "Bulk action failed",
        description: error?.error || error?.message || "Please try again.",
        variant: "destructive",
      });
    },
  });

  const applyLabelsMutation = useMutation({
    mutationFn: async (labelIds: number[]) => {
      const res = await apiRequest(
        "PUT",
        `/api/chats/${encodeURIComponent(selectedPhone!)}/labels`,
        { channelId: selectedChannelId, labelIds }
      );
      return (await res.json()) as { success: boolean; labels: Label[] };
    },
    // Optimistically reflect the new label set on every cached chat list so the
    // chip toggles instantly instead of waiting for the server + refetch.
    onMutate: async (labelIds) => {
      await queryClient.cancelQueries({ queryKey: ["/api/chats"] });
      const snapshot = queryClient.getQueriesData({ queryKey: ["/api/chats"] });
      const nextLabels: Label[] = [];
      for (const id of labelIds) {
        const label = allLabels.find((item) => item.id === id);
        if (label) nextLabels.push(label);
      }

      queryClient.setQueriesData(
        { queryKey: ["/api/chats"] },
        (old) =>
          updateChatConversations(old, (conversation) =>
            conversation.contactPhone === selectedPhone
              ? { ...conversation, labels: nextLabels }
              : conversation
          )
      );

      return { snapshot };
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/chats"] });
      queryClient.invalidateQueries({ queryKey: ["/api/labels"] });
    },
    onError: (error: any, _labelIds, context) => {
      if (context?.snapshot) {
        for (const [key, data] of context.snapshot) {
          queryClient.setQueryData(key, data);
        }
      }
      toast({
        title: "Failed to update labels",
        description: error?.error || error?.message || "Please try again.",
        variant: "destructive",
      });
    },
  });

  const toggleLabel = (labelId: number) => {
    if (!selectedPhone || selectedChannelId === null) return;
    const current = selectedLabels.map((label) => label.id);
    const next = current.includes(labelId)
      ? current.filter((id) => id !== labelId)
      : [...current, labelId];
    applyLabelsMutation.mutate(next);
  };

  // Message actions (Stage 4): react, star, pin, delete, forward. The bubble
  // updates optimistically so the menu feels instant; the provider call runs in
  // the background and reconciles the row on success.
  const messageActionMutation = useMutation({
    mutationFn: async (payload: MessageActionPayload) => {
      const messageKey = payload.message.providerMessageId ?? String(payload.message.id);
      const res = await apiRequest(
        "POST",
        `/api/chats/${encodeURIComponent(selectedPhone!)}/messages/${encodeURIComponent(
          messageKey
        )}/action`,
        {
          channelId: selectedChannelId,
          action: payload.action,
          emoji: payload.emoji,
          value: payload.value,
          to: payload.to,
        }
      );
      return (await res.json()) as {
        success: boolean;
        message?: InboxMessage;
        deleted?: boolean;
        forwardedTo?: string;
      };
    },
    onMutate: async (payload) => {
      await queryClient.cancelQueries({ queryKey: messagesKey });
      const previous = queryClient.getQueryData<MessagesResponse>(messagesKey);

      queryClient.setQueryData<MessagesResponse>(messagesKey, (old) => {
        if (!old) return old;
        if (payload.action === "delete") {
          return {
            ...old,
            messages: old.messages.filter((message) => message.id !== payload.message.id),
          };
        }
        return {
          ...old,
          messages: old.messages.map((message) => {
            if (message.id !== payload.message.id) return message;
            if (payload.action === "react") {
              return { ...message, reaction: payload.emoji?.trim() ? payload.emoji : null };
            }
            if (payload.action === "star") {
              return { ...message, starred: Boolean(payload.value) };
            }
            if (payload.action === "pin") {
              return { ...message, pinned: Boolean(payload.value) };
            }
            return message;
          }),
        };
      });

      return { previous };
    },
    onSuccess: (result, payload) => {
      if (result.message) {
        queryClient.setQueryData<MessagesResponse>(messagesKey, (old) =>
          old
            ? {
                ...old,
                messages: old.messages.map((message) =>
                  message.id === payload.message.id ? result.message! : message
                ),
              }
            : old
        );
      }
      if (payload.action === "forward") {
        toast({
          title: "Message forwarded",
          description: `Sent to +${result.forwardedTo ?? payload.to}.`,
        });
        setForwardMessage(null);
        setForwardTo("");
      }
    },
    onError: (error: any, _payload, context) => {
      if (context?.previous) {
        queryClient.setQueryData(messagesKey, context.previous);
      }
      toast({
        title: "Action failed",
        description: error?.error || error?.message || "Please try again.",
        variant: "destructive",
      });
    },
  });

  const runMessageAction = (
    message: InboxMessage,
    action: MessageAction,
    extra: { emoji?: string; value?: boolean; to?: string } = {}
  ) => {
    if (!selectedPhone || selectedChannelId === null) return;
    messageActionMutation.mutate({ message, action, ...extra });
  };

  type ChatSettingsPatch = {
    pin?: boolean;
    muted?: boolean;
    markUnread?: boolean;
    ephemeral?: "none" | "day" | "week" | "quarter";
  };

  // Chat-level settings (Stage 4). The conversation row updates optimistically;
  // the provider call is mirrored locally by the server.
  const chatSettingsMutation = useMutation({
    mutationFn: async (patch: ChatSettingsPatch) => {
      const res = await apiRequest(
        "PATCH",
        `/api/chats/${encodeURIComponent(selectedPhone!)}/settings`,
        { channelId: selectedChannelId, ...patch }
      );
      return (await res.json()) as {
        success: boolean;
        settings: {
          pinned: boolean;
          mutedUntil: string | null;
          ephemeral: string | null;
          markUnread?: boolean;
        };
      };
    },
    onMutate: async (patch) => {
      await queryClient.cancelQueries({ queryKey: ["/api/chats"] });
      const snapshot = queryClient.getQueriesData({ queryKey: ["/api/chats"] });
      queryClient.setQueriesData({ queryKey: ["/api/chats"] }, (old) =>
        updateChatConversations(old, (conversation) => {
          if (conversation.contactPhone !== selectedPhone) return conversation;
          const next = { ...conversation };
          if (patch.pin !== undefined) next.pinned = patch.pin;
          if (patch.muted !== undefined) {
            next.mutedUntil = patch.muted
              ? new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString()
              : null;
          }
          if (patch.ephemeral !== undefined) next.ephemeral = patch.ephemeral;
          return next;
        })
      );
      return { snapshot };
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/chats"] });
      if (selectedPhone && selectedChannelId !== null) {
        queryClient.invalidateQueries({ queryKey: messagesKey });
      }
    },
    onError: (error: any, _patch, context) => {
      if (context?.snapshot) {
        for (const [key, data] of context.snapshot) {
          queryClient.setQueryData(key, data);
        }
      }
      toast({
        title: "Could not update chat settings",
        description: error?.error || error?.message || "Please try again.",
        variant: "destructive",
      });
    },
  });

  // Templates are sent as interactive button messages (not inserted as text).
  const sendTemplateMutation = useMutation({
    mutationFn: async (template: WhapiTemplate) => {
      const res = await apiRequest(
        "POST",
        `/api/chats/${encodeURIComponent(selectedPhone!)}/send-template`,
        {
          channelId: selectedChannelId,
          templateId: template.id,
        }
      );
      return (await res.json()) as { success: boolean; message: InboxMessage };
    },
    onSuccess: (data) => {
      if (data.message) {
        queryClient.setQueryData<MessagesResponse>(messagesKey, (old) => ({
          messages: [...(old?.messages ?? []), data.message],
          hasMore: old?.hasMore ?? false,
        }));
      }
      queryClient.invalidateQueries({ queryKey: ["/api/chats"] });
      setTemplatesOpen(false);
      setPreviewTemplate(null);
      toast({
        title: "Template sent",
        description: "It was delivered with its buttons.",
      });
    },
    onError: (error: any) => {
      toast({
        title: "Template not sent",
        description: error?.error || error?.message || "Please try again.",
        variant: "destructive",
      });
    },
  });

  const createLabelMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/labels", {
        name: newLabelName.trim(),
        color: newLabelColor,
      });
      return (await res.json()) as Label;
    },
    onSuccess: (label) => {
      setNewLabelName("");
      setNewLabelColor(DEFAULT_LABEL_COLOR.bg);
      queryClient.invalidateQueries({ queryKey: ["/api/labels"] });
      // Creating from the chat header applies the new label immediately.
      if (selectedPhone && selectedChannelId !== null) {
        applyLabelsMutation.mutate([...selectedLabels.map((item) => item.id), label.id]);
      }
    },
    onError: (error: any) => {
      toast({
        title: "Failed to create label",
        description: error?.error || error?.message || "Please try again.",
        variant: "destructive",
      });
    },
  });

  // Label deletion is platform-admin only.
  const deleteLabelMutation = useMutation({
    mutationFn: async (labelId: number) => {
      await apiRequest("DELETE", `/api/labels/${labelId}`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/labels"] });
      queryClient.invalidateQueries({ queryKey: ["/api/chats"] });
      toast({ title: "Label deleted" });
    },
    onError: (error: any) => {
      toast({
        title: "Failed to delete label",
        description: error?.error || error?.message || "Please try again.",
        variant: "destructive",
      });
    },
  });

  const profileMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest(
        "POST",
        `/api/chats/${encodeURIComponent(selectedPhone!)}/profile`,
        // Manual refresh also re-imports the address book so contacts missing
        // from the channel come back without a reconnect.
        { channelId: selectedChannelId, syncContacts: true }
      );
      return (await res.json()) as {
        success: boolean;
        refreshed: boolean;
        contactName: string | null;
        profilePicUrl: string | null;
        about: string | null;
        message: string | null;
        reason: string | null;
        status: number | null;
        contactsSync: {
          ok: boolean;
          received: number;
          created: number;
          updated: number;
          skipped: number;
        } | null;
      };
    },
    onSuccess: (result) => {
      // Always refetch the conversation list (header/avatar/profile panel) and
      // the contact directory so new metadata appears without a manual reload.
      queryClient.invalidateQueries({ queryKey: ["/api/chats"] });
      queryClient.invalidateQueries({ queryKey: ["/api/chat-contacts"] });
      if (!result.refreshed) {
        const message =
          result.message?.trim() ||
          "Profile info unavailable from provider. Existing details were kept.";
        setProfileNotice(message);
        toast({
          title: "Profile not refreshed",
          description: message,
        });
        return;
      }
      setProfileNotice(null);
      const synced = result.contactsSync;
      const syncNote =
        synced?.ok && synced.created + synced.updated > 0
          ? ` Contacts synced: ${synced.created} new, ${synced.updated} updated.`
          : "";
      toast({
        title: "Profile refreshed",
        description: `Avatar, name and About are up to date.${syncNote}`,
      });
    },
    onMutate: () => {
      setProfileNotice(null);
    },
    onError: (error: any) => {
      toast({
        title: "Failed to refresh profile",
        description: error?.error || error?.message || "Please try again.",
        variant: "destructive",
      });
    },
  });

  // One-time background avatar refresh when a (possibly expired) image fails to
  // load in the conversation list. A Set guards against retry loops.
  const refreshedAvatarsRef = useRef(new Set<string>());
  const refreshAvatarMutation = useMutation({
    mutationFn: async ({ phone, channelId }: { phone: string; channelId: number }) => {
      const res = await apiRequest(
        "POST",
        `/api/chats/${encodeURIComponent(phone)}/profile`,
        { channelId }
      );
      return (await res.json()) as { profilePicUrl: string | null };
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/chats"] });
      queryClient.invalidateQueries({ queryKey: ["/api/chat-contacts"] });
    },
    onError: () => {
      // Silently ignore: the avatar just keeps showing its initials.
    },
  });
  const handleAvatarError = (channelId: number, phone: string) => {
    const key = `${channelId}-${phone}`;
    if (refreshedAvatarsRef.current.has(key)) return;
    refreshedAvatarsRef.current.add(key);
    refreshAvatarMutation.mutate({ phone, channelId });
  };

  const pickFile = (
    accept: string,
    forcedMediaType: "sticker" | null = null
  ) => {
    forcedMediaTypeRef.current = forcedMediaType;
    setFileAccept(accept);
    if (fileInputRef.current) {
      fileInputRef.current.accept = accept;
      fileInputRef.current.click();
    }
  };

  const pickCamera = () => {
    forcedMediaTypeRef.current = null;
    if (cameraInputRef.current) {
      cameraInputRef.current.accept = "image/*";
      cameraInputRef.current.click();
    }
  };

  const handleFileSelect = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    const forced = forcedMediaTypeRef.current;
    forcedMediaTypeRef.current = null;
    if (!file) return;
    const mediaType =
      forced ??
      (file.type.startsWith("image/")
        ? "image"
        : file.type.startsWith("video/")
          ? "video"
          : file.type.startsWith("audio/")
            ? "audio"
            : "document");
    const reader = new FileReader();
    reader.onload = () => {
      setAttachment({ dataUrl: String(reader.result), mediaType, fileName: file.name });
    };
    reader.readAsDataURL(file);
    event.target.value = "";
  };

  // Wrap the current selection (or place a marker if nothing is selected).
  const applyFormatting = (prefix: string, suffix: string = prefix) => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    const start = textarea.selectionStart ?? draft.length;
    const end = textarea.selectionEnd ?? start;
    const selected = draft.slice(start, end);
    const next = draft.slice(0, start) + prefix + selected + suffix + draft.slice(end);
    setDraft(next);
    setFormatBar(null);
    requestAnimationFrame(() => {
      textarea.focus();
      const caretStart = start + prefix.length;
      const caretEnd = caretStart + selected.length;
      textarea.setSelectionRange(caretStart, caretEnd);
    });
  };

  // Quote block: prefix every selected line with "> ".
  const applyQuote = () => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    const start = textarea.selectionStart ?? draft.length;
    const end = textarea.selectionEnd ?? start;
    const selected = draft.slice(start, end);
    const quoted = selected
      ? selected
          .split("\n")
          .map((line) => (line ? `> ${line}` : ">"))
          .join("\n")
      : "> ";
    setDraft(draft.slice(0, start) + quoted + draft.slice(end));
    setFormatBar(null);
    requestAnimationFrame(() => {
      textarea.focus();
      textarea.setSelectionRange(start + quoted.length, start + quoted.length);
    });
  };

  // Floating formatting toolbar: shown above the composer whenever there is a
  // non-empty selection. The toolbar itself is anchored above the textarea, so
  // the text being formatted stays fully visible.
  const updateFormatBar = () => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    const start = textarea.selectionStart ?? 0;
    const end = textarea.selectionEnd ?? 0;
    setFormatBar(end > start ? { top: 0, left: 0 } : null);
  };

  const sendContact = () => {
    if (!selectedPhone || !selectedChannelId) return;
    const name = contactForm.name.trim();
    const phone = contactForm.phone.trim();
    if (!name || !phone) {
      toast({
        title: "Contact details required",
        description: "Enter a name and phone number.",
        variant: "destructive",
      });
      return;
    }
    setContactDialogOpen(false);
    sendMutation.mutate({
      phone: selectedPhone,
      channelId: selectedChannelId,
      body: "",
      kind: "contact",
      contact: { name, phone },
    });
    setContactForm({ name: "", phone: "" });
  };

  const toggleCatalogProduct = (productId: string, selected: boolean) => {
    setSelectedCatalogIds((previous) =>
      selected
        ? previous.includes(productId)
          ? previous
          : [...previous, productId]
        : previous.filter((id) => id !== productId)
    );
  };

  const toggleCatalogCollection = (collection: CatalogCollection, selected: boolean) => {
    const ids = collection.products.map((product) => product.id);
    setSelectedCatalogIds((previous) => {
      const next = new Set(previous);
      for (const id of ids) {
        if (selected) next.add(id);
        else next.delete(id);
      }
      return Array.from(next);
    });
  };

  const sendCatalogSelection = () => {
    if (!selectedPhone || !selectedChannelId) return;
    if (selectedCatalogIds.length === 0) {
      toast({
        title: "Select a catalog item",
        description: "Choose at least one item or collection to send.",
        variant: "destructive",
      });
      return;
    }
    catalogSendMutation.mutate({
      phone: selectedPhone,
      channelId: selectedChannelId,
      productIds: selectedCatalogIds,
      message: catalogForm.message.trim(),
    });
  };

  const sendCatalog = () => {
    if (!selectedPhone || !selectedChannelId) return;
    const url = catalogForm.url.trim();
    if (!/^https?:\/\//i.test(url)) {
      toast({
        title: "Catalog link required",
        description: "Enter a valid http(s) link.",
        variant: "destructive",
      });
      return;
    }
    const message = catalogForm.message.trim();
    const body = message ? `${message}\n${url}` : url;
    setCatalogDialogOpen(false);
    sendMutation.mutate({ phone: selectedPhone, channelId: selectedChannelId, body });
    setCatalogForm({ url: "", message: "" });
  };

  const sendLocation = () => {
    if (!selectedPhone || !selectedChannelId) return;
    const latitude = Number(locationForm.latitude);
    const longitude = Number(locationForm.longitude);
    if (
      !Number.isFinite(latitude) ||
      latitude < -90 ||
      latitude > 90 ||
      !Number.isFinite(longitude) ||
      longitude < -180 ||
      longitude > 180
    ) {
      toast({
        title: "Invalid location",
        description: "Enter a latitude between -90 and 90 and a longitude between -180 and 180.",
        variant: "destructive",
      });
      return;
    }
    setLocationDialogOpen(false);
    sendMutation.mutate({
      phone: selectedPhone,
      channelId: selectedChannelId,
      body: "",
      kind: "location",
      location: {
        latitude,
        longitude,
        name: locationForm.name.trim() || undefined,
        address: locationForm.address.trim() || undefined,
      },
    });
    setLocationForm({ latitude: "", longitude: "", name: "", address: "" });
  };

  const sendPoll = () => {
    if (!selectedPhone || !selectedChannelId) return;
    const question = pollForm.question.trim();
    const options = pollForm.options.map((option) => option.trim()).filter(Boolean);
    if (!question) {
      toast({ title: "Poll question required", variant: "destructive" });
      return;
    }
    if (options.length < 2) {
      toast({
        title: "Add at least two options",
        description: "A poll needs two or more answer choices.",
        variant: "destructive",
      });
      return;
    }
    setPollDialogOpen(false);
    sendMutation.mutate({
      phone: selectedPhone,
      channelId: selectedChannelId,
      body: "",
      kind: "poll",
      poll: { title: question, options, count: 1 },
    });
    setPollForm({ question: "", options: ["", ""] });
  };

  const sendEvent = () => {
    if (!selectedPhone || !selectedChannelId) return;
    const title = eventForm.title.trim();
    const start = eventForm.startTime ? new Date(eventForm.startTime) : null;
    const end = eventForm.endTime ? new Date(eventForm.endTime) : null;
    if (!title) {
      toast({ title: "Event title required", variant: "destructive" });
      return;
    }
    if (!start || Number.isNaN(start.getTime())) {
      toast({ title: "Event start time required", variant: "destructive" });
      return;
    }
    if (end && Number.isNaN(end.getTime())) {
      toast({ title: "Invalid end time", variant: "destructive" });
      return;
    }
    if (end && end.getTime() < start.getTime()) {
      toast({
        title: "Invalid event time",
        description: "The end time must be after the start time.",
        variant: "destructive",
      });
      return;
    }
    setEventDialogOpen(false);
    sendMutation.mutate({
      phone: selectedPhone,
      channelId: selectedChannelId,
      body: "",
      kind: "event",
      event: {
        title,
        description: eventForm.description.trim() || undefined,
        startTime: Math.floor(start.getTime() / 1000),
        endTime: end ? Math.floor(end.getTime() / 1000) : undefined,
        locationName: eventForm.locationName.trim() || undefined,
        locationAddress: eventForm.locationAddress.trim() || undefined,
      },
    });
    setEventForm({
      title: "",
      description: "",
      startTime: "",
      endTime: "",
      locationName: "",
      locationAddress: "",
    });
  };

  /** Convert an epoch-seconds timestamp to a local `datetime-local` input value. */
  const toLocalInput = (epochSeconds: number): string => {
    if (!Number.isFinite(epochSeconds) || epochSeconds <= 0) return "";
    const date = new Date(epochSeconds * 1000);
    const pad = (value: number) => String(value).padStart(2, "0");
    return (
      `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
      `T${pad(date.getHours())}:${pad(date.getMinutes())}`
    );
  };

  const editEventMutation = useMutation({
    mutationFn: async (payload: {
      phone: string;
      channelId: number;
      edit: string;
      event: {
        title: string;
        description?: string;
        startTime: number;
        endTime?: number;
        locationName?: string;
        locationAddress?: string;
      };
    }) => {
      const res = await apiRequest(
        "POST",
        `/api/chats/${encodeURIComponent(payload.phone)}/send`,
        {
          channelId: payload.channelId,
          kind: "event",
          edit: payload.edit,
          event: payload.event,
        }
      );
      return (await res.json()) as { success: boolean; message: InboxMessage };
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: messagesKey });
      queryClient.invalidateQueries({ queryKey: ["/api/chats"] });
      toast({ title: "Event updated" });
    },
    onError: (error: any) => {
      toast({
        title: "Could not update event",
        description: error?.error || error?.message || "Please try again.",
        variant: "destructive",
      });
    },
  });

  const openEventViewer = (message: InboxMessageLike) => {
    setEventViewerMessage(message);
  };

  const openEventEditor = (message: InboxMessageLike) => {
    const event = message.payload?.event;
    if (!event) return;
    setEventEditMessage(message);
    setEventEditForm({
      title: event.title ?? "",
      description: event.description ?? "",
      startTime: toLocalInput(event.startTime),
      endTime: toLocalInput(event.endTime ?? 0),
      locationName: event.locationName ?? "",
      locationAddress: event.locationAddress ?? "",
    });
  };

  const submitEventEdit = () => {
    if (!eventEditMessage) return;
    const title = eventEditForm.title.trim();
    const start = eventEditForm.startTime ? new Date(eventEditForm.startTime) : null;
    const end = eventEditForm.endTime ? new Date(eventEditForm.endTime) : null;
    if (!title) {
      toast({ title: "Event title required", variant: "destructive" });
      return;
    }
    if (!start || Number.isNaN(start.getTime())) {
      toast({ title: "Event start time required", variant: "destructive" });
      return;
    }
    if (end && end.getTime() < start.getTime()) {
      toast({
        title: "Invalid event time",
        description: "The end time must be after the start time.",
        variant: "destructive",
      });
      return;
    }
    const edit = eventEditMessage.providerMessageId;
    if (!edit) {
      toast({
        title: "This event cannot be edited",
        description: "No provider message id is stored for this event.",
        variant: "destructive",
      });
      return;
    }
    editEventMutation.mutate({
      phone: eventEditMessage.contactPhone,
      channelId: eventEditMessage.channelId,
      edit,
      event: {
        title,
        description: eventEditForm.description.trim() || undefined,
        startTime: Math.floor(start.getTime() / 1000),
        endTime: end ? Math.floor(end.getTime() / 1000) : undefined,
        locationName: eventEditForm.locationName.trim() || undefined,
        locationAddress: eventEditForm.locationAddress.trim() || undefined,
      },
    });
    setEventEditMessage(null);
  };

  const insertQuickReplyText = (content: string) => {
    setDraft(content);
    setQuickReplyIndex(0);
    setQuickReplyDismissed(false);
    requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      textarea.focus();
      textarea.selectionStart = textarea.selectionEnd = content.length;
    });
  };

  const applyQuickReply = (reply: QuickReply) => insertQuickReplyText(reply.content);

  const handleEmojiSelect = (emoji: { native: string }) => {
    const textarea = textareaRef.current;
    if (textarea) {
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      setDraft(draft.substring(0, start) + emoji.native + draft.substring(end));
      requestAnimationFrame(() => {
        textarea.selectionStart = textarea.selectionEnd = start + emoji.native.length;
        textarea.focus();
      });
    } else {
      setDraft((d) => d + emoji.native);
    }
  };

  // One row renderer for both the fixed "Pinned" block and the scrollable list.
  const renderConversationRow = (conversation: Conversation) => {
    const active = conversation.contactPhone === selectedPhone;
    const contactId = conversation.contactId;
    const selected = contactId != null && selectedChatIds.has(contactId);
    return (
      <div
        key={`${conversation.channelId}-${conversation.contactPhone}`}
        className={cn(
          "group flex w-full items-center border-b transition-colors hover:bg-accent",
          conversation.unreadCount > 0 && "bg-emerald-500/5",
          active && "bg-accent"
        )}
      >
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            if (contactId == null) return;
            toggleChatSelection(contactId);
          }}
          aria-label={selected ? "Deselect conversation" : "Select conversation"}
          aria-pressed={selected}
          className={cn(
            "ml-2 flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border transition-opacity",
            selected
              ? "border-primary bg-primary text-primary-foreground opacity-100"
              : "border-muted-foreground/40 bg-background opacity-0 group-hover:opacity-100",
            selectionMode && !selected && "opacity-100"
          )}
          data-testid={`select-chat-${conversation.contactPhone}`}
        >
          {selected && <Check className="h-3 w-3" />}
        </button>
        <button
          type="button"
          onClick={() => setSelectedPhone(conversation.contactPhone)}
          className="flex min-w-0 flex-1 items-center gap-2.5 px-3 py-3 text-left"
          data-testid={`chat-conversation-${conversation.contactPhone}`}
        >
        <ContactAvatar
          name={conversation.contactName}
          phone={conversation.contactPhone}
          src={conversation.profilePicUrl}
          className="h-10 w-10 text-sm"
          onError={() => handleAvatarError(conversation.channelId, conversation.contactPhone)}
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2">
            <span className="flex min-w-0 items-center gap-1.5">
              {conversation.unreadCount > 0 && (
                <span
                  className="h-2 w-2 shrink-0 rounded-full bg-green-500"
                  aria-label="Unread messages"
                />
              )}
              <span
                className={cn(
                  "truncate text-sm",
                  conversation.unreadCount > 0 ? "font-bold" : "font-medium"
                )}
              >
                {displayName(conversation)}
              </span>
            </span>
            <span className="flex shrink-0 items-center gap-1">
              {conversation.pinned && (
                <Pin
                  className="h-3 w-3 fill-blue-400 text-blue-500"
                  aria-label="Pinned chat"
                />
              )}
              {conversation.mutedUntil &&
                new Date(conversation.mutedUntil) > new Date() && (
                  <BellOff
                    className="h-3 w-3 text-muted-foreground"
                    aria-label="Muted chat"
                  />
                )}
            </span>
          </div>
          <div className="mt-0.5 flex items-center justify-between gap-2">
            <span
              className={cn(
                "min-w-0 flex-1 truncate text-xs",
                conversation.unreadCount > 0
                  ? "font-semibold text-foreground"
                  : "text-muted-foreground"
              )}
            >
              {conversation.lastIsPrivate
                ? "Note: "
                : conversation.lastDirection === "out"
                  ? "You: "
                  : ""}
              {conversation.lastMessage || "No messages yet"}
            </span>
            <span className="flex min-w-[40px] shrink-0 items-center justify-end gap-1 pl-1">
              {conversation.status === "resolved" && (
                <CheckCircle2
                  className="h-3 w-3 text-emerald-600"
                  aria-label="Resolved"
                />
              )}
              {conversation.assignedToName && (
                <UserInitialsBadge
                  id={conversation.assignedTo}
                  name={conversation.assignedToName}
                  color={conversation.assignedToColor}
                />
              )}
              {conversation.unreadCount > 0 && (
                <span className="flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-green-500 px-1.5 text-[10px] font-semibold text-white">
                  {conversation.unreadCount > 99 ? "99+" : conversation.unreadCount}
                </span>
              )}
            </span>
          </div>
          {conversation.labels.length > 0 && (
            <div className="mt-1 flex flex-wrap gap-1">
              {conversation.labels.map((label) => {
                const c = labelColorFor(label.color);
                return (
                  <span
                    key={label.id}
                    className="inline-flex max-w-[90px] items-center truncate rounded-full border px-1.5 py-0.5 text-[9px] font-medium"
                    style={{ backgroundColor: c.bg, color: c.text, borderColor: c.border }}
                  >
                    {label.name}
                  </span>
                );
              })}
            </div>
          )}
        </div>
        </button>
      </div>
    );
  };

  // Catalog dialog derived state. Collections carry their own products; the
  // top-level product list fills in anything that belongs to no collection,
  // so every item appears exactly once.
  const catalogData = catalogQuery.data;
  const catalogProducts = catalogData?.products ?? [];
  const catalogCollections = catalogData?.collections ?? [];
  const selectedCatalogSet = new Set(selectedCatalogIds);
  const collectionProductIds = new Set<string>();
  for (const collection of catalogCollections) {
    for (const product of collection.products) collectionProductIds.add(product.id);
  }
  const standaloneCatalogProducts = catalogProducts.filter(
    (product) => !collectionProductIds.has(product.id)
  );
  const hasCatalogItems =
    catalogCollections.length > 0 ||
    catalogProducts.length > 0 ||
    catalogCollections.some((collection) => collection.products.length > 0);

  return (
    <div className={cn(
      "grid h-[calc(100vh-7rem)] min-h-[520px] gap-4",
      isBelowLg
        ? "grid-cols-1"
        : "grid-cols-[320px_minmax(0,1fr)] lg:grid-cols-[320px_minmax(0,1fr)_288px]"
    )}>
      {/*
        Left rail. The "Manage groups" action lives in its own card ABOVE the
        conversation list — it is never nested inside the list header, so it
        cannot be compressed into, or paint over, the chat header.
      */}
      <div className={cn("flex min-h-0 flex-col gap-3", isBelowLg && selectedPhone && "hidden")}>
        {filter === "groups" && (
          <Card className="shrink-0 p-2" data-testid="manage-groups-bar">
            <Button
              variant="outline"
              size="sm"
              className="h-8 w-full gap-1.5 text-xs"
              onClick={() => setGroupsManagerOpen(true)}
              disabled={selectedChannelId === null}
              data-testid="button-manage-groups"
            >
              <Users className="h-3.5 w-3.5" /> Manage groups
            </Button>
          </Card>
        )}

        {/* Conversation list */}
        <Card className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="space-y-2 border-b p-3">
          <div className="flex items-center justify-between">
            <h1 className="flex items-center gap-2 text-lg font-semibold">
              <MessageSquare className="h-5 w-5" />
              Inbox
            </h1>
            <div className="flex items-center gap-1">
              <Badge variant="secondary">{counts[filter]}</Badge>
              <Button
                variant="outline"
                size="sm"
                className="h-8 gap-1 px-2 text-xs"
                onClick={handleSyncHistory}
                disabled={!selectedChannelId || syncMutation.isPending}
                title="Re-sync every chat in this channel"
                data-testid="button-inbox-sync-history"
              >
                {syncMutation.isPending ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <History className="h-3.5 w-3.5" />
                )}
                Sync
              </Button>
            </div>
          </div>

          {syncProgress && (
            <div className="space-y-1" data-testid="sync-progress">
              <div className="h-1 w-full overflow-hidden rounded bg-muted">
                <div
                  className="h-full bg-primary transition-all duration-300"
                  style={{
                    width:
                      syncProgress.total > 0
                        ? `${Math.min(100, Math.round((syncProgress.done / syncProgress.total) * 100))}%`
                        : "10%",
                  }}
                />
              </div>
              <p className="text-[10px] text-muted-foreground">
                {syncProgress.total > 0
                  ? `Syncing ${Math.min(syncProgress.done + 1, syncProgress.total)} of ${syncProgress.total} chats…`
                  : "Syncing chats…"}
              </p>
            </div>
          )}

          {whapiChannels.length > 0 && (
            <Select
              value={selectedChannelId ? String(selectedChannelId) : undefined}
              onValueChange={(value) => {
                setSelectedChannelId(Number(value));
                setSelectedPhone(null);
                setDraft("");
                setDepartmentFilter(null);
                setBranchFilter(null);
              }}
            >
              <SelectTrigger data-testid="select-inbox-channel">
                <SelectValue placeholder="Select a channel" />
              </SelectTrigger>
              <SelectContent>
                {whapiChannels.map((channel) => {
                  const connected =
                    channel.authStatus === "AUTHORIZED" && channel.status === "ACTIVE";
                  return (
                    <SelectItem key={channel.id} value={String(channel.id)}>
                      {channel.label}
                      {connected ? "" : " (not connected)"}
                    </SelectItem>
                  );
                })}
              </SelectContent>
            </Select>
          )}

          {branchesEnabled && (branches.length > 0 || departments.length > 0) ? (
            <Select value={routingFilterValue} onValueChange={setRoutingFilterValue}>
              <SelectTrigger data-testid="select-inbox-routing">
                <SelectValue placeholder="Routing">
                  {routingFilterLabel(
                    branchFilter,
                    departmentFilter,
                    branches,
                    departments
                  )}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All</SelectItem>
                {routingFilterGroups.map((group) => (
                  <SelectGroup key={group.key}>
                    <SelectLabel>{group.label}</SelectLabel>
                    {group.options.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                ))}
              </SelectContent>
            </Select>
          ) : (
            departmentsEnabled &&
            departments.length > 0 && (
              <Select
                value={departmentFilter != null ? String(departmentFilter) : "all"}
                onValueChange={(value) =>
                  setDepartmentFilter(value === "all" ? null : Number(value))
                }
              >
                <SelectTrigger data-testid="select-inbox-department">
                  <SelectValue placeholder="All departments" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All departments</SelectItem>
                  {departments.map((department) => (
                    <SelectItem key={department.id} value={String(department.id)}>
                      {department.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )
          )}

          <div className="flex items-stretch gap-1">
            <div className="grid flex-1 grid-cols-3 gap-1 rounded-md bg-muted p-1">
              {FILTER_TABS.map((tab) => (
                <button
                  key={tab.key}
                  type="button"
                  onClick={() => setFilter(tab.key)}
                  className={cn(
                    "flex flex-col items-center rounded px-1 py-1 text-[10px] font-medium transition-colors",
                    filter === tab.key
                      ? "bg-background text-foreground shadow-sm"
                      : "text-muted-foreground hover:text-foreground"
                  )}
                  aria-pressed={filter === tab.key}
                  data-testid={tab.testId}
                >
                  <span className="truncate">{tab.label}</span>
                  <span className="text-[9px] tabular-nums opacity-70">{counts[tab.key]}</span>
                </button>
              ))}
            </div>

            {/* Secondary tabs stay one click away without crowding the row. */}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant={MORE_FILTER_TABS.some((tab) => tab.key === filter) ? "secondary" : "ghost"}
                  size="sm"
                  className="h-auto shrink-0 flex-col gap-0.5 px-2 py-1 text-[10px] font-medium"
                  data-testid="tab-inbox-more"
                  aria-label="More filters"
                >
                  <Settings className="h-3.5 w-3.5" />
                  <span className="flex items-center gap-0.5">
                    {MORE_FILTER_TABS.find((tab) => tab.key === filter)?.label ?? "More"}
                    <ChevronDown className="h-2.5 w-2.5" />
                  </span>
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-44">
                {MORE_FILTER_TABS.map((tab) => (
                  <DropdownMenuItem
                    key={tab.key}
                    onSelect={() => setFilter(tab.key)}
                    className={cn(filter === tab.key && "bg-accent")}
                    data-testid={tab.testId}
                  >
                    <span className="flex-1">{tab.label}</span>
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {counts[tab.key]}
                    </span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>

          <div className="flex items-center gap-1">
            <div className="relative flex-1">
              <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
              <Input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search chats or type / for commands..."
                className={cn(
                  "pl-8 placeholder:text-[11px]",
                  // The clear button only exists while there is text, so the empty
                  // state reclaims its padding and the full placeholder fits.
                  search ? "pr-7" : "pr-2"
                )}
                data-testid="input-inbox-search"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch("")}
                  className="absolute right-1.5 top-1.5 rounded p-1 text-muted-foreground transition-colors hover:text-foreground"
                  aria-label="Clear search"
                  data-testid="button-inbox-search-clear"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
            <Popover>
              <PopoverTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-9 w-9 shrink-0 text-muted-foreground"
                  aria-label="Search syntax help"
                  data-testid="button-inbox-search-help"
                >
                  <HelpCircle className="h-4 w-4" />
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-72 space-y-2 p-3">
                <p className="text-xs font-semibold">Search syntax</p>
                <dl className="space-y-1.5 text-[11px] leading-snug">
                  {[
                    { code: "label:VIP", hint: "Filter by label" },
                    { code: "agent:John", hint: "Filter by agent (or agent:me)" },
                    { code: "message:invoice", hint: "Search inside messages" },
                    { code: "name:Ahmed", hint: "Filter by contact name" },
                  ].map((entry) => (
                    <div key={entry.code} className="flex items-baseline gap-2">
                      <dt className="shrink-0">
                        <code className="rounded bg-muted px-1 py-0.5 font-mono text-[10px]">
                          {entry.code}
                        </code>
                      </dt>
                      <dd className="text-muted-foreground">{entry.hint}</dd>
                    </div>
                  ))}
                </dl>
                <p className="border-t pt-2 text-[11px] text-muted-foreground">
                  Combine filters, e.g.{" "}
                  <code className="rounded bg-muted px-1 py-0.5 font-mono text-[10px]">
                    label:VIP agent:me
                  </code>
                  . Plain text matches the contact name or phone.
                </p>
              </PopoverContent>
            </Popover>
          </div>
        </div>

        {pinnedConversations.length > 0 && (
          <div
            className="max-h-[40%] shrink-0 overflow-y-auto border-b bg-muted/20"
            data-testid="pinned-conversations"
          >
            <p className="sticky top-0 z-10 flex items-center gap-1 border-b bg-muted/95 px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground backdrop-blur">
              <Pin className="h-3 w-3" />
              Pinned
            </p>
            {pinnedConversations.map(renderConversationRow)}
          </div>
        )}

        <ScrollArea className="min-h-0 flex-1">
          {whapiChannels.length === 0 ? (
            <div className="space-y-2 p-4 text-sm text-muted-foreground">
              <p>No QR channels yet.</p>
              <Link href="/channels" className="text-primary underline underline-offset-2">
                Create a channel
              </Link>
            </div>
          ) : chatsLoading ? (
            <p className="p-4 text-sm text-muted-foreground">Loading conversations…</p>
          ) : filteredConversations.length === 0 ? (
            <p className="p-4 text-sm text-muted-foreground">
              {search.trim()
                ? `No conversations match "${search.trim()}".`
                : filter === "all"
                  ? "No open conversations. New incoming messages will appear here."
                  : filter === "unread"
                    ? "No unread conversations."
                    : filter === "resolved"
                      ? "No resolved conversations yet."
                      : filter === "groups"
                        ? "No group conversations yet."
                        : filter === "mine"
                          ? "No conversations assigned to you."
                          : "No unassigned conversations."}
            </p>
          ) : (
            <>
              {otherConversations.map(renderConversationRow)}
              {hasMoreConversations && (
                <div className="flex justify-center border-t p-3">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => fetchMoreConversations()}
                    disabled={isFetchingMoreConversations}
                    data-testid="button-inbox-load-more"
                  >
                    {isFetchingMoreConversations ? (
                      <>
                        <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                        Loading…
                      </>
                    ) : (
                      "Load more"
                    )}
                  </Button>
                </div>
              )}
            </>
          )}
        </ScrollArea>

        {selectionMode && (
          <div
            className="absolute inset-x-2 bottom-2 z-20 flex flex-wrap items-center gap-1.5 rounded-lg border bg-popover p-2 shadow-md"
            data-testid="bulk-action-bar"
          >
            <span className="px-1 text-xs font-semibold tabular-nums">
              {allSelected ? `All ${selectedChatIds.size} selected` : `${selectedChatIds.size} selected`}
            </span>
            {!allSelected && (
              <Button
                variant="outline"
                size="sm"
                className="h-7 gap-1 px-2 text-xs"
                onClick={selectAll}
                data-testid="bulk-select-all"
              >
                <ListChecks className="h-3.5 w-3.5" />
                Select all
              </Button>
            )}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 gap-1 px-2 text-xs"
                  disabled={bulkActionMutation.isPending}
                  data-testid="bulk-assign-agent"
                >
                  <UserRound className="h-3.5 w-3.5" />
                  Assign
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                className="max-h-72 w-80 max-w-[calc(100vw-2rem)] overflow-y-auto"
              >
                {assignees.map((assignee) => (
                  <DropdownMenuItem
                    key={assignee.id}
                    title={agentOptionLabel(assignee)}
                    onSelect={() => bulkActionMutation.mutate({ action: "assign", targetId: assignee.id })}
                  >
                    <AssigneeMenuLabel assignee={assignee} />
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
            {departmentsEnabled && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-7 gap-1 px-2 text-xs"
                    disabled={bulkActionMutation.isPending}
                    data-testid="bulk-assign-department"
                  >
                    <Tag className="h-3.5 w-3.5" />
                    Department
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="max-h-72 overflow-y-auto">
                  {departments.map((department) => (
                    <DropdownMenuItem
                      key={department.id}
                      onSelect={() =>
                        bulkActionMutation.mutate({ action: "assign_department", targetId: department.id })
                      }
                    >
                      {branchesEnabled
                        ? departmentOptionLabel(department.name, department.branchName)
                        : department.name}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            {branchesEnabled && branches.length > 0 && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-7 gap-1 px-2 text-xs"
                    disabled={bulkActionMutation.isPending}
                    data-testid="bulk-assign-branch"
                  >
                    <GitBranch className="h-3.5 w-3.5" />
                    Branch
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="max-h-72 overflow-y-auto">
                  {branchesForSelectedFilter.map((branch) => (
                    <DropdownMenuItem
                      key={branch.id}
                      onSelect={() =>
                        bulkActionMutation.mutate({ action: "assign_branch", targetId: branch.id })
                      }
                    >
                      Branch: {branch.name}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 gap-1 px-2 text-xs"
                  disabled={bulkActionMutation.isPending}
                  data-testid="bulk-apply-label"
                >
                  <Tag className="h-3.5 w-3.5" />
                  Label
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="max-h-72 overflow-y-auto">
                {allLabels.length === 0 ? (
                  <div className="px-2 py-1.5 text-xs text-muted-foreground">No labels yet.</div>
                ) : (
                  allLabels.map((label) => (
                    <DropdownMenuItem
                      key={label.id}
                      onSelect={() => bulkActionMutation.mutate({ action: "apply_label", labelId: label.id })}
                    >
                      <span
                        className="mr-2 inline-block h-2.5 w-2.5 shrink-0 rounded-full border"
                        style={{
                          backgroundColor: labelColorFor(label.color).bg,
                          borderColor: labelColorFor(label.color).border,
                        }}
                      />
                      {label.name}
                    </DropdownMenuItem>
                  ))
                )}
              </DropdownMenuContent>
            </DropdownMenu>
            {filter === "resolved" ? (
              <Button
                variant="outline"
                size="sm"
                className="h-7 gap-1 px-2 text-xs"
                onClick={() => bulkActionMutation.mutate({ action: "unresolve" })}
                disabled={bulkActionMutation.isPending}
                data-testid="bulk-unresolve"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Unresolve
              </Button>
            ) : (
              <Button
                variant="outline"
                size="sm"
                className="h-7 gap-1 px-2 text-xs"
                onClick={() => bulkActionMutation.mutate({ action: "resolve" })}
                disabled={bulkActionMutation.isPending}
                data-testid="bulk-resolve"
              >
                <CheckCircle2 className="h-3.5 w-3.5" />
                Resolve
              </Button>
            )}
            <Button
              variant="outline"
              size="sm"
              className="h-7 gap-1 px-2 text-xs"
              onClick={() => bulkActionMutation.mutate({ action: "unassign" })}
              disabled={bulkActionMutation.isPending}
              data-testid="bulk-unassign"
            >
              <UserRound className="h-3.5 w-3.5" />
              Unassign
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="h-7 w-7 shrink-0"
              onClick={clearSelection}
              aria-label="Clear selection"
              data-testid="bulk-clear"
            >
              <X className="h-4 w-4" />
            </Button>
          </div>
        )}
        </Card>
      </div>

      {/* Chat window */}
      <Card className={cn(
        "flex min-h-0 min-w-0 flex-col overflow-hidden",
        isBelowLg && !selectedPhone && "hidden"
      )}>
        {!selectedPhone ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-muted-foreground">
            <MessageSquare className="h-10 w-10" />
            <p className="text-sm">Select a conversation to view messages.</p>
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-3 border-b p-3">
              <Button
                variant="ghost"
                size="icon"
                className="h-8 w-8 shrink-0 lg:hidden"
                onClick={() => setSelectedPhone(null)}
                title="Back to conversations"
                aria-label="Back to conversations"
                data-testid="button-inbox-back"
              >
                <ChevronLeft className="h-4 w-4" />
              </Button>
              <ContactAvatar
                name={selectedConversation?.contactName ?? null}
                phone={selectedPhone}
                src={selectedConversation?.profilePicUrl ?? null}
                className="h-9 w-9 text-sm"
              />
              <div className="mr-4 min-w-[140px] flex-1">
                <p
                  className="max-w-[200px] truncate font-medium sm:max-w-[260px]"
                  title={
                    selectedConversation
                      ? displayName(selectedConversation)
                      : `+${selectedPhone}`
                  }
                  data-testid="chat-header-name"
                >
                  {selectedConversation
                    ? displayName(selectedConversation)
                    : `+${selectedPhone}`}
                </p>
                <p className="flex min-w-0 items-center gap-1 truncate text-xs text-muted-foreground">
                  <span className="truncate">+{selectedPhone}</span>
                  {selectedConversation && (
                    <>
                      <span className="shrink-0">·</span>
                      <span className="truncate">
                        {selectedConversation.assignedToName ??
                          selectedConversation.departmentName ??
                          selectedConversation.branchName ??
                          "Unassigned"}
                      </span>
                      <span className="shrink-0">·</span>
                      <span
                        className={cn(
                          selectedConversation.status === "resolved" && "text-emerald-600"
                        )}
                      >
                        {selectedConversation.status === "resolved" ? "Resolved" : "Open"}
                      </span>
                    </>
                  )}
                </p>
                {selectedLabels.length > 0 && (
                  <div className="mt-1 flex flex-wrap gap-1">
                    {selectedLabels.map((label) => (
                      <button
                        key={label.id}
                        type="button"
                        onClick={() => toggleLabel(label.id)}
                        disabled={applyLabelsMutation.isPending}
                        title={`Remove "${label.name}"`}
                        className="group inline-flex max-w-[140px] items-center gap-1 truncate rounded-full border px-2 py-0.5 text-[10px] font-medium transition-opacity hover:opacity-80"
                        style={{
                          backgroundColor: labelColorFor(label.color).bg,
                          color: labelColorFor(label.color).text,
                          borderColor: labelColorFor(label.color).border,
                        }}
                        data-testid={`chat-label-chip-${label.id}`}
                      >
                        <span className="truncate">{label.name}</span>
                        <X className="h-3 w-3 shrink-0 opacity-70 group-hover:opacity-100" />
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-1.5" data-testid="chat-header-actions">
                {selectedConversation?.isGroup && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-8 gap-1 px-2 text-xs"
                    onClick={() => setMembersOpen(true)}
                    data-testid="button-chat-members"
                  >
                    <Users className="h-3.5 w-3.5" />
                    Members
                  </Button>
                )}
                <Popover open={labelsOpen} onOpenChange={setLabelsOpen}>
                  <PopoverTrigger asChild>
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-8 gap-1 px-2 text-xs"
                      data-testid="button-chat-labels"
                    >
                      <Tag className="h-3.5 w-3.5" />
                      Labels
                      {selectedLabels.length > 0 && (
                        <Badge variant="secondary" className="ml-1 h-4 px-1 text-[10px]">
                          {selectedLabels.length}
                        </Badge>
                      )}
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent align="end" className="w-64 p-0">
                    <div className="max-h-64 overflow-y-auto p-2">
                      {allLabels.length === 0 ? (
                        <p className="px-1 py-2 text-xs text-muted-foreground">
                          No labels yet. Create one below.
                        </p>
                      ) : (
                        allLabels.map((label) => {
                          const checked = selectedLabelIds.has(label.id);
                          return (
                            <div
                              key={label.id}
                              className="flex items-center gap-1 rounded px-1 py-0.5 hover:bg-accent"
                            >
                              <button
                                type="button"
                                onClick={() => toggleLabel(label.id)}
                                disabled={applyLabelsMutation.isPending}
                                className="flex min-w-0 flex-1 items-center gap-2 rounded px-1 py-1 text-left text-sm"
                                data-testid={`label-option-${label.id}`}
                              >
                                <span
                                  className="flex h-4 w-4 shrink-0 items-center justify-center rounded border"
                                  style={
                                    checked
                                      ? { backgroundColor: "#0369A1", borderColor: "#0369A1" }
                                      : undefined
                                  }
                                >
                                  {checked && <Check className="h-3 w-3 text-white" />}
                                </span>
                                <span
                                  className="h-2.5 w-2.5 shrink-0 rounded-full border"
                                  style={{
                                    backgroundColor: labelColorFor(label.color).bg,
                                    borderColor: labelColorFor(label.color).border,
                                  }}
                                />
                                <span className="flex-1 truncate">{label.name}</span>
                                <span className="text-[10px] text-muted-foreground">
                                  {label.chatCount}
                                </span>
                              </button>
                              {canDeleteLabels && (
                                <button
                                  type="button"
                                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-destructive"
                                  title="Delete label"
                                  aria-label={`Delete ${label.name}`}
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    if (confirm(`Delete "${label.name}"? This removes it from all conversations.`)) {
                                      deleteLabelMutation.mutate(label.id);
                                    }
                                  }}
                                  data-testid={`label-delete-${label.id}`}
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              )}
                            </div>
                          );
                        })
                      )}
                    </div>
                    <div className="border-t p-2">
                      <div className="flex items-center gap-1.5">
                        <Input
                          value={newLabelName}
                          onChange={(event) => setNewLabelName(event.target.value)}
                          placeholder="New label"
                          maxLength={50}
                          className="h-8 text-xs"
                          onKeyDown={(event) => {
                            if (event.key === "Enter") {
                              event.preventDefault();
                              if (newLabelName.trim()) createLabelMutation.mutate();
                            }
                          }}
                          data-testid="input-new-label"
                        />
                        <Button
                          size="sm"
                          className="h-8 px-2"
                          onClick={() => createLabelMutation.mutate()}
                          disabled={!newLabelName.trim() || createLabelMutation.isPending}
                          aria-label="Create label"
                          data-testid="button-create-label"
                        >
                          <Plus className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                      <div className="mt-2 flex flex-wrap gap-1">
                        {LABEL_COLORS.map((color) => (
                          <button
                            key={color.bg}
                            type="button"
                            onClick={() => setNewLabelColor(color.bg)}
                            aria-label={`Label color ${color.bg}`}
                            className={cn(
                              "h-5 w-5 rounded-full border",
                              newLabelColor === color.bg
                                ? "ring-2 ring-primary ring-offset-1"
                                : "hover:scale-110"
                            )}
                            style={{ backgroundColor: color.bg, borderColor: color.border }}
                          />
                        ))}
                      </div>
                    </div>
                  </PopoverContent>
                </Popover>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-8 max-w-[190px] gap-1 px-2 text-xs"
                      disabled={assignMutation.isPending || !selectedConversation}
                      data-testid="select-chat-assignee"
                      title={selectedConversationLabel}
                    >
                      {selectedConversation?.assignedToName ? (
                        <UserInitialsBadge
                          id={selectedConversation.assignedTo}
                          name={selectedConversation.assignedToName}
                          color={selectedConversation.assignedToColor}
                          className="h-5 w-5 text-[9px]"
                        />
                      ) : (
                        <UserRound className="h-3.5 w-3.5 shrink-0 opacity-70" />
                      )}
                      <span className="truncate">{selectedConversationLabel}</span>
                      <ChevronDown className="h-3 w-3 shrink-0 opacity-60" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent
                    align="start"
                    className="max-h-80 w-80 max-w-[calc(100vw-2rem)] overflow-y-auto"
                  >
                    <DropdownMenuLabel className="text-xs text-muted-foreground">
                      Agents
                    </DropdownMenuLabel>
                    {selectedConversation?.assignedTo != null &&
                      !assigneeIds.has(selectedConversation.assignedTo) && (
                        <DropdownMenuItem disabled>
                          <span className="text-muted-foreground">
                            {selectedConversation.assignedToName ?? "Former agent"} (former)
                          </span>
                        </DropdownMenuItem>
                      )}
                    {assignees.map((assignee) => (
                      <DropdownMenuItem
                        key={assignee.id}
                        title={agentOptionLabel(assignee)}
                        onSelect={() =>
                          assignMutation.mutate({
                            assignedTo: assignee.id,
                            departmentId: null,
                            branchId: null,
                          })
                        }
                      >
                        <AssigneeMenuLabel assignee={assignee} />
                        {(assignee.pendingCount ?? 0) > 0 && (
                          <span className="ml-2 shrink-0 rounded-full bg-slate-100 px-1.5 text-[10px] font-medium text-slate-600">
                            {assignee.pendingCount}
                          </span>
                        )}
                      </DropdownMenuItem>
                    ))}
                    {departmentsEnabled && (
                      <>
                        <DropdownMenuSeparator />
                        <DropdownMenuLabel className="text-xs text-muted-foreground">
                          Departments
                        </DropdownMenuLabel>
                        {departmentsForSelectedChannel.map((department) => (
                          <DropdownMenuItem
                            key={department.id}
                            disabled={selectedConversation?.isGroup}
                            onSelect={() =>
                              assignMutation.mutate({
                                departmentId: department.id,
                                assignedTo: null,
                                branchId: null,
                              })
                            }
                          >
                            <span className="min-w-0 flex-1 truncate">
                              {branchesEnabled
                                ? departmentOptionLabel(department.name, department.branchName)
                                : department.name}
                            </span>
                            {(department.pendingCount ?? 0) > 0 && (
                              <span className="ml-2 shrink-0 rounded-full bg-slate-100 px-1.5 text-[10px] font-medium text-slate-600">
                                {department.pendingCount}
                              </span>
                            )}
                          </DropdownMenuItem>
                        ))}
                      </>
                    )}
                    {branchesEnabled && branchesForSelectedChannel.length > 0 && (
                      <>
                        <DropdownMenuSeparator />
                        <DropdownMenuLabel className="text-xs text-muted-foreground">
                          Branches
                        </DropdownMenuLabel>
                        {branchesForSelectedChannel.map((branch) => (
                          <DropdownMenuItem
                            key={branch.id}
                            onSelect={() =>
                              assignMutation.mutate({
                                branchId: branch.id,
                                departmentId: null,
                                assignedTo: null,
                              })
                            }
                          >
                            <span className="min-w-0 flex-1 truncate">
                              Branch: {branch.name}
                            </span>
                            {(branch.pendingCount ?? 0) > 0 && (
                              <span className="ml-2 shrink-0 rounded-full bg-slate-100 px-1.5 text-[10px] font-medium text-slate-600">
                                {branch.pendingCount}
                              </span>
                            )}
                          </DropdownMenuItem>
                        ))}
                      </>
                    )}
                    <DropdownMenuSeparator />
                    <DropdownMenuLabel className="text-xs text-muted-foreground">
                      Unassigned
                    </DropdownMenuLabel>
                    <DropdownMenuItem
                      onSelect={() =>
                        assignMutation.mutate({
                          assignedTo: null,
                          departmentId: null,
                          branchId: null,
                        })
                      }
                    >
                      <span className="text-muted-foreground">Unassigned</span>
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
                {selectedConversation?.status === "resolved" ? (
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-8 gap-1 px-2 text-xs"
                    onClick={() => statusMutation.mutate("open")}
                    disabled={statusMutation.isPending}
                    data-testid="button-chat-reopen"
                  >
                    {statusMutation.isPending ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <RotateCcw className="h-3.5 w-3.5" />
                    )}
                    Reopen
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    className="h-8 gap-1 px-2 text-xs"
                    onClick={() => statusMutation.mutate("resolved")}
                    disabled={statusMutation.isPending}
                    data-testid="button-chat-resolve"
                  >
                    {statusMutation.isPending ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <CheckCircle2 className="h-3.5 w-3.5" />
                    )}
                    Resolve
                  </Button>
                )}
                <Button
                  variant="outline"
                  size="sm"
                  className="h-8 gap-1 px-2 text-xs"
                  onClick={handleLoadMore}
                  disabled={loadMoreMutation.isPending || !messagesData?.hasMore}
                  title="Fetch older messages for this chat"
                  data-testid="button-inbox-load-more"
                >
                  {loadMoreMutation.isPending ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <History className="h-3.5 w-3.5" />
                  )}
                  Load More
                </Button>
                <Button
                  variant="outline"
                  size="icon"
                  className="h-8 w-8"
                  onClick={() => {
                    setMarkUnreadDraft(false);
                    setChatSettingsOpen(true);
                  }}
                  title="Chat settings"
                  aria-label="Chat settings"
                  data-testid="button-chat-settings"
                >
                  <Settings className="h-4 w-4" />
                </Button>
              </div>
            </div>

            {selectedConversation?.status === "resolved" && (
              <div className="flex items-center justify-between gap-2 border-b bg-emerald-50 px-4 py-2 text-xs text-emerald-900 dark:bg-emerald-950/30 dark:text-emerald-200">
                <span className="flex items-center gap-1.5">
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  This conversation is resolved.
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-xs"
                  onClick={() => statusMutation.mutate("open")}
                  disabled={statusMutation.isPending}
                >
                  Reopen
                </Button>
              </div>
            )}

            {pinnedMessage && (
              <button
                type="button"
                onClick={() => scrollToMessage(pinnedMessage.id)}
                className="flex w-full items-center gap-2 border-b bg-amber-50/70 px-3 py-2 text-left transition-colors hover:bg-amber-100/70 dark:bg-amber-950/20 dark:hover:bg-amber-950/30"
                title="Jump to the pinned message"
                data-testid="pinned-message-banner"
              >
                <Pin className="h-3.5 w-3.5 shrink-0 fill-amber-500 text-amber-600" />
                <div className="min-w-0 flex-1">
                  <p className="text-[10px] font-semibold uppercase tracking-wide text-amber-700 dark:text-amber-300">
                    Pinned message
                  </p>
                  <p className="truncate text-xs text-amber-900/90 dark:text-amber-100/90">
                    {pinnedPreview || "Attachment"}
                  </p>
                </div>
                <ChevronDown className="h-4 w-4 shrink-0 text-amber-700 dark:text-amber-300" />
              </button>
            )}

            <div
              ref={messagesContainerRef}
              onScroll={handleMessagesScroll}
              className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden bg-muted/20"
            >
              {messagesLoading ? (
                <p className="p-4 text-sm text-muted-foreground">Loading messages…</p>
              ) : messages.length === 0 ? (
                <p className="p-4 text-sm text-muted-foreground">
                  No messages stored for this chat. Click Sync to re-sync the whole
                  channel from WhatsApp.
                </p>
              ) : (
                <div ref={messagesContentRef} className="space-y-2 p-4">
                  {messages.map((message) => {
                    const outbound = message.direction === "out";
                    const isPrivate = message.isPrivate === true;
                    const isCall = (message.messageType || "").toLowerCase() === "call";
                    const isSystem = (message.messageType || "").toLowerCase() === "system";
                    const isSticker =
                      (message.mediaType || message.messageType || "").toLowerCase() === "sticker";
                    const isMedia = Boolean(
                      message.mediaUrl || message.mediaId || message.mediaType
                    );
                    const hasCard = Boolean(
                      message.payload &&
                        (message.payload.location ||
                          message.payload.liveLocation ||
                          message.payload.poll ||
                          message.payload.contact ||
                          message.payload.contacts ||
                          message.payload.event ||
                          message.payload.product ||
                          message.payload.catalog ||
                          message.payload.order)
                    );

                    // Collapsed live-location updates render only once.
                    if (liveLocationGroups.hidden.has(message.id)) return null;

                    // Call events render as a centered system row, not a bubble.
                    if (isCall && !isPrivate) {
                      return (
                        <div
                          key={message.id}
                          className="flex justify-center"
                          data-testid={`chat-message-${message.id}`}
                        >
                          <CallRow
                            label={message.content}
                            video={message.payload?.call?.videoCall}
                            at={messageTime(message.createdAt)}
                          />
                        </div>
                      );
                    }

                    // Poll-vote / event-RSVP notifications render as a centered
                    // system pill (the actual poll/event card stays where it was).
                    if (isSystem) {
                      return (
                        <div
                          key={message.id}
                          className="flex justify-center"
                          data-testid={`chat-message-${message.id}`}
                        >
                          <div
                            className="inline-flex max-w-[90%] items-center gap-2 rounded-full px-3 py-1 text-xs text-slate-500"
                            data-testid="system-message-row"
                          >
                            <span className="break-words text-center font-medium">
                              {message.content}
                            </span>
                            <span className="text-[10px] tabular-nums opacity-70">
                              {messageTime(message.createdAt)}
                            </span>
                          </div>
                        </div>
                      );
                    }

                    return (
                      <div
                        key={message.id}
                        id={message.id > 0 ? `inbox-message-${message.id}` : undefined}
                        className={cn(
                          "group flex items-center gap-1.5",
                          isPrivate || !outbound ? "justify-start" : "justify-end"
                        )}
                        data-testid={`chat-message-${message.id}`}
                      >
                        {outbound && !isPrivate && message.status === "failed" && (
                          <span
                            className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-red-500/10 text-red-500"
                            title={message.failureReason || "Message failed to send"}
                            aria-label={message.failureReason || "Message failed to send"}
                            data-testid={`message-failed-${message.id}`}
                          >
                            <AlertCircle className="h-4 w-4" />
                          </span>
                        )}
                        <div
                          className={cn(
                            "relative max-w-[65%] rounded-2xl text-sm transition-shadow",
                            isSticker ? "p-0 shadow-none" : "px-4 py-3 shadow-sm",
                            isPrivate
                              ? "rounded-bl-md border border-amber-200 bg-amber-100 text-amber-900 shadow-none dark:border-amber-700 dark:bg-amber-900/30 dark:text-amber-100"
                              : isSticker
                                ? ""
                                : outbound
                                  ? "rounded-br-md bg-[#DCF5FF] text-sky-900 shadow-sm"
                                  : "rounded-bl-md border bg-slate-100 text-slate-800 shadow-sm",
                            highlightMessageId === message.id &&
                              "ring-2 ring-amber-400 ring-offset-2 ring-offset-background"
                          )}
                        >
                          {isPrivate && (
                            <div className="mb-0.5 flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wide text-amber-700 dark:text-amber-300">
                              <StickyNote className="h-3 w-3" />
                              Private Note
                            </div>
                          )}
                          {!outbound && !isPrivate && selectedConversation?.isGroup && (
                            <p
                              className={cn(
                                "mb-0.5 flex items-center gap-1 text-xs font-semibold",
                                "text-emerald-600 dark:text-emerald-400"
                              )}
                              data-testid={`message-sender-${message.id}`}
                            >
                              <UserRound className="h-3 w-3 shrink-0 opacity-70" />
                              {message.contactName?.trim() ||
                                (message.payload?.sender?.phone
                                  ? `+${message.payload.sender.phone}`
                                  : "Unknown")}
                            </p>
                          )}
                          {outbound && !isPrivate && message.sender !== "bot" && message.senderName && (
                            <p
                              className="mb-0.5 flex items-center justify-end gap-1 text-[10px] font-medium text-sky-900/70"
                              data-testid={`message-sender-name-${message.id}`}
                            >
                              <UserRound className="h-3 w-3 shrink-0 opacity-70" />
                              {message.senderName}
                            </p>
                          )}
                          {message.id > 0 && (
                            <div className="absolute right-1 top-1 z-10">
                              <DropdownMenu>
                                <DropdownMenuTrigger asChild>
                                  <Button
                                    variant="ghost"
                                    size="icon"
                                    className={cn(
                                      "flex h-6 w-6 items-center justify-center rounded-full bg-transparent p-0 opacity-60 shadow-none transition-opacity hover:opacity-100 focus-visible:opacity-100",
                                      isPrivate
                                        ? "text-amber-700 hover:bg-amber-900/10 dark:text-amber-300"
                                        : outbound
                                          ? "text-sky-900 hover:bg-sky-900/10"
                                          : "text-muted-foreground hover:bg-foreground/10 hover:text-foreground"
                                    )}
                                    title="Message actions"
                                    aria-label="Message actions"
                                    data-testid={`message-actions-${message.id}`}
                                  >
                                    <ChevronDown className="h-3.5 w-3.5" />
                                  </Button>
                                </DropdownMenuTrigger>
                                <DropdownMenuContent
                                  align="end"
                                  className="w-44"
                                >
                                  {outbound && isEditable(message) && (
                                    <DropdownMenuItem onClick={() => startEdit(message)}>
                                      <Pencil />
                                      Edit
                                    </DropdownMenuItem>
                                  )}
                                  {!isPrivate && (
                                    <>
                                      <DropdownMenuItem
                                        onClick={() => {
                                          setForwardMessage(message);
                                          setForwardTo("");
                                        }}
                                      >
                                        <Forward />
                                        Forward
                                      </DropdownMenuItem>
                                      <DropdownMenuSub>
                                        <DropdownMenuSubTrigger>
                                          <Smile />
                                          React
                                        </DropdownMenuSubTrigger>
                                        <DropdownMenuSubContent className="w-auto p-1.5">
                                          <div className="flex items-center gap-0.5">
                                            {QUICK_REACTIONS.map((emoji) => (
                                              <button
                                                key={emoji}
                                                type="button"
                                                className="rounded p-1 text-lg leading-none hover:bg-accent"
                                                onClick={() =>
                                                  runMessageAction(message, "react", { emoji })
                                                }
                                              >
                                                {emoji}
                                              </button>
                                            ))}
                                            {message.reaction && (
                                              <button
                                                type="button"
                                                className="ml-1 rounded px-2 py-1 text-xs hover:bg-accent"
                                                onClick={() =>
                                                  runMessageAction(message, "react", { emoji: "" })
                                                }
                                              >
                                                Remove
                                              </button>
                                            )}
                                          </div>
                                        </DropdownMenuSubContent>
                                      </DropdownMenuSub>
                                      <DropdownMenuItem
                                        onClick={() =>
                                          runMessageAction(message, "star", {
                                            value: !message.starred,
                                          })
                                        }
                                      >
                                        <Star
                                          className={cn(
                                            message.starred && "fill-yellow-400 text-yellow-500"
                                          )}
                                        />
                                        {message.starred ? "Unstar" : "Star"}
                                      </DropdownMenuItem>
                                      <DropdownMenuItem
                                        onClick={() =>
                                          runMessageAction(message, "pin", {
                                            value: !message.pinned,
                                          })
                                        }
                                      >
                                        <Pin
                                          className={cn(
                                            message.pinned && "fill-blue-400 text-blue-500"
                                          )}
                                        />
                                        {message.pinned ? "Unpin" : "Pin"}
                                      </DropdownMenuItem>
                                    </>
                                  )}
                                  <DropdownMenuItem
                                    className="text-red-500 focus:text-red-500"
                                    onClick={() => {
                                      if (
                                        confirm(
                                          isPrivate
                                            ? "Delete this private note?"
                                            : "Delete this message for everyone? This cannot be undone."
                                        )
                                      ) {
                                        runMessageAction(message, "delete");
                                      }
                                    }}
                                  >
                                    <Trash2 />
                                    Delete
                                  </DropdownMenuItem>
                                </DropdownMenuContent>
                              </DropdownMenu>
                            </div>
                          )}
                          <MediaAttachment
                            message={message}
                            outbound={outbound}
                            onMediaLoad={handleMediaLoad}
                          />
                          <MessagePayloadCards
                            message={message}
                            outbound={outbound}
                            liveLocationUpdates={liveLocationGroups.updates.get(message.id)}
                            onViewParticipants={openEventViewer}
                            onEditEvent={outbound ? openEventEditor : undefined}
                          />
                          {message.payload?.quoted && (
                            <div
                              className={cn(
                                "mb-1 border-l-2 pl-2 text-xs",
                                outbound
                                  ? "border-sky-900/40 text-sky-900/80"
                                  : "border-muted-foreground/40 text-muted-foreground"
                              )}
                            >
                              <p className="line-clamp-2 whitespace-pre-wrap break-words">
                                {message.payload.quoted.text}
                              </p>
                            </div>
                          )}
                          {message.payload?.header && (
                            <p
                              className={cn(
                                "mb-0.5 font-semibold",
                                outbound ? "text-sky-900" : "text-foreground"
                              )}
                            >
                              {message.payload.header}
                            </p>
                          )}
                          {message.content &&
                            !MEDIA_PLACEHOLDER.test(message.content) &&
                            // WHAPI echoes the file name as the caption for some
                            // documents; never render that redundant text next to
                            // the attachment.
                            !(isMedia && message.content === message.mediaFileName) &&
                            !hasCard && (
                              <p
                                className={cn(
                                  "whitespace-pre-wrap break-words",
                                  message.id > 0 && "pr-8"
                                )}
                              >
                                {renderMentions(message.content)}
                              </p>
                            )}
                          {message.reaction && (
                            <span
                              className={cn(
                                "absolute -bottom-2.5 z-10 inline-flex items-center rounded-full border bg-white px-1.5 py-0.5 text-xs shadow-md",
                                outbound ? "right-2" : "left-2"
                              )}
                              title="Reaction"
                              data-testid={`message-reaction-${message.id}`}
                            >
                              {message.reaction}
                            </span>
                          )}
                          {message.payload?.buttons && message.payload.buttons.length > 0 && (
                            <div className="mt-2 flex flex-wrap gap-1.5">
                              {message.payload.buttons.map((button, index) => (
                                <span
                                  key={`${button.id}-${index}`}
                                  className={cn(
                                    "rounded-md border px-2.5 py-1 text-xs",
                                    outbound
                                      ? "border-sky-900/40 text-sky-900"
                                      : "border-border bg-muted/40"
                                  )}
                                >
                                  {button.text}
                                </span>
                              ))}
                            </div>
                          )}
                          {message.payload?.sections && message.payload.sections.length > 0 && (
                            <div className="mt-2 space-y-2">
                              {message.payload.sections.map((section, sectionIndex) => (
                                <div key={sectionIndex}>
                                  {section.title && (
                                    <p
                                      className={cn(
                                        "text-xs font-medium",
                                        outbound ? "text-sky-900/90" : "text-muted-foreground"
                                      )}
                                    >
                                      {section.title}
                                    </p>
                                  )}
                                  <ul className="mt-1 space-y-1">
                                    {section.rows.map((row, rowIndex) => (
                                      <li
                                        key={rowIndex}
                                        className={cn(
                                          "flex items-center justify-between gap-2 rounded-md border px-2 py-1",
                                          outbound ? "border-sky-900/30" : "border-border"
                                        )}
                                      >
                                        <span className="text-xs font-medium">{row.title}</span>
                                        {row.description && (
                                          <span
                                            className={cn(
                                              "text-[10px]",
                                              outbound ? "text-sky-900/70" : "text-muted-foreground"
                                            )}
                                          >
                                            {row.description}
                                          </span>
                                        )}
                                      </li>
                                    ))}
                                  </ul>
                                </div>
                              ))}
                            </div>
                          )}
                          {message.payload?.footer && (
                            <p
                              className={cn(
                                "mt-1.5 text-[10px]",
                                outbound ? "text-sky-900/60" : "text-muted-foreground"
                              )}
                            >
                              {message.payload.footer}
                            </p>
                          )}
                          <div
                            className={cn(
                              "mt-1.5 flex items-center justify-end gap-1 text-[10px] leading-none",
                              isSticker
                                ? "text-muted-foreground"
                                : outbound
                                  ? "text-sky-900/70"
                                  : "text-muted-foreground"
                            )}
                          >
                            <span>{messageTime(message.createdAt)}</span>
                            {outbound && !isPrivate && <MessageReceipt status={message.status} />}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="border-t p-3">
              {attachment && (
                <div className="mb-2 flex items-center gap-2 rounded-md border p-2">
                  {attachment.mediaType === "image" || attachment.mediaType === "sticker" ? (
                    <img
                      src={attachment.dataUrl}
                      alt="attachment"
                      className="h-14 w-14 rounded object-cover"
                    />
                  ) : attachment.mediaType === "video" ? (
                    <video
                      src={attachment.dataUrl}
                      className="h-14 w-14 rounded object-cover"
                      muted
                    />
                  ) : attachment.mediaType === "audio" ? (
                    <Mic className="h-8 w-8 shrink-0 text-muted-foreground" />
                  ) : (
                    <FileText className="h-8 w-8 shrink-0 text-muted-foreground" />
                  )}
                  <span className="min-w-0 flex-1 truncate text-xs">{attachment.fileName}</span>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7 shrink-0"
                    onClick={() => setAttachment(null)}
                    aria-label="Remove attachment"
                  >
                    <X className="h-4 w-4" />
                  </Button>
                </div>
              )}
              <div className="mb-2 flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => {
                    setNoteMode(false);
                    setAttachment(null);
                  }}
                  className={cn(
                    "flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition-colors",
                    !noteMode
                      ? "bg-primary text-primary-foreground"
                      : "text-muted-foreground hover:bg-accent"
                  )}
                  data-testid="composer-tab-reply"
                >
                  <MessageSquare className="h-3.5 w-3.5" />
                  Reply
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setNoteMode(true);
                    setAttachment(null);
                    setAttachMenuOpen(false);
                  }}
                  className={cn(
                    "flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition-colors",
                    noteMode
                      ? "bg-amber-500 text-amber-950"
                      : "text-muted-foreground hover:bg-accent"
                  )}
                  data-testid="composer-tab-note"
                >
                  <StickyNote className="h-3.5 w-3.5" />
                  Note
                </button>
              </div>
              {editingMessage && (
                <div className="mb-2 flex items-center gap-2 rounded-md border bg-muted/60 px-2 py-1.5 text-xs">
                  <Pencil className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate text-muted-foreground">
                    Editing message
                  </span>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-6 w-6 shrink-0"
                    onClick={cancelEdit}
                    aria-label="Cancel editing"
                    data-testid="button-cancel-edit"
                  >
                    <X className="h-3.5 w-3.5" />
                  </Button>
                </div>
              )}
              <form
                className="flex items-end gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  handleSend();
                }}
              >
                <Popover open={emojiPickerOpen} onOpenChange={setEmojiPickerOpen}>
                  <PopoverTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon"
                      type="button"
                      aria-label="Emoji picker"
                      data-testid="button-inbox-emoji"
                    >
                      <Smile className="h-5 w-5" />
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent className="w-auto border-none p-0" align="start">
                    <Picker
                      data={data}
                      onEmojiSelect={handleEmojiSelect}
                      theme="auto"
                      previewPosition="none"
                    />
                  </PopoverContent>
                </Popover>
                {selectedConversation?.isGroup && !noteMode && (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        variant="ghost"
                        size="icon"
                        type="button"
                        aria-label="Mention a group member"
                        title="Mention"
                        data-testid="button-inbox-mention"
                      >
                        <AtSign className="h-5 w-5" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="start" side="top" className="max-h-72 overflow-y-auto">
                      {groupMembers.length === 0 ? (
                        <div className="px-2 py-1.5 text-xs text-muted-foreground">
                          No members to mention.
                        </div>
                      ) : (
                        groupMembers.map((member) => (
                          <DropdownMenuItem
                            key={member.id}
                            onSelect={() => insertMention(member)}
                          >
                            <UserRound className="mr-2 h-3.5 w-3.5 opacity-60" />
                            {member.name?.trim() ||
                              (member.phone ? `+${member.phone}` : member.id)}
                          </DropdownMenuItem>
                        ))
                      )}
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
                {!noteMode && (
                  <>
                    <Popover open={attachMenuOpen} onOpenChange={setAttachMenuOpen}>
                      <PopoverTrigger asChild>
                        <Button
                          variant="ghost"
                          size="icon"
                          type="button"
                          aria-label="Add attachment or more"
                          data-testid="button-inbox-attach"
                        >
                          <Plus className="h-5 w-5" />
                        </Button>
                      </PopoverTrigger>
                  <PopoverContent align="start" side="top" className="w-72 p-1.5">
                    <div className="grid grid-cols-2 gap-0.5">
                      <AttachMenuItem
                        icon={FileText}
                        label="Document"
                        testId="menu-inbox-attach-document"
                        onClick={() => {
                          setAttachMenuOpen(false);
                          pickFile(".pdf,.doc,.docx,.xls,.xlsx,.txt,.zip,.csv,.ppt,.pptx");
                        }}
                      />
                      <AttachMenuItem
                        icon={ImageIcon}
                        label="Photos & videos"
                        testId="menu-inbox-attach-photos"
                        onClick={() => {
                          setAttachMenuOpen(false);
                          pickFile("image/*,video/*");
                        }}
                      />
                      <AttachMenuItem
                        icon={Camera}
                        label="Camera"
                        testId="menu-inbox-attach-camera"
                        onClick={() => {
                          setAttachMenuOpen(false);
                          pickCamera();
                        }}
                      />
                      <AttachMenuItem
                        icon={Mic}
                        label="Audio"
                        testId="menu-inbox-attach-audio"
                        onClick={() => {
                          setAttachMenuOpen(false);
                          pickFile("audio/*");
                        }}
                      />
                    </div>
                    <div className="my-1 h-px bg-border" />
                    <div className="grid grid-cols-2 gap-0.5">
                      <AttachMenuItem
                        icon={UserRound}
                        label="Contact"
                        testId="menu-inbox-attach-contact"
                        onClick={() => {
                          setAttachMenuOpen(false);
                          setContactDialogOpen(true);
                        }}
                      />
                      <AttachMenuItem
                        icon={ListChecks}
                        label="Poll"
                        testId="menu-inbox-attach-poll"
                        onClick={() => {
                          setAttachMenuOpen(false);
                          setPollDialogOpen(true);
                        }}
                      />
                      <AttachMenuItem
                        icon={CalendarDays}
                        label="Event"
                        testId="menu-inbox-attach-event"
                        onClick={() => {
                          setAttachMenuOpen(false);
                          setEventDialogOpen(true);
                        }}
                      />
                      <AttachMenuItem
                        icon={MapPin}
                        label="Location"
                        testId="menu-inbox-attach-location"
                        onClick={() => {
                          setAttachMenuOpen(false);
                          setLocationDialogOpen(true);
                        }}
                      />
                    </div>
                    <div className="my-1 h-px bg-border" />
                    <div className="grid grid-cols-2 gap-0.5">
                      <AttachMenuItem
                        icon={Sticker}
                        label="New sticker"
                        testId="menu-inbox-attach-sticker"
                        onClick={() => {
                          setAttachMenuOpen(false);
                          pickFile("image/webp,image/png", "sticker");
                        }}
                      />
                      <AttachMenuItem
                        icon={ShoppingBag}
                        label="Catalog"
                        testId="menu-inbox-attach-catalog"
                        onClick={() => {
                          setAttachMenuOpen(false);
                          setCatalogDialogOpen(true);
                        }}
                      />
                    </div>
                    {user?.inboxAccess && (
                      <>
                        <div className="my-1 h-px bg-border" />
                        <AttachMenuItem
                          icon={MessageSquareText}
                          label="Quick Replies"
                          testId="menu-inbox-attach-quick-replies"
                          onClick={() => {
                            setAttachMenuOpen(false);
                            setQuickRepliesOpen(true);
                          }}
                        />
                      </>
                    )}
                    <div className="my-1 h-px bg-border" />
                    <AttachMenuItem
                      icon={LayoutTemplate}
                      label="Templates"
                      testId="menu-inbox-attach-templates"
                      onClick={() => {
                        setAttachMenuOpen(false);
                        setTemplatesOpen(true);
                      }}
                    />
                  </PopoverContent>
                </Popover>
                  </>
                )}
                <input
                  ref={fileInputRef}
                  type="file"
                  accept={fileAccept}
                  className="hidden"
                  onChange={handleFileSelect}
                />
                <input
                  ref={cameraInputRef}
                  type="file"
                  accept="image/*"
                  capture="environment"
                  className="hidden"
                  onChange={handleFileSelect}
                />
                <div className="relative min-w-0 flex-1">
                  {formatBar && (
                    <div
                      className="absolute bottom-[calc(100%+8px)] left-0 z-50 flex items-center gap-0.5 rounded-lg bg-zinc-900 p-1 text-white shadow-lg"
                      onMouseDown={(event) => event.preventDefault()}
                      data-testid="toolbar-format-selection"
                    >
                      <button
                        type="button"
                        className="flex h-7 w-7 items-center justify-center rounded hover:bg-white/15"
                        title="Bold"
                        aria-label="Bold"
                        onClick={() => applyFormatting("*", "*")}
                        data-testid="button-format-bold"
                      >
                        <Bold className="h-4 w-4" />
                      </button>
                      <button
                        type="button"
                        className="flex h-7 w-7 items-center justify-center rounded hover:bg-white/15"
                        title="Italic"
                        aria-label="Italic"
                        onClick={() => applyFormatting("_", "_")}
                        data-testid="button-format-italic"
                      >
                        <Italic className="h-4 w-4" />
                      </button>
                      <button
                        type="button"
                        className="flex h-7 w-7 items-center justify-center rounded hover:bg-white/15"
                        title="Strikethrough"
                        aria-label="Strikethrough"
                        onClick={() => applyFormatting("~", "~")}
                        data-testid="button-format-strikethrough"
                      >
                        <Strikethrough className="h-4 w-4" />
                      </button>
                      <button
                        type="button"
                        className="flex h-7 w-7 items-center justify-center rounded hover:bg-white/15"
                        title="Code"
                        aria-label="Code"
                        onClick={() => applyFormatting("```", "```")}
                        data-testid="button-format-code"
                      >
                        <Code className="h-4 w-4" />
                      </button>
                      <button
                        type="button"
                        className="flex h-7 w-7 items-center justify-center rounded hover:bg-white/15"
                        title="Quote"
                        aria-label="Quote"
                        onClick={applyQuote}
                        data-testid="button-format-quote"
                      >
                        <Quote className="h-4 w-4" />
                      </button>
                    </div>
                  )}
                  {quickReplyOpen && (
                    <div
                      className="absolute bottom-full left-0 z-50 mb-2 w-full overflow-hidden rounded-md border bg-popover text-popover-foreground shadow-md"
                      role="listbox"
                      data-testid="list-quick-replies"
                    >
                      {quickReplyMatches.map((reply, index) => (
                        <button
                          key={reply.id}
                          type="button"
                          role="option"
                          aria-selected={index === activeQuickReplyIndex}
                          onMouseDown={(event) => {
                            event.preventDefault();
                            applyQuickReply(reply);
                          }}
                          className={cn(
                            "flex w-full flex-col items-start gap-0.5 px-3 py-2 text-left",
                            index === activeQuickReplyIndex ? "bg-accent" : "hover:bg-accent/60"
                          )}
                          data-testid={`option-quick-reply-${reply.id}`}
                        >
                          <span className="font-mono text-xs font-semibold">/{reply.shortcut}</span>
                          <span className="line-clamp-1 text-xs text-muted-foreground">
                            {reply.content}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                  <Textarea
                    ref={textareaRef}
                    value={draft}
                    onChange={(event) => {
                      setDraft(event.target.value);
                      setFormatBar(null);
                      setQuickReplyIndex(0);
                      setQuickReplyDismissed(false);
                    }}
                    onSelect={updateFormatBar}
                    onMouseUp={updateFormatBar}
                    onKeyUp={updateFormatBar}
                    onScroll={() => setFormatBar(null)}
                    onBlur={() => setFormatBar(null)}
                    onKeyDown={(event) => {
                      if (quickReplyOpen) {
                        if (event.key === "ArrowDown") {
                          event.preventDefault();
                          setQuickReplyIndex(
                            (index) => (index + 1) % quickReplyMatches.length
                          );
                          return;
                        }
                        if (event.key === "ArrowUp") {
                          event.preventDefault();
                          setQuickReplyIndex(
                            (index) =>
                              (index - 1 + quickReplyMatches.length) %
                              quickReplyMatches.length
                          );
                          return;
                        }
                        if (event.key === "Escape") {
                          event.preventDefault();
                          setQuickReplyDismissed(true);
                          return;
                        }
                        if (event.key === "Enter" || event.key === "Tab") {
                          event.preventDefault();
                          applyQuickReply(quickReplyMatches[activeQuickReplyIndex]);
                          return;
                        }
                      }
                      if (event.key === "Enter") {
                        if (enterToSend) {
                          // Enter sends, Shift+Enter is a newline (default).
                          if (!event.shiftKey) {
                            event.preventDefault();
                            handleSend();
                          }
                        } else if (event.ctrlKey || event.metaKey) {
                          // Enter is a newline; Ctrl/Cmd+Enter sends.
                          event.preventDefault();
                          handleSend();
                        }
                      }
                    }}
                    placeholder={
                      noteMode
                        ? "Add an internal note…"
                        : attachment
                          ? "Add a caption…"
                          : "Type a message…  (type / for quick replies)"
                    }
                    rows={1}
                    className="max-h-32 min-h-[40px] w-full resize-none"
                    data-testid="textarea-inbox-message"
                  />
                </div>
                <Button
                  type="submit"
                  size={editingMessage ? "default" : "icon"}
                  disabled={(!draft.trim() && !attachment) || sendMutation.isPending}
                  aria-label={
                    editingMessage ? "Save edit" : noteMode ? "Save note" : "Send message"
                  }
                  className={cn(
                    editingMessage
                      ? "h-9 gap-1.5 px-3"
                      : noteMode && "bg-amber-500 text-amber-950 hover:bg-amber-400"
                  )}
                  data-testid="button-inbox-send"
                >
                  {sendMutation.isPending ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : editingMessage ? (
                    <>
                      <Pencil className="h-4 w-4" />
                      Save Edit
                    </>
                  ) : noteMode ? (
                    <StickyNote className="h-4 w-4" />
                  ) : (
                    <Send className="h-4 w-4" />
                  )}
                </Button>
              </form>
            </div>
          </>
        )}
      </Card>

      {/* Contact profile panel */}
      <Card className="hidden min-h-0 flex-col overflow-hidden lg:flex">
        {!selectedPhone ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-muted-foreground">
            <MessageSquare className="h-10 w-10" />
            <p className="text-sm">Select a conversation to view contact details.</p>
          </div>
        ) : (
          <div className="flex flex-1 flex-col overflow-hidden">
            <div className="flex flex-col items-center gap-1.5 border-b p-4 text-center">
              <ContactAvatar
                name={selectedConversation?.contactName ?? null}
                phone={selectedPhone}
                src={selectedConversation?.profilePicUrl ?? null}
                className="h-16 w-16 text-xl"
              />
              <p className="max-w-full truncate font-medium">
                {selectedConversation ? displayName(selectedConversation) : `+${selectedPhone}`}
              </p>
              <p className="flex items-center gap-1 text-xs text-muted-foreground">
                <Phone className="h-3 w-3" />+{selectedPhone}
              </p>
              <p className="max-w-full whitespace-pre-wrap break-words text-xs text-muted-foreground">
                {selectedConversation?.about ?? "No About set."}
              </p>
              <Button
                variant="ghost"
                size="sm"
                className="h-7 gap-1 px-2 text-xs"
                onClick={() => profileMutation.mutate()}
                disabled={profileMutation.isPending || !selectedChannelId}
                data-testid="button-refresh-profile"
              >
                {profileMutation.isPending ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5" />
                )}
                Refresh profile
              </Button>
              {profileNotice ? (
                <p
                  role="status"
                  className="max-w-full whitespace-pre-wrap break-words text-xs text-amber-600 dark:text-amber-400"
                  data-testid="profile-refresh-notice"
                >
                  {profileNotice}
                </p>
              ) : null}
            </div>

            <ScrollArea className="flex-1">
              <div className="space-y-5 p-4">
                {/* Information — immediately after the profile header */}
                <div>
                  <p className="mb-2 flex items-center gap-1 text-xs font-medium text-muted-foreground">
                    <Info className="h-3.5 w-3.5" />
                    Information
                  </p>
                  <dl className="space-y-1.5 text-xs">
                    <div className="flex items-baseline justify-between gap-2">
                      <dt className="shrink-0 text-muted-foreground">Device</dt>
                      <dd className="text-right font-medium">
                        {deviceLabel(selectedConversation?.deviceType ?? null)}
                      </dd>
                    </div>
                    <div className="flex items-baseline justify-between gap-2">
                      <dt className="shrink-0 text-muted-foreground">Last message</dt>
                      <dd className="text-right font-medium">
                        {selectedConversation?.lastMessageAt
                          ? messageTime(selectedConversation.lastMessageAt)
                          : "—"}
                      </dd>
                    </div>
                    <div className="flex items-baseline justify-between gap-2">
                      <dt className="shrink-0 text-muted-foreground">Local time</dt>
                      <dd className="text-right font-medium">{customerLocalTime(selectedPhone)}</dd>
                    </div>
                    <div className="flex items-baseline justify-between gap-2">
                      <dt className="shrink-0 text-muted-foreground">Started</dt>
                      <dd className="text-right font-medium">
                        {selectedConversation?.createdAt
                          ? format(new Date(selectedConversation.createdAt), "MMM d, yyyy")
                          : "—"}
                      </dd>
                    </div>
                    <div className="flex items-baseline justify-between gap-2">
                      <dt className="shrink-0 text-muted-foreground">Last assigned</dt>
                      <dd className="text-right font-medium">
                        {selectedConversation?.lastAssignedToName ?? "—"}
                      </dd>
                    </div>
                    <div className="flex items-baseline justify-between gap-2">
                      <dt className="shrink-0 text-muted-foreground">Current assigned</dt>
                      <dd className="text-right font-medium">
                        {selectedConversation?.assignedToName ?? "Unassigned"}
                      </dd>
                    </div>
                  </dl>
                </div>

                {/* Notes — collapsible */}
                <div>
                  <button
                    type="button"
                    onClick={() => setNotesManual(!notesOpen)}
                    className="mb-2 flex w-full items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                    data-testid="contact-section-notes"
                  >
                    {notesOpen ? (
                      <ChevronDown className="h-3.5 w-3.5" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5" />
                    )}
                    <StickyNote className="h-3.5 w-3.5" />
                    Notes
                  </button>
                  {notesOpen && (
                    <Textarea
                      value={contactNotes}
                      onChange={(event) => setContactNotes(event.target.value)}
                      onBlur={() => saveContact(contactNotes, contactTags)}
                      placeholder="Add a note about this contact…"
                      rows={6}
                      className="text-sm"
                    />
                  )}
                </div>

                {/* Polls — collapsible */}
                <div>
                  <button
                    type="button"
                    onClick={() => setPollsManual(!pollsOpen)}
                    className="mb-2 flex w-full items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                    data-testid="contact-section-polls"
                  >
                    {pollsOpen ? (
                      <ChevronDown className="h-3.5 w-3.5" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5" />
                    )}
                    <BarChart3 className="h-3.5 w-3.5" />
                    Polls
                  </button>
                  {pollsOpen && (
                    pollMessages.length === 0 ? (
                      <p className="text-xs text-muted-foreground">No polls with this contact.</p>
                    ) : (
                      <div className="space-y-1.5">
                        {pollMessages.map((message) => {
                          const poll = message.payload!.poll!;
                          const counts = poll.counts ?? [];
                          const total = poll.total ?? 0;
                          return (
                            <button
                              key={message.id}
                              type="button"
                              onClick={() => scrollToMessage(message.id)}
                              className="w-full rounded-md border p-2 text-left transition-colors hover:bg-accent"
                              data-testid={`contact-poll-${message.id}`}
                            >
                              <p className="text-xs font-medium">{poll.question}</p>
                              <ul className="mt-1 space-y-0.5 text-[11px] text-muted-foreground">
                                {poll.options.map((option, index) => (
                                  <li
                                    key={`${message.id}-${index}`}
                                    className="flex items-center justify-between gap-2"
                                  >
                                    <span className="min-w-0 truncate">{option}</span>
                                    <span className="shrink-0 font-medium">
                                      {counts[index] ?? 0}
                                    </span>
                                  </li>
                                ))}
                              </ul>
                              <p className="mt-1 text-[10px] text-muted-foreground">
                                {total} vote{total === 1 ? "" : "s"}
                              </p>
                            </button>
                          );
                        })}
                      </div>
                    )
                  )}
                </div>

                {/* Events — collapsible */}
                <div>
                  <button
                    type="button"
                    onClick={() => setEventsManual(!eventsOpen)}
                    className="mb-2 flex w-full items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                    data-testid="contact-section-events"
                  >
                    {eventsOpen ? (
                      <ChevronDown className="h-3.5 w-3.5" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5" />
                    )}
                    <CalendarDays className="h-3.5 w-3.5" />
                    Events
                  </button>
                  {eventsOpen && (
                    eventMessages.length === 0 ? (
                      <p className="text-xs text-muted-foreground">No events with this contact.</p>
                    ) : (
                      <div className="space-y-1.5">
                        {eventMessages.map((message) => {
                          const event = message.payload!.event!;
                          const responses = event.responses ?? [];
                          const going = responses.filter(
                            (response) => response.response === "GOING"
                          ).length;
                          const notGoing = responses.filter(
                            (response) => response.response === "NOT_GOING"
                          ).length;
                          const maybe = responses.filter(
                            (response) =>
                              response.response !== "GOING" && response.response !== "NOT_GOING"
                          ).length;
                          const start = event.startTime ? new Date(event.startTime * 1000) : null;
                          return (
                            <button
                              key={message.id}
                              type="button"
                              onClick={() => scrollToMessage(message.id)}
                              className="w-full rounded-md border p-2 text-left transition-colors hover:bg-accent"
                              data-testid={`contact-event-${message.id}`}
                            >
                              <p className="text-xs font-medium">{event.title}</p>
                              <p className="mt-0.5 text-[11px] text-muted-foreground">
                                {start ? format(start, "MMM d, yyyy · h:mm a") : "Date not set"}
                              </p>
                              {responses.length === 0 ? (
                                <p className="mt-0.5 text-[10px] text-muted-foreground">
                                  No responses yet
                                </p>
                              ) : (
                                <div className="mt-0.5 space-y-0.5 text-[10px] text-muted-foreground">
                                  {going > 0 && <p>✅ {going} going</p>}
                                  {notGoing > 0 && <p>❌ {notGoing} not going</p>}
                                  {maybe > 0 && <p>🤔 {maybe} maybe</p>}
                                </div>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    )
                  )}
                </div>
              </div>
            </ScrollArea>
          </div>
        )}
      </Card>

      <Dialog open={contactDialogOpen} onOpenChange={setContactDialogOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Share a contact</DialogTitle>
            <DialogDescription>
              Send a contact card with a name and phone number.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <Input
              placeholder="Full name"
              value={contactForm.name}
              onChange={(event) =>
                setContactForm((form) => ({ ...form, name: event.target.value }))
              }
              data-testid="input-contact-name"
            />
            <Input
              placeholder="Phone number (with country code)"
              inputMode="tel"
              value={contactForm.phone}
              onChange={(event) =>
                setContactForm((form) => ({ ...form, phone: event.target.value }))
              }
              data-testid="input-contact-phone"
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setContactDialogOpen(false)}>
              Cancel
            </Button>
            <Button onClick={sendContact} data-testid="button-send-contact">
              Send contact
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={catalogDialogOpen} onOpenChange={setCatalogDialogOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Share catalog</DialogTitle>
            <DialogDescription>
              Select items from your connected catalog, or send a catalog link instead.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            {catalogQuery.isLoading && (
              <div
                className="flex items-center gap-2 text-sm text-muted-foreground"
                data-testid="catalog-loading"
              >
                <Loader2 className="h-4 w-4 animate-spin" />
                Loading catalog…
              </div>
            )}

            {catalogQuery.isError && (
              <div
                className="flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 p-2.5 text-xs text-amber-900 dark:border-amber-700 dark:bg-amber-950/30 dark:text-amber-200"
                data-testid="catalog-error"
              >
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>
                  Could not load the catalog right now. You can still send a catalog link
                  below.
                </span>
              </div>
            )}

            {!catalogQuery.isLoading && !catalogQuery.isError && catalogData && (
              <>
                {catalogData.business && (
                  <div
                    className="flex items-start gap-2 rounded-md border bg-muted/30 p-2.5"
                    data-testid="catalog-business-info"
                  >
                    {catalogData.business.profilePicUrl ? (
                      <img
                        src={catalogData.business.profilePicUrl}
                        alt={catalogData.business.name || "Catalog"}
                        className="h-9 w-9 shrink-0 rounded-full object-cover"
                        loading="lazy"
                      />
                    ) : (
                      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-muted">
                        <ShoppingBag className="h-4 w-4 text-muted-foreground" />
                      </span>
                    )}
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium">
                        {catalogData.business.name || "Business catalog"}
                      </p>
                      {catalogData.business.description && (
                        <p className="truncate text-xs text-muted-foreground">
                          {catalogData.business.description}
                        </p>
                      )}
                      {(catalogData.business.address || catalogData.business.email) && (
                        <p className="truncate text-[11px] text-muted-foreground">
                          {[catalogData.business.address, catalogData.business.email]
                            .filter(Boolean)
                            .join(" · ")}
                        </p>
                      )}
                      {catalogData.business.websites.length > 0 && (
                        <p className="truncate text-[11px] text-muted-foreground">
                          {catalogData.business.websites.join(" · ")}
                        </p>
                      )}
                    </div>
                  </div>
                )}

                {!hasCatalogItems && (
                  <div
                    className="rounded-md border p-3 text-sm text-muted-foreground"
                    data-testid="catalog-empty"
                  >
                    {catalogData.message || "No catalog items found for this channel."}
                  </div>
                )}

                {hasCatalogItems && catalogData.message && (
                  <div
                    className="flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 p-2.5 text-xs text-amber-900 dark:border-amber-700 dark:bg-amber-950/30 dark:text-amber-200"
                    data-testid="catalog-notice"
                  >
                    <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>{catalogData.message}</span>
                  </div>
                )}

                {catalogCollections.length > 0 && (
                  <div className="space-y-1.5">
                    <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                      Collections
                    </p>
                    <div className="max-h-64 space-y-2 overflow-y-auto pr-1">
                      {catalogCollections.map((collection) => {
                        const productIds = collection.products.map(
                          (product) => product.id
                        );
                        const selectedCount = productIds.filter((id) =>
                          selectedCatalogSet.has(id)
                        ).length;
                        const allSelected =
                          productIds.length > 0 && selectedCount === productIds.length;
                        return (
                          <div
                            key={collection.id}
                            className="rounded-md border"
                            data-testid={`catalog-collection-${collection.id}`}
                          >
                            <div className="flex items-center gap-2 p-2">
                              {productIds.length > 0 ? (
                                <Checkbox
                                  checked={
                                    allSelected
                                      ? true
                                      : selectedCount > 0
                                        ? "indeterminate"
                                        : false
                                  }
                                  onCheckedChange={(value) =>
                                    toggleCatalogCollection(
                                      collection,
                                      value !== "indeterminate" && value === true
                                    )
                                  }
                                  data-testid={`catalog-collection-checkbox-${collection.id}`}
                                />
                              ) : (
                                <span className="h-4 w-4 shrink-0" />
                              )}
                              <span className="min-w-0 flex-1 truncate text-sm font-medium">
                                {collection.name}
                              </span>
                              <span className="shrink-0 text-[11px] text-muted-foreground">
                                {collection.products.length}
                              </span>
                            </div>
                            {collection.products.length > 0 ? (
                              <div className="border-t p-1">
                                {collection.products.map((product) => (
                                  <CatalogProductRow
                                    key={`${collection.id}-${product.id}`}
                                    product={product}
                                    checked={selectedCatalogSet.has(product.id)}
                                    onToggle={(checked) =>
                                      toggleCatalogProduct(product.id, checked)
                                    }
                                  />
                                ))}
                              </div>
                            ) : (
                              <p className="border-t px-3 py-2 text-xs text-muted-foreground">
                                No items in this collection.
                              </p>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {standaloneCatalogProducts.length > 0 && (
                  <div className="space-y-1.5">
                    <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                      Products
                    </p>
                    <div className="max-h-64 space-y-1 overflow-y-auto pr-1">
                      {standaloneCatalogProducts.map((product) => (
                        <CatalogProductRow
                          key={product.id}
                          product={product}
                          checked={selectedCatalogSet.has(product.id)}
                          onToggle={(checked) =>
                            toggleCatalogProduct(product.id, checked)
                          }
                        />
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}

            <div className="space-y-1">
              <label className="text-xs font-medium text-muted-foreground">
                Message (optional)
              </label>
              <Textarea
                placeholder="Add a note to send with the catalog"
                rows={2}
                value={catalogForm.message}
                onChange={(event) =>
                  setCatalogForm((form) => ({ ...form, message: event.target.value }))
                }
                data-testid="input-catalog-message"
              />
              {selectedCatalogIds.length > 0 && (
                <p className="text-xs text-muted-foreground" data-testid="catalog-selection-count">
                  {selectedCatalogIds.length} item
                  {selectedCatalogIds.length === 1 ? "" : "s"} selected
                </p>
              )}
            </div>

            <div className="space-y-2 rounded-md border p-3">
              <p className="flex items-center gap-1.5 text-xs font-medium">
                <Link2 className="h-3.5 w-3.5" />
                Or send a catalog link
              </p>
              <p className="text-xs text-muted-foreground">
                Use this fallback if the item list is unavailable or you prefer to share a
                shop URL. The link is sent as a normal WhatsApp message.
              </p>
              <Input
                placeholder="https://…"
                inputMode="url"
                value={catalogForm.url}
                onChange={(event) =>
                  setCatalogForm((form) => ({ ...form, url: event.target.value }))
                }
                data-testid="input-catalog-url"
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={sendCatalog}
                data-testid="button-send-catalog"
              >
                Send link
              </Button>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCatalogDialogOpen(false)}>
              Cancel
            </Button>
            <Button
              onClick={sendCatalogSelection}
              disabled={
                selectedCatalogIds.length === 0 || catalogSendMutation.isPending
              }
              data-testid="button-send-catalog-items"
            >
              {catalogSendMutation.isPending
                ? "Sending…"
                : selectedCatalogIds.length > 0
                  ? `Send selected (${selectedCatalogIds.length})`
                  : "Send selected"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={locationDialogOpen} onOpenChange={setLocationDialogOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Send location</DialogTitle>
            <DialogDescription>
              Share a map pin with this contact.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-2">
              <Input
                placeholder="Latitude"
                inputMode="decimal"
                value={locationForm.latitude}
                onChange={(event) =>
                  setLocationForm((form) => ({ ...form, latitude: event.target.value }))
                }
                data-testid="input-location-latitude"
              />
              <Input
                placeholder="Longitude"
                inputMode="decimal"
                value={locationForm.longitude}
                onChange={(event) =>
                  setLocationForm((form) => ({ ...form, longitude: event.target.value }))
                }
                data-testid="input-location-longitude"
              />
            </div>
            <Input
              placeholder="Name (optional)"
              value={locationForm.name}
              onChange={(event) =>
                setLocationForm((form) => ({ ...form, name: event.target.value }))
              }
              data-testid="input-location-name"
            />
            <Input
              placeholder="Address (optional)"
              value={locationForm.address}
              onChange={(event) =>
                setLocationForm((form) => ({ ...form, address: event.target.value }))
              }
              data-testid="input-location-address"
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                if (!navigator.geolocation) return;
                navigator.geolocation.getCurrentPosition((position) => {
                  setLocationForm((form) => ({
                    ...form,
                    latitude: String(position.coords.latitude),
                    longitude: String(position.coords.longitude),
                  }));
                });
              }}
            >
              <MapPin className="mr-1 h-3.5 w-3.5" />
              Use my current location
            </Button>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setLocationDialogOpen(false)}>
              Cancel
            </Button>
            <Button onClick={sendLocation} data-testid="button-send-location">
              Send
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={pollDialogOpen} onOpenChange={setPollDialogOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Create poll</DialogTitle>
            <DialogDescription>
              Ask a question with two or more answer options.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <Input
              placeholder="Poll question"
              value={pollForm.question}
              onChange={(event) =>
                setPollForm((form) => ({ ...form, question: event.target.value }))
              }
              data-testid="input-poll-question"
            />
            <div className="space-y-2">
              {pollForm.options.map((option, index) => (
                <div key={index} className="flex items-center gap-2">
                  <Input
                    placeholder={`Option ${index + 1}`}
                    value={option}
                    onChange={(event) =>
                      setPollForm((form) => {
                        const options = [...form.options];
                        options[index] = event.target.value;
                        return { ...form, options };
                      })
                    }
                    data-testid={`input-poll-option-${index}`}
                  />
                  <Button
                    variant="ghost"
                    size="icon"
                    type="button"
                    className="h-8 w-8 shrink-0"
                    disabled={pollForm.options.length <= 2}
                    aria-label={`Remove option ${index + 1}`}
                    onClick={() =>
                      setPollForm((form) => ({
                        ...form,
                        options: form.options.filter((_, i) => i !== index),
                      }))
                    }
                  >
                    <X className="h-4 w-4" />
                  </Button>
                </div>
              ))}
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={pollForm.options.length >= 12}
              onClick={() =>
                setPollForm((form) => ({ ...form, options: [...form.options, ""] }))
              }
              data-testid="button-poll-add-option"
            >
              <Plus className="mr-1 h-3.5 w-3.5" />
              Add option
            </Button>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPollDialogOpen(false)}>
              Cancel
            </Button>
            <Button onClick={sendPoll} data-testid="button-send-poll">
              Send poll
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={eventDialogOpen} onOpenChange={setEventDialogOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Create event</DialogTitle>
            <DialogDescription>
              Send a calendar invitation to this contact.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <Input
              placeholder="Event title"
              value={eventForm.title}
              onChange={(event) =>
                setEventForm((form) => ({ ...form, title: event.target.value }))
              }
              data-testid="input-event-title"
            />
            <Textarea
              placeholder="Description (optional)"
              rows={3}
              value={eventForm.description}
              onChange={(event) =>
                setEventForm((form) => ({ ...form, description: event.target.value }))
              }
              data-testid="input-event-description"
            />
            <div className="space-y-1">
              <label className="text-xs font-medium text-muted-foreground">Starts</label>
              <Input
                type="datetime-local"
                value={eventForm.startTime}
                onChange={(event) =>
                  setEventForm((form) => ({ ...form, startTime: event.target.value }))
                }
                data-testid="input-event-start"
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium text-muted-foreground">
                Ends (optional)
              </label>
              <Input
                type="datetime-local"
                value={eventForm.endTime}
                onChange={(event) =>
                  setEventForm((form) => ({ ...form, endTime: event.target.value }))
                }
                data-testid="input-event-end"
              />
            </div>
            <Input
              placeholder="Location name (optional)"
              value={eventForm.locationName}
              onChange={(event) =>
                setEventForm((form) => ({ ...form, locationName: event.target.value }))
              }
              data-testid="input-event-location-name"
            />
            <Input
              placeholder="Location address (optional)"
              value={eventForm.locationAddress}
              onChange={(event) =>
                setEventForm((form) => ({ ...form, locationAddress: event.target.value }))
              }
              data-testid="input-event-location-address"
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEventDialogOpen(false)}>
              Cancel
            </Button>
            <Button onClick={sendEvent} data-testid="button-send-event">
              Send event
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Event participants (RSVP) */}
      <Dialog
        open={eventViewerMessage !== null}
        onOpenChange={(open) => {
          if (!open) setEventViewerMessage(null);
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Participants</DialogTitle>
            <DialogDescription>
              {eventViewerMessage?.payload?.event?.title ?? "Event"} ·{" "}
              {(eventViewerMessage?.payload?.event?.responses ?? []).length} response
              {(eventViewerMessage?.payload?.event?.responses ?? []).length === 1 ? "" : "s"}
            </DialogDescription>
          </DialogHeader>
          <ScrollArea className="max-h-[60vh]">
            <div className="space-y-3">
              {(() => {
                const responses = eventViewerMessage?.payload?.event?.responses ?? [];
                const going = responses.filter((response) => response.response === "GOING");
                const notGoing = responses.filter(
                  (response) => response.response === "NOT_GOING"
                );
                const responded = responses.filter(
                  (response) =>
                    response.response !== "GOING" && response.response !== "NOT_GOING"
                );
                const row = (response: { participant: string; name?: string | null }, index: number, group: string) => (
                  <li key={`${group}-${index}`} className="flex items-center gap-2 text-sm">
                    <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-primary/10 text-[11px] font-semibold">
                      {eventParticipantInitials(response.participant, response.name)}
                    </span>
                    {eventParticipantLabel(response.participant, response.name)}
                  </li>
                );
                return (
                  <>
                    {going.length > 0 && (
                      <div>
                        <p className="mb-1 text-xs font-semibold">✅ {going.length} going</p>
                        <ul className="space-y-1">{going.map((r, i) => row(r, i, "going"))}</ul>
                      </div>
                    )}
                    {notGoing.length > 0 && (
                      <div>
                        <p className="mb-1 text-xs font-semibold">
                          ❌ {notGoing.length} not going
                        </p>
                        <ul className="space-y-1">{notGoing.map((r, i) => row(r, i, "notgoing"))}</ul>
                      </div>
                    )}
                    {responded.length > 0 && (
                      <div>
                        <p className="mb-1 text-xs font-semibold">
                          {responded.length} maybe
                        </p>
                        <ul className="space-y-1">{responded.map((r, i) => row(r, i, "responded"))}</ul>
                      </div>
                    )}
                    {responses.length === 0 && (
                      <p className="py-6 text-center text-sm text-muted-foreground">
                        No responses yet.
                      </p>
                    )}
                  </>
                );
              })()}
            </div>
          </ScrollArea>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEventViewerMessage(null)}>
              Done
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Edit event */}
      <Dialog
        open={eventEditMessage !== null}
        onOpenChange={(open) => {
          if (!open) setEventEditMessage(null);
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Edit event</DialogTitle>
            <DialogDescription>Update the event details for everyone in this chat.</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <Input
              placeholder="Event title"
              value={eventEditForm.title}
              onChange={(event) =>
                setEventEditForm((form) => ({ ...form, title: event.target.value }))
              }
              data-testid="input-event-edit-title"
            />
            <Textarea
              placeholder="Description (optional)"
              rows={3}
              value={eventEditForm.description}
              onChange={(event) =>
                setEventEditForm((form) => ({ ...form, description: event.target.value }))
              }
            />
            <div className="space-y-1">
              <label className="text-xs font-medium text-muted-foreground">Starts</label>
              <Input
                type="datetime-local"
                value={eventEditForm.startTime}
                onChange={(event) =>
                  setEventEditForm((form) => ({ ...form, startTime: event.target.value }))
                }
                data-testid="input-event-edit-start"
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium text-muted-foreground">
                Ends (optional)
              </label>
              <Input
                type="datetime-local"
                value={eventEditForm.endTime}
                onChange={(event) =>
                  setEventEditForm((form) => ({ ...form, endTime: event.target.value }))
                }
              />
            </div>
            <Input
              placeholder="Location name (optional)"
              value={eventEditForm.locationName}
              onChange={(event) =>
                setEventEditForm((form) => ({ ...form, locationName: event.target.value }))
              }
            />
            <Input
              placeholder="Location address (optional)"
              value={eventEditForm.locationAddress}
              onChange={(event) =>
                setEventEditForm((form) => ({ ...form, locationAddress: event.target.value }))
              }
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEventEditMessage(null)}>
              Cancel
            </Button>
            <Button
              onClick={submitEventEdit}
              disabled={editEventMutation.isPending}
              data-testid="button-save-event-edit"
            >
              {editEventMutation.isPending ? "Saving…" : "Save"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={forwardMessage !== null}
        onOpenChange={(open) => {
          if (!open) {
            setForwardMessage(null);
            setForwardTo("");
          }
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Forward message</DialogTitle>
            <DialogDescription>
              Send a copy of this message to another WhatsApp number (include the country code).
            </DialogDescription>
          </DialogHeader>
          <Input
            value={forwardTo}
            onChange={(event) => setForwardTo(event.target.value)}
            placeholder="e.g. 97332173222"
            inputMode="tel"
            data-testid="input-forward-to"
          />
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                setForwardMessage(null);
                setForwardTo("");
              }}
            >
              Cancel
            </Button>
            <Button
              onClick={() => {
                if (!forwardMessage) return;
                runMessageAction(forwardMessage, "forward", {
                  to: forwardTo.replace(/[^0-9]/g, ""),
                });
              }}
              disabled={
                forwardTo.replace(/[^0-9]/g, "").length < 7 ||
                messageActionMutation.isPending
              }
              data-testid="button-forward-send"
            >
              {messageActionMutation.isPending ? (
                <Loader2 className="mr-1 h-4 w-4 animate-spin" />
              ) : (
                <Forward className="mr-1 h-4 w-4" />
              )}
              Forward
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Chat settings: pin, mute, read/unread, disappearing messages */}
      <Dialog open={chatSettingsOpen} onOpenChange={setChatSettingsOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Chat settings</DialogTitle>
            <DialogDescription>
              These preferences are saved to WhatsApp and to this inbox.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-1">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-sm font-medium">Pin chat</p>
                <p className="text-xs text-muted-foreground">Keep this chat at the top.</p>
              </div>
              <Switch
                checked={Boolean(selectedConversation?.pinned)}
                disabled={chatSettingsMutation.isPending}
                onCheckedChange={(checked) => chatSettingsMutation.mutate({ pin: checked })}
                data-testid="switch-chat-pin"
              />
            </div>

            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-sm font-medium">Mute notifications</p>
                <p className="text-xs text-muted-foreground">Silence alerts for this chat.</p>
              </div>
              <Switch
                checked={isChatMuted}
                disabled={chatSettingsMutation.isPending}
                onCheckedChange={(checked) => chatSettingsMutation.mutate({ muted: checked })}
                data-testid="switch-chat-mute"
              />
            </div>

            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-sm font-medium">Mark as unread</p>
                <p className="text-xs text-muted-foreground">Show the unread badge again.</p>
              </div>
              <Switch
                checked={markUnreadDraft}
                disabled={chatSettingsMutation.isPending}
                onCheckedChange={(checked) => {
                  setMarkUnreadDraft(checked);
                  chatSettingsMutation.mutate({ markUnread: checked });
                }}
                data-testid="switch-chat-unread"
              />
            </div>

            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-sm font-medium">Enter to send</p>
                <p className="text-xs text-muted-foreground">
                  {enterToSend
                    ? "Enter sends · Shift+Enter for a new line"
                    : "Enter for a new line · Ctrl/Cmd+Enter to send"}
                </p>
              </div>
              <Switch
                checked={enterToSend}
                onCheckedChange={toggleEnterToSend}
                data-testid="switch-enter-to-send"
              />
            </div>

            <div className="space-y-1.5">
              <p className="text-sm font-medium">Disappearing messages</p>
              <p className="text-xs text-muted-foreground">
                New messages in this chat disappear after the selected time.
              </p>
              <Select
                value={selectedConversation?.ephemeral ?? "none"}
                disabled={chatSettingsMutation.isPending}
                onValueChange={(value) =>
                  chatSettingsMutation.mutate({
                    ephemeral: value as "none" | "day" | "week" | "quarter",
                  })
                }
              >
                <SelectTrigger data-testid="select-chat-ephemeral">
                  <SelectValue placeholder="Off" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">Off</SelectItem>
                  <SelectItem value="day">24 hours</SelectItem>
                  <SelectItem value="week">7 days</SelectItem>
                  <SelectItem value="quarter">90 days</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setChatSettingsOpen(false)}>
              Done
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <GroupManagerDialog
        open={groupsManagerOpen}
        onOpenChange={setGroupsManagerOpen}
        channelId={selectedChannelId}
      />

      {/* Group members */}
      <Dialog open={membersOpen} onOpenChange={setMembersOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              {membersData?.name || selectedConversation?.contactName || "Group members"}
            </DialogTitle>
            <DialogDescription>
              {groupMembers.length > 0
                ? `${groupMembers.length} participant${groupMembers.length === 1 ? "" : "s"}`
                : "Participants in this group."}
            </DialogDescription>
          </DialogHeader>
          {membersLoading ? (
            <div className="flex items-center justify-center py-8 text-sm text-muted-foreground">
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              Loading members…
            </div>
          ) : groupMembers.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-foreground">
              No participants are visible for this group. WhatsApp only shares the member
              list with accounts that are in the group.
            </p>
          ) : (
            <ul
              className="max-h-[60vh] space-y-1 overflow-y-auto pr-2"
              data-testid="group-members-list"
            >
              {groupMembers.map((member) => {
                const phone = member.phone;
                const label = member.name || (phone ? `+${phone}` : member.id);
                return (
                  <li
                    key={member.id}
                    className="flex items-center gap-2 rounded-md px-2 py-1.5"
                    data-testid="group-member-row"
                  >
                    <ContactAvatar
                      name={member.name}
                      phone={phone ?? member.id.split("@")[0]}
                      src={null}
                      className="h-7 w-7 text-xs"
                    />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm leading-tight">{label}</p>
                      {phone && (
                        <a
                          href={`tel:+${phone}`}
                          className="block truncate text-[11px] text-muted-foreground underline-offset-2 hover:underline"
                          data-testid="group-member-phone"
                        >
                          +{phone}
                        </a>
                      )}
                    </div>
                    <Badge
                      variant={member.isAdmin ? "default" : "secondary"}
                      className="h-5 shrink-0 px-1.5 text-[10px]"
                      data-testid="group-member-role"
                    >
                      {member.isAdmin ? "Admin" : "Member"}
                    </Badge>
                  </li>
                );
              })}
            </ul>
          )}
        </DialogContent>
      </Dialog>

      {/* Templates from the Templates tab */}
      <Dialog open={templatesOpen} onOpenChange={setTemplatesOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Templates</DialogTitle>
            <DialogDescription>
              Pick a template to preview it before sending.
            </DialogDescription>
          </DialogHeader>
          {templatesLoading ? (
            <div className="flex items-center justify-center py-8 text-sm text-muted-foreground">
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              Loading templates…
            </div>
          ) : whapiTemplates.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-foreground">
              No templates yet. Create one in the Templates tab.
            </p>
          ) : (
            <ScrollArea className="max-h-96">
              <div className="space-y-2 pr-2">
                {whapiTemplates.map((template) => {
                  return (
                    <button
                      key={template.id}
                      type="button"
                      onClick={() => setPreviewTemplate(template)}
                      className="w-full rounded-md border p-2.5 text-left transition-colors hover:bg-accent"
                      data-testid="template-row"
                    >
                      <p className="flex items-center gap-1.5 truncate text-sm font-medium">
                        {template.title}
                      </p>
                      {template.header && (
                        <p className="truncate text-xs font-medium text-muted-foreground">
                          {template.header}
                        </p>
                      )}
                      <p className="line-clamp-2 whitespace-pre-wrap text-xs text-muted-foreground">
                        {template.body}
                      </p>
                      {(template.buttons?.length ?? 0) > 0 && (
                        <div className="mt-1 flex flex-wrap gap-1">
                          {template.buttons!.map((button, index) => {
                            const label = button?.text ?? button?.title;
                            return label ? (
                              <Badge
                                key={`${template.id}-${index}`}
                                variant="outline"
                                className="text-[10px]"
                              >
                                {label}
                              </Badge>
                            ) : null;
                          })}
                        </div>
                      )}
                    </button>
                  );
                })}
              </div>
            </ScrollArea>
          )}
        </DialogContent>
      </Dialog>

      {/* Template preview — review before sending (Templates tab). */}
      <Dialog
        open={previewTemplate !== null}
        onOpenChange={(open) => {
          if (!open) setPreviewTemplate(null);
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Send template?</DialogTitle>
            <DialogDescription>
              Review the message below before it is sent to the customer.
            </DialogDescription>
          </DialogHeader>
          {previewTemplate && (
            <div className="space-y-3 rounded-md border bg-muted/40 p-3 text-sm">
              {previewTemplate.header && (
                <div>
                  <p className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                    Header
                  </p>
                  <p className="font-medium">{previewTemplate.header}</p>
                </div>
              )}
              <div>
                <p className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                  Body
                </p>
                <p className="whitespace-pre-wrap">{previewTemplate.body}</p>
              </div>
              {previewTemplate.footer && (
                <div>
                  <p className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                    Footer
                  </p>
                  <p className="text-xs text-muted-foreground">{previewTemplate.footer}</p>
                </div>
              )}
              {(previewTemplate.buttons?.length ?? 0) > 0 && (
                <div>
                  <p className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                    Buttons
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {previewTemplate.buttons!.map((button, index) => {
                      const label = button?.text ?? button?.title;
                      return label ? (
                        <Badge key={`${previewTemplate.id}-${index}`} variant="secondary">
                          {label}
                        </Badge>
                      ) : null;
                    })}
                  </div>
                </div>
              )}
            </div>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setPreviewTemplate(null)}
              disabled={sendTemplateMutation.isPending}
              data-testid="template-preview-cancel"
            >
              Cancel
            </Button>
            <Button
              type="button"
              onClick={() => previewTemplate && sendTemplateMutation.mutate(previewTemplate)}
              disabled={sendTemplateMutation.isPending || !previewTemplate}
              data-testid="template-preview-send"
            >
              {sendTemplateMutation.isPending && (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              )}
              Send
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Manage Quick Replies (plan-gated to Inbox) */}
      <QuickRepliesDialog
        open={quickRepliesOpen}
        onOpenChange={setQuickRepliesOpen}
        onInsert={(content) => insertQuickReplyText(content)}
      />
    </div>
  );
}
