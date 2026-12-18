"use client";

import * as React from "react";
import { Layers, Loader2, Play, Trash2, Edit2, Check, X } from "lucide-react";
import { useQuery, useQueryClient, QueryClientContext } from "@tanstack/react-query";
import { toast } from "sonner";
import { useTranslations } from "next-intl";
import { cn } from "@/lib/utils";
import { api } from "@/lib/api/client";
import { createParser } from "eventsource-parser";
import {
  openAnnotationThread,
  useThreadStackStore,
} from "@/lib/stores/thread-stack";
import { useQuestionBatchStore } from "@/lib/stores/question-batch";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Button } from "@/components/ui/button";

export interface QueuedQuestion {
  id: string;
  workspaceId: string;
  responseId?: string | null;
  versionId?: string | null;
  targetType?: string;
  depth?: number;
  kind: "ASK";
  questionState: "NONE" | "QUEUED" | "ANSWERING" | "ANSWERED" | "CANCELLED" | "FAILED";
  anchorExact: string;
  createdAt: string;
  messages: Array<{
    id: string;
    role: "USER" | "ASSISTANT";
    content: string;
    createdAt: string;
  }>;
}

export interface QuestionQueuePopoverProps {
  workspaceId?: string | null;
  className?: string;
}

function QuestionQueuePopoverInner({
  workspaceId,
  className,
}: QuestionQueuePopoverProps) {
  const queryClient = useQueryClient();
  const tThreads = useTranslations("Threads");
  const tQueue = useTranslations("Threads.queue");
  const [isOpen, setIsOpen] = React.useState(false);
  const [isRunning, setIsRunning] = React.useState(false);
  const [editingId, setEditingId] = React.useState<string | null>(null);
  const [editText, setEditText] = React.useState("");

  // Fetch queued questions
  const { data: questions = [], isLoading } = useQuery<QueuedQuestion[]>({
    queryKey: ["workspaces", workspaceId, "questions", "QUEUED"],
    queryFn: async () => {
      if (!workspaceId) return [];
      return api<QueuedQuestion[]>(
        `/api/v1/workspaces/${workspaceId}/questions?state=QUEUED`
      );
    },
    enabled: Boolean(workspaceId),
    refetchInterval: isRunning ? 2000 : 10000,
  });

  const queuedCount = questions.length;

  // Handle Remove/Cancel question
  const handleRemoveQuestion = async (id: string, e?: React.MouseEvent) => {
    e?.stopPropagation();
    try {
      await api(`/api/v1/annotations/${id}`, {
        method: "PATCH",
        json: { questionState: "CANCELLED" },
      });
      queryClient.setQueryData<QueuedQuestion[]>(
        ["workspaces", workspaceId, "questions", "QUEUED"],
        (old) => (old ? old.filter((q) => q.id !== id) : [])
      );
      queryClient.invalidateQueries({
        queryKey: ["workspaces", workspaceId, "annotations"],
      });
      toast.success(tQueue("removedSuccess"));
    } catch {
      toast.error(tQueue("removeFailed"));
    }
  };

  // Handle Edit question text
  const startEditing = (q: QueuedQuestion, e?: React.MouseEvent) => {
    e?.stopPropagation();
    const userMsg = q.messages.find((m) => m.role === "USER");
    setEditingId(q.id);
    setEditText(userMsg ? userMsg.content : "");
  };

  const saveEdit = async (id: string, e?: React.MouseEvent) => {
    e?.stopPropagation();
    if (!editText.trim()) return;
    try {
      await api(`/api/v1/annotations/${id}`, {
        method: "PATCH",
        json: { text: editText.trim() },
      });
      queryClient.setQueryData<QueuedQuestion[]>(
        ["workspaces", workspaceId, "questions", "QUEUED"],
        (old) =>
          old
            ? old.map((q) => {
                if (q.id !== id) return q;
                return {
                  ...q,
                  messages: q.messages.map((m) =>
                    m.role === "USER" ? { ...m, content: editText.trim() } : m
                  ),
                };
              })
            : []
      );
      setEditingId(null);
      setEditText("");
      toast.success(tQueue("updatedSuccess"));
    } catch {
      toast.error(tQueue("updateFailed"));
    }
  };

  // "Ask all": the answers open in one column next to the conversation, like
  // "Ask now", and fill in as they arrive (F2.5).
  const handleRunBatch = async () => {
    if (!workspaceId || queuedCount === 0 || isRunning) return;

    setIsRunning(true);
    let generationId: string | null = null;
    let finished = false;
    const batchStore = useQuestionBatchStore.getState();

    try {
      const response = await fetch(
        `/api/v1/workspaces/${workspaceId}/questions/run`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            annotationIds: questions.map((q) => q.id),
            idempotencyKey: `qbatch_${crypto.randomUUID()}`,
          }),
        }
      );

      if (!response.ok || !response.body) {
        let code = "";
        try {
          code = (await response.json())?.error?.code ?? "";
        } catch {
          // no JSON body
        }
        toast.error(
          code === "insufficient_credits"
            ? tThreads("batch.errors.credits")
            : tThreads("batch.errors.failed")
        );
        return;
      }

      const parser = createParser({
        onEvent: (evt) => {
          let data: Record<string, unknown>;
          try {
            data = JSON.parse(evt.data);
          } catch {
            return;
          }

          if (evt.event === "started" && typeof data.generationId === "string") {
            generationId = data.generationId;
            const started = Array.isArray(data.questions)
              ? (data.questions as Array<{
                  id: string;
                  depth: number;
                  quote: string;
                  question: string;
                }>)
              : [];
            batchStore.begin(generationId, started);
            // One column for the whole run, right next to the conversation.
            useThreadStackStore
              .getState()
              .setStack([{ kind: "batch", id: generationId }]);
            setIsOpen(false);
          } else if (evt.event === "question_answered" && generationId) {
            batchStore.answer(
              generationId,
              String(data.id),
              String(data.answer ?? ""),
              String(data.messageId ?? "")
            );
            queryClient.setQueryData<QueuedQuestion[]>(
              ["workspaces", workspaceId, "questions", "QUEUED"],
              (old) => (old ? old.filter((q) => q.id !== data.id) : [])
            );
          } else if (evt.event === "question_failed" && generationId) {
            batchStore.fail(generationId, String(data.id));
          } else if (evt.event === "done") {
            finished = true;
            if (generationId) batchStore.finish(generationId, "done");
            const failed = Number(data.failedCount ?? 0);
            if (failed > 0) {
              toast.warning(tThreads("batch.someFailed", { count: failed }));
            } else {
              toast.success(
                tThreads("batch.done", { count: Number(data.answeredCount ?? 0) })
              );
            }
          } else if (evt.event === "error") {
            finished = true;
            if (generationId) batchStore.finish(generationId, "failed");
            toast.error(tThreads("batch.errors.failed"));
          }
        },
      });

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        parser.feed(decoder.decode(value, { stream: true }));
      }
    } catch {
      // reported below
    } finally {
      if (!finished) {
        // The connection dropped: the server may still finish the run.
        if (generationId) batchStore.finish(generationId, "failed");
        toast.error(tThreads("batch.errors.failed"));
      }
      queryClient.invalidateQueries({
        queryKey: ["workspaces", workspaceId, "questions"],
      });
      queryClient.invalidateQueries({
        queryKey: ["workspaces", workspaceId, "annotations"],
      });
      // Highlights and open columns of the answered questions reload.
      window.dispatchEvent(new CustomEvent("annotation-changed", { detail: {} }));
      setIsRunning(false);
    }
  };

  const estimatedCredits = Math.max(1, queuedCount * 2);

  const formatQuote = (text: string) => `“${text}”`;

  return (
    <Popover open={isOpen} onOpenChange={setIsOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="composer-queue-button"
          aria-label={
            queuedCount > 0
              ? tQueue("ariaCount", { count: queuedCount })
              : tQueue("ariaDefault")
          }
          title={
            queuedCount > 0
              ? tQueue("ariaCount", { count: queuedCount })
              : tQueue("ariaDefault")
          }
          className={cn(
            "relative flex h-7 shrink-0 items-center justify-center rounded-lg px-2 text-xs font-medium transition-colors cursor-pointer border",
            queuedCount > 0
              ? "bg-accent/10 border-accent/30 text-accent hover:bg-accent/20"
              : "bg-surface-2 border-border/50 text-muted hover:text-fg hover:bg-surface-3",
            className
          )}
        >
          {/* Phones (M8): the icon alone; the label stays for screen readers. */}
          <Layers className="h-3.5 w-3.5 md:me-1" strokeWidth={1.5} />
          <span className="max-md:sr-only">{tQueue("buttonLabel")}</span>
          {queuedCount > 0 && (
            <span
              data-testid="composer-queue-badge"
              className="ms-1 md:ms-1.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-accent px-1 text-[10px] font-bold text-accent-fg shadow-xs"
            >
              {queuedCount}
            </span>
          )}
        </button>
      </PopoverTrigger>

      <PopoverContent
        align="start"
        side="top"
        phoneSheet
        data-testid="composer-queue-popover"
        className="w-80 sm:w-96 max-h-[420px] p-0 flex flex-col shadow-lg border-border bg-surface text-fg"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-border/60 px-3.5 py-2.5">
          <div className="flex items-center gap-1.5">
            <Layers className="h-4 w-4 text-accent" />
            <span className="text-xs font-semibold">{tQueue("title")}</span>
            {queuedCount > 0 && (
              <span className="rounded-full bg-accent/15 px-2 py-0.2 text-[10px] font-medium text-accent">
                {queuedCount}
              </span>
            )}
          </div>
          {isRunning && (
            <div className="flex items-center gap-1 text-[11px] text-accent font-medium">
              <Loader2 className="h-3 w-3 animate-spin" />
              <span>{tQueue("answering")}</span>
            </div>
          )}
        </div>

        {/* List of questions */}
        <div className="flex-1 overflow-y-auto p-3 space-y-2.5 max-h-[260px]">
          {isLoading ? (
            <div className="py-6 flex items-center justify-center text-xs text-muted">
              <Loader2 className="h-4 w-4 animate-spin me-1.5" />
              <span>{tQueue("loading")}</span>
            </div>
          ) : queuedCount === 0 ? (
            <div className="py-6 text-center text-xs text-muted px-4 space-y-1">
              <p className="font-medium text-fg">{tQueue("emptyTitle")}</p>
              <p className="text-[11px] text-subtle">
                {tQueue("emptyDesc")}
              </p>
            </div>
          ) : (
            questions.map((q) => {
              const userMsg = q.messages.find((m) => m.role === "USER");
              const isEditing = editingId === q.id;

              return (
                <div
                  key={q.id}
                  data-testid={`queued-question-${q.id}`}
                  onClick={(e) => {
                    // Edit / delete / save buttons inside the card keep their own action.
                    if ((e.target as HTMLElement).closest("button, textarea")) return;
                    if (editingId !== q.id) {
                      void openAnnotationThread(q.id);
                      setIsOpen(false);
                    }
                  }}
                  className="rounded-lg border border-border/80 bg-surface-2/40 p-2.5 text-xs space-y-1.5 group cursor-pointer hover:border-accent/50 transition-colors"
                >
                  {/* Quoted passage snippet */}
                  <div className="border-s-2 border-accent/60 ps-2 text-[11px] italic text-subtle line-clamp-2">
                    {formatQuote(q.anchorExact)}
                  </div>

                  {/* Where the question was asked, for questions inside an answer */}
                  {typeof q.depth === "number" && q.depth > 0 && (
                    <div className="text-[10px] text-accent font-medium">
                      {tThreads("queueLevel", { level: q.depth + 1 })}
                    </div>
                  )}

                  {/* Question content / Edit mode */}
                  {isEditing ? (
                    <div className="space-y-1.5 pt-1">
                      <textarea
                        value={editText}
                        onChange={(e) => setEditText(e.target.value)}
                        className="w-full text-xs rounded border border-border bg-surface p-1.5 focus:outline-none focus:ring-1 focus:ring-accent"
                        rows={2}
                        maxLength={500}
                        autoFocus
                      />
                      <div className="flex items-center justify-end gap-1">
                        <button
                          type="button"
                          onClick={() => setEditingId(null)}
                          className="px-2 py-0.5 rounded text-[11px] text-muted hover:text-fg hover:bg-surface-2"
                        >
                          {tQueue("cancel")}
                        </button>
                        <button
                          type="button"
                          onClick={(e) => saveEdit(q.id, e)}
                          className="px-2 py-0.5 rounded text-[11px] bg-accent text-accent-fg font-medium"
                        >
                          {tQueue("save")}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex items-start justify-between gap-2 pt-0.5">
                      <p className="font-medium text-fg flex-1">
                        {userMsg?.content || tQueue("emptyQuestion")}
                      </p>
                      <div className="flex items-center gap-1 opacity-80 group-hover:opacity-100 transition-opacity shrink-0">
                        <button
                          type="button"
                          aria-label={tQueue("editLabel")}
                          onClick={(e) => startEditing(q, e)}
                          className="p-1 rounded text-muted hover:text-fg hover:bg-surface-2 transition-colors"
                        >
                          <Edit2 className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          aria-label={tQueue("removeLabel")}
                          onClick={(e) => handleRemoveQuestion(q.id, e)}
                          className="p-1 rounded text-muted hover:text-danger hover:bg-surface-2 transition-colors"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        {/* Footer with Ask All button and credit estimate */}
        {queuedCount > 0 && (
          <div className="border-t border-border/60 bg-surface-2/60 p-2.5 flex items-center justify-between gap-2">
            <span className="text-[11px] text-subtle font-medium">
              {tQueue("estimatedCredits", { count: estimatedCredits })}
            </span>
            <Button
              type="button"
              size="sm"
              disabled={isRunning}
              onClick={handleRunBatch}
              data-testid="composer-queue-ask-all"
              className="h-7 text-xs bg-accent text-accent-fg hover:bg-accent/90 gap-1.5 font-medium cursor-pointer"
            >
              {isRunning ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  <span>{tQueue("answering")}</span>
                </>
              ) : (
                <>
                  <Play className="h-3 w-3 fill-current" />
                  <span>{tQueue("askAll", { count: queuedCount })}</span>
                </>
              )}
            </Button>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

export function QuestionQueuePopover(props: QuestionQueuePopoverProps) {
  const queryClient = React.useContext(QueryClientContext);
  const tQueue = useTranslations("Threads.queue");
  if (!queryClient) {
    return (
      <button
        type="button"
        disabled
        data-testid="composer-queue-button"
        aria-label={tQueue("ariaDefault")}
        className={cn(
          "relative flex h-7 items-center justify-center rounded-lg px-2 text-xs font-medium bg-surface-2 border-border/50 text-muted opacity-60 cursor-default border",
          props.className
        )}
      >
        <Layers className="h-3.5 w-3.5 me-1" strokeWidth={1.5} />
        <span>{tQueue("buttonLabel")}</span>
      </button>
    );
  }

  return <QuestionQueuePopoverInner {...props} />;
}
