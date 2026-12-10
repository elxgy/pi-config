import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  backgroundAnsi,
  styleTextWithAnsi,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type KeybindingsManager,
  type TUI,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";

export const FLEET_EVENT = "pengus-subagents:fleet/v1";
export const MAX_ACTIVE_RUNS = 3;
export const MAX_FLEET_ROWS = 8;
export const MAX_TIMEOUT_MS = 15 * 60 * 1000;
export const MAX_TASK_LENGTH = 12_000;

type RunStatus = "starting" | "running" | "stopping";
type FleetRun = {
  id: string;
  agent: string;
  label: string;
  task: string;
  status: RunStatus;
  startedAt: string;
  child?: ChildProcess;
  output: string;
  error?: string;
  completedAt?: string;
  exitCode?: number | null;
};
type Profile = {
  name: string;
  prompt: string;
  tools: string;
  model?: string;
  thinking?: string;
  replacePrompt?: boolean;
};
type FleetRow = Pick<FleetRun, "id" | "agent" | "label" | "task" | "status" | "startedAt">
  & { completedAt?: string };
export type FleetSnapshot = {
  version: 1;
  runs: FleetRow[];
  totalActive: number;
  omitted: number;
};

const BUILTIN_PROFILES: Record<string, Profile> = {
  scout: {
    name: "scout",
    prompt: "Inspect the repository and report the relevant files, behavior, data flow, and risks. Do not edit files.",
    tools: "read,grep,find,ls",
  },
  researcher: {
    name: "researcher",
    prompt: "Investigate the assigned local code or documentation question. Cite file paths and specific evidence. Do not edit files.",
    tools: "read,grep,find,ls",
  },
  reviewer: {
    name: "reviewer",
    prompt: "Review the requested code or plan. Report only concrete issues with file paths and evidence. Do not edit files.",
    tools: "read,grep,find,ls",
  },
  planner: {
    name: "planner",
    prompt: "Analyze the task, inspect relevant local files, and return a concrete implementation plan with dependencies, risks, and validation steps. Do not edit files.",
    tools: "read,grep,find,ls",
  },
  worker: {
    name: "worker",
    prompt: "Implement the assigned task in the current repository. Keep changes focused, inspect existing patterns, and report what changed and which checks ran.",
    tools: "read,write,edit,bash,grep,find,ls",
  },
  oracle: {
    name: "oracle",
    prompt: "Give a careful second opinion on the assigned question. Challenge assumptions and cite local evidence. Do not edit files.",
    tools: "read,grep,find,ls",
  },
  delegate: {
    name: "delegate",
    prompt: "Complete the assigned local task and return a concise report with evidence.",
    tools: "read,write,edit,bash,grep,find,ls",
  },
};

function cleanText(value: string, maxLength: number): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLength);
}

function profileFromFile(name: string, cwd: string): Profile | undefined {
  const agentDir = getAgentDir();
  const candidates = [
    join(agentDir, "agents", `${name}.md`),
    join(cwd, ".pi", "agents", `${name}.md`),
  ];
  const file = candidates.find(existsSync);
  if (!file) return;
  const source = readFileSync(file, "utf8");
  const match = source.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n([\s\S]*)$/);
  if (!match) return;
  const metadata = new Map<string, string>();
  for (const line of match[1].split("\n")) {
    const field = /^([A-Za-z][\w-]*):\s*(.*?)\s*$/.exec(line);
    if (field) metadata.set(field[1], field[2].replace(/^["']|["']$/g, ""));
  }
  const body = match[2].trim();
  if (!body) return;
  const rawTools = metadata.get("tools");
  const tools = rawTools
    ? rawTools.split(",").map((tool) => tool.trim()).filter(Boolean).join(",")
    : BUILTIN_PROFILES.scout.tools;
  return {
    name,
    prompt: body,
    tools,
    model: metadata.get("model"),
    thinking: metadata.get("thinking"),
    replacePrompt: metadata.get("systemPromptMode") === "replace",
  };
}

export function resolveProfile(name: string, cwd = process.cwd()): Profile | undefined {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name)) return;
  return profileFromFile(name, cwd) ?? BUILTIN_PROFILES[name];
}

const ACTIVE_STATUSES = new Set(["starting", "running", "stopping"]);

function fleetSnapshot(runs: Iterable<FleetRun>): FleetSnapshot {
  const all = [...runs];
  const active = all.filter((run) => ACTIVE_STATUSES.has(run.status));
  // Settled runs ride along with their completion time so the shell can fade
  // them out of the panel 15-30s after they finish instead of blinking off.
  const settled = all.filter((run) => !ACTIVE_STATUSES.has(run.status) && run.completedAt !== undefined);
  const toRow = (run: FleetRun) => ({
    id: run.id,
    agent: run.agent,
    label: cleanText(run.label, 80),
    task: cleanText(run.task, 160),
    status: ACTIVE_STATUSES.has(run.status) ? run.status : run.error ? "failed" : "completed",
    startedAt: run.startedAt,
    ...(run.completedAt !== undefined ? { completedAt: run.completedAt } : {}),
  });
  const rows = [...active, ...settled].slice(-MAX_FLEET_ROWS).map(toRow);
  return { version: 1, runs: rows, totalActive: active.length, omitted: Math.max(0, active.length - active.slice(-MAX_FLEET_ROWS).length) };
}

export function buildFleetSnapshot(runs: Iterable<FleetRun>): FleetSnapshot {
  return fleetSnapshot(runs);
}

type FleetViewRun = {
  id: string;
  agent: string;
  label: string;
  status: string;
  output?: string;
};

/** The fleet modal: the same centered-overlay principle as the question view
 *  — a bordered box listing runs, the selected run's output beneath it. */
class FleetView implements Component {
  private selected = 0;

  constructor(
    private readonly tui: TUI,
    private readonly theme: Theme,
    private readonly keybindings: KeybindingsManager,
    private readonly runs: FleetViewRun[],
    private readonly done: (result: undefined) => void,
  ) {}

  private paint(text: string, width: number, selected: boolean): string {
    const value = selected
      ? this.theme.fg("accent", this.theme.bold(text))
      : this.theme.fg("text", text);
    const inner = Math.max(0, width - 4);
    const clipped = truncateToWidth(value, inner, "…");
    const padding = " ".repeat(Math.max(0, inner - visibleWidth(clipped)));
    const bg = backgroundAnsi(this.theme.colors.userMessageBg, this.theme.getColorMode());
    return this.theme.fg("borderAccent", "│") + " "
      + styleTextWithAnsi(clipped + padding, undefined, bg, {})
      + " " + this.theme.fg("borderAccent", "│");
  }

  private outputLines(width: number): string[] {
    const run = this.runs[this.selected];
    const text = run?.output?.trim();
    if (!text) return [this.theme.fg("muted", "(no output yet)")];
    const rows: string[] = [];
    for (const line of text.split("\n")) {
      rows.push(...wrapTextWithAnsi(this.theme.fg("muted", line), Math.max(4, width - 6)));
    }
    return rows;
  }

  render(width: number): readonly string[] {
    const theme = this.theme;
    const edge = (text: string) => theme.fg("borderAccent", text);
    const title = ` Subagents (${this.runs.length}) `;
    const out: string[] = [
      edge("╭") + theme.fg("text", theme.bold(title))
        + edge("─".repeat(Math.max(0, width - 2 - title.length))) + edge("╮"),
    ];
    this.runs.forEach((run, index) => {
      const active = run.status === "starting" || run.status === "running" || run.status === "stopping";
      const glyph = active ? theme.fg("accent", "●")
        : run.status === "failed" ? theme.fg("warning", "!") : theme.fg("success", "✓");
      const label = run.label ? ` · ${cleanText(run.label, 48)}` : "";
      out.push(this.paint(
        `${index === this.selected ? "→" : " "} ${glyph} ${run.agent} · ${run.status}${label}`,
        width,
        index === this.selected,
      ));
    });
    out.push(this.paint("", width, false));
    const limit = Math.max(3, this.tui.terminal.rows - this.runs.length - 6);
    out.push(...this.outputLines(width).slice(0, limit).map((line) => this.paint(`  ${line}`, width, false)));
    out.push(edge("╰") + edge("─".repeat(Math.max(0, width - 2))) + edge("╯"));
    return out;
  }

  handleInput(data: string): void {
    if (this.keybindings.matches(data, "tui.select.up") || data === "k") {
      this.selected = Math.max(0, this.selected - 1);
    } else if (this.keybindings.matches(data, "tui.select.down") || data === "j") {
      this.selected = Math.min(this.runs.length - 1, this.selected + 1);
    } else if (this.keybindings.matches(data, "tui.select.cancel") || data === "q") {
      this.done(undefined);
      return;
    } else {
      return;
    }
    this.tui.requestRender();
  }

  invalidate(): void {}
}

function assistantText(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((block) => {
    if (!block || typeof block !== "object") return [];
    const item = block as { type?: unknown; text?: unknown };
    return item.type === "text" && typeof item.text === "string" ? [item.text] : [];
  }).join("\n");
}

function jsonRecord(line: string): { type?: unknown; message?: unknown; assistantMessageEvent?: unknown } | undefined {
  try {
    const parsed = JSON.parse(line);
    return parsed && typeof parsed === "object" ? parsed : undefined;
  } catch {
    return;
  }
}

function validateTimeout(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined) return MAX_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`timeoutMs must be between 1000 and ${MAX_TIMEOUT_MS}.`);
  }
  return timeoutMs;
}

function buildChildArgs(profile: Profile, model: { provider?: string; id?: string } | undefined, thinkingLevel: string, timeoutMs: number, task: string): string[] {
  const args = [
    "--mode", "json",
    "--no-session",
    "--no-extensions",
    "--no-prompt-templates",
    "--exclude-tools", "subagent,subagents_enable",
    "--thinking", profile.thinking ?? thinkingLevel,
    "--tools", profile.tools,
    profile.replacePrompt ? "--system-prompt" : "--append-system-prompt", profile.prompt,
  ];
  const modelId = profile.model ?? model?.id;
  if (modelId) {
    if (model?.provider && !profile.model?.includes("/")) args.push("--provider", model.provider);
    args.push("--model", modelId);
  }
  args.push("--", task);
  return args;
}

function childPiCommand(): { command: string; args: string[] } {
  const entrypoint = process.argv[1];
  if (entrypoint && /(?:^|\/)dist\/(?:bundle\/)?cli\.js$/.test(entrypoint) && existsSync(entrypoint)) {
    return { command: process.execPath, args: [resolve(entrypoint)] };
  }
  const installRoot = process.env.PI_MANAGED_INSTALL_ROOT;
  if (installRoot) {
    try {
      const version = readFileSync(join(installRoot, "current-version"), "utf8").trim();
      if (/^[A-Za-z0-9._+-]+$/.test(version)) {
        const entry = join(installRoot, "releases", version, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
        if (existsSync(entry)) return { command: process.execPath, args: [entry] };
      }
    } catch {
      // Fall back to the Pi launcher on PATH when this is not a managed install.
    }
  }
  return { command: "pi", args: [] };
}

export function createJsonOutputParser(onRecord: (record: { type?: unknown; message?: unknown; assistantMessageEvent?: unknown }) => void): {
  push(chunk: Buffer): void;
  end(): void;
} {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  const consumeLine = (line: string) => {
    if (!line || line.length > 1_000_000) return;
    const record = jsonRecord(line.trim());
    if (record) onRecord(record);
  };
  return {
    push(chunk) {
      pending += decoder.write(chunk);
      if (pending.length > 1_000_000 && !pending.includes("\n")) {
        pending = "";
        return;
      }
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) consumeLine(line);
    },
    end() {
      pending += decoder.end();
      consumeLine(pending);
      pending = "";
    },
  };
}

function publish(
  pi: ExtensionAPI,
  runs: Map<string, FleetRun>,
  history?: Map<string, FleetRun>,
): void {
  const source = history ? [...runs.values(), ...history.values()] : runs.values();
  pi.events.emit(FLEET_EVENT, fleetSnapshot(source));
}

function emitLifecycle(pi: ExtensionAPI, run: FleetRun, status: "started" | "completed" | "failed" | "cancelled"): void {
  const payload = { id: run.id, agent: run.agent, description: run.label, status };
  pi.events.emit("task:subagent:lifecycle", payload);
  if (status === "started") pi.events.emit("subagent:async-started", payload);
  else pi.events.emit("subagent:async-complete", { id: run.id, status });
}

function settleRun(pi: ExtensionAPI, runs: Map<string, FleetRun>, history: Map<string, FleetRun>, run: FleetRun, cancelled: boolean): void {
  run.completedAt = new Date().toISOString();
  runs.delete(run.id);
  history.set(run.id, run);
  while (history.size > 12) {
    const oldest = history.keys().next().value as string | undefined;
    if (!oldest) break;
    history.delete(oldest);
  }
  emitLifecycle(pi, run, cancelled ? "cancelled" : run.error ? "failed" : "completed");
  publish(pi, runs, history);
}

export default function pengusSubagents(pi: ExtensionAPI): void {
  if (process.env.PENGUS_SUBAGENT_DEPTH) return;

  const runs = new Map<string, FleetRun>();
  const history = new Map<string, FleetRun>();
  let currentSessionId: string | undefined;

  const setStatus = (): void => {
    publish(pi, runs, history);
  };

  const stopRun = (run: FleetRun): void => {
    if (!run.child || run.status === "stopping") return;
    run.status = "stopping";
    setStatus();
    run.child.kill("SIGTERM");
    const child = run.child;
    const killTimer = setTimeout(() => child.kill("SIGKILL"), 2_000);
    killTimer.unref();
  };

  const launch = (
    run: FleetRun,
    profile: Profile,
    model: { provider?: string; id?: string } | undefined,
    thinkingLevel: string,
    timeoutMs: number,
    cwd: string,
    signal: AbortSignal | undefined,
    onUpdate?: (text: string) => void,
  ): Promise<void> => new Promise((resolve, reject) => {
    const agentDir = getAgentDir();
    const command = childPiCommand();
    const child = spawn(command.command, [...command.args, ...buildChildArgs(profile, model, thinkingLevel, timeoutMs, run.task)], {
      cwd,
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: agentDir,
        PENGUS_SUBAGENT_DEPTH: "1",
        NO_COLOR: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    run.child = child;
    run.status = "running";
    setStatus();

    const parser = createJsonOutputParser((event) => {
      if (event.type === "message_end") {
        const message = event.message as { role?: unknown } | undefined;
        if (message?.role === "assistant") {
          run.output = assistantText(message).slice(0, 100_000);
          if (run.output) onUpdate?.(run.output);
        }
      } else if (event.type === "message_update") {
        const update = event.assistantMessageEvent as { type?: unknown; delta?: unknown } | undefined;
        if (update?.type === "text_delta" && typeof update.delta === "string" && !run.output) {
          onUpdate?.(update.delta.slice(0, 2_000));
        }
      }
    });
    let stderr = "";
    let cancelled = false;
    let settled = false;
    const timeout = setTimeout(() => {
      run.error = `Timed out after ${Math.round(timeoutMs / 1000)} seconds.`;
      stopRun(run);
    }, timeoutMs);
    timeout.unref();

    const abort = () => {
      cancelled = true;
      run.error = "Cancelled.";
      stopRun(run);
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();

    child.stdout?.on("data", (chunk: Buffer) => {
      parser.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-8_000);
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
      run.error = error.message;
      reject(error);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
      run.exitCode = code;
      parser.end();
      if (code !== 0 && !run.error) run.error = stderr.trim() || `Child Pi exited with code ${code ?? "unknown"}.`;
      if (!run.output && !run.error) run.error = "Child Pi returned no assistant text.";
      resolve();
    });
  });

  const validateTask = (agentValue: string, taskValue: string, cwd: string) => {
    const agent = cleanText(agentValue, 64);
    const task = taskValue.trim();
    if (!agent) throw new Error("agent is required.");
    if (!task || task.length > MAX_TASK_LENGTH) throw new Error(`task must contain 1–${MAX_TASK_LENGTH} characters.`);
    const profile = resolveProfile(agent, cwd);
    if (!profile) throw new Error(`Unknown agent "${agent}". Use one of: ${Object.keys(BUILTIN_PROFILES).join(", ")} or add ~/.pi/agent/agents/${agent}.md.`);
    if (profile.tools.split(",").some((tool) => !/^[A-Za-z0-9_*.-]{1,80}$/.test(tool))) throw new Error("Agent profile contains an invalid tools list.");
    return { agent, task, profile };
  };

  const validateParams = (params: {
    action?: string;
    agent?: string;
    task?: string;
    tasks?: Array<{ agent: string; task: string }>;
    async?: boolean;
    timeoutMs?: number;
  }, cwd: string) => {
    if (params.action === "status") return { action: "status" as const };
    if (params.action !== undefined) throw new Error('action must be "status" when provided.');
    if (params.tasks && (params.agent !== undefined || params.task !== undefined)) throw new Error("Use either tasks or agent/task, not both.");
    const requested = params.tasks ?? (params.agent !== undefined && params.task !== undefined ? [{ agent: params.agent, task: params.task }] : []);
    if (requested.length < 1 || requested.length > MAX_ACTIVE_RUNS) {
      throw new Error(`Provide 1–${MAX_ACTIVE_RUNS} independent tasks.`);
    }
    return {
      action: "run" as const,
      tasks: requested.map(({ agent, task }) => validateTask(agent, task, cwd)),
      timeoutMs: validateTimeout(params.timeoutMs),
      isAsync: params.async === true,
    };
  };

  pi.on("session_start", (_event, ctx) => {
    currentSessionId = ctx.sessionManager.getSessionId();
    publish(pi, runs, history);
  });

  pi.on("session_shutdown", () => {
    for (const run of runs.values()) stopRun(run);
    runs.clear();
    publish(pi, runs, history);
    currentSessionId = undefined;
  });

  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description: "Delegate one bounded task to a focused local Pi agent. Use async=true for background work. The default profiles are scout, researcher, reviewer, worker, oracle, and delegate. User profiles can be added as ~/.pi/agent/agents/<name>.md.",
    promptSnippet: "Delegate a bounded local task to one focused child Pi agent.",
    promptGuidelines: [
      "Use subagent only when the user requested delegation or the task explicitly authorizes it.",
      "Give subagent a narrow, self-contained task and require evidence in the result.",
      "Use reviewer for read-only review, scout for reconnaissance, and worker for edits.",
    ],
    parameters: Type.Object({
      action: Type.Optional(Type.String({ enum: ["status"], description: "Return the current active run snapshot" })),
      agent: Type.Optional(Type.String({ minLength: 1, maxLength: 64, description: "scout, researcher, reviewer, worker, oracle, delegate, or a local profile name" })),
      task: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_TASK_LENGTH })),
      tasks: Type.Optional(Type.Array(Type.Object({
        agent: Type.String({ minLength: 1, maxLength: 64 }),
        task: Type.String({ minLength: 1, maxLength: MAX_TASK_LENGTH }),
      }, { additionalProperties: false }), { minItems: 1, maxItems: MAX_ACTIVE_RUNS })),
      async: Type.Optional(Type.Boolean({ description: "Run in the background and report the result when finished" })),
      timeoutMs: Type.Optional(Type.Integer({ minimum: 1_000, maximum: MAX_TIMEOUT_MS })),
    }, { additionalProperties: false }),
    executionMode: "parallel",
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      let validated: ReturnType<typeof validateParams>;
      try {
        validated = validateParams(params, ctx.cwd);
      } catch (error) {
        return { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], details: {}, isError: true };
      }
      if (validated.action === "status") {
        const snapshot = fleetSnapshot(runs.values());
        return { content: [{ type: "text", text: JSON.stringify(snapshot, null, 2) }], details: snapshot };
      }
      if (runs.size + validated.tasks.length > MAX_ACTIVE_RUNS) {
        return { content: [{ type: "text", text: `The local agent limit is ${MAX_ACTIVE_RUNS}; check /subagents or wait for a run to finish.` }], details: {}, isError: true };
      }
      const scheduled = validated.tasks.map((task) => {
        const run: FleetRun = {
          id: randomUUID().slice(0, 8),
          agent: task.agent,
          label: `${task.agent}: ${task.task.slice(0, 70)}`,
          task: task.task,
          status: "starting",
          startedAt: new Date().toISOString(),
          output: "",
        };
        runs.set(run.id, run);
        emitLifecycle(pi, run, "started");
        return { run, profile: task.profile };
      });
      publish(pi, runs, history);
      const ctxModel = ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined;
      const thinking = String(ctx.thinkingLevel ?? "medium");
      const executeRun = async (run: FleetRun, profile: Profile, childSignal: AbortSignal | undefined): Promise<FleetRun> => {
        try {
          await launch(run, profile, ctxModel, thinking, validated.action === "run" ? validated.timeoutMs : MAX_TIMEOUT_MS, ctx.cwd, childSignal, (text) => {
            if (!validated.isAsync) onUpdate?.({
              content: [{ type: "text", text: `Subagent ${run.agent} is working. ${cleanText(text, 180)}` }],
              details: { runId: run.id, status: run.status },
            });
          });
        } catch (error) {
          run.error = error instanceof Error ? error.message : String(error);
        }
        settleRun(pi, runs, history, run, run.error === "Cancelled." || childSignal?.aborted === true);
        return run;
      };

      if (validated.isAsync) {
        void Promise.all(scheduled.map(({ run, profile }) => executeRun(run, profile, undefined))).then((completed) => {
          if (currentSessionId === ctx.sessionManager.getSessionId()) {
            const outcome = completed.map((run) => run.error
              ? `${run.agent} (${run.id}) ${run.error === "Cancelled." ? "was cancelled" : "failed"}: ${run.error}`
              : `${run.agent} (${run.id}) completed.\n\n${run.output}`).join("\n\n---\n\n");
            pi.sendMessage({ customType: "pengus-subagent-result", content: outcome, display: true, details: { runs: completed.map((run) => ({ runId: run.id, agent: run.agent, status: run.error ? "failed" : "completed" })) } }, {
              deliverAs: "followUp",
              triggerTurn: true,
            });
          }
        });
        return {
          content: [{ type: "text", text: `Started ${scheduled.length} background run(s): ${scheduled.map(({ run }) => `${run.agent} (${run.id})`).join(", ")}. Use /subagents, /subagents-stop, or /subagents-result to manage them.` }],
          details: { runs: scheduled.map(({ run }) => ({ runId: run.id, agent: run.agent, status: run.status })) },
        };
      }

      const completed = await Promise.all(scheduled.map(({ run, profile }) => executeRun(run, profile, signal)));
      const failed = completed.filter((run) => run.error);
      return {
        content: [{ type: "text", text: completed.map((run) => run.error
          ? `${run.agent} (${run.id}) failed: ${run.error}`
          : `${run.agent} (${run.id}) completed.\n\n${run.output}`).join("\n\n---\n\n") }],
        details: { runs: completed.map((run) => ({ runId: run.id, agent: run.agent, status: run.error ? "failed" : "completed", exitCode: run.exitCode })) },
        ...(failed.length ? { isError: true } : {}),
      };
    },
  });

  pi.registerCommand("subagents", {
    description: "Show active local subagent runs",
    handler: (_args, ctx) => {
      const snapshot = fleetSnapshot([...runs.values(), ...history.values()]);
      const text = snapshot.runs.length
        ? snapshot.runs.map((run) => `${run.id}  ${run.agent}  ${run.status}  ${cleanText(run.label, 96)}`).join("\n")
        : "No local subagent runs are active.";
      ctx.ui.notify(text, "info");
    },
  });

  pi.registerCommand("subagents-stop", {
    description: "Stop a local subagent run by id, or stop all runs",
    handler: (args, ctx) => {
      const target = args.trim();
      const selected = target === "all" ? [...runs.values()] : [...runs.values()].filter((run) => run.id === target);
      if (selected.length === 0) {
        ctx.ui.notify(target ? `No active run found for ${target}.` : "Usage: /subagents-stop <run-id|all>", "warning");
        return;
      }
      for (const run of selected) stopRun(run);
      ctx.ui.notify(`Stopping ${selected.length} subagent run(s).`, "info");
    },
  });

  pi.registerCommand("agents", {
    description: "Open the subagent fleet modal: list runs and view their output",
    handler: (_args, ctx) => {
      let fleetTui: TUI | undefined;
      const toView = (run: FleetRun, status: string): FleetViewRun => ({
        id: run.id,
        agent: run.agent,
        label: run.label,
        status,
        ...(run.output !== undefined ? { output: run.output } : {}),
      });
      const rows = [
        ...[...runs.values()].map((run) => toView(run, run.status)),
        ...[...history.values()].map((run) => toView(run, run.error ? "failed" : "completed")),
      ];
      void ctx.ui.custom((tui, theme, keybindings, done) => {
        fleetTui = tui;
        return new FleetView(tui, theme, keybindings, rows, done);
      }, {
        overlay: true,
        overlayOptions: () => ({
          width: Math.max(64, Math.min((fleetTui?.terminal.columns ?? 100) - 6, 120)),
          minWidth: 64,
          margin: 1,
        }),
      });
    },
  });

  pi.registerCommand("subagents-result", {
    description: "Show the result of a completed local subagent run",
    handler: (args, ctx) => {
      const run = history.get(args.trim());
      if (!run) {
        ctx.ui.notify("No retained result found for that run id.", "warning");
        return;
      }
      ctx.ui.notify(run.error ?? run.output, run.error ? "warning" : "info");
    },
  });
}
