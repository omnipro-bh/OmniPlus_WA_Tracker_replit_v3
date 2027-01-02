import { useEffect, useMemo, useState } from "react";
import { useQuery, useInfiniteQuery } from "@tanstack/react-query";
import { format } from "date-fns";
import { Loader2, Search, Users, Download } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { apiRequest } from "@/lib/queryClient";
import { labelColorFor } from "@/lib/label-colors";
import { useToast } from "@/hooks/use-toast";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import ContactAvatar from "@/components/contact-avatar";

type Label = { id: number; name: string; color: string };

type ChatContact = {
  id: number;
  channelId: number;
  channelLabel: string;
  contactPhone: string;
  contactName: string | null;
  profilePicUrl: string | null;
  about: string | null;
  notes: string | null;
  tags: string[] | null;
  assignedTo: number | null;
  assignedToName: string | null;
  status: "open" | "resolved";
  lastMessageAt: string | null;
  labels: Label[];
};

type ChatContactsResponse = {
  contacts: ChatContact[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
  nextOffset: number | null;
};

type Channel = { id: number; label: string };

const SEARCH_DEBOUNCE_MS = 300;
const CONTACTS_PAGE_SIZE = 100;

export default function Contacts() {
  const { toast } = useToast();
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [channelId, setChannelId] = useState<string>("all");
  const [isExporting, setIsExporting] = useState(false);

  // Debounce so typing does not fire a request per keystroke.
  useEffect(() => {
    const id = setTimeout(() => setDebouncedSearch(search.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(id);
  }, [search]);

  const { data: me } = useQuery<any>({ queryKey: ["/api/me"] });
  const contactExport = !!me?.contactExport;

  const handleExportContacts = async () => {
    setIsExporting(true);
    try {
      const res = await apiRequest("GET", "/api/phonebooks/export-contacts");
      const blob = await res.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "whatsapp-contacts.csv";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.URL.revokeObjectURL(url);
      toast({ title: "Contacts exported successfully" });
    } catch (error: any) {
      const errorMsg = error?.message || "Failed to export contacts";
      toast({ title: "Export failed", description: errorMsg, variant: "destructive" });
    } finally {
      setIsExporting(false);
    }
  };

  const { data: channels = [] } = useQuery<Channel[]>({
    queryKey: ["/api/channels"],
  });

  const {
    data: contactsPages,
    isLoading,
    hasNextPage,
    fetchNextPage,
    isFetchingNextPage,
  } = useInfiniteQuery<ChatContactsResponse>({
    queryKey: ["/api/chat-contacts", debouncedSearch, channelId],
    queryFn: async ({ pageParam }) => {
      const params = new URLSearchParams();
      if (debouncedSearch) params.set("search", debouncedSearch);
      if (channelId !== "all") params.set("channelId", channelId);
      params.set("limit", String(CONTACTS_PAGE_SIZE));
      params.set("offset", String(pageParam));
      const res = await fetch(`/api/chat-contacts?${params.toString()}`, {
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to load contacts");
      return res.json();
    },
    initialPageParam: 0,
    getNextPageParam: (lastPage) =>
      lastPage.hasMore ? lastPage.nextOffset ?? lastPage.offset + lastPage.contacts.length : undefined,
  });

  const contacts = useMemo(
    () => contactsPages?.pages.flatMap((page) => page.contacts) ?? [],
    [contactsPages]
  );
  const total = contactsPages?.pages[0]?.total ?? 0;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-3xl font-bold">Contacts</h1>
        <p className="mt-2 text-muted-foreground">
          Everyone who has messaged your channels, with their labels, notes and About info.
        </p>
      </div>

      <Card>
        <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <CardTitle className="flex items-center gap-2">
            <Users className="h-5 w-5" />
            Contact directory
            <Badge variant="secondary" className="ml-1">
              {total}
            </Badge>
          </CardTitle>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <div className="relative">
              <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
              <Input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search name or phone"
                className="pl-8 sm:w-64"
                data-testid="input-contacts-search"
              />
            </div>
            <Select value={channelId} onValueChange={setChannelId}>
              <SelectTrigger className="sm:w-44" data-testid="select-contacts-channel">
                <SelectValue placeholder="All channels" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All channels</SelectItem>
                {channels.map((channel) => (
                  <SelectItem key={channel.id} value={String(channel.id)}>
                    {channel.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {contactExport && (
              <Button
                variant="outline"
                onClick={handleExportContacts}
                disabled={isExporting}
                data-testid="button-export-contacts"
              >
                <Download className="h-4 w-4 mr-2" />
                {isExporting ? "Exporting..." : "Export Contacts"}
              </Button>
            )}
          </div>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <p className="py-6 text-sm text-muted-foreground">Loading contacts…</p>
          ) : contacts.length === 0 ? (
            <p className="py-6 text-sm text-muted-foreground">
              {debouncedSearch
                ? "No contacts match your search."
                : "No contacts yet. Conversations will appear here as messages arrive."}
            </p>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Contact</TableHead>
                    <TableHead>Labels</TableHead>
                    <TableHead>Notes</TableHead>
                    <TableHead>About</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Channel</TableHead>
                    <TableHead>Last message</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {contacts.map((contact) => (
                    <TableRow key={contact.id} data-testid={`contact-row-${contact.id}`}>
                      <TableCell>
                        <div className="flex items-center gap-2">
                          <ContactAvatar
                            name={contact.contactName}
                            phone={contact.contactPhone}
                            src={contact.profilePicUrl}
                            className="h-8 w-8 text-xs"
                          />
                          <div className="min-w-0">
                            <p className="truncate text-sm font-medium">
                              {contact.contactName?.trim() || `+${contact.contactPhone}`}
                            </p>
                            <p className="text-xs text-muted-foreground">
                              +{contact.contactPhone}
                            </p>
                          </div>
                        </div>
                      </TableCell>
                      <TableCell>
                        {contact.labels.length === 0 ? (
                          <span className="text-xs text-muted-foreground">—</span>
                        ) : (
                          <div className="flex flex-wrap gap-1">
                            {contact.labels.map((label) => {
                              const c = labelColorFor(label.color);
                              return (
                                <span
                                  key={label.id}
                                  className="inline-flex max-w-[90px] items-center truncate rounded-full border px-1.5 py-0.5 text-[10px] font-medium"
                                  style={{ backgroundColor: c.bg, color: c.text, borderColor: c.border }}
                                >
                                  {label.name}
                                </span>
                              );
                            })}
                          </div>
                        )}
                      </TableCell>
                      <TableCell className="max-w-[180px]">
                        <p className="truncate text-xs text-muted-foreground">
                          {contact.notes?.trim() || "—"}
                        </p>
                      </TableCell>
                      <TableCell className="max-w-[200px]">
                        <p className="truncate text-xs text-muted-foreground">
                          {contact.about?.trim() || "—"}
                        </p>
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-col gap-1">
                          <Badge
                            variant={contact.status === "resolved" ? "secondary" : "default"}
                            className="w-fit text-[10px]"
                          >
                            {contact.status === "resolved" ? "Resolved" : "Open"}
                          </Badge>
                          <span className="text-[10px] text-muted-foreground">
                            {contact.assignedToName ?? "Unassigned"}
                          </span>
                        </div>
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        {contact.channelLabel}
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                        {contact.lastMessageAt
                          ? format(new Date(contact.lastMessageAt), "MMM dd, yyyy")
                          : "—"}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              {contacts.length > 0 && (
                <div className="flex flex-col items-center gap-2 pt-3 sm:flex-row sm:justify-between">
                  <p className="text-xs text-muted-foreground">
                    Showing {contacts.length} of {total}
                  </p>
                  {hasNextPage && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => fetchNextPage()}
                      disabled={isFetchingNextPage}
                      data-testid="button-contacts-load-more"
                    >
                      {isFetchingNextPage ? (
                        <>
                          <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                          Loading…
                        </>
                      ) : (
                        "Load more"
                      )}
                    </Button>
                  )}
                </div>
              )}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
