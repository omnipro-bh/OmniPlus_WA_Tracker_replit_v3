import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  AlertCircle,
  Ban,
  Building2,
  Check,
  Crown,
  GitBranch,
  KeyRound,
  Loader2,
  Pencil,
  Plus,
  RotateCcw,
  Trash2,
  UserPlus,
  Users,
} from "lucide-react";
import { Link } from "wouter";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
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
import { departmentOptionLabel, derivedBranchLabel } from "@shared/routing";
import {
  DEFAULT_CHAT_SCOPE,
  chatScopeOptions,
  chatScopeShortLabel,
  resolveEffectiveChatScope,
  type ChatScope,
} from "@shared/chat-scope";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { USER_COLORS } from "@/lib/user-colors";
import { cn } from "@/lib/utils";
import { format } from "date-fns";

type Agent = {
  id: number;
  name: string;
  email: string;
  role: string;
  status: string;
  createdAt: string | null;
  departmentId?: number | null;
  departmentName?: string | null;
  branchId?: number | null;
  branchName?: string | null;
  channelIds?: number[] | null;
  chatScope?: ChatScope;
};

type AgentsResponse = {
  agents: Agent[];
  agentLimit: number;
  inboxAccess: boolean;
  activeCount: number;
};

function agentChatScopeContext(agent: Agent | null) {
  return {
    departmentId: agent?.departmentId ?? null,
    departmentName: agent?.departmentName ?? null,
    branchId: agent?.branchId ?? null,
    branchName: agent?.branchName ?? null,
  };
}

function agentEffectiveChatScope(agent: Agent | null): ChatScope {
  return resolveEffectiveChatScope(agent?.chatScope, agentChatScopeContext(agent));
}

type Department = {
  id: number;
  name: string;
  branchId?: number | null;
  branchName?: string | null;
  channelId?: number | null;
  createdAt: string;
  updatedAt: string;
};

type Branch = {
  id: number;
  name: string;
  channelId?: number | null;
  createdAt: string;
  updatedAt: string;
  pendingCount?: number;
};

type Channel = {
  id: number;
  label: string;
  phone: string;
  status: string;
  authStatus: string;
};

type DepartmentsResponse = {
  departments: Department[];
  departmentLimit: number;
  inboxAccess: boolean;
};

type BranchesResponse = {
  branches: Branch[];
  branchLimit: number;
  inboxAccess: boolean;
};

const AGENTS_KEY = ["/api/agents"] as const;
const DEPARTMENTS_KEY = ["/api/departments"] as const;
const BRANCHES_KEY = ["/api/branches"] as const;

/** Branches tab: optional routing layer above departments. */
function BranchesPanel() {
  const { toast } = useToast();
  const [newName, setNewName] = useState("");
  const [newChannelId, setNewChannelId] = useState<string>("all");
  const [renameTarget, setRenameTarget] = useState<Branch | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [renameChannelId, setRenameChannelId] = useState<string>("all");
  const [deleteTarget, setDeleteTarget] = useState<Branch | null>(null);

  const { data, isLoading } = useQuery<BranchesResponse>({
    queryKey: BRANCHES_KEY,
  });
  const branches = data?.branches ?? [];
  const branchLimit = data?.branchLimit ?? 0;
  const inboxAccess = data?.inboxAccess ?? false;
  const available = inboxAccess && branchLimit > 0;
  const atLimit = branches.length >= branchLimit;

  const { data: channels = [], isLoading: channelsLoading } = useQuery<Channel[]>({
    queryKey: ["/api/channels"],
  });
  const activeChannels = channels.filter(
    (channel) => channel.status === "ACTIVE" && channel.authStatus === "AUTHORIZED"
  );

  const channelLabelFor = (channelId: number | null | undefined): string => {
    if (channelId == null) return "All channels";
    const channel = activeChannels.find((c) => c.id === channelId);
    if (!channel) return "Channel unavailable";
    return channel.label || channel.phone || "Channel unavailable";
  };

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: BRANCHES_KEY });
    queryClient.invalidateQueries({ queryKey: DEPARTMENTS_KEY });
    queryClient.invalidateQueries({ queryKey: AGENTS_KEY });
    queryClient.invalidateQueries({ queryKey: ["/api/chats"] });
  };

  const createMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/branches", {
        name: newName,
        channelId: newChannelId === "all" ? null : Number(newChannelId),
      });
      return (await res.json()) as { success: boolean };
    },
    onSuccess: () => {
      setNewName("");
      setNewChannelId("all");
      invalidate();
      toast({ title: "Branch created" });
    },
    onError: (error: any) => {
      toast({
        title: "Could not create branch",
        description: error?.error || error?.message || "Please try again.",
        variant: "destructive",
      });
    },
  });

  const renameMutation = useMutation({
    mutationFn: async ({
      id,
      name,
      channelId,
    }: {
      id: number;
      name: string;
      channelId: string;
    }) => {
      const res = await apiRequest("PATCH", `/api/branches/${id}`, {
        name,
        channelId: channelId === "all" ? null : Number(channelId),
      });
      return (await res.json()) as { success: boolean };
    },
    onSuccess: () => {
      setRenameTarget(null);
      setRenameValue("");
      setRenameChannelId("all");
      invalidate();
      toast({ title: "Branch updated" });
    },
    onError: (error: any) => {
      toast({
        title: "Could not update branch",
        description: error?.error || error?.message || "Please try again.",
        variant: "destructive",
      });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async (id: number) => {
      const res = await apiRequest("DELETE", `/api/branches/${id}`);
      return (await res.json()) as { success: boolean };
    },
    onSuccess: () => {
      setDeleteTarget(null);
      invalidate();
      toast({
        title: "Branch deleted",
        description: "Departments, agents and chats linked to it keep working without a branch.",
      });
    },
    onError: (error: any) => {
      toast({
        title: "Could not delete branch",
        description: error?.error || error?.message || "Please try again.",
        variant: "destructive",
      });
    },
  });

  if (!available) {
    return (
      <Card className="border-dashed">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Crown className="h-5 w-5 text-amber-500" /> Branches are not included
          </CardTitle>
          <CardDescription>
            Your current plan does not include branches. Upgrade to group departments and
            agents under branches.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Button asChild>
            <Link href="/pricing">View plans</Link>
          </Button>
        </CardContent>
      </Card>
    );
  }

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-muted/30 px-4 py-3">
        <div className="text-sm">
          <span className="font-medium">{branches.length}</span> of{" "}
          <span className="font-medium">{branchLimit}</span> branches used
        </div>
        <Badge variant={atLimit ? "destructive" : "secondary"}>
          {atLimit ? "Limit reached" : `${branchLimit - branches.length} available`}
        </Badge>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-lg">
            <GitBranch className="h-5 w-5" /> Add a branch
          </CardTitle>
          <CardDescription>
            Branches are an optional layer above departments. Bind a branch to one channel or
            leave it for all channels.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form
            className="flex flex-wrap items-end gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (newName.trim() && !atLimit && !createMutation.isPending) {
                createMutation.mutate();
              }
            }}
          >
            <div className="min-w-[220px] flex-1 space-y-1.5">
              <Label htmlFor="branch-name">Name</Label>
              <Input
                id="branch-name"
                value={newName}
                onChange={(event) => setNewName(event.target.value)}
                placeholder="Main Branch"
                maxLength={50}
                disabled={atLimit}
              />
            </div>
            <div className="w-[200px] space-y-1.5">
              <Label htmlFor="branch-channel">Channel</Label>
              <Select value={newChannelId} onValueChange={setNewChannelId} disabled={atLimit}>
                <SelectTrigger id="branch-channel" data-testid="branch-channel-select">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All channels</SelectItem>
                  {activeChannels.map((channel) => (
                    <SelectItem key={channel.id} value={String(channel.id)}>
                      {channel.label || channel.phone}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <Button
              type="submit"
              className="gap-1.5"
              disabled={!newName.trim() || atLimit || createMutation.isPending}
            >
              {createMutation.isPending ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Plus className="h-4 w-4" />
              )}
              Add branch
            </Button>
          </form>
          {atLimit && (
            <p className="mt-2 flex items-center gap-1 text-xs text-amber-600">
              <AlertCircle className="h-3.5 w-3.5" />
              You have reached your branch limit. Delete one to add another.
            </p>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-lg">Branches</CardTitle>
          <CardDescription>
            {isLoading ? "Loading…" : `${branches.length} total`}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          {branches.length === 0 && !isLoading && (
            <p className="py-6 text-center text-sm text-muted-foreground">
              No branches yet. Add your first one above.
            </p>
          )}
          {branches.map((branch) => {
            const channelLabel = channelLabelFor(branch.channelId);
            const channelUnavailable =
              branch.channelId != null && channelLabel === "Channel unavailable";
            return (
              <div
                key={branch.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-md border p-3"
              >
                <div className="min-w-0">
                  <p className="truncate font-medium">
                    <GitBranch className="mr-1.5 inline h-4 w-4 text-muted-foreground" />
                    {branch.name}
                    <span
                      className={cn(
                        "ml-2 text-xs",
                        channelUnavailable ? "text-amber-600" : "text-muted-foreground"
                      )}
                      data-testid={`branch-channel-${branch.id}`}
                    >
                      {channelLabel}
                    </span>
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {(branch.pendingCount ?? 0) === 0
                      ? "No open chats routed here"
                      : `${branch.pendingCount} open chat${branch.pendingCount === 1 ? "" : "s"} routed here`}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-8 w-8 text-muted-foreground"
                    onClick={() => {
                      setRenameTarget(branch);
                      setRenameValue(branch.name);
                      setRenameChannelId(
                        branch.channelId != null &&
                          activeChannels.some((c) => c.id === branch.channelId)
                          ? String(branch.channelId)
                          : "all"
                      );
                    }}
                    aria-label={`Edit ${branch.name}`}
                  >
                    <Pencil className="h-4 w-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-8 w-8 text-muted-foreground hover:text-destructive"
                    onClick={() => setDeleteTarget(branch)}
                    aria-label={`Delete ${branch.name}`}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
              </div>
            );
          })}
        </CardContent>
      </Card>

      <AlertDialog
        open={renameTarget !== null}
        onOpenChange={(open) => !open && setRenameTarget(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Edit branch</AlertDialogTitle>
            <AlertDialogDescription>
              Update “{renameTarget?.name}”. Existing assignments are kept.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-3 py-2">
            <div className="space-y-1.5">
              <Label htmlFor="edit-branch-name">Name</Label>
              <Input
                id="edit-branch-name"
                value={renameValue}
                onChange={(event) => setRenameValue(event.target.value)}
                maxLength={50}
                placeholder="Branch name"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="edit-branch-channel">Channel</Label>
              <Select
                value={renameChannelId}
                onValueChange={setRenameChannelId}
                disabled={channelsLoading}
              >
                <SelectTrigger id="edit-branch-channel">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All channels</SelectItem>
                  {activeChannels.map((channel) => (
                    <SelectItem key={channel.id} value={String(channel.id)}>
                      {channel.label || channel.phone}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() =>
                renameTarget &&
                renameValue.trim() &&
                renameMutation.mutate({
                  id: renameTarget.id,
                  name: renameValue,
                  channelId: renameChannelId,
                })
              }
              disabled={!renameValue.trim() || renameMutation.isPending || channelsLoading}
            >
              {renameMutation.isPending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
              Save
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete “{deleteTarget?.name}”?</AlertDialogTitle>
            <AlertDialogDescription>
              Departments, agents and chats linked to this branch keep working without a
              branch. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => deleteTarget && deleteMutation.mutate(deleteTarget.id)}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              Delete branch
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/** Departments tab: create/rename/delete departments and assign agents. */
function DepartmentsPanel() {
  const { toast } = useToast();
  const [newName, setNewName] = useState("");
  const [newBranchId, setNewBranchId] = useState<string>("none");
  const [newChannelId, setNewChannelId] = useState<string>("all");
  const [renameTarget, setRenameTarget] = useState<Department | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [renameBranchId, setRenameBranchId] = useState<string>("none");
  const [renameChannelId, setRenameChannelId] = useState<string>("all");
  const [deleteTarget, setDeleteTarget] = useState<Department | null>(null);

  const { data, isLoading } = useQuery<DepartmentsResponse>({
    queryKey: DEPARTMENTS_KEY,
  });
  const departments = data?.departments ?? [];
  const departmentLimit = data?.departmentLimit ?? 0;
  const inboxAccess = data?.inboxAccess ?? false;
  const available = inboxAccess && departmentLimit > 0;
  const atLimit = departments.length >= departmentLimit;

  const { data: channels = [], isLoading: channelsLoading } = useQuery<Channel[]>({
    queryKey: ["/api/channels"],
  });
  const activeChannels = channels.filter(
    (channel) => channel.status === "ACTIVE" && channel.authStatus === "AUTHORIZED"
  );

  const channelLabelFor = (channelId: number | null | undefined): string => {
    if (channelId == null) return "All channels";
    const channel = activeChannels.find((c) => c.id === channelId);
    if (!channel) return "Channel unavailable";
    return channel.label || channel.phone || "Channel unavailable";
  };

  const { data: agentsData } = useQuery<AgentsResponse>({ queryKey: AGENTS_KEY });
  const agents = (agentsData?.agents ?? []).filter((agent) => agent.status === "active");

  const { data: branchesData } = useQuery<BranchesResponse>({ queryKey: BRANCHES_KEY });
  const branches = branchesData?.branches ?? [];
  const branchesEnabled = (branchesData?.branchLimit ?? 0) > 0;

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: DEPARTMENTS_KEY });
    queryClient.invalidateQueries({ queryKey: BRANCHES_KEY });
    queryClient.invalidateQueries({ queryKey: AGENTS_KEY });
    queryClient.invalidateQueries({ queryKey: ["/api/chats"] });
  };

  const createMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/departments", {
        name: newName,
        branchId: newBranchId === "none" ? null : Number(newBranchId),
        channelId: newChannelId === "all" ? null : Number(newChannelId),
      });
      return (await res.json()) as { success: boolean };
    },
    onSuccess: () => {
      setNewName("");
      setNewBranchId("none");
      setNewChannelId("all");
      invalidate();
      toast({ title: "Department created" });
    },
    onError: (error: any) => {
      toast({
        title: "Could not create department",
        description: error?.error || error?.message || "Please try again.",
        variant: "destructive",
      });
    },
  });

  const renameMutation = useMutation({
    mutationFn: async ({
      id,
      name,
      branchId,
      channelId,
    }: {
      id: number;
      name: string;
      branchId: string;
      channelId: string;
    }) => {
      const res = await apiRequest("PATCH", `/api/departments/${id}`, {
        name,
        branchId: branchId === "none" ? null : Number(branchId),
        channelId: channelId === "all" ? null : Number(channelId),
      });
      return (await res.json()) as { success: boolean };
    },
    onSuccess: () => {
      setRenameTarget(null);
      setRenameValue("");
      setRenameBranchId("none");
      setRenameChannelId("all");
      invalidate();
      toast({ title: "Department updated" });
    },
    onError: (error: any) => {
      toast({
        title: "Could not rename department",
        description: error?.error || error?.message || "Please try again.",
        variant: "destructive",
      });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async (id: number) => {
      const res = await apiRequest("DELETE", `/api/departments/${id}`);
      return (await res.json()) as { success: boolean };
    },
    onSuccess: () => {
      setDeleteTarget(null);
      invalidate();
      toast({
        title: "Department deleted",
        description: "Agents and chats routed to it were unassigned.",
      });
    },
    onError: (error: any) => {
      toast({
        title: "Could not delete department",
        description: error?.error || error?.message || "Please try again.",
        variant: "destructive",
      });
    },
  });

  const assignMutation = useMutation({
    mutationFn: async ({ agentId, departmentId }: { agentId: number; departmentId: number | null }) => {
      const res = await apiRequest("PATCH", `/api/agents/${agentId}`, { departmentId });
      return (await res.json()) as { success: boolean };
    },
    onSuccess: () => {
      invalidate();
      toast({ title: "Agent department updated" });
    },
    onError: (error: any) => {
      toast({
        title: "Could not update agent department",
        description: error?.error || error?.message || "Please try again.",
        variant: "destructive",
      });
    },
  });

  if (!available) {
    return (
      <Card className="border-dashed">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Crown className="h-5 w-5 text-amber-500" /> Departments are not included
          </CardTitle>
          <CardDescription>
            Your current plan does not include departments. Upgrade to route chats to
            teams and organise your agents.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Button asChild>
            <Link href="/pricing">View plans</Link>
          </Button>
        </CardContent>
      </Card>
    );
  }

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-muted/30 px-4 py-3">
        <div className="text-sm">
          <span className="font-medium">{departments.length}</span> of{" "}
          <span className="font-medium">{departmentLimit}</span> departments used
        </div>
        <Badge variant={atLimit ? "destructive" : "secondary"}>
          {atLimit ? "Limit reached" : `${departmentLimit - departments.length} available`}
        </Badge>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-lg">
            <Building2 className="h-5 w-5" /> Add a department
          </CardTitle>
          <CardDescription>
            Departments route conversations to a specific team. Agents belong to one
            department.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form
            className="flex flex-wrap items-end gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (newName.trim() && !atLimit && !createMutation.isPending) {
                createMutation.mutate();
              }
            }}
          >
            <div className="min-w-[220px] flex-1 space-y-1.5">
              <Label htmlFor="department-name">Name</Label>
              <Input
                id="department-name"
                value={newName}
                onChange={(event) => setNewName(event.target.value)}
                placeholder="Sales"
                maxLength={50}
                disabled={atLimit}
              />
            </div>
            {branchesEnabled && (
              <div className="w-[180px] space-y-1.5">
                <Label htmlFor="department-branch">Branch (optional)</Label>
                <Select value={newBranchId} onValueChange={setNewBranchId} disabled={atLimit}>
                  <SelectTrigger id="department-branch" data-testid="department-branch-select">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">No branch</SelectItem>
                    {branches.map((branch) => (
                      <SelectItem key={branch.id} value={String(branch.id)}>
                        {branch.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
            <div className="w-[200px] space-y-1.5">
              <Label htmlFor="department-channel">Channel</Label>
              <Select value={newChannelId} onValueChange={setNewChannelId} disabled={atLimit}>
                <SelectTrigger id="department-channel" data-testid="department-channel-select">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All channels</SelectItem>
                  {activeChannels.map((channel) => (
                    <SelectItem key={channel.id} value={String(channel.id)}>
                      {channel.label || channel.phone}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <Button
              type="submit"
              className="gap-1.5"
              disabled={!newName.trim() || atLimit || createMutation.isPending}
            >
              {createMutation.isPending ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Plus className="h-4 w-4" />
              )}
              Add department
            </Button>
          </form>
          {atLimit && (
            <p className="mt-2 flex items-center gap-1 text-xs text-amber-600">
              <AlertCircle className="h-3.5 w-3.5" />
              You have reached your department limit. Delete one to add another.
            </p>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-lg">Departments</CardTitle>
          <CardDescription>
            {isLoading ? "Loading…" : `${departments.length} total`}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          {departments.length === 0 && !isLoading && (
            <p className="py-6 text-center text-sm text-muted-foreground">
              No departments yet. Add your first one above.
            </p>
          )}
          {departments.map((department) => {
            const members = agents.filter((agent) => agent.departmentId === department.id);
            const channelLabel = channelLabelFor(department.channelId);
            const channelUnavailable =
              department.channelId != null && channelLabel === "Channel unavailable";
            return (
              <div
                key={department.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-md border p-3"
              >
                <div className="min-w-0">
                  <p className="truncate font-medium">
                    <Building2 className="mr-1.5 inline h-4 w-4 text-muted-foreground" />
                    {department.name}
                    {branchesEnabled && department.branchId != null && (
                      <span
                        className="ml-2 text-xs text-muted-foreground"
                        data-testid={`department-branch-${department.id}`}
                      >
                        <GitBranch className="mr-0.5 inline h-3 w-3" />
                        {department.branchName ??
                          branches.find((b) => b.id === department.branchId)?.name ??
                          "Branch unavailable"}
                      </span>
                    )}
                    <span
                      className={cn(
                        "ml-2 text-xs",
                        channelUnavailable ? "text-amber-600" : "text-muted-foreground"
                      )}
                      data-testid={`department-channel-${department.id}`}
                    >
                      {channelLabel}
                    </span>
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {members.length === 0
                      ? "No agents assigned"
                      : `${members.length} agent${members.length === 1 ? "" : "s"}: ${members
                          .map((member) => member.name)
                          .join(", ")}`}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-8 w-8 text-muted-foreground"
                    onClick={() => {
                      setRenameTarget(department);
                      setRenameValue(department.name);
                      setRenameBranchId(
                        department.branchId != null &&
                          branches.some((b) => b.id === department.branchId)
                          ? String(department.branchId)
                          : "none"
                      );
                      setRenameChannelId(
                        department.channelId != null &&
                          activeChannels.some((c) => c.id === department.channelId)
                          ? String(department.channelId)
                          : "all"
                      );
                    }}
                    aria-label={`Edit ${department.name}`}
                  >
                    <Pencil className="h-4 w-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-8 w-8 text-muted-foreground hover:text-destructive"
                    onClick={() => setDeleteTarget(department)}
                    aria-label={`Delete ${department.name}`}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
              </div>
            );
          })}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-lg">Agent departments</CardTitle>
          <CardDescription>Assign each active agent to a department.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          {agents.length === 0 && (
            <p className="py-6 text-center text-sm text-muted-foreground">
              No active agents yet. Add one in the Agents tab.
            </p>
          )}
          {agents.map((agent) => {
            const derivedBranch = derivedBranchLabel(agent.departmentName, agent.branchName);
            return (
              <div
                key={agent.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-md border p-3"
              >
                <div className="min-w-0">
                  <p className="truncate font-medium">{agent.name}</p>
                  <p className="truncate text-xs text-muted-foreground">{agent.email}</p>
                  {branchesEnabled && (
                    <p
                      className="truncate text-[11px] text-muted-foreground"
                      data-testid={`agent-departments-branch-${agent.id}`}
                    >
                      {derivedBranch ?? "No department selected — branch derived from department"}
                    </p>
                  )}
                </div>
                <Select
                  value={agent.departmentId != null ? String(agent.departmentId) : "none"}
                  onValueChange={(value) =>
                    assignMutation.mutate({
                      agentId: agent.id,
                      departmentId: value === "none" ? null : Number(value),
                    })
                  }
                  disabled={assignMutation.isPending}
                >
                  <SelectTrigger className="h-8 w-[180px] text-xs">
                    <SelectValue placeholder="No department" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">No department</SelectItem>
                    {departments.map((department) => (
                      <SelectItem key={department.id} value={String(department.id)}>
                        {branchesEnabled
                          ? departmentOptionLabel(department.name, department.branchName)
                          : department.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            );
          })}
        </CardContent>
      </Card>

      <AlertDialog
        open={renameTarget !== null}
        onOpenChange={(open) => !open && setRenameTarget(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Edit department</AlertDialogTitle>
            <AlertDialogDescription>
              Update “{renameTarget?.name}”. Existing assignments are kept.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-3 py-2">
            <div className="space-y-1.5">
              <Label htmlFor="edit-department-name">Name</Label>
              <Input
                id="edit-department-name"
                value={renameValue}
                onChange={(event) => setRenameValue(event.target.value)}
                maxLength={50}
                placeholder="Department name"
              />
            </div>
            {branchesEnabled && (
              <div className="space-y-1.5">
                <Label htmlFor="edit-department-branch">Branch (optional)</Label>
                <Select value={renameBranchId} onValueChange={setRenameBranchId}>
                  <SelectTrigger id="edit-department-branch">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">No branch</SelectItem>
                    {branches.map((branch) => (
                      <SelectItem key={branch.id} value={String(branch.id)}>
                        {branch.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
            <div className="space-y-1.5">
              <Label htmlFor="edit-department-channel">Channel</Label>
              <Select
                value={renameChannelId}
                onValueChange={setRenameChannelId}
                disabled={channelsLoading}
              >
                <SelectTrigger id="edit-department-channel">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All channels</SelectItem>
                  {activeChannels.map((channel) => (
                    <SelectItem key={channel.id} value={String(channel.id)}>
                      {channel.label || channel.phone}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() =>
                renameTarget &&
                renameValue.trim() &&
                renameMutation.mutate({
                  id: renameTarget.id,
                  name: renameValue,
                  branchId: renameBranchId,
                  channelId: renameChannelId,
                })
              }
              disabled={!renameValue.trim() || renameMutation.isPending || channelsLoading}
            >
              {renameMutation.isPending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
              Save
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete “{deleteTarget?.name}”?</AlertDialogTitle>
            <AlertDialogDescription>
              Agents in this department and any chats routed to it will be unassigned.
              This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => deleteTarget && deleteMutation.mutate(deleteTarget.id)}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              Delete department
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

export default function SettingsTeam() {
  const { toast } = useToast();
  const { user } = useEffectiveUser();

  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [departmentId, setDepartmentId] = useState<string>("none");
  const [channelIds, setChannelIds] = useState<number[]>([]);
  const [removeTarget, setRemoveTarget] = useState<Agent | null>(null);
  const [accessTarget, setAccessTarget] = useState<Agent | null>(null);
  const [accessIds, setAccessIds] = useState<number[]>([]);
  const [accessScope, setAccessScope] = useState<ChatScope>(DEFAULT_CHAT_SCOPE);
  const [deleteTarget, setDeleteTarget] = useState<Agent | null>(null);
  const [resetTarget, setResetTarget] = useState<Agent | null>(null);
  const [resetPassword, setResetPassword] = useState("");
  const [agentColor, setAgentColor] = useState<string | null>(null);

  const { data, isLoading } = useQuery<AgentsResponse>({
    queryKey: AGENTS_KEY,
  });

  const { data: channels = [], isLoading: channelsLoading } = useQuery<Channel[]>({
    queryKey: ["/api/channels"],
  });
  const activeChannels = channels.filter(
    (channel) => channel.status === "ACTIVE" && channel.authStatus === "AUTHORIZED"
  );
  const activeChannelIdSet = new Set(activeChannels.map((channel) => channel.id));

  const { data: branchesData } = useQuery<BranchesResponse>({ queryKey: BRANCHES_KEY });
  const branchesEnabled = (branchesData?.branchLimit ?? 0) > 0;
  const { data: departmentsData } = useQuery<DepartmentsResponse>({
    queryKey: DEPARTMENTS_KEY,
  });
  const departments = departmentsData?.departments ?? [];
  const departmentsEnabled = (departmentsData?.departmentLimit ?? 0) > 0;

  const agents = data?.agents ?? [];
  const activeAgents = agents.filter((agent) => agent.status === "active");
  const suspendedAgents = agents.filter((agent) => agent.status !== "active");
  const agentLimit = data?.agentLimit ?? 0;
  const inboxAccess = data?.inboxAccess ?? false;
  const teamAvailable = inboxAccess && agentLimit > 0;
  const atLimit = activeAgents.length >= agentLimit;

  const selectedInviteDepartment =
    departments.find((department) => String(department.id) === departmentId) ?? null;
  const inviteDerivedBranch = selectedInviteDepartment
    ? derivedBranchLabel(selectedInviteDepartment.name, selectedInviteDepartment.branchName)
    : null;

  const createMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/agents", {
        name,
        email,
        password,
        // Branch is derived from the department on the server; never send an
        // independent branch selection.
        departmentId: departmentId === "none" ? null : Number(departmentId),
        channelIds: channelIds.length > 0 ? channelIds : null,
        color: agentColor,
      });
      return (await res.json()) as { success: boolean };
    },
    onSuccess: () => {
      setName("");
      setEmail("");
      setPassword("");
      setDepartmentId("none");
      setChannelIds([]);
      setAgentColor(null);
      queryClient.invalidateQueries({ queryKey: AGENTS_KEY });
      queryClient.invalidateQueries({ queryKey: DEPARTMENTS_KEY });
      queryClient.invalidateQueries({ queryKey: BRANCHES_KEY });
      queryClient.invalidateQueries({ queryKey: ["/api/chats"] });
      toast({ title: "Agent added", description: "They can now sign in with their email and password." });
    },
    onError: (error: any) => {
      toast({
        title: "Could not add agent",
        description: error?.error || error?.message || "Please try again.",
        variant: "destructive",
      });
    },
  });

  const removeMutation = useMutation({
    mutationFn: async (id: number) => {
      const res = await apiRequest("DELETE", `/api/agents/${id}`);
      return (await res.json()) as { success: boolean };
    },
    onSuccess: () => {
      setRemoveTarget(null);
      queryClient.invalidateQueries({ queryKey: AGENTS_KEY });
      toast({ title: "Agent removed", description: "Their access was suspended. History is preserved." });
    },
    onError: (error: any) => {
      toast({
        title: "Could not remove agent",
        description: error?.error || error?.message || "Please try again.",
        variant: "destructive",
      });
    },
  });

  const reactivateMutation = useMutation({
    mutationFn: async (id: number) => {
      const res = await apiRequest("POST", `/api/agents/${id}/reactivate`);
      return (await res.json()) as { success: boolean };
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: AGENTS_KEY });
      toast({ title: "Agent reactivated" });
    },
    onError: (error: any) => {
      toast({
        title: "Could not reactivate agent",
        description: error?.error || error?.message || "Please try again.",
        variant: "destructive",
      });
    },
  });

  const canSubmit =
    name.trim().length > 0 &&
    email.trim().length > 0 &&
    password.length >= 8 &&
    teamAvailable &&
    !atLimit &&
    !createMutation.isPending;

  const toggleChannel = (id: number) =>
    setChannelIds((prev) =>
      prev.includes(id) ? prev.filter((c) => c !== id) : [...prev, id]
    );

  const updateAccessMutation = useMutation({
    mutationFn: async ({
      agentId,
      channelIds: ids,
      chatScope,
    }: {
      agentId: number;
      channelIds: number[];
      chatScope: ChatScope;
    }) => {
      // Only send assignable channels; stale/deleted/unauthorized ids from older
      // rows must not block saving a valid selection.
      const validIds = ids.filter((id) => activeChannelIdSet.has(Number(id)));
      const res = await apiRequest("PATCH", `/api/agents/${agentId}`, {
        channelIds: validIds.length > 0 ? validIds : null,
        chatScope,
      });
      return (await res.json()) as { success: boolean };
    },
    onSuccess: () => {
      setAccessTarget(null);
      queryClient.invalidateQueries({ queryKey: AGENTS_KEY });
      queryClient.invalidateQueries({ queryKey: ["/api/chats"] });
      toast({ title: "Agent access updated" });
    },
    onError: (error: any) => {
      toast({
        title: "Could not update agent access",
        description: error?.error || error?.message || "Please try again.",
        variant: "destructive",
      });
    },
  });

  const deleteAgentMutation = useMutation({
    mutationFn: async (id: number) => {
      const res = await apiRequest("DELETE", `/api/agents/${id}/permanent`);
      return (await res.json()) as { success: boolean };
    },
    onSuccess: () => {
      setDeleteTarget(null);
      queryClient.invalidateQueries({ queryKey: AGENTS_KEY });
      toast({ title: "Agent deleted", description: "Their account was permanently removed." });
    },
    onError: (error: any) => {
      toast({
        title: "Could not delete agent",
        description: error?.error || error?.message || "Please try again.",
        variant: "destructive",
      });
    },
  });

  const resetPasswordMutation = useMutation({
    mutationFn: async ({ id, password }: { id: number; password: string }) => {
      const res = await apiRequest("POST", `/api/agents/${id}/reset-password`, { password });
      return (await res.json()) as { success: boolean };
    },
    onSuccess: () => {
      setResetTarget(null);
      setResetPassword("");
      toast({
        title: "Password reset",
        description: "The agent is signed out and must log in with the new password.",
      });
    },
    onError: (error: any) => {
      toast({
        title: "Could not reset password",
        description: error?.error || error?.message || "Please try again.",
        variant: "destructive",
      });
    },
  });

  const accessScopeOptions = chatScopeOptions(agentChatScopeContext(accessTarget));

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <div>
        <h1 className="flex items-center gap-2 text-2xl font-semibold">
          <Users className="h-6 w-6" /> Team
        </h1>
        <p className="text-sm text-muted-foreground">
          Invite agents who share your channels and inbox. Each agent signs in with
          their own email and password.
        </p>
      </div>

      <Tabs defaultValue="agents" className="space-y-6">
        <TabsList>
          <TabsTrigger value="agents" className="gap-1.5">
            <Users className="h-4 w-4" /> Agents
          </TabsTrigger>
          <TabsTrigger value="departments" className="gap-1.5">
            <Building2 className="h-4 w-4" /> Departments
          </TabsTrigger>
          <TabsTrigger value="branches" className="gap-1.5">
            <GitBranch className="h-4 w-4" /> Branches
          </TabsTrigger>
        </TabsList>

        <TabsContent value="agents" className="space-y-6">
      {!teamAvailable ? (
        <Card className="border-dashed">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Crown className="h-5 w-5 text-amber-500" /> Team members are not included
            </CardTitle>
            <CardDescription>
              Your current plan does not allow agents. Upgrade to a plan with Inbox
              access and a team limit to invite sub-users.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button asChild>
              <Link href="/pricing">View plans</Link>
            </Button>
          </CardContent>
        </Card>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-muted/30 px-4 py-3">
            <div className="text-sm">
              <span className="font-medium">{activeAgents.length}</span> of{" "}
              <span className="font-medium">{agentLimit}</span> agent seats used
            </div>
            <Badge variant={atLimit ? "destructive" : "secondary"}>
              {atLimit ? "Limit reached" : `${agentLimit - activeAgents.length} available`}
            </Badge>
          </div>

          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-lg">
                <UserPlus className="h-5 w-5" /> Invite an agent
              </CardTitle>
              <CardDescription>
                Create a login for a team member. Password must be at least 8 characters.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form
                className="grid gap-3 sm:grid-cols-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (canSubmit) createMutation.mutate();
                }}
              >
                <div className="space-y-1.5">
                  <Label htmlFor="agent-name">Name</Label>
                  <Input
                    id="agent-name"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    placeholder="Sara Ali"
                    disabled={atLimit}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="agent-email">Email</Label>
                  <Input
                    id="agent-email"
                    type="email"
                    value={email}
                    onChange={(event) => setEmail(event.target.value)}
                    placeholder="sara@company.com"
                    disabled={atLimit}
                  />
                </div>
                <div className="space-y-1.5 sm:col-span-2">
                  <Label htmlFor="agent-password">Temporary password</Label>
                  <Input
                    id="agent-password"
                    type="text"
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    placeholder="At least 8 characters"
                    disabled={atLimit}
                  />
                </div>
                {departmentsEnabled && (
                  <div className="space-y-1.5 sm:col-span-2">
                    <Label htmlFor="agent-department">Department (optional)</Label>
                    <Select
                      value={departmentId}
                      onValueChange={setDepartmentId}
                      disabled={atLimit}
                    >
                      <SelectTrigger id="agent-department" data-testid="agent-department-select">
                        <SelectValue placeholder="No department" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="none">No department</SelectItem>
                        {departments.map((department) => (
                          <SelectItem key={department.id} value={String(department.id)}>
                            {branchesEnabled
                              ? departmentOptionLabel(department.name, department.branchName)
                              : department.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {branchesEnabled && (
                      <p
                        className="text-[11px] text-muted-foreground"
                        data-testid="agent-derived-branch"
                      >
                        {selectedInviteDepartment
                          ? inviteDerivedBranch
                          : "Branch is derived from the selected department."}
                      </p>
                    )}
                  </div>
                )}
                <div className="space-y-1.5 sm:col-span-2">
                  <Label>Channel access</Label>
                  <div className="flex flex-wrap gap-2">
                    {activeChannels.length === 0 ? (
                      <p className="text-xs text-muted-foreground">No active channels yet.</p>
                    ) : (
                      activeChannels.map((channel) => {
                        const checked = channelIds.includes(channel.id);
                        return (
                          <button
                            key={channel.id}
                            type="button"
                            onClick={() => toggleChannel(channel.id)}
                            disabled={atLimit}
                            className={cn(
                              "flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-colors",
                              checked
                                ? "border-primary bg-primary/10 text-primary"
                                : "text-muted-foreground hover:bg-accent"
                            )}
                            data-testid={`agent-channel-${channel.id}`}
                          >
                            {checked && <Check className="h-3 w-3" />}
                            {channel.label || channel.phone}
                          </button>
                        );
                      })
                    )}
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    {channelIds.length === 0
                      ? "All channels (leave empty for full access)."
                      : `${channelIds.length} channel${channelIds.length === 1 ? "" : "s"} selected.`}
                  </p>
                </div>
                <div className="space-y-1.5 sm:col-span-2">
                  <Label>Badge color</Label>
                  <div className="flex flex-wrap gap-1.5">
                    {USER_COLORS.map((color) => (
                      <button
                        key={color.bg}
                        type="button"
                        onClick={() => setAgentColor(agentColor === color.bg ? null : color.bg)}
                        disabled={atLimit}
                        className={cn(
                          "h-6 w-6 rounded-full border",
                          agentColor === color.bg ? "ring-2 ring-primary ring-offset-1" : "hover:scale-110"
                        )}
                        style={{ backgroundColor: color.bg }}
                        aria-label={`Badge color ${color.bg}`}
                      />
                    ))}
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    {agentColor ? "A colour is assigned." : "Auto-assign a colour from their initials."}
                  </p>
                </div>
                <div className="sm:col-span-2">
                  <Button type="submit" disabled={!canSubmit} className="gap-1.5">
                    {createMutation.isPending ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Plus className="h-4 w-4" />
                    )}
                    Add agent
                  </Button>
                  {atLimit && (
                    <p className="mt-2 flex items-center gap-1 text-xs text-amber-600">
                      <AlertCircle className="h-3.5 w-3.5" />
                      You have reached your agent limit. Upgrade to add more.
                    </p>
                  )}
                </div>
              </form>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-lg">Agents</CardTitle>
              <CardDescription>
                {isLoading ? "Loading…" : `${activeAgents.length} active`}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-2">
              {activeAgents.length === 0 && !isLoading && (
                <p className="py-6 text-center text-sm text-muted-foreground">
                  No agents yet. Add your first team member above.
                </p>
              )}
              {activeAgents.map((agent) => {
                const derivedBranch = derivedBranchLabel(agent.departmentName, agent.branchName);
                return (
                <div
                  key={agent.id}
                  className="flex items-center justify-between gap-3 rounded-md border p-3"
                >
                  <div className="min-w-0">
                    <p className="truncate font-medium">{agent.name}</p>
                    <p className="truncate text-xs text-muted-foreground">{agent.email}</p>
                    {branchesEnabled && (
                      <p
                        className="truncate text-[11px] text-muted-foreground"
                        data-testid={`agent-derived-branch-${agent.id}`}
                      >
                        {derivedBranch ?? "No department selected — branch derived from department"}
                      </p>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {agent.departmentName && (
                      <Badge variant="outline" className="gap-1">
                        <Building2 className="h-3 w-3" /> {agent.departmentName}
                      </Badge>
                    )}
                    <Badge variant="outline" className="gap-1">
                      {chatScopeShortLabel(agentEffectiveChatScope(agent))}
                    </Badge>
                    <Badge variant="secondary" className="gap-1">
                      {agent.channelIds && agent.channelIds.length > 0
                        ? `${agent.channelIds.length} channel${
                            agent.channelIds.length === 1 ? "" : "s"
                          }`
                        : "All channels"}
                    </Badge>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-8 gap-1 px-2 text-xs"
                      onClick={() => {
                        setAccessTarget(agent);
                        setAccessIds(
                          (agent.channelIds ?? []).filter((id) =>
                            activeChannelIdSet.has(Number(id))
                          )
                        );
                        setAccessScope(agentEffectiveChatScope(agent));
                      }}
                      aria-label={`Edit access for ${agent.name}`}
                    >
                      <Pencil className="h-3.5 w-3.5" /> Access
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8 text-amber-500 hover:text-amber-600"
                      onClick={() => setRemoveTarget(agent)}
                      aria-label={`Suspend ${agent.name}`}
                      title={`Suspend ${agent.name}`}
                    >
                      <Ban className="h-4 w-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8 text-muted-foreground"
                      onClick={() => {
                        setResetTarget(agent);
                        setResetPassword("");
                      }}
                      aria-label={`Reset password for ${agent.name}`}
                    >
                      <KeyRound className="h-4 w-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8 text-destructive hover:text-destructive/80"
                      onClick={() => setDeleteTarget(agent)}
                      aria-label={`Delete ${agent.name}`}
                      title={`Delete ${agent.name}`}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                </div>
                );
              })}

              {suspendedAgents.length > 0 && (
                <div className="pt-4">
                  <p className="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                    Suspended
                  </p>
                  <div className="space-y-2">
                    {suspendedAgents.map((agent) => (
                      <div
                        key={agent.id}
                        className="flex items-center justify-between gap-3 rounded-md border border-dashed p-3 opacity-80"
                      >
                        <div className="min-w-0">
                          <p className="truncate font-medium">{agent.name}</p>
                          <p className="truncate text-xs text-muted-foreground">{agent.email}</p>
                          {agent.createdAt && (
                            <p className="text-[11px] text-muted-foreground">
                              Added {format(new Date(agent.createdAt), "PP")}
                            </p>
                          )}
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          <Badge variant="outline">Suspended</Badge>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-8 gap-1 text-xs"
                            onClick={() => reactivateMutation.mutate(agent.id)}
                            disabled={atLimit || reactivateMutation.isPending}
                          >
                            <RotateCcw className="h-3.5 w-3.5" /> Restore
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-8 w-8 text-destructive hover:text-destructive/80"
                            onClick={() => setDeleteTarget(agent)}
                            aria-label={`Delete ${agent.name}`}
                            title={`Delete ${agent.name}`}
                          >
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        </>
      )}
        </TabsContent>

        <TabsContent value="departments" className="space-y-6">
          <DepartmentsPanel />
        </TabsContent>

        <TabsContent value="branches" className="space-y-6">
          <BranchesPanel />
        </TabsContent>
      </Tabs>

      <AlertDialog
        open={accessTarget !== null}
        onOpenChange={(open) => !open && setAccessTarget(null)}
      >
        <AlertDialogContent className="max-h-[90vh] overflow-y-auto">
          <AlertDialogHeader>
            <AlertDialogTitle>Access for {accessTarget?.name}</AlertDialogTitle>
            <AlertDialogDescription>
              Choose which channels and chats this agent can see.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <p className="text-sm font-medium">Channel access</p>
              <div className="flex flex-wrap gap-2">
              {channelsLoading ? (
                <p className="text-xs text-muted-foreground">Loading channels…</p>
              ) : activeChannels.length === 0 ? (
                <p className="text-xs text-muted-foreground">No active channels yet.</p>
              ) : (
                activeChannels.map((channel) => {
                  const checked = accessIds.includes(channel.id);
                  return (
                    <button
                      key={channel.id}
                      type="button"
                      onClick={() =>
                        setAccessIds((prev) =>
                          prev.includes(channel.id)
                            ? prev.filter((c) => c !== channel.id)
                            : [...prev, channel.id]
                        )
                      }
                      className={cn(
                        "flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-colors",
                        checked
                          ? "border-primary bg-primary/10 text-primary"
                          : "text-muted-foreground hover:bg-accent"
                      )}
                      data-testid={`access-channel-${channel.id}`}
                    >
                      {checked && <Check className="h-3 w-3" />}
                      {channel.label || channel.phone}
                    </button>
                  );
                })
              )}
            </div>
            <p className="text-[11px] text-muted-foreground">
              {accessIds.length === 0
                ? "All channels."
                : `${accessIds.length} channel${accessIds.length === 1 ? "" : "s"} selected.`}
            </p>
            {!channelsLoading &&
              accessTarget &&
              (() => {
                const staleCount = (accessTarget.channelIds ?? []).filter(
                  (id) => !activeChannelIdSet.has(Number(id))
                ).length;
                if (staleCount === 0) return null;
                return (
                  <p
                    className="flex items-start gap-1.5 text-[11px] text-amber-600"
                    data-testid="access-stale-notice"
                  >
                    <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>
                      {staleCount} previously assigned channel
                      {staleCount === 1 ? " is" : "s are"} no longer active and will be
                      removed when you save.
                    </span>
                  </p>
                );
              })()}
            </div>

            <div className="space-y-2">
              <p className="text-sm font-medium">Chat visibility</p>
              <RadioGroup
                value={accessScope}
                onValueChange={(value) => setAccessScope(value as ChatScope)}
                className="gap-2"
              >
                {accessScopeOptions.map((option) => (
                  <label
                    key={option.value}
                    htmlFor={`access-scope-${option.value}`}
                    className={cn(
                      "flex cursor-pointer items-start gap-2 rounded-md border p-2 text-sm",
                      option.disabled
                        ? "cursor-not-allowed opacity-60"
                        : "hover:bg-accent/50",
                      accessScope === option.value && "border-primary bg-primary/5"
                    )}
                  >
                    <RadioGroupItem
                      id={`access-scope-${option.value}`}
                      value={option.value}
                      disabled={option.disabled}
                      className="mt-0.5"
                      data-testid={`access-scope-${option.value}`}
                    />
                    <span className="space-y-0.5">
                      <span className="block font-medium">{option.label}</span>
                      <span className="block text-xs text-muted-foreground">
                        {option.description}
                      </span>
                    </span>
                  </label>
                ))}
              </RadioGroup>
            </div>
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() =>
                accessTarget &&
                updateAccessMutation.mutate({
                  agentId: accessTarget.id,
                  channelIds: accessIds,
                  chatScope: accessScope,
                })
              }
              disabled={updateAccessMutation.isPending || channelsLoading}
            >
              {updateAccessMutation.isPending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
              Save
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={removeTarget !== null}
        onOpenChange={(open) => !open && setRemoveTarget(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Suspend {removeTarget?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              They will be signed out and can no longer log in. You can restore them later.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => removeTarget && removeMutation.mutate(removeTarget.id)}
              className="bg-amber-600 text-white hover:bg-amber-700"
            >
              Suspend agent
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {deleteTarget?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              This permanently removes their account and frees their seat. Their chat
              history stays in your inbox, but this cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => deleteTarget && deleteAgentMutation.mutate(deleteTarget.id)}
              disabled={deleteAgentMutation.isPending}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {deleteAgentMutation.isPending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
              Delete agent
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={resetTarget !== null}
        onOpenChange={(open) => !open && setResetTarget(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Reset password for {resetTarget?.name}</AlertDialogTitle>
            <AlertDialogDescription>
              Set a new password. The agent is signed out and must log in again with it.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-2 py-2">
            <div className="flex flex-col gap-2 sm:flex-row">
              <Input
                type="text"
                value={resetPassword}
                onChange={(event) => setResetPassword(event.target.value)}
                placeholder="New password (min 8 characters)"
                minLength={8}
                className="flex-1"
                data-testid="input-agent-reset-password"
              />
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";
                  let pw = "";
                  for (let i = 0; i < 12; i++) pw += chars[Math.floor(Math.random() * chars.length)];
                  setResetPassword(pw);
                }}
                data-testid="button-agent-generate-password"
              >
                Generate
              </Button>
            </div>
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() =>
                resetTarget &&
                resetPassword.length >= 8 &&
                resetPasswordMutation.mutate({ id: resetTarget.id, password: resetPassword })
              }
              disabled={resetPassword.length < 8 || resetPasswordMutation.isPending}
            >
              {resetPasswordMutation.isPending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
              Save
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {user?.email && (
        <p className="text-center text-xs text-muted-foreground">
          Signed in as {user.email}
        </p>
      )}
    </div>
  );
}
