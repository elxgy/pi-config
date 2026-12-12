import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";

type Job = { id: string; label: string; controller: AbortController };
const maxJobs = 2;
const defaultTimeout = 900;

export default function pengusJobs(pi: ExtensionAPI): void {
  const jobs = new Map<string, Job>();

  async function run(job: Job, command: string, timeout: number, ctx: ExtensionToolContext): Promise<void> {
    const leaf = ctx.sessionManager.getLeafId();
    let status: string;
    let output = "";
    let path: string | undefined;
    try {
      const { result, isError } = await ctx.executeTool("bash", { command, timeout }, { signal: job.controller.signal });
      const value = result.structuredContent;
      const data = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
      const text = result.content.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n");
      const details = result.details as { fullOutputPath?: unknown } | undefined;
      const fullPath = data?.full_output_path ?? details?.fullOutputPath;
      path = typeof fullPath === "string" ? fullPath : undefined;
      output = typeof data?.output === "string" ? data.output : text;
      status = typeof data?.exit_code === "number" ? `exited with code ${data.exit_code}`
        : isError ? "failed" : "completed";
      const savedOutput = output;
      if (data?.truncated === true) output = text;
      if (!path && savedOutput && data?.truncated !== true) {
        try {
          path = join(await mkdtemp(join(tmpdir(), "pi-job-")), "output.log");
          await writeFile(path, savedOutput, { mode: 0o600 });
        } catch {
          path = undefined;
        }
      }
    } catch (error) {
      status = "failed";
      output = error instanceof Error ? error.message : String(error);
    }

    if (!jobs.delete(job.id)) return;
    if (leaf && !ctx.sessionManager.getBranch().some((entry) => entry.id === leaf)) return;
    if (job.controller.signal.aborted) status = "cancelled";
    const tail = stripTerminalSequences(output.slice(-3_000)).trim().split("\n").slice(-10).join("\n");
    const headline = `Job ${job.id} · ${job.label} · ${status}`;
    const content = [headline, path && `Output: ${path}`, tail && `Output excerpt:\n${tail}`]
      .filter(Boolean).join("\n");
    pi.sendMessage({ customType: "pengus-shell-job-result", content, display: true }, {
      deliverAs: "followUp",
      triggerTurn: true,
    });
  }

  pi.registerTool({
    name: "bash_background",
    label: "Background command",
    exposure: "model-only",
    description: "Start a long Bash command while working on an independent task. Completion reports the exit status and output automatically. For a blocking check, use bash.",
    promptSnippet: "For long builds or tests, use bash_background only if independent work can continue. Wait for its completion message without polling or rerunning.",
    parameters: Type.Object({
      command: Type.String({ minLength: 1 }),
      label: Type.String({ minLength: 1, maxLength: 80, description: "Short task label" }),
      timeout: Type.Optional(Type.Integer({ minimum: 1, maximum: 3600, description: "Timeout in seconds, default 900" })),
    }, { additionalProperties: false }),
    async execute(_id, args, signal, _onUpdate, ctx) {
      const reason = signal?.aborted ? "Cancelled."
        : ctx.mode !== "tui" && ctx.mode !== "rpc" ? "Background jobs require an interactive or RPC session. Use bash in print mode."
        : jobs.size >= maxJobs ? "Two background commands are already running. Their results will arrive automatically."
        : !ctx.tools.some((tool) => tool.name === "bash") ? "Bash is unavailable in this session."
        : !args.command.trim() || !args.label.trim() ? "A nonempty command and label are required." : undefined;
      if (reason) return { content: [{ type: "text", text: reason }], details: {}, isError: true };
      const job = { id: randomUUID().slice(0, 8), label: args.label.replace(/[\x00-\x1f\x7f]/g, " ").trim(), controller: new AbortController() };
      jobs.set(job.id, job);
      void run(job, args.command, args.timeout ?? defaultTimeout, ctx).catch((error: unknown) => {
        jobs.delete(job.id);
        ctx.ui.notify(`Background job ${job.id}: ${String(error)}`, "error");
      });
      return {
        content: [{ type: "text", text: `Started job ${job.id} · ${job.label}. Completion will arrive automatically. Use /jobs to cancel.` }],
        details: { id: job.id },
      };
    },
  });

  pi.registerCommand("jobs", {
    description: "Show background commands, or cancel one with /jobs cancel ID",
    handler: async (args, ctx) => {
      const [action, id, extra] = args.trim().split(/\s+/);
      if (!action) {
        ctx.ui.notify([...jobs.values()].map((job) => `${job.id} · ${job.label} · ${job.controller.signal.aborted ? "cancelling" : "running"}`).join("\n")
          || "No background commands running.", "info");
        return;
      }
      const job = id ? jobs.get(id) : undefined;
      if (action !== "cancel" || !job || extra) {
        ctx.ui.notify("Use /jobs cancel ID with an ID from /jobs.", "warning");
        return;
      }
      job.controller.abort();
      ctx.ui.notify(`Cancelling job ${job.id}.`, "info");
    },
  });

  pi.on("session_shutdown", () => {
    for (const job of jobs.values()) job.controller.abort();
    jobs.clear();
  });
}
