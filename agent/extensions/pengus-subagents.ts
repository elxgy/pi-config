import type { ExtensionAPI, ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  backgroundAnsi,
  matchesKey,
  mixColors,
  styleTextWithAnsi,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type KeybindingsManager,
  type TUI,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { modalHeight, MODAL_OPTIONS, SHELL_MODAL } from "./pengus-ui/modal.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";

export const FLEET_EVENT = "pengus-subagents:fleet/v1";
const OPEN_FLEET_EVENT = "pengus-subagents:open/v1";
// Qwen on Basalt has four request slots. Leave one slot available for the parent session.
export const MAX_ACTIVE_RUNS = 3;
export const MAX_FLEET_ROWS = 8;
export const MAX_TIMEOUT_MS = 15 * 60 * 1000;
export const MAX_TASK_LENGTH = 12_000;

type RunStatus = "starting" | "running" | "stopping";
type TerminalRunStatus = "completed" | "failed" | "cancelled";
type FleetStatus = RunStatus | TerminalRunStatus;
type FleetRun = {
  id: string;
  agent: string;
  label: string;
  task: string;
  status: FleetStatus;
  startedAt: string;
  child?: ChildProcess;
  canWrite: boolean;
  output: string;
  streamingOutput?: string;
  error?: string;
  completedAt?: string;
  exitCode?: number | null;
  killTimer?: ReturnType<typeof setTimeout>;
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
    thinking: "low",
    prompt: "Inspect the repository and report the relevant files, behavior, data flow, and risks. Do not edit files.",
    tools: "read,grep,find,ls,symbol_search,read_symbol,read_enclosing",
  },
  researcher: {
    name: "researcher",
    prompt: "Investigate the assigned local code or documentation question. Cite file paths and specific evidence. Do not edit files.",
    tools: "read,grep,find,ls,web_search,fetch_content",
  },
  reviewer: {
    name: "reviewer",
    prompt: "Review the requested code or plan. Report only concrete issues with file paths and evidence. Do not edit files.",
    tools: "read,grep,find,ls,read_symbol,lens_diagnostics",
  },
  planner: {
    name: "planner",
    prompt: "Analyze the task, inspect relevant local files, and return a concrete implementation plan with dependencies, risks, and validation steps. Do not edit files.",
    tools: "read,grep,find,ls",
  },
  worker: {
    name: "worker",
    thinking: "medium",
    prompt: "Implement the assigned task in the current repository. Keep changes focused, inspect existing patterns, and report what changed and which checks ran.",
    tools: "read,write,edit,bash,grep,find,ls,symbol_search,read_symbol,lens_diagnostics",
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

function stripTerminalControls(value: string): string {
  return value
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b(?:P|X|\^|_)[\s\S]*?\x1b\\/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-_]/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, "    ")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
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
  const settled = all.filter((run) => !ACTIVE_STATUSES.has(run.status) && run.completedAt !== undefined);
  const toRow = (run: FleetRun): FleetRow => ({
    id: run.id,
    agent: run.agent,
    label: cleanText(run.label, 80),
    task: cleanText(run.task, 160),
    status: run.status,
    startedAt: run.startedAt,
    ...(run.completedAt !== undefined ? { completedAt: run.completedAt } : {}),
  });
  const visibleActive = active.slice(-MAX_FLEET_ROWS);
  const settledRoom = MAX_FLEET_ROWS - visibleActive.length;
  const visibleSettled = settledRoom > 0 ? settled.slice(-settledRoom) : [];
  return {
    version: 1,
    runs: [...visibleActive, ...visibleSettled].map(toRow),
    totalActive: active.length,
    omitted: Math.max(0, active.length - visibleActive.length),
  };
}

export function buildFleetSnapshot(runs: Iterable<FleetRun>): FleetSnapshot {
  return fleetSnapshot(runs);
}

class FleetView implements Component {
  readonly [SHELL_MODAL] = true;
  private selected = 0;
  private phase = 0;
  private animation?: ReturnType<typeof setInterval>;
  private runs: FleetRun[];
  private outputOffset?: number;
  private outputStart = 0;
  private outputOverflow = 0;
  private outputPage = 1;

  constructor(
    private readonly tui: TUI,
    private readonly theme: Theme,
    private readonly keybindings: KeybindingsManager,
    runs: FleetRun[],
    private readonly done: (result: undefined) => void,
  ) {
    this.runs = runs;
    this.updateAnimation();
  }

  setRuns(runs: FleetRun[]): void {
    const current = this.runs[this.selected];
    this.runs = runs;
    const index = current ? runs.indexOf(current) : -1;
    if (index >= 0) {
      this.selected = index;
    } else {
      this.selected = Math.min(this.selected, Math.max(0, runs.length - 1));
      this.outputOffset = undefined;
    }
    this.updateAnimation();
    this.tui.requestRender();
  }

  dispose(): void {
    if (this.animation) clearInterval(this.animation);
    this.animation = undefined;
  }

  private updateAnimation(): void {
    const hasActive = this.runs.some((run) => ACTIVE_STATUSES.has(run.status));
    if (hasActive && !this.animation) {
      this.animation = setInterval(() => {
        this.phase = (this.phase + 1) % 10;
        this.tui.requestRender();
      }, 80);
      this.animation.unref?.();
    } else if (!hasActive) {
      this.dispose();
    }
  }

  private paint(text: string, width: number, selected: boolean): string {
    const value = selected
      ? this.theme.fg("accent", this.theme.bold(text))
      : this.theme.fg("text", text);
    const inner = Math.max(0, width - 4);
    const clipped = truncateToWidth(value, inner, "…");
    const padding = " ".repeat(Math.max(0, inner - visibleWidth(clipped)));
    const { userMessageBg, accent } = this.theme.colors;
    const fill = selected ? mixColors(userMessageBg, accent, 0.14) : userMessageBg;
    const bg = backgroundAnsi(fill, this.theme.getColorMode());
    return this.theme.fg("borderAccent", "│")
      + styleTextWithAnsi(` ${clipped}${padding} `, undefined, bg, {})
      + this.theme.fg("borderAccent", "│");
  }

  private outputLines(run: FleetRun, width: number): string[] {
    const detail = run.error ?? (run.streamingOutput || run.output);
    const text = stripTerminalControls(detail).trim();
    if (!text) {
      return [this.theme.fg("dim", ACTIVE_STATUSES.has(run.status) ? "Waiting for output…" : "No output.")];
    }
    const color = run.error ? "warning" : "text";
    return text.split("\n").flatMap((line) =>
      wrapTextWithAnsi(this.theme.fg(color, line), Math.max(1, width - 6)),
    );
  }

  render(width: number): readonly string[] {
    const theme = this.theme;
    if (width < 4) return [truncateToWidth("Subagents", width)];
    const edge = (text: string) => theme.fg("borderAccent", text);
    const title = ` Subagents (${this.runs.length}) `;
    const titleText = truncateToWidth(title, Math.max(0, width - 2));
    const out: string[] = [
      edge("┌") + theme.fg("text", theme.bold(titleText))
        + edge("─".repeat(Math.max(0, width - 2 - visibleWidth(titleText)))) + edge("┐"),
    ];
    const heightLimit = modalHeight(this.tui.terminal.rows);
    const maxRunRows = Math.max(0, Math.min(6, heightLimit - 3));
    const visibleCount = Math.min(this.runs.length, maxRunRows);
    const start = visibleCount > 0
      ? Math.max(0, Math.min(this.selected - Math.floor(visibleCount / 2), this.runs.length - visibleCount))
      : 0;
    const visibleRuns = this.runs.slice(start, start + visibleCount);
    if (this.runs.length === 0 && heightLimit >= 3) {
      out.push(this.paint("No subagent runs retained.", width, false));
    }
    visibleRuns.forEach((run, visibleIndex) => {
      const index = start + visibleIndex;
      const glyph = run.status === "starting" || run.status === "running"
        ? theme.fg("accent", ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"][this.phase])
        : run.status === "stopping" ? theme.fg("warning", "■")
        : run.status === "failed" ? theme.fg("error", "!")
        : run.status === "cancelled" ? theme.fg("warning", "×")
        : theme.fg("success", "✓");
      const task = cleanText(run.task, MAX_TASK_LENGTH);
      out.push(this.paint(
        `${index === this.selected ? "▏" : " "} ${glyph} ${run.agent} · ${run.status}   ${theme.fg("dim", task)}`,
        width,
        index === this.selected,
      ));
    });
    const run = this.runs[this.selected];
    const outputRoom = heightLimit - out.length - 4;
    this.outputOverflow = 0;
    if (run && outputRoom > 0) {
      const output = this.outputLines(run, width);
      this.outputPage = outputRoom;
      this.outputOverflow = Math.max(0, output.length - outputRoom);
      const defaultStart = run.streamingOutput && !run.error ? this.outputOverflow : 0;
      this.outputStart = Math.min(this.outputOffset ?? defaultStart, this.outputOverflow);
      out.push(this.paint("", width, false));
      out.push(...output.slice(this.outputStart, this.outputStart + outputRoom)
        .map((line) => this.paint(`  ${line}`, width, false)));
    }
    if (out.length + 2 < heightLimit && run) out.push(this.paint("", width, false));
    if (out.length + 1 < heightLimit) {
      const select = this.runs.length > 1 ? "↑↓ select  ·  " : "";
      const page = this.outputOverflow > 0 ? "pgup/pgdn scroll  ·  " : "";
      out.push(this.paint(theme.fg("dim", `${select}${page}esc close`), width, false));
    }
    out.push(edge("└") + edge("─".repeat(Math.max(0, width - 2))) + edge("┘"));
    return out.slice(0, heightLimit);
  }

  handleInput(data: string): void {
    if (this.keybindings.matches(data, "tui.select.up") || data === "k") {
      if (this.runs.length === 0) return;
      this.selected = Math.max(0, this.selected - 1);
      this.outputOffset = undefined;
    } else if (this.keybindings.matches(data, "tui.select.down") || data === "j") {
      if (this.runs.length === 0) return;
      this.selected = Math.min(this.runs.length - 1, this.selected + 1);
      this.outputOffset = undefined;
    } else if (matchesKey(data, "pageUp") || matchesKey(data, "pageDown")) {
      const delta = matchesKey(data, "pageUp") ? -this.outputPage : this.outputPage;
      this.outputOffset = Math.max(0, Math.min(this.outputOverflow, this.outputStart + delta));
      if (delta > 0 && this.outputOffset === this.outputOverflow && this.runs[this.selected]?.streamingOutput) {
        this.outputOffset = undefined;
      }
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

const CHILD_TOOL_EXTENSIONS = [
  {
    packageName: "pi-web-access",
    entry: "dist",
    tools: ["web_search", "fetch_content", "get_search_content"],
  },
  {
    packageName: "pi-lens",
    entry: "dist/index.js",
    tools: ["symbol_search", "read_symbol", "read_enclosing", "lens_diagnostics", "source_check",
      "effective_config", "project_report", "module_report"],
  },
] as const;

function matchesTool(patterns: string[], name: string): boolean {
  return patterns.some((pattern) => {
    const escaped = pattern.replace(/\./g, "\\.").replace(/\*/g, ".*");
    return new RegExp(`^${escaped}$`).test(name);
  });
}

function childExtensions(tools: string[], agentDir: string): string[] {
  return CHILD_TOOL_EXTENSIONS
    .filter(({ tools: names }) => names.some((name) => matchesTool(tools, name)))
    .map(({ packageName, entry }) => {
      const file = join(agentDir, "npm", "node_modules", packageName, entry);
      if (!existsSync(file)) {
        throw new Error(`Agent profile requires ${packageName}. Install it with pi install npm:${packageName}.`);
      }
      return file;
    });
}

function buildChildArgs(
  profile: Profile,
  model: { provider?: string; id?: string } | undefined,
  thinkingLevel: string,
  extensions: string[],
  task: string,
): string[] {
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
  for (const extension of extensions) args.push("--extension", extension);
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

function emitLifecycle(pi: ExtensionAPI, run: FleetRun, status: "started" | TerminalRunStatus): void {
  const payload = { id: run.id, agent: run.agent, description: run.label, status };
  pi.events.emit("task:subagent:lifecycle", payload);
  if (status === "started") pi.events.emit("subagent:async-started", payload);
  else pi.events.emit("subagent:async-complete", { id: run.id, status });
}

function settleRun(pi: ExtensionAPI, runs: Map<string, FleetRun>, history: Map<string, FleetRun>, run: FleetRun, cancelled: boolean): void {
  if (run.killTimer) clearTimeout(run.killTimer);
  delete run.killTimer;
  run.completedAt = new Date().toISOString();
  const status: TerminalRunStatus = cancelled ? "cancelled" : run.error ? "failed" : "completed";
  run.status = status;
  runs.delete(run.id);
  history.set(run.id, run);
  while (history.size > 12) {
    const oldest = history.keys().next().value as string | undefined;
    if (!oldest) break;
    history.delete(oldest);
  }
  emitLifecycle(pi, run, status);
}

export default function pengusSubagents(pi: ExtensionAPI): void {
  if (process.env.PENGUS_SUBAGENT_DEPTH) return;

  const runs = new Map<string, FleetRun>();
  const history = new Map<string, FleetRun>();
  const fleetViews = new Set<FleetView>();
  let currentSessionId: string | undefined;
  let fleetContext: Pick<ExtensionCommandContext, "ui" | "mode"> | undefined;
  let sessionGeneration = 0;

  const viewRows = (): FleetRun[] => [...runs.values(), ...history.values()];

  const refreshFleetViews = (): void => {
    if (fleetViews.size === 0) return;
    const rows = viewRows();
    for (const view of fleetViews) view.setRuns(rows);
  };

  const setStatus = (): void => {
    publish(pi, runs, history);
    refreshFleetViews();
  };

  const stopRun = (run: FleetRun, reason = "Cancelled."): void => {
    if (!run.child || run.status === "stopping") return;
    run.error ??= reason;
    run.status = "stopping";
    setStatus();
    const child = run.child;
    child.kill("SIGTERM");
    run.killTimer = setTimeout(() => child.kill("SIGKILL"), 2_000);
    run.killTimer.unref?.();
  };

  const launch = (
    run: FleetRun,
    profile: Profile,
    model: { provider?: string; id?: string } | undefined,
    thinkingLevel: string,
    extensions: string[],
    timeoutMs: number,
    cwd: string,
    signal: AbortSignal | undefined,
    onUpdate?: (text: string) => void,
  ): Promise<void> => new Promise((resolve, reject) => {
    const agentDir = getAgentDir();
    const command = childPiCommand();
    const child = spawn(command.command, [...command.args, ...buildChildArgs(profile, model, thinkingLevel, extensions, run.task)], {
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
          run.streamingOutput = undefined;
          run.output = stripTerminalControls(assistantText(message)).slice(0, 100_000);
          if (run.output) {
            refreshFleetViews();
            onUpdate?.(run.output);
          }
        }
      } else if (event.type === "message_update") {
        const update = event.assistantMessageEvent as { type?: unknown; delta?: unknown } | undefined;
        if (update?.type === "text_delta" && typeof update.delta === "string") {
          run.streamingOutput = ((run.streamingOutput ?? "") + update.delta).slice(-12_000);
          if (!run.output) onUpdate?.(update.delta.slice(0, 2_000));
        }
      }
    });
    let stderr = "";
    let settled = false;
    const timeout = setTimeout(() => {
      run.error = `Timed out after ${Math.round(timeoutMs / 1000)} seconds.`;
      stopRun(run, run.error);
    }, timeoutMs);
    timeout.unref();

    const abort = () => {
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
      if (run.killTimer) clearTimeout(run.killTimer);
      delete run.killTimer;
      signal?.removeEventListener("abort", abort);
      run.error = error.message;
      delete run.child;
      resolve();
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (run.killTimer) clearTimeout(run.killTimer);
      delete run.killTimer;
      signal?.removeEventListener("abort", abort);
      delete run.child;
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
    const tools = profile.tools.split(",");
    if (tools.some((tool) => !/^[A-Za-z0-9_*.-]{1,80}$/.test(tool))) throw new Error("Agent profile contains an invalid tools list.");
    const extensions = childExtensions(tools, getAgentDir());
    const canWrite = ["write", "edit", "bash", "powershell"].some((tool) => matchesTool(tools, tool));
    return { agent, task, profile, extensions, canWrite };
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
    fleetContext = ctx.mode === "tui" ? ctx : undefined;
    setStatus();
  });

  pi.on("session_shutdown", () => {
    currentSessionId = undefined;
    fleetContext = undefined;
    sessionGeneration += 1;
    for (const view of fleetViews) view.dispose();
    fleetViews.clear();
    for (const run of runs.values()) stopRun(run);
    runs.clear();
    history.clear();
    setStatus();
  });

  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description: "Delegate one bounded task or a parallel batch of independent tasks to focused local Pi agents. Up to three children per session leave a Basalt slot available for the parent. Use async=true only when the parent can continue unrelated work. Profiles include scout, researcher, planner, reviewer, worker, oracle, and delegate. User profiles can be added as ~/.pi/agent/agents/<name>.md.",
    promptSnippet: "Delegate multi-file exploration, independent review, and long verification by default. Batch independent work with tasks[].",
    promptGuidelines: [
      "Delegate by default for multi-file exploration, independent review, or long verification. When the split is clear, make the delegation your first work step and give each child a self-contained task with an evidence requirement.",
      "For two or three independent tasks, pass tasks[] in one call. Foreground is the default when you need all results to continue. Set async=true when you can make useful progress on unrelated work while they run.",
      "Use reviewer for read-only review, scout for reconnaissance, planner for design, and worker for edits. This tool runs children in the current checkout. Batch one writer with read-only roles, and keep parent edits out of that checkout while a child writes. Keep trivial tasks, tightly coupled edits, and final synthesis inline.",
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
      const requestedWriters = validated.tasks.filter((task) => task.canWrite).length;
      if (requestedWriters > 1 || (requestedWriters && [...runs.values()].some((run) => run.canWrite))) {
        return {
          content: [{ type: "text", text: "Only one writing subagent can run in this checkout at a time. Wait for it to finish or batch a writer with read-only roles." }],
          details: {},
          isError: true,
        };
      }
      const scheduled = validated.tasks.map((task) => {
        const run: FleetRun = {
          id: randomUUID().slice(0, 8),
          agent: task.agent,
          label: `${task.agent}: ${task.task.slice(0, 70)}`,
          task: task.task,
          status: "starting",
          canWrite: task.canWrite,
          startedAt: new Date().toISOString(),
          output: "",
        };
        runs.set(run.id, run);
        emitLifecycle(pi, run, "started");
        return { run, profile: task.profile, extensions: task.extensions };
      });
      setStatus();
      const ownerGeneration = sessionGeneration;
      const ctxModel = ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined;
      const thinking = String(ctx.thinkingLevel ?? "medium");
      const executeRun = async ({ run, profile, extensions }: (typeof scheduled)[number], childSignal: AbortSignal | undefined): Promise<FleetRun> => {
        try {
          await launch(run, profile, ctxModel, thinking, extensions, validated.timeoutMs, ctx.cwd, childSignal, (text) => {
            if (!validated.isAsync) onUpdate?.({
              content: [{ type: "text", text: `Subagent ${run.agent} is working. ${cleanText(text, 180)}` }],
              details: { runId: run.id, status: run.status },
            });
          });
        } catch (error) {
          run.error = error instanceof Error ? error.message : String(error);
        }
        if (ownerGeneration !== sessionGeneration) {
          if (run.killTimer) clearTimeout(run.killTimer);
          run.status = "cancelled";
          return run;
        }
        settleRun(pi, runs, history, run, run.error === "Cancelled." || childSignal?.aborted === true);
        setStatus();
        return run;
      };

      if (validated.isAsync) {
        const scheduledSessionId = ctx.sessionManager.getSessionId();
        void Promise.all(scheduled.map((task) => executeRun(task, undefined))).then((completed) => {
          if (ownerGeneration === sessionGeneration && currentSessionId === scheduledSessionId) {
            const outcome = completed.map((run) => run.error
              ? `${run.agent} (${run.id}) ${run.error === "Cancelled." ? "was cancelled" : "failed"}: ${run.error}`
              : `${run.agent} (${run.id}) completed.\n\n${run.output}`).join("\n\n---\n\n");
            pi.sendMessage({ customType: "pengus-subagent-result", content: outcome, display: true, details: { runs: completed.map((run) => ({ runId: run.id, agent: run.agent, status: run.status })) } }, {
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

      const completed = await Promise.all(scheduled.map((task) => executeRun(task, signal)));
      const failed = completed.filter((run) => run.error);
      return {
        content: [{ type: "text", text: completed.map((run) => run.error
          ? `${run.agent} (${run.id}) failed: ${run.error}`
          : `${run.agent} (${run.id}) completed.\n\n${run.output}`).join("\n\n---\n\n") }],
        details: { runs: completed.map((run) => ({ runId: run.id, agent: run.agent, status: run.status, exitCode: run.exitCode })) },
        ...(failed.length ? { isError: true } : {}),
      };
    },
  });

  pi.registerCommand("subagents-stop", {
    description: "Stop a local subagent run by id, or stop all runs",
    handler: async (args, ctx) => {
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

  const openFleet = async (ctx: Pick<ExtensionCommandContext, "ui" | "mode">): Promise<void> => {
    if (ctx.mode !== "tui") {
      ctx.ui.notify("The subagent fleet modal requires interactive TUI mode.", "warning");
      return;
    }
    await ctx.ui.custom<void>((tui, theme, keybindings, done) => {
      let view: FleetView;
      view = new FleetView(tui, theme, keybindings, viewRows(), () => {
        fleetViews.delete(view);
        view.dispose();
        done(undefined);
      });
      fleetViews.add(view);
      return view;
    }, {
      overlay: true,
      overlayOptions: MODAL_OPTIONS,
    });
  };

  pi.events.on(OPEN_FLEET_EVENT, (payload) => {
    const request = payload as { handled?: boolean } | undefined;
    const ctx = fleetContext;
    if (request?.handled !== false || ctx === undefined || fleetViews.size > 0
      || runs.size + history.size === 0) return;
    request.handled = true;
    void openFleet(ctx).catch((error: unknown) => {
      if (fleetContext === ctx) ctx.ui.notify(`Could not open subagents: ${String(error)}`, "error");
    });
  });

  for (const name of ["agents", "subagents"]) {
    pi.registerCommand(name, {
      description: "Open the subagent fleet modal: list runs and view their output",
      handler: (_args, ctx) => openFleet(ctx),
    });
  }

  pi.registerCommand("subagents-result", {
    description: "Show the result of a completed local subagent run",
    handler: async (args, ctx) => {
      const run = history.get(args.trim());
      if (!run) {
        ctx.ui.notify("No retained result found for that run id.", "warning");
        return;
      }
      ctx.ui.notify(run.error ?? run.output, run.error ? "warning" : "info");
    },
  });
}
