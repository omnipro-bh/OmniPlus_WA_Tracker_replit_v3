import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  AlertCircle,
  Check,
  Crown,
  Loader2,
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
import { format } from "date-fns";

type Agent = {
  id: number;
  name: string;
  email: string;
  role: string;
  status: string;
  createdAt: string | null;
};

type AgentsResponse = {
  agents: Agent[];
  agentLimit: number;
  inboxAccess: boolean;
  activeCount: number;
};

const AGENTS_KEY = ["/api/agents"] as const;

export default function SettingsTeam() {
  const { toast } = useToast();
  const { user } = useEffectiveUser();

  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [removeTarget, setRemoveTarget] = useState<Agent | null>(null);

  const { data, isLoading } = useQuery<AgentsResponse>({
    queryKey: AGENTS_KEY,
  });

  const agents = data?.agents ?? [];
  const activeAgents = agents.filter((agent) => agent.status === "active");
  const suspendedAgents = agents.filter((agent) => agent.status !== "active");
  const agentLimit = data?.agentLimit ?? 0;
  const inboxAccess = data?.inboxAccess ?? false;
  const teamAvailable = inboxAccess && agentLimit > 0;
  const atLimit = activeAgents.length >= agentLimit;

  const createMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/agents", { name, email, password });
      return (await res.json()) as { success: boolean };
    },
    onSuccess: () => {
      setName("");
      setEmail("");
      setPassword("");
      queryClient.invalidateQueries({ queryKey: AGENTS_KEY });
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
              {activeAgents.map((agent) => (
                <div
                  key={agent.id}
                  className="flex items-center justify-between gap-3 rounded-md border p-3"
                >
                  <div className="min-w-0">
                    <p className="truncate font-medium">{agent.name}</p>
                    <p className="truncate text-xs text-muted-foreground">{agent.email}</p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <Badge variant="secondary" className="gap-1">
                      <Check className="h-3 w-3" /> Active
                    </Badge>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8 text-muted-foreground hover:text-destructive"
                      onClick={() => setRemoveTarget(agent)}
                      aria-label={`Remove ${agent.name}`}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                </div>
              ))}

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

      <AlertDialog
        open={removeTarget !== null}
        onOpenChange={(open) => !open && setRemoveTarget(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {removeTarget?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              They will be signed out and can no longer log in. Their chat history and
              assignments are kept for auditing, and you can restore them later.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => removeTarget && removeMutation.mutate(removeTarget.id)}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              Remove agent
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
