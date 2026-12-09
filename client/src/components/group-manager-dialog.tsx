import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Copy,
  Loader2,
  LogOut,
  Pencil,
  Plus,
  Search,
  Shield,
  ShieldOff,
  Trash2,
  UserPlus,
  Users,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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
import { ScrollArea } from "@/components/ui/scroll-area";
import { Textarea } from "@/components/ui/textarea";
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
import { apiRequest } from "@/lib/queryClient";
import { cn } from "@/lib/utils";

type GroupSummary = {
  id: string;
  name: string | null;
  description: string | null;
  profilePicUrl: string | null;
  participantsCount: number;
  createdAt: string | null;
  amAdmin: boolean | null;
};

type GroupParticipant = {
  id: string;
  name: string | null;
  isAdmin: boolean;
};

type GroupDetail = GroupSummary & {
  participants: GroupParticipant[];
};

function participantPhone(id: string): string {
  return id.split("@")[0].replace(/\D/g, "");
}

function participantLabel(participant: GroupParticipant): string {
  return participant.name?.trim() || `+${participantPhone(participant.id)}`;
}

export default function GroupManagerDialog({
  open,
  onOpenChange,
  channelId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  channelId: number | null;
}) {
  const { toast } = useToast();
  const qc = useQueryClient();

  const [search, setSearch] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [createSubject, setCreateSubject] = useState("");
  const [createParticipants, setCreateParticipants] = useState("");

  const [editOpen, setEditOpen] = useState(false);
  const [editSubject, setEditSubject] = useState("");
  const [editDescription, setEditDescription] = useState("");

  const [addParticipant, setAddParticipant] = useState("");
  const [removeTarget, setRemoveTarget] = useState<GroupParticipant | null>(null);
  const [leaveOpen, setLeaveOpen] = useState(false);

  const listKey = ["/api/groups", channelId] as const;

  const { data: listData, isLoading: listLoading } = useQuery<{ groups: GroupSummary[] }>({
    queryKey: listKey,
    queryFn: async () => {
      const res = await fetch(`/api/groups?channelId=${channelId}`, { credentials: "include" });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error((body as any).error || "Could not load groups");
      }
      return res.json();
    },
    enabled: open && channelId !== null,
  });
  const groups = listData?.groups ?? [];

  const filteredGroups = useMemo(() => {
    const term = search.trim().toLowerCase();
    if (!term) return groups;
    return groups.filter((group) => (group.name ?? group.id).toLowerCase().includes(term));
  }, [groups, search]);

  useEffect(() => {
    if (!open) {
      setSelectedId(null);
      setSearch("");
    }
  }, [open]);

  // Auto-select the first group once the list loads.
  useEffect(() => {
    if (open && !selectedId && groups.length > 0) setSelectedId(groups[0].id);
  }, [open, selectedId, groups]);

  const detailKey = ["/api/groups", channelId, "detail", selectedId] as const;
  const { data: detailData, isLoading: detailLoading } = useQuery<{ group: GroupDetail }>({
    queryKey: detailKey,
    queryFn: async () => {
      const res = await fetch(
        `/api/groups/${encodeURIComponent(selectedId!)}?channelId=${channelId}`,
        { credentials: "include" }
      );
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error((body as any).error || "Could not load the group");
      }
      return res.json();
    },
    enabled: open && channelId !== null && selectedId !== null,
  });
  const group = detailData?.group ?? null;

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ["/api/groups", channelId] });
    qc.invalidateQueries({ queryKey: ["/api/chats"] });
  };

  const onError = (title: string) => (error: any) =>
    toast({
      title,
      description: error?.error || error?.message || "Please try again.",
      variant: "destructive",
    });

  const createMutation = useMutation({
    mutationFn: async () => {
      const participants = createParticipants
        .split(/[\s,;]+/)
        .map((value) => value.trim())
        .filter(Boolean);
      const res = await apiRequest("POST", "/api/groups", {
        channelId,
        subject: createSubject.trim(),
        participants,
      });
      return (await res.json()) as { success: boolean; group: { id: string } };
    },
    onSuccess: (result) => {
      setCreateOpen(false);
      setCreateSubject("");
      setCreateParticipants("");
      setSelectedId(result.group?.id ?? null);
      invalidate();
      toast({ title: "Group created" });
    },
    onError: onError("Could not create group"),
  });

  const editMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("PUT", `/api/groups/${encodeURIComponent(selectedId!)}`, {
        channelId,
        subject: editSubject.trim(),
        description: editDescription.trim(),
      });
      return res.json();
    },
    onSuccess: () => {
      setEditOpen(false);
      invalidate();
      qc.invalidateQueries({ queryKey: detailKey });
      toast({ title: "Group updated" });
    },
    onError: onError("Could not update group"),
  });

  const addMutation = useMutation({
    mutationFn: async () => {
      const participants = addParticipant
        .split(/[\s,;]+/)
        .map((value) => value.trim())
        .filter(Boolean);
      const res = await apiRequest(
        "POST",
        `/api/groups/${encodeURIComponent(selectedId!)}/participants`,
        { channelId, participants }
      );
      return res.json();
    },
    onSuccess: () => {
      setAddParticipant("");
      qc.invalidateQueries({ queryKey: detailKey });
      invalidate();
      toast({ title: "Participants added" });
    },
    onError: onError("Could not add participants"),
  });

  const removeMutation = useMutation({
    mutationFn: async (participant: GroupParticipant) => {
      const res = await apiRequest(
        "DELETE",
        `/api/groups/${encodeURIComponent(selectedId!)}/participants`,
        { channelId, participants: [participant.id] }
      );
      return res.json();
    },
    onSuccess: () => {
      setRemoveTarget(null);
      qc.invalidateQueries({ queryKey: detailKey });
      invalidate();
      toast({ title: "Participant removed" });
    },
    onError: onError("Could not remove participant"),
  });

  const adminMutation = useMutation({
    mutationFn: async ({ participant, promote }: { participant: GroupParticipant; promote: boolean }) => {
      const res = await apiRequest(
        promote ? "PATCH" : "DELETE",
        `/api/groups/${encodeURIComponent(selectedId!)}/admins`,
        { channelId, participants: [participant.id] }
      );
      return res.json();
    },
    onSuccess: (_data, variables) => {
      qc.invalidateQueries({ queryKey: detailKey });
      toast({ title: variables.promote ? "Promoted to admin" : "Admin removed" });
    },
    onError: onError("Could not change admin rights"),
  });

  const leaveMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest(
        "DELETE",
        `/api/groups/${encodeURIComponent(selectedId!)}?channelId=${channelId}`
      );
      return res.json();
    },
    onSuccess: () => {
      setLeaveOpen(false);
      setSelectedId(null);
      invalidate();
      toast({ title: "You left the group" });
    },
    onError: onError("Could not leave the group"),
  });

  const inviteMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest(
        "GET",
        `/api/groups/${encodeURIComponent(selectedId!)}/invite?channelId=${channelId}`
      );
      return (await res.json()) as { inviteCode: string | null; link: string | null };
    },
    onSuccess: async (result) => {
      if (!result.link) {
        toast({ title: "No invite link", description: "The group has no invite link.", variant: "destructive" });
        return;
      }
      try {
        await navigator.clipboard.writeText(result.link);
        toast({ title: "Invite link copied" });
      } catch {
        toast({ title: "Invite link", description: result.link });
      }
    },
    onError: onError("Could not get the invite link"),
  });

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Users className="h-5 w-5" /> Manage groups
            </DialogTitle>
            <DialogDescription>
              Create groups, manage participants, and share invite links.
            </DialogDescription>
          </DialogHeader>

          <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]">
            {/* Group list */}
            <div className="flex min-h-[300px] flex-col gap-2">
              <div className="flex items-center gap-2">
                <div className="relative flex-1">
                  <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
                  <Input
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                    placeholder="Search groups"
                    className="pl-8"
                  />
                </div>
                <Button
                  size="sm"
                  className="h-9 gap-1"
                  onClick={() => setCreateOpen(true)}
                  disabled={channelId === null}
                >
                  <Plus className="h-4 w-4" /> New
                </Button>
              </div>

              {listLoading ? (
                <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Loading groups…
                </div>
              ) : filteredGroups.length === 0 ? (
                <p className="flex flex-1 items-center justify-center px-4 text-center text-sm text-muted-foreground">
                  {groups.length === 0 ? "No groups yet." : "No groups match your search."}
                </p>
              ) : (
                <ScrollArea className="h-[340px] rounded-md border">
                  <ul className="divide-y">
                    {filteredGroups.map((entry) => (
                      <li key={entry.id}>
                        <button
                          type="button"
                          onClick={() => setSelectedId(entry.id)}
                          className={cn(
                            "flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-accent",
                            selectedId === entry.id && "bg-accent"
                          )}
                        >
                          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
                            <Users className="h-4 w-4" />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-sm font-medium">
                              {entry.name || `+${participantPhone(entry.id)}`}
                            </span>
                            <span className="block text-xs text-muted-foreground">
                              {entry.participantsCount} participant
                              {entry.participantsCount === 1 ? "" : "s"}
                            </span>
                          </span>
                          {entry.amAdmin && (
                            <Shield className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                          )}
                        </button>
                      </li>
                    ))}
                  </ul>
                </ScrollArea>
              )}
            </div>

            {/* Detail */}
            <div className="flex min-h-[300px] flex-col gap-3">
              {!selectedId ? (
                <p className="flex flex-1 items-center justify-center text-center text-sm text-muted-foreground">
                  Select a group to manage it.
                </p>
              ) : detailLoading ? (
                <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Loading…
                </div>
              ) : !group ? (
                <p className="flex flex-1 items-center justify-center text-center text-sm text-muted-foreground">
                  Could not load this group.
                </p>
              ) : (
                <>
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate font-medium">
                        {group.name || `+${participantPhone(group.id)}`}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {group.participantsCount} participant
                        {group.participantsCount === 1 ? "" : "s"}
                        {group.amAdmin ? " · You are an admin" : ""}
                      </p>
                    </div>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8"
                      title="Edit name and description"
                      onClick={() => {
                        setEditSubject(group.name ?? "");
                        setEditDescription(group.description ?? "");
                        setEditOpen(true);
                      }}
                    >
                      <Pencil className="h-4 w-4" />
                    </Button>
                  </div>

                  {group.description && (
                    <p className="rounded-md bg-muted/40 px-2 py-1.5 text-xs text-muted-foreground">
                      {group.description}
                    </p>
                  )}

                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-8 gap-1 text-xs"
                      onClick={() => inviteMutation.mutate()}
                      disabled={inviteMutation.isPending}
                    >
                      {inviteMutation.isPending ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                      Invite link
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-8 gap-1 text-xs text-destructive hover:text-destructive"
                      onClick={() => setLeaveOpen(true)}
                    >
                      <LogOut className="h-3.5 w-3.5" /> Leave group
                    </Button>
                  </div>

                  <div className="flex items-center gap-2">
                    <Input
                      value={addParticipant}
                      onChange={(event) => setAddParticipant(event.target.value)}
                      placeholder="Add by phone number"
                      className="h-8 text-xs"
                      onKeyDown={(event) => {
                        if (event.key === "Enter" && addParticipant.trim()) {
                          event.preventDefault();
                          addMutation.mutate();
                        }
                      }}
                    />
                    <Button
                      size="sm"
                      className="h-8 gap-1 px-2 text-xs"
                      onClick={() => addMutation.mutate()}
                      disabled={!addParticipant.trim() || addMutation.isPending}
                    >
                      {addMutation.isPending ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <UserPlus className="h-3.5 w-3.5" />
                      )}
                      Add
                    </Button>
                  </div>

                  <ScrollArea className="h-[220px] rounded-md border">
                    <ul className="divide-y">
                      {group.participants.map((participant) => (
                        <li
                          key={participant.id}
                          className="flex items-center gap-2 px-2 py-1.5"
                        >
                          <span className="min-w-0 flex-1 truncate text-sm">
                            {participantLabel(participant)}
                            <span className="ml-1 text-xs text-muted-foreground">
                              +{participantPhone(participant.id)}
                            </span>
                          </span>
                          {participant.isAdmin && (
                            <Badge variant="secondary" className="h-5 shrink-0 px-1.5 text-[10px]">
                              Admin
                            </Badge>
                          )}
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-6 w-6 shrink-0"
                            title={participant.isAdmin ? "Remove admin" : "Make admin"}
                            onClick={() =>
                              adminMutation.mutate({
                                participant,
                                promote: !participant.isAdmin,
                              })
                            }
                            disabled={adminMutation.isPending || group.amAdmin === false}
                          >
                            {participant.isAdmin ? (
                              <ShieldOff className="h-3.5 w-3.5" />
                            ) : (
                              <Shield className="h-3.5 w-3.5" />
                            )}
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-6 w-6 shrink-0 text-muted-foreground hover:text-destructive"
                            title="Remove from group"
                            onClick={() => setRemoveTarget(participant)}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </li>
                      ))}
                    </ul>
                  </ScrollArea>
                </>
              )}
            </div>
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => onOpenChange(false)}>
              Done
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Create */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>New group</DialogTitle>
            <DialogDescription>
              Add at least one participant. Use country code, e.g. 9733xxxxxxx.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="group-subject">Group name</Label>
              <Input
                id="group-subject"
                value={createSubject}
                onChange={(event) => setCreateSubject(event.target.value)}
                maxLength={100}
                placeholder="Sales team"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="group-participants">Participants</Label>
              <Textarea
                id="group-participants"
                value={createParticipants}
                onChange={(event) => setCreateParticipants(event.target.value)}
                placeholder="9733xxxxxxx, 9733yyyyyyy"
                className="min-h-[80px]"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCreateOpen(false)}>
              Cancel
            </Button>
            <Button
              onClick={() => createMutation.mutate()}
              disabled={
                !createSubject.trim() ||
                !createParticipants.trim() ||
                createMutation.isPending
              }
            >
              {createMutation.isPending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
              Create group
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Edit */}
      <Dialog open={editOpen} onOpenChange={setEditOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Edit group</DialogTitle>
            <DialogDescription>Change the group name or description.</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="edit-subject">Group name</Label>
              <Input
                id="edit-subject"
                value={editSubject}
                onChange={(event) => setEditSubject(event.target.value)}
                maxLength={100}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="edit-description">Description</Label>
              <Textarea
                id="edit-description"
                value={editDescription}
                onChange={(event) => setEditDescription(event.target.value)}
                maxLength={512}
                className="min-h-[80px]"
                placeholder="What is this group for?"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditOpen(false)}>
              Cancel
            </Button>
            <Button
              onClick={() => editMutation.mutate()}
              disabled={!editSubject.trim() || editMutation.isPending}
            >
              {editMutation.isPending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Remove participant */}
      <AlertDialog open={removeTarget !== null} onOpenChange={(open) => !open && setRemoveTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {removeTarget ? participantLabel(removeTarget) : "participant"}?</AlertDialogTitle>
            <AlertDialogDescription>
              They will be removed from this group and will no longer receive its messages.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => removeTarget && removeMutation.mutate(removeTarget)}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Leave group */}
      <AlertDialog open={leaveOpen} onOpenChange={setLeaveOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Leave this group?</AlertDialogTitle>
            <AlertDialogDescription>
              You will stop receiving messages from it. The group and its synced messages
              will be removed from this inbox.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => leaveMutation.mutate()}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              Leave group
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
