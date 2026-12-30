import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { format } from "date-fns";
import {
  CalendarDays,
  Check,
  Download,
  ExternalLink,
  FileText,
  MapPin,
  Package,
  Pause,
  Phone,
  Play,
  ShoppingBag,
  UserRound,
  Users,
  Video,
} from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * WhatsApp-style renderers for the rich message content the Inbox receives
 * (location, live location, polls, contacts, events, catalogs, products and
 * orders) plus the media treatments for stickers and voice notes.
 *
 * Every card reads `message.payload` — the JSONB column the webhook and history
 * sync fill via `extractInboxPayload`. Nothing here talks to a provider.
 */

type LocationPayload = {
  latitude: number;
  longitude: number;
  name?: string | null;
  address?: string | null;
  url?: string | null;
};

type LiveLocationPayload = {
  latitude: number;
  longitude: number;
  caption?: string | null;
  accuracy?: number | null;
  sequenceNumber?: number | null;
};

type PollPayload = {
  question: string;
  options: string[];
  count?: number | null;
  counts?: number[] | null;
  total?: number | null;
  endTime?: number | null;
  multiSelect?: boolean;
  closed?: boolean;
  correctAnswer?: string | null;
};

type ContactPayload = { name: string; phone: string };

type EventPayload = {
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
};

type ProductPayload = {
  catalogId: string | null;
  productId: string;
  name?: string | null;
  description?: string | null;
  price?: number | null;
  currency?: string | null;
  imageUrl?: string | null;
  url?: string | null;
  availability?: string | null;
};
type CatalogPayload = { title: string | null; body: string | null; url: string | null };
type OrderPayload = {
  orderId: string | null;
  title: string | null;
  currency: string | null;
  totalPrice: number | null;
  itemCount: number | null;
  status: string | null;
};

export type InboxPayloadLike = {
  location?: LocationPayload | null;
  liveLocation?: LiveLocationPayload | null;
  poll?: PollPayload | null;
  contact?: ContactPayload | null;
  contacts?: ContactPayload[] | null;
  event?: EventPayload | null;
  product?: ProductPayload | null;
  catalog?: CatalogPayload | null;
  order?: OrderPayload | null;
  media?: { viewOnce: boolean; animated: boolean; seconds: number | null } | null;
};

export type InboxMessageLike = {
  id: number;
  channelId: number;
  providerMessageId: string | null;
  contactPhone: string;
  mediaUrl: string | null;
  mediaId: string | null;
  mediaType: string | null;
  mediaMimeType?: string | null;
  mediaFileName: string | null;
  messageType: string;
  caption: string | null;
  content: string;
  payload: InboxPayloadLike | null;
};

function mediaSource(message: InboxMessageLike): string | null {
  if (message.mediaUrl) return message.mediaUrl;
  if (message.mediaId) {
    return `/api/media/${encodeURIComponent(message.mediaId)}?channelId=${message.channelId}`;
  }
  return null;
}

/**
 * The effective render kind for an attachment. WHAPI reports an image file sent
 * via the file picker as `type: "document"`, so when a "document" is actually an
 * image/video/audio (by MIME) we render it as such — otherwise it shows as a
 * truncated filename instead of a viewable image.
 */
function mediaKind(message: InboxMessageLike, mime: string): string {
  const type = (message.mediaType || message.messageType || "").toLowerCase();
  if (type === "document" || type === "documentwithcaption") {
    if (mime.startsWith("image/")) return "image";
    if (mime.startsWith("video/")) return "video";
    if (mime.startsWith("audio/")) return "audio";
  }
  return type;
}

/** Shown when an attachment fails to load (e.g. the provider 402/404s media). */
function AttachmentFallback({
  message,
  src,
}: {
  message: InboxMessageLike;
  src: string;
}) {
  return (
    <div className="mb-1 flex items-center gap-2 rounded border border-border bg-muted/40 px-2 py-1.5 text-xs text-muted-foreground">
      <FileText className="h-4 w-4 shrink-0" />
      <span className="truncate">{message.mediaFileName || "Attachment unavailable"}</span>
      <a
        href={src}
        target="_blank"
        rel="noreferrer"
        className="ml-auto shrink-0 underline underline-offset-2"
      >
        Retry
      </a>
    </div>
  );
}

function mapsUrl(location: { latitude: number; longitude: number }): string {
  return `https://maps.google.com/?q=${location.latitude},${location.longitude}`;
}

function formatSeconds(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0:00";
  const total = Math.round(value);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function formatMoney(amount: number | null, currency: string | null): string | null {
  if (amount === null || !Number.isFinite(amount)) return null;
  const value = amount.toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return currency ? `${value} ${currency}` : value;
}

/** Shared tone for a card: readable on both the inbound and outbound bubble. */
function cardTone(outbound: boolean, muted = false): string {
  if (outbound) {
    return muted
      ? "border-sky-900/30 text-sky-900/80"
      : "border-sky-900/40 text-sky-900";
  }
  return muted ? "border-border text-muted-foreground" : "border-border bg-muted/40";
}

function ViewOnceBadge() {
  return (
    <span className="pointer-events-none absolute left-1.5 top-1.5 rounded bg-black/55 px-1.5 py-0.5 text-[10px] font-medium text-white">
      View once
    </span>
  );
}

/**
 * Sticker / image / video / voice / document renderer.
 *
 * Stickers render at WhatsApp's ~144 px with a transparent background; voice
 * notes get the custom player; everything else keeps the previous treatment.
 */
export function MediaAttachment({
  message,
  outbound = false,
  onMediaLoad,
}: {
  message: InboxMessageLike;
  outbound?: boolean;
  onMediaLoad?: () => void;
}) {
  const src = mediaSource(message);
  const [errored, setErrored] = useState(false);
  if (!src) return null;

  const mime = (message.mediaMimeType || "").toLowerCase();
  const kind = mediaKind(message, mime);
  const viewOnce = message.payload?.media?.viewOnce === true;

  if (kind === "sticker") {
    return (
      <img
        src={src}
        alt="Sticker"
        loading="lazy"
        onLoad={onMediaLoad}
        className="mb-1 h-36 w-36 object-contain"
      />
    );
  }

  if (kind === "image" || kind === "gif") {
    if (errored) {
      return <AttachmentFallback message={message} src={src} />;
    }
    const image = (
      <img
        src={src}
        alt={message.caption || "Attachment"}
        loading="lazy"
        onLoad={onMediaLoad}
        onError={() => setErrored(true)}
        className="mb-1 max-h-64 w-auto max-w-full rounded"
      />
    );
    if (viewOnce) {
      return (
        <div className="relative">
          {image}
          <ViewOnceBadge />
        </div>
      );
    }
    // Clickable → open full size in a new tab (the proxy streams the file).
    return (
      <a
        href={src}
        target="_blank"
        rel="noreferrer"
        className="group relative mb-1 block cursor-zoom-in"
        title="Open image"
      >
        {image}
        <span className="pointer-events-none absolute right-1.5 top-1.5 flex h-5 w-5 items-center justify-center rounded bg-black/55 text-white opacity-0 transition-opacity group-hover:opacity-100">
          <ExternalLink className="h-3 w-3" />
        </span>
      </a>
    );
  }

  if (kind === "video") {
    return (
      <div className="relative">
        <video
          src={src}
          controls
          onLoadedData={onMediaLoad}
          className="mb-1 max-h-64 w-auto max-w-full rounded"
        />
        {viewOnce && <ViewOnceBadge />}
      </div>
    );
  }

  if (kind === "audio" || kind === "voice") {
    return (
      <VoiceNoteBubble
        src={src}
        seconds={message.payload?.media?.seconds ?? null}
        outbound={outbound}
      />
    );
  }

  // Document: download link. `download` forces a save on same-origin (proxy)
  // URLs; cross-origin media URLs simply open in the browser.
  return (
    <a
      href={src}
      download={message.mediaFileName || ""}
      className="mb-1 flex items-center gap-2 underline underline-offset-2"
    >
      <FileText className="h-4 w-4 shrink-0" />
      <span className="truncate">{message.mediaFileName || "Download attachment"}</span>
      <Download className="h-3.5 w-3.5 shrink-0" />
    </a>
  );
}

/** WhatsApp-style voice note: play/pause, scrub bar, duration and speed. */
export function VoiceNoteBubble({
  src,
  seconds,
  outbound,
}: {
  src: string;
  seconds: number | null;
  outbound: boolean;
}) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [current, setCurrent] = useState(0);
  const [duration, setDuration] = useState(seconds && seconds > 0 ? seconds : 0);
  const [rate, setRate] = useState(1);

  const toggle = () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (audio.paused) {
      void audio.play();
    } else {
      audio.pause();
    }
  };

  const seek = (event: React.MouseEvent<HTMLDivElement>) => {
    const audio = audioRef.current;
    if (!audio || !duration) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    audio.currentTime = ratio * duration;
    setCurrent(audio.currentTime);
  };

  const cycleRate = () => {
    const next = rate === 1 ? 1.5 : rate === 1.5 ? 2 : 1;
    setRate(next);
    if (audioRef.current) audioRef.current.playbackRate = next;
  };

  const percent = duration > 0 ? Math.min(100, (current / duration) * 100) : 0;
  const remaining = Math.max(0, duration - current);

  return (
    <div className="mb-1 flex w-56 max-w-full items-center gap-2 rounded-full px-1 py-1">
      <audio
        ref={audioRef}
        src={src}
        preload="metadata"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => {
          setPlaying(false);
          setCurrent(0);
        }}
        onTimeUpdate={(event) => setCurrent(event.currentTarget.currentTime)}
        onLoadedMetadata={(event) => {
          const value = event.currentTarget.duration;
          if (Number.isFinite(value) && value > 0) setDuration(value);
        }}
        className="hidden"
      />
      <button
        type="button"
        onClick={toggle}
        aria-label={playing ? "Pause voice message" : "Play voice message"}
        className={cn(
          "flex h-8 w-8 shrink-0 items-center justify-center rounded-full",
          outbound ? "bg-sky-900/20" : "bg-primary/10"
        )}
      >
        {playing ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
      </button>
      <div className="min-w-0 flex-1">
        <div
          onClick={seek}
          className={cn(
            "h-1 w-full cursor-pointer rounded-full",
            outbound ? "bg-sky-900/30" : "bg-muted-foreground/25"
          )}
          title="Seek"
        >
          <div
            className={cn(
              "h-full rounded-full",
              outbound ? "bg-sky-900" : "bg-primary"
            )}
            style={{ width: `${percent}%` }}
          />
        </div>
        <div className="mt-1 flex items-center justify-between text-[10px] opacity-80">
          <span>{formatSeconds(remaining)}</span>
          <button type="button" onClick={cycleRate} className="rounded px-1 hover:opacity-100">
            {rate}×
          </button>
        </div>
      </div>
    </div>
  );
}

export function LocationCard({
  location,
  outbound,
}: {
  location: LocationPayload;
  outbound: boolean;
}) {
  return (
    <a
      href={mapsUrl(location)}
      target="_blank"
      rel="noreferrer"
      className={cn(
        "mb-1 flex items-start gap-2 rounded-md border px-2 py-1.5 text-xs underline underline-offset-2",
        cardTone(outbound)
      )}
    >
      <MapPin className="mt-0.5 h-4 w-4 shrink-0" />
      <span className="min-w-0">
        <span className="block font-medium">{location.name || "Shared location"}</span>
        {location.address && <span className="block opacity-80">{location.address}</span>}
        <span className="block opacity-70">
          {location.latitude}, {location.longitude}
        </span>
      </span>
    </a>
  );
}

export function LiveLocationCard({
  liveLocation,
  outbound,
  updateCount,
}: {
  liveLocation: LiveLocationPayload;
  outbound: boolean;
  updateCount?: number;
}) {
  return (
    <a
      href={mapsUrl(liveLocation)}
      target="_blank"
      rel="noreferrer"
      className={cn(
        "mb-1 flex items-start gap-2 rounded-md border px-2 py-1.5 text-xs underline underline-offset-2",
        cardTone(outbound)
      )}
    >
      <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center">
        <span className="relative flex h-2.5 w-2.5">
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-red-400 opacity-75" />
          <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-red-500" />
        </span>
      </span>
      <span className="min-w-0">
        <span className="block font-medium">Live location</span>
        {liveLocation.caption && (
          <span className="block opacity-90">{liveLocation.caption}</span>
        )}
        <span className="block opacity-70">
          {liveLocation.latitude}, {liveLocation.longitude}
        </span>
        {updateCount && updateCount > 1 && (
          <span className="block opacity-60">· {updateCount} updates</span>
        )}
      </span>
    </a>
  );
}

export function PollCard({ poll, outbound }: { poll: PollPayload; outbound: boolean }) {
  const counts = Array.isArray(poll.counts) ? poll.counts : [];
  const total = poll.total ?? 0;
  const closed = poll.closed === true;
  const showResults = counts.length > 0 && total > 0;

  return (
    <div className={cn("mb-1 rounded-md border px-2 py-1.5", cardTone(outbound))}>
      <p className="text-xs font-semibold">{poll.question}</p>
      <ul className="mt-1.5 space-y-1">
        {poll.options.map((option, index) => {
          const count = counts[index] ?? 0;
          const percent = total > 0 ? Math.round((count / total) * 100) : 0;
          const correct =
            poll.correctAnswer != null && String(poll.correctAnswer) === option;
          return (
            <li key={`${option}-${index}`}>
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="flex min-w-0 items-center gap-1">
                  {correct && <Check className="h-3 w-3 shrink-0 text-green-500" />}
                  <span className="truncate">{option}</span>
                </span>
                {showResults && <span className="shrink-0 opacity-80">{percent}%</span>}
              </div>
              {showResults && (
                <div className="mt-0.5 h-1 w-full overflow-hidden rounded-full bg-current/20">
                  <div
                    className={outbound ? "h-full bg-sky-900/80" : "h-full bg-primary/70"}
                    style={{ width: `${percent}%` }}
                  />
                </div>
              )}
            </li>
          );
        })}
      </ul>
      <p className="mt-1 text-[10px] opacity-70">
        {showResults ? `${total} vote${total === 1 ? "" : "s"}` : "No results yet"}
        {poll.multiSelect ? " · multiple answers" : ""}
        {closed ? " · closed" : ""}
      </p>
    </div>
  );
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

export function ContactCards({
  contacts,
  outbound,
}: {
  contacts: ContactPayload[];
  outbound: boolean;
}) {
  return (
    <div className="mb-1 space-y-1">
      {contacts.length > 1 && (
        <p className="flex items-center gap-1 text-[10px] font-medium uppercase tracking-wide opacity-70">
          <Users className="h-3 w-3" /> {contacts.length} contacts
        </p>
      )}
      {contacts.map((contact, index) => (
        <div
          key={`${contact.phone}-${index}`}
          className={cn(
            "flex items-center gap-2 rounded-md border px-2 py-1.5",
            cardTone(outbound)
          )}
        >
          <span
            className={cn(
              "flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold",
              outbound ? "bg-sky-900/20" : "bg-primary/10"
            )}
          >
            {initials(contact.name || contact.phone)}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-xs font-medium">
              {contact.name || "Contact"}
            </span>
            {contact.phone && (
              <a
                href={`tel:${contact.phone}`}
                className="block truncate text-[11px] underline underline-offset-2 opacity-80"
              >
                +{contact.phone}
              </a>
            )}
          </span>
          <UserRound className="h-3.5 w-3.5 shrink-0 opacity-60" />
        </div>
      ))}
    </div>
  );
}

export function EventCard({
  event,
  outbound,
  onViewParticipants,
  onEdit,
}: {
  event: EventPayload;
  outbound: boolean;
  onViewParticipants?: () => void;
  onEdit?: () => void;
}) {
  const hasTime = Number.isFinite(event.startTime) && event.startTime > 0;
  const when = hasTime ? format(new Date(event.startTime * 1000), "PPp") : null;

  const responses = event.responses ?? [];
  const going = responses.filter((response) => response.response === "GOING");
  const notGoing = responses.filter((response) => response.response === "NOT_GOING");
  const unknown = responses.filter(
    (response) => response.response !== "GOING" && response.response !== "NOT_GOING"
  );
  const rsvpCount = responses.length;
  const hasKnownDirection = going.length > 0 || notGoing.length > 0;

  return (
    <div className={cn("mb-1 rounded-md border px-2 py-1.5", cardTone(outbound))}>
      <p className="flex items-center gap-1.5 text-xs font-semibold">
        <CalendarDays className="h-4 w-4 shrink-0" />
        <span className={cn("truncate", event.isCanceled && "line-through opacity-70")}>
          {event.title}
        </span>
      </p>
      {when && <p className="mt-0.5 text-[11px] opacity-80">{when}</p>}
      {event.locationName && (
        <p className="mt-0.5 text-[11px] opacity-80">{event.locationName}</p>
      )}
      {event.description && (
        <p className="mt-0.5 whitespace-pre-wrap text-[11px] opacity-80">
          {event.description}
        </p>
      )}

      {rsvpCount > 0 && (
        <div className="mt-1 space-y-0.5">
          {hasKnownDirection ? (
            <>
              {going.length > 0 && (
                <p className="text-[11px]">
                  <span className="mr-1">✅</span>
                  {going.length} going
                </p>
              )}
              {notGoing.length > 0 && (
                <p className="text-[11px]">
                  <span className="mr-1">❌</span>
                  {notGoing.length} not going
                </p>
              )}
              {unknown.length > 0 && (
                <p className="text-[11px] opacity-80">
                  {unknown.length} maybe
                </p>
              )}
            </>
          ) : (
            <p className="text-[11px]">
              {rsvpCount} maybe
            </p>
          )}
        </div>
      )}

      {event.joinLink && !event.isCanceled && (
        <a
          href={event.joinLink}
          target="_blank"
          rel="noreferrer"
          className="mt-1 inline-flex items-center gap-1 rounded border px-2 py-1 text-[11px] underline underline-offset-2"
        >
          <ExternalLink className="h-3 w-3" /> Open event
        </a>
      )}
      {event.isCanceled && <p className="mt-1 text-[10px] font-medium opacity-70">Canceled</p>}

      {(onViewParticipants || onEdit) && (
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          {onViewParticipants && (
            <button
              type="button"
              onClick={onViewParticipants}
              className={cn("rounded border px-2 py-1 text-[11px]", cardTone(outbound, true))}
            >
              View participants{rsvpCount > 0 ? ` (${rsvpCount})` : ""}
            </button>
          )}
          {onEdit && (
            <button
              type="button"
              onClick={onEdit}
              className={cn("rounded border px-2 py-1 text-[11px]", cardTone(outbound, true))}
            >
              Edit event
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function CatalogCard({
  catalog,
  outbound,
}: {
  catalog: CatalogPayload;
  outbound: boolean;
}) {
  const label = catalog.title || catalog.body || "Catalog";

  return (
    <a
      href={catalog.url || undefined}
      target={catalog.url ? "_blank" : undefined}
      rel="noreferrer"
      className={cn(
        "mb-1 flex items-start gap-2 rounded-md border px-2 py-1.5 text-xs",
        catalog.url && "underline underline-offset-2",
        cardTone(outbound)
      )}
    >
      <ShoppingBag className="mt-0.5 h-4 w-4 shrink-0" />
      <span className="min-w-0">
        <span className="block truncate font-medium">{label}</span>
        {catalog.title && catalog.body && (
          <span className="block truncate opacity-80">{catalog.body}</span>
        )}
        {catalog.url && <span className="block truncate opacity-60">{catalog.url}</span>}
      </span>
    </a>
  );
}

type ProductInfo = {
  id: string;
  name: string | null;
  description: string | null;
  price: number | null;
  currency: string | null;
  imageUrl: string | null;
  url: string | null;
  availability: string | null;
};

export function ProductCard({
  product,
  channelId,
  outbound,
}: {
  product: ProductPayload;
  channelId: number;
  outbound: boolean;
}) {
  const [viewOpen, setViewOpen] = useState(false);
  const hasEmbeddedDetails = Boolean(
    product.name ||
      product.description ||
      product.imageUrl ||
      product.url ||
      (product.price !== null && product.price !== undefined) ||
      product.availability
  );

  const { data, isLoading } = useQuery<{ product: ProductInfo | null }>({
    queryKey: ["/api/catalog/products", product.productId, channelId],
    queryFn: async () => {
      const res = await fetch(
        `/api/catalog/products/${encodeURIComponent(product.productId)}?channelId=${channelId}`,
        { credentials: "include" }
      );
      if (!res.ok) return { product: null };
      return (await res.json()) as { product: ProductInfo | null };
    },
    // Newly sent rows already carry catalog metadata; only older id-only rows
    // need the lazy provider lookup.
    enabled: channelId > 0 && Boolean(product.productId) && !hasEmbeddedDetails,
    staleTime: 5 * 60 * 1000,
    retry: 1,
  });

  const info = hasEmbeddedDetails ? null : data?.product ?? null;
  const name = product.name || info?.name || null;
  const description = product.description || info?.description || null;
  const rawPrice = product.price ?? info?.price ?? null;
  const currency = product.currency ?? info?.currency ?? null;
  const imageUrl = product.imageUrl || info?.imageUrl || null;
  const url = product.url || info?.url || null;
  const availability = product.availability || info?.availability || null;
  const price = formatMoney(rawPrice, currency);
  const canView = Boolean(
    url || name || description || price || imageUrl || availability
  );

  return (
    <div
      className={cn(
        "mb-1 flex items-start gap-2 rounded-md border px-2 py-1.5",
        cardTone(outbound)
      )}
      data-testid="product-card"
    >
      {imageUrl ? (
        <img
          src={imageUrl}
          alt={name || "Product"}
          className="h-12 w-12 shrink-0 rounded object-cover"
        />
      ) : (
        <span
          className={cn(
            "flex h-12 w-12 shrink-0 items-center justify-center rounded",
            outbound ? "bg-sky-900/20" : "bg-muted"
          )}
        >
          <Package className="h-5 w-5 opacity-70" />
        </span>
      )}
      <span className="min-w-0 flex-1">
        <span className="flex items-start justify-between gap-2">
          <span className="block min-w-0 truncate text-xs font-medium">
            {name || (isLoading ? "Loading product…" : "Product unavailable")}
          </span>
          {url ? (
            <a
              href={url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex shrink-0 items-center gap-0.5 text-[11px] font-medium underline underline-offset-2"
              data-testid="product-view-link"
            >
              View <ExternalLink className="h-3 w-3" />
            </a>
          ) : canView ? (
            <button
              type="button"
              onClick={() => setViewOpen(true)}
              className="shrink-0 text-[11px] font-medium underline underline-offset-2"
              data-testid="product-view-button"
            >
              View
            </button>
          ) : null}
        </span>
        {price && <span className="block text-[11px] opacity-80">{price}</span>}
        {description && (
          <span className="block truncate text-[11px] opacity-70">{description}</span>
        )}
        {!name && (
          <span className="block truncate text-[10px] opacity-60">
            {isLoading ? product.productId : `ID: ${product.productId}`}
          </span>
        )}
      </span>
      {viewOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          role="presentation"
          onClick={() => setViewOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={name || "Product"}
            className="w-full max-w-sm rounded-lg bg-background p-4 text-foreground shadow-xl"
            onClick={(event) => event.stopPropagation()}
            data-testid="product-view-modal"
          >
            <div className="flex items-start justify-between gap-3">
              <h3 className="text-sm font-semibold">{name || "Product"}</h3>
              <button
                type="button"
                onClick={() => setViewOpen(false)}
                className="text-xs text-muted-foreground hover:text-foreground"
              >
                Close
              </button>
            </div>
            {imageUrl && (
              <img
                src={imageUrl}
                alt={name || "Product"}
                className="mt-3 max-h-64 w-full rounded object-contain"
              />
            )}
            {price && <p className="mt-2 text-xs font-medium">{price}</p>}
            {availability && (
              <p className="mt-1 text-[11px] text-muted-foreground">{availability}</p>
            )}
            {description && (
              <p className="mt-2 whitespace-pre-wrap text-xs text-muted-foreground">
                {description}
              </p>
            )}
            <p className="mt-2 truncate text-[10px] text-muted-foreground">
              ID: {product.productId}
            </p>
            {url && (
              <a
                href={url}
                target="_blank"
                rel="noreferrer"
                className="mt-2 inline-flex items-center gap-1 text-xs underline underline-offset-2"
              >
                Open product <ExternalLink className="h-3 w-3" />
              </a>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function OrderCard({ order, outbound }: { order: OrderPayload; outbound: boolean }) {
  const total = formatMoney(order.totalPrice, order.currency);

  return (
    <div className={cn("mb-1 rounded-md border px-2 py-1.5", cardTone(outbound))}>
      <p className="flex items-center gap-1.5 text-xs font-semibold">
        <Package className="h-4 w-4 shrink-0" />
        <span className="truncate">{order.title || "Order"}</span>
      </p>
      {(order.itemCount !== null || total) && (
        <p className="mt-0.5 text-[11px] opacity-80">
          {order.itemCount !== null
            ? `${order.itemCount} item${order.itemCount === 1 ? "" : "s"}`
            : ""}
          {order.itemCount !== null && total ? " · " : ""}
          {total ?? ""}
        </p>
      )}
      {order.status && (
        <p className="mt-1 inline-flex rounded bg-current/10 px-1.5 py-0.5 text-[10px] font-medium capitalize">
          {order.status}
        </p>
      )}
    </div>
  );
}

/** Centered system-style row for call events (status, video/voice, time). */
export function CallRow({
  label,
  video,
  at,
}: {
  label: string;
  video?: boolean;
  at?: string | null;
}) {
  return (
    <div
      className="inline-flex items-center gap-2 rounded-full border bg-muted/60 px-3 py-1 text-xs text-muted-foreground"
      data-testid="call-row"
    >
      {video ? (
        <Video className="h-3.5 w-3.5 shrink-0" />
      ) : (
        <Phone className="h-3.5 w-3.5 shrink-0" />
      )}
      <span className="font-medium">{label || "Call"}</span>
      <span className="text-[10px] opacity-70">{video ? "Video" : "Voice"}</span>
      {at && <span className="text-[10px] tabular-nums opacity-70">{at}</span>}
    </div>
  );
}

/**
 * All payload-driven cards for one message. The template/interactive blocks
 * (header, buttons, sections, footer, quote) stay inline in the thread; these
 * are the WhatsApp-native attachment cards.
 */
export function MessagePayloadCards({
  message,
  outbound,
  liveLocationUpdates,
  onViewParticipants,
  onEditEvent,
}: {
  message: InboxMessageLike;
  outbound: boolean;
  liveLocationUpdates?: number;
  onViewParticipants?: (message: InboxMessageLike) => void;
  onEditEvent?: (message: InboxMessageLike) => void;
}) {
  const payload = message.payload;
  if (!payload) return null;

  return (
    <>
      {payload.location && <LocationCard location={payload.location} outbound={outbound} />}
      {payload.liveLocation && (
        <LiveLocationCard
          liveLocation={payload.liveLocation}
          outbound={outbound}
          updateCount={liveLocationUpdates}
        />
      )}
      {payload.poll && <PollCard poll={payload.poll} outbound={outbound} />}
      {payload.contact && (
        <ContactCards contacts={[payload.contact]} outbound={outbound} />
      )}
      {payload.contacts && payload.contacts.length > 0 && (
        <ContactCards contacts={payload.contacts} outbound={outbound} />
      )}
      {payload.event && (
        <EventCard
          event={payload.event}
          outbound={outbound}
          onViewParticipants={
            onViewParticipants ? () => onViewParticipants(message) : undefined
          }
          onEdit={onEditEvent ? () => onEditEvent(message) : undefined}
        />
      )}
      {payload.catalog && <CatalogCard catalog={payload.catalog} outbound={outbound} />}
      {payload.product && (
        <ProductCard
          product={payload.product}
          channelId={message.channelId}
          outbound={outbound}
        />
      )}
      {payload.order && <OrderCard order={payload.order} outbound={outbound} />}
    </>
  );
}
