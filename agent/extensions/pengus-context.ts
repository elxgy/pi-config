import type { ContextEditEntryDraft, ExtensionAPI, ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const observationTools = new Set(["read", "grep", "find", "ls", "bash", "fetch_content", "web_search"]);
const minObservationLength = 2_000;
const maxSummaryLength = 800;

function observations(entries: readonly ProjectedSessionEntry[]) {
  return entries.flatMap(({ sourceEntry, messages }) => {
    if (sourceEntry.type !== "message" || sourceEntry.message.role !== "toolResult") return [];
    const message = messages[0];
    if (message?.role !== "toolResult" || message.isError || !observationTools.has(message.toolName)) return [];
    if (message.content.some((block) => block.type !== "text")) return [];
    const text = message.content.map((block) => block.type === "text" ? block.text : "").join("\n");
    if (text.length < minObservationLength) return [];
    return [{ id: sourceEntry.id, tool: message.toolName, text }];
  });
}

export default function pengusContext(pi: ExtensionAPI): void {
  const pending = new Map<string, ContextEditEntryDraft>();

  pi.registerTool({
    name: "context_prune",
    label: "Prune context",
    exposure: "model-only",
    description: "List recent large text observations in working context, or replace selected observations with concise findings. Saved chat is preserved.",
    promptSnippet: "Use context_prune after a long build or investigation when bulky outputs can be replaced with findings and evidence paths.",
    parameters: Type.Object({
      replacements: Type.Optional(Type.Array(Type.Object({
        id: Type.String({ minLength: 1, maxLength: 32 }),
        summary: Type.String({ minLength: 1, maxLength: maxSummaryLength, description: "Keep relevant facts, exact diagnostics, file paths, and how to recover the evidence." }),
      }), { minItems: 1, maxItems: 4 })),
    }),
    executionMode: "sequential",
    async execute(_id, args, signal, _onUpdate, ctx) {
      const available = observations(ctx.sessionManager.buildSessionProjection().entries).slice(-8);
      if (!args.replacements) {
        const lines = available.map(({ id, tool, text }) =>
          `${id} · ${tool} · ${text.length} chars · ${text.slice(0, 120).replace(/[\x00-\x1f\x7f]/g, " ")}`);
        return { details: {}, content: [{ type: "text", text: lines.join("\n") || "No large text observations to prune." }] };
      }

      const edits: ContextEditEntryDraft[] = [];
      for (const { id, summary } of args.replacements) {
        const observation = available.find((candidate) => candidate.id === id);
        const clean = summary.trim();
        if (!observation || !clean || edits.some((edit) => edit.targetId === id)) {
          return { details: {}, content: [{ type: "text", text: "List candidates again and provide one nonempty summary per eligible ID." }], isError: true };
        }
        edits.push({
          type: "context_edit",
          targetId: id,
          replacement: { content: `[Earlier ${observation.tool} output summarized by the agent]\n${clean}` },
        });
      }
      if (signal?.aborted) return { details: {}, content: [{ type: "text", text: "Context edit cancelled." }], isError: true };
      for (const edit of edits) pending.set(edit.targetId, edit);
      return { details: {}, content: [{ type: "text", text: `Queued ${edits.length} observation summaries for the next request.` }] };
    },
  });

  pi.on("turn_end", (event) => {
    if (!pending.size) return;
    const eligible = new Set(observations(event.context.contextEntries).map(({ id }) => id));
    const edits = [...pending.values()].filter(({ targetId }) => eligible.has(targetId));
    pending.clear();
    if (event.outcome === "completed" && edits.length) return { entries: [...event.entries, ...edits] };
  });
  pi.on("session_shutdown", () => { pending.clear(); });
}
