import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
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
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useMutation, useQuery } from "@tanstack/react-query";
import { MessageSquareText, Pencil, Plus, Trash2, X, CornerUpLeft } from "lucide-react";

type QuickReply = {
  id: number;
  shortcut: string;
  content: string;
  createdAt: string;
  updatedAt: string;
};

const MAX_CONTENT_LENGTH = 4096;

export default function QuickRepliesDialog({
  open,
  onOpenChange,
  onInsert,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** When provided, each saved reply can be inserted straight into the composer. */
  onInsert?: (content: string) => void;
}) {
  const { toast } = useToast();
  const [editingId, setEditingId] = useState<number | null>(null);
  const [shortcut, setShortcut] = useState("");
  const [content, setContent] = useState("");
  const [deleteId, setDeleteId] = useState<number | null>(null);

  const { data, isLoading } = useQuery<{ quickReplies: QuickReply[] }>({
    queryKey: ["/api/quick-replies"],
  });
  const quickReplies = data?.quickReplies ?? [];

  const resetForm = () => {
    setEditingId(null);
    setShortcut("");
    setContent("");
  };

  // Closing the dialog resets any in-progress edit so a stale draft never
  // reappears the next time it opens.
  useEffect(() => {
    if (!open) {
      resetForm();
      setDeleteId(null);
    }
  }, [open]);

  const saveMutation = useMutation({
    mutationFn: async () => {
      const payload = { shortcut: shortcut.trim(), content: content.trim() };
      const res =
        editingId === null
          ? await apiRequest("POST", "/api/quick-replies", payload)
          : await apiRequest("PATCH", `/api/quick-replies/${editingId}`, payload);
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/quick-replies"] });
      toast({
        title: editingId === null ? "Quick reply added" : "Quick reply updated",
        description: `Use /${shortcut.trim().replace(/^\/+/, "").toLowerCase()} in the Inbox composer.`,
      });
      resetForm();
    },
    onError: (error: any) => {
      toast({
        title: "Could not save quick reply",
        description: error.error || "Please try again.",
        variant: "destructive",
      });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async (id: number) => {
      await apiRequest("DELETE", `/api/quick-replies/${id}`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/quick-replies"] });
      toast({ title: "Quick reply deleted" });
      if (editingId === deleteId) resetForm();
    },
    onError: (error: any) => {
      toast({
        title: "Could not delete quick reply",
        description: error.error || "Please try again.",
        variant: "destructive",
      });
    },
  });

  const startEdit = (reply: QuickReply) => {
    setEditingId(reply.id);
    setShortcut(reply.shortcut);
    setContent(reply.content);
  };

  const canSave = shortcut.trim().length > 0 && content.trim().length > 0;

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <MessageSquareText className="h-5 w-5" />
              Quick Replies
            </DialogTitle>
            <DialogDescription>
              Canned responses shared with your whole team. In the Inbox, type{" "}
              <code className="font-mono">/</code> to pick one.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            <div className="space-y-3 rounded-lg border p-4">
              <div className="flex items-center justify-between">
                <Label className="text-sm font-medium">
                  {editingId === null ? "New quick reply" : "Edit quick reply"}
                </Label>
                {editingId !== null && (
                  <Button variant="ghost" size="sm" onClick={resetForm}>
                    <X className="mr-1 h-4 w-4" /> Cancel
                  </Button>
                )}
              </div>

              <div className="space-y-2">
                <Label htmlFor="quick-reply-shortcut">Shortcut</Label>
                <div className="flex items-center gap-2">
                  <span className="font-mono text-muted-foreground">/</span>
                  <Input
                    id="quick-reply-shortcut"
                    value={shortcut}
                    onChange={(e) => setShortcut(e.target.value.replace(/^\/+/, ""))}
                    placeholder="price"
                    maxLength={32}
                    autoComplete="off"
                    data-testid="input-quick-reply-shortcut"
                  />
                </div>
                <p className="text-xs text-muted-foreground">
                  Letters, numbers, - and _ only. Example: <code>/price</code>
                </p>
              </div>

              <div className="space-y-2">
                <Label htmlFor="quick-reply-content">Message</Label>
                <Textarea
                  id="quick-reply-content"
                  value={content}
                  onChange={(e) => setContent(e.target.value)}
                  placeholder="Thanks for reaching out! Our prices start at…"
                  rows={4}
                  maxLength={MAX_CONTENT_LENGTH}
                  data-testid="input-quick-reply-content"
                />
                <p className="text-right text-xs text-muted-foreground">
                  {content.length}/{MAX_CONTENT_LENGTH}
                </p>
              </div>

              <Button
                onClick={() => saveMutation.mutate()}
                disabled={!canSave || saveMutation.isPending}
                data-testid="button-save-quick-reply"
              >
                {editingId === null ? (
                  <>
                    <Plus className="mr-2 h-4 w-4" />
                    {saveMutation.isPending ? "Saving…" : "Add Quick Reply"}
                  </>
                ) : saveMutation.isPending ? (
                  "Saving…"
                ) : (
                  "Save Changes"
                )}
              </Button>
            </div>

            <div className="space-y-2">
              <Label>Saved replies ({quickReplies.length})</Label>
              {isLoading ? (
                <p className="text-sm text-muted-foreground">Loading…</p>
              ) : quickReplies.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  No quick replies yet. Add your first one above.
                </p>
              ) : (
                <div className="divide-y rounded-md border">
                  {quickReplies.map((reply) => (
                    <div
                      key={reply.id}
                      className="flex flex-col gap-2 p-3 sm:flex-row sm:items-start sm:justify-between"
                      data-testid={`row-quick-reply-${reply.id}`}
                    >
                      <div className="min-w-0 space-y-1">
                        <code className="text-sm font-semibold">/{reply.shortcut}</code>
                        <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">
                          {reply.content}
                        </p>
                      </div>
                      <div className="flex shrink-0 gap-2">
                        {onInsert && (
                          <Button
                            size="sm"
                            onClick={() => {
                              onInsert(reply.content);
                              onOpenChange(false);
                            }}
                            data-testid={`button-use-quick-reply-${reply.id}`}
                          >
                            <CornerUpLeft className="mr-1 h-4 w-4" /> Use
                          </Button>
                        )}
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => startEdit(reply)}
                          data-testid={`button-edit-quick-reply-${reply.id}`}
                        >
                          <Pencil className="mr-1 h-4 w-4" /> Edit
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => setDeleteId(reply.id)}
                          data-testid={`button-delete-quick-reply-${reply.id}`}
                        >
                          <Trash2 className="mr-1 h-4 w-4" /> Delete
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={deleteId !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setDeleteId(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete quick reply?</AlertDialogTitle>
            <AlertDialogDescription>
              Agents will no longer see this shortcut in the Inbox composer.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (deleteId !== null) deleteMutation.mutate(deleteId);
                setDeleteId(null);
              }}
              className="bg-destructive text-destructive-foreground hover-elevate"
              data-testid="button-confirm-delete-quick-reply"
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
