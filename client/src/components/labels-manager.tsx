import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Check, Loader2, Pencil, Plus, Tag, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";
import { useEffectiveUser } from "@/hooks/use-effective-user";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { labelColorFor, LABEL_COLORS, DEFAULT_LABEL_COLOR } from "@/lib/label-colors";
import { cn } from "@/lib/utils";

type Label = {
  id: number;
  name: string;
  color: string;
  chatCount: number;
  createdAt: string;
  updatedAt: string;
};

function ColorSwatches({
  value,
  onChange,
}: {
  value: string;
  onChange: (color: string) => void;
}) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {LABEL_COLORS.map((color) => (
        <button
          key={color.bg}
          type="button"
          onClick={() => onChange(color.bg)}
          aria-label={`Color ${color.bg}`}
          className={cn(
            "flex h-6 w-6 items-center justify-center rounded-full border",
            value === color.bg ? "ring-2 ring-primary ring-offset-1" : "hover:scale-110"
          )}
          style={{ backgroundColor: color.bg, borderColor: color.border }}
        >
          {value === color.bg && <Check className="h-3.5 w-3.5" style={{ color: color.text }} />}
        </button>
      ))}
    </div>
  );
}

/** Create / rename / recolor / delete CRM labels (Settings → Labels). */
export default function LabelsManager() {
  const { toast } = useToast();
  const { user } = useEffectiveUser();
  // Owners and the platform admin can delete labels; agents cannot.
  const canDeleteLabels = user?.isAdmin === true || !user?.isAgent;
  const [newName, setNewName] = useState("");
  const [newColor, setNewColor] = useState(DEFAULT_LABEL_COLOR.bg);
  const [editing, setEditing] = useState<Label | null>(null);
  const [editName, setEditName] = useState("");
  const [editColor, setEditColor] = useState(DEFAULT_LABEL_COLOR.bg);

  const { data } = useQuery<{ labels: Label[] }>({ queryKey: ["/api/labels"] });
  const labels = data?.labels ?? [];

  const createMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/labels", {
        name: newName.trim(),
        color: newColor,
      });
      return (await res.json()) as Label;
    },
    onSuccess: () => {
      setNewName("");
      setNewColor(DEFAULT_LABEL_COLOR.bg);
      queryClient.invalidateQueries({ queryKey: ["/api/labels"] });
      toast({ title: "Label created" });
    },
    onError: (error: any) => {
      toast({
        title: "Could not create label",
        description: error?.error || error?.message || "Please try again.",
        variant: "destructive",
      });
    },
  });

  const updateMutation = useMutation({
    mutationFn: async ({ id, name, color }: { id: number; name: string; color: string }) => {
      const res = await apiRequest("PATCH", `/api/labels/${id}`, { name, color });
      return (await res.json()) as Label;
    },
    onSuccess: () => {
      setEditing(null);
      queryClient.invalidateQueries({ queryKey: ["/api/labels"] });
      toast({ title: "Label updated" });
    },
    onError: (error: any) => {
      toast({
        title: "Could not update label",
        description: error?.error || error?.message || "Please try again.",
        variant: "destructive",
      });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async (id: number) => {
      await apiRequest("DELETE", `/api/labels/${id}`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/labels"] });
      toast({ title: "Label deleted" });
    },
    onError: (error: any) => {
      toast({
        title: "Could not delete label",
        description: error?.error || error?.message || "Please try again.",
        variant: "destructive",
      });
    },
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Tag className="h-5 w-5" />
          Labels
        </CardTitle>
        <CardDescription>
          Create, rename, recolour and delete the labels used to organise
          conversations in the Inbox.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex items-center gap-2">
          <Input
            value={newName}
            onChange={(event) => setNewName(event.target.value)}
            placeholder="New label name"
            maxLength={50}
            className="h-9"
            onKeyDown={(event) => {
              if (event.key === "Enter" && newName.trim()) createMutation.mutate();
            }}
            data-testid="input-settings-label-name"
          />
          <Button
            onClick={() => createMutation.mutate()}
            disabled={!newName.trim() || createMutation.isPending}
            className="gap-1"
            data-testid="button-settings-create-label"
          >
            {createMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
            Create
          </Button>
        </div>
        <ColorSwatches value={newColor} onChange={setNewColor} />

        <div className="divide-y rounded-md border">
          {labels.length === 0 ? (
            <p className="px-3 py-6 text-center text-sm text-muted-foreground">
              No labels yet. Create your first one above.
            </p>
          ) : (
            labels.map((label) => {
              const c = labelColorFor(label.color);
              const isEditing = editing?.id === label.id;
              return (
                <div key={label.id} className="flex items-center gap-2 px-3 py-2">
                  {isEditing ? (
                    <>
                      <Input
                        value={editName}
                        onChange={(event) => setEditName(event.target.value)}
                        maxLength={50}
                        className="h-8 flex-1 text-sm"
                        autoFocus
                        data-testid="input-settings-edit-label-name"
                      />
                      <ColorSwatches value={editColor} onChange={setEditColor} />
                      <Button
                        size="sm"
                        onClick={() =>
                          updateMutation.mutate({ id: label.id, name: editName.trim(), color: editColor })
                        }
                        disabled={!editName.trim() || updateMutation.isPending}
                        data-testid="button-settings-save-label"
                      >
                        {updateMutation.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Save"}
                      </Button>
                      <Button
                        size="icon"
                        variant="ghost"
                        className="h-8 w-8"
                        onClick={() => setEditing(null)}
                        aria-label="Cancel edit"
                      >
                        <X className="h-4 w-4" />
                      </Button>
                    </>
                  ) : (
                    <>
                      <span
                        className="inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs font-medium"
                        style={{ backgroundColor: c.bg, color: c.text, borderColor: c.border }}
                      >
                        {label.name}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {label.chatCount} chat{label.chatCount === 1 ? "" : "s"}
                      </span>
                      <span className="ml-auto flex items-center gap-0.5">
                        <Button
                          size="icon"
                          variant="ghost"
                          className="h-8 w-8 text-muted-foreground"
                          onClick={() => {
                            setEditing(label);
                            setEditName(label.name);
                            setEditColor(label.color);
                          }}
                          aria-label={`Edit ${label.name}`}
                          data-testid={`button-settings-edit-label-${label.id}`}
                        >
                          <Pencil className="h-4 w-4" />
                        </Button>
                        {canDeleteLabels && (
                          <Button
                            size="icon"
                            variant="ghost"
                            className="h-8 w-8 text-muted-foreground hover:text-destructive"
                            onClick={() => {
                              if (confirm(`Delete "${label.name}"? This removes it from all conversations.`)) {
                                deleteMutation.mutate(label.id);
                              }
                            }}
                            aria-label={`Delete ${label.name}`}
                            data-testid={`button-settings-delete-label-${label.id}`}
                          >
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        )}
                      </span>
                    </>
                  )}
                </div>
              );
            })
          )}
        </div>
      </CardContent>
    </Card>
  );
}
