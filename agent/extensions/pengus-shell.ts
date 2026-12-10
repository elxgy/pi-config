// pengus-shell — the pi chrome: kengus background paint, a live side panel
// (session, model + thinking, context bar, tokens, cost, git, todo, MCP
// servers, running subagents, statuses), a slim header and an opencode-style
// footer strip (interrupt state, counts, context, model, cost, git, key hints)
// with accent-bordered user message and editor boxes. Ports pi-open-tui's good
// parts: the telemetry notify on agent_settled, the copy buttons, and the
// compact tool view for NON-builtin (extension/MCP) tools — builtins stay with
// builtin-tool-renderer.ts.
//
// Layout surgery: the core fullscreen layout root (VStack [transcript, dock])
// is wrapped in an HStack with a fixed-width panel column. Mode switches reset
// the root without re-running factories, so the wrap is re-asserted on a timer
// (setHeader re-invokes the factory with the live tui); inside tmux the OSC 11
// paint needs the DCS passthrough wrapper.
//
// MCP status is derived from pi's builtin MCP (mcp.json configs + the tools
// connected servers register); the local subagent runner publishes status on
// the extension event bus.

import type {
  AgentSettledEvent,
  AgentStartEvent,
  EditorFactory,
  ExtensionAPI,
  ExtensionContext,
  MessageEndEvent,
  MessageStartEvent,
  MessageUpdateEvent,
  ReadonlyFooterDataProvider,
  Theme,
  ThemeBg,
  ThemeColor,
  ToolExecutionStartEvent,
  ToolRenderers,
  TurnEndEvent,
  TurnStartEvent,
} from "@earendil-works/pi-coding-agent";
import {
  copyToClipboard, CustomEditor, getAgentDir, ToolExecutionComponent, UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import type { MarkdownTransformContext } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import { replayFromBranch } from "./pengus-todo/state/replay.ts";
import { selectTodoSidebar } from "./pengus-todo/state/selectors.ts";
import {
  backgroundAnsi,
  Box,
  compositeTuiLine,
  getCapabilities,
  getCellDimensions,
  getImageDimensions,
  HStack,
  Image,
  imageFallback,
  Markdown,
  mixColors,
  parseColor,
  ScrollView,
  Marked,
  Spacer,
  stripTerminalSequences,
  styleTextWithAnsi,
  Text,
  truncateToWidth,
  TuiAltScreen,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type EditorComponent,
  type MarkdownTheme,
  type Token,
  VStack,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, sep } from "node:path";

const BG = "#16161D"; // kengus bg
const BG_DIM = "#0D0D11"; // kengus bg × 0.6 — the terminal layer behind an open modal
const REASSERT_MS = 1500;
const GIT_REFRESH_MS = 2000;
const PULSE_MS = 500; // header spinner cadence
const BAR_WIDTH = 10;
const PANEL_GAP = 1;
const COMPOSER_PADDING = 1;
const CARD_LEFT_INSET = 0;
const CARD_RIGHT_INSET = 1;

// ---------------------------------------------------------------- shell config

const PANEL_ROW_IDS = ["session", "model", "context", "tokens", "cost", "git",
  "todo", "lens", "mcp", "subagents", "statuses"] as const;
type PanelRowId = (typeof PANEL_ROW_IDS)[number];
const STRIP_SEGMENT_IDS = ["interrupt", "counts", "context", "hints"] as const;
type StripSegmentId = (typeof STRIP_SEGMENT_IDS)[number];

type ShellConfig = {
  panelWidth: number;
  minWidthForPanel: number;
  panelRows: Array<{ id: PanelRowId; on: boolean }>;
  stripSegments: Array<{ id: StripSegmentId; on: boolean }>;
  bubbleTintRatio: number;
  panelTintRatio: number;
};

function defaultShellConfig(): ShellConfig {
  return {
    panelWidth: 34,
    minWidthForPanel: 94, // panel + 60 columns of main column
    panelRows: PANEL_ROW_IDS.map((id) => ({ id, on: true })),
    stripSegments: STRIP_SEGMENT_IDS.map((id) => ({ id, on: true })),
    bubbleTintRatio: 0.08,
    panelTintRatio: 0.25,
  };
}

// File-order entries win; ids the file omits keep their default place and on
// state, so a partial file never drops a row silently. An empty array means
// the same as an omitted one: every default row on, in default order.
function orderedRows<T extends string>(
  value: unknown,
  ids: readonly T[],
  rejected: string[],
  key: string,
): Array<{ id: T; on: boolean }> {
  const states = new Map<T, boolean>();
  if (value !== undefined) {
    if (!Array.isArray(value)) {
      rejected.push(key);
    } else {
      for (const entry of value as unknown[]) {
        if (typeof entry !== "object" || entry === null) {
          rejected.push(key);
          continue;
        }
        const { id, on } = entry as { id?: unknown; on?: unknown };
        if (typeof id === "string" && (ids as readonly string[]).includes(id)
          && typeof on === "boolean") {
          if (!states.has(id as T)) states.set(id as T, on);
        } else {
          rejected.push(key);
        }
      }
    }
  }
  const ordered: Array<{ id: T; on: boolean }> = [...states].map(([id, on]) => ({ id, on }));
  for (const id of ids) if (!states.has(id)) ordered.push({ id, on: true });
  return ordered;
}

// Validated read of the agent-dir config: every bad value falls back to its
// default and the key names ride one notify; a missing file stays silent.
function loadShellConfig(path: string, notify: (message: string) => void): ShellConfig {
  const config = defaultShellConfig();
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf-8"));
  } catch (error) {
    if ((error as { code?: string }).code !== "ENOENT") notify("could not read config — defaults kept");
    return config;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    notify("config is not a JSON object — defaults kept");
    return config;
  }
  const record = raw as Record<string, unknown>;
  const rejected: string[] = [];
  const integerField = (key: string, min: number, max: number): number | undefined => {
    const value = record[key];
    if (value === undefined) return undefined;
    if (typeof value === "number" && Number.isInteger(value) && value >= min && value <= max) return value;
    rejected.push(key);
    return undefined;
  };
  const panelWidth = integerField("panelWidth", 20, 96);
  if (panelWidth !== undefined) config.panelWidth = panelWidth;
  const minWidthForPanel = integerField("minWidthForPanel", 60, 240);
  if (minWidthForPanel !== undefined) config.minWidthForPanel = minWidthForPanel;
  const ratioField = (key: "bubbleTintRatio" | "panelTintRatio"): void => {
    const value = record[key];
    if (value === undefined) return;
    if (typeof value === "number" && value >= 0 && value <= 1) config[key] = value;
    else rejected.push(key);
  };
  ratioField("bubbleTintRatio");
  ratioField("panelTintRatio");
  config.panelRows = orderedRows(record.panelRows, PANEL_ROW_IDS, rejected, "panelRows");
  config.stripSegments = orderedRows(record.stripSegments, STRIP_SEGMENT_IDS, rejected, "stripSegments");
  // The main column keeps 20 columns beside the panel; a too-small
  // minWidthForPanel would collapse it, so the pair is validated together.
  let raised = false;
  const minPanelViewport = config.panelWidth + PANEL_GAP + 20;
  if (config.minWidthForPanel < minPanelViewport) {
    config.minWidthForPanel = minPanelViewport;
    raised = true;
  }
  if (rejected.length > 0) notify(`ignored bad config value(s) ${[...new Set(rejected)].join(", ")} — defaults kept for those`);
  if (raised) notify(`minWidthForPanel leaves fewer than 20 columns for the transcript — raised to ${config.minWidthForPanel}`);
  return config;
}

// Live config plus a revision counter so snapshot equality notices a reload.
let shellConfig: ShellConfig = defaultShellConfig();
let configRevision = 0;

const FLEET_STATUS_CHANNEL = "pengus-subagents:fleet/v1";
const FLEET_STATUSES = new Set(["starting", "running", "stopping", "completed", "failed"]);
// Completed runs leave the panel this long after they settle (15-30s window).
const FLEET_FADE_MS = 20_000;

type FleetRowView = {
  id: string;
  agent: string;
  task: string;
  status: "starting" | "running" | "stopping" | "completed" | "failed";
  completedAt?: number;
};

const fleetFresh = (run: FleetRowView): boolean =>
  run.status === "starting" || run.status === "running" || run.status === "stopping"
  || (run.completedAt !== undefined && Date.now() - run.completedAt < FLEET_FADE_MS);

type FleetStatusPayload = {
  version?: unknown;
  totalActive?: unknown;
  runs?: ReadonlyArray<{
    id?: unknown;
    agent?: unknown;
    task?: unknown;
    status?: unknown;
    completedAt?: unknown;
  }>;
};

// Nerd Font glyphs (open-tui "nerd" icon mode).
const GLYPHS = {
  done: "\u{F00C}",
  input: "\u{F093}",
  output: "\u{F019}",
  cost: "\u{F155}",
  speed: "\u{F04C5}",
  latency: "\u{F252}",
  stall: "\u{F071}",
  toolCall: "●",
};

// ---------------------------------------------------------------- chrome plumbing

type ViewportTui = TUI & {
  setLayoutRoot(component: Component | undefined): void;
  getMountedRoots(): readonly Component[];
};

function isViewportTui(tui: TUI): tui is ViewportTui {
  const vt = tui as ViewportTui;
  return typeof vt.setLayoutRoot === "function" && typeof vt.getMountedRoots === "function";
}

// Inside tmux a raw OSC 11 is swallowed; the DCS-wrapped form reaches ghostty
// when the tmux server has `allow-passthrough on`.
function escapeSequence(sequence: string): string {
  const command = `\x1b${sequence}`;
  return process.env.TMUX ? `\x1bPtmux;${command.replaceAll("\x1b", "\x1b\x1b")}\x1b\\` : command;
}

// ---------------------------------------------------------------- git

type GitInfo = {
  branch: string | null;
  staged: number;
  modified: number;
  untracked: number;
  ahead: number | null;
  behind: number | null;
};

function git(cwd: string, ...args: string[]): string | null {
  try {
    return execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    }).trim();
  } catch {
    return null;
  }
}

// null outside a repo; "status --porcelain -b" carries branch tracking info.
function gitInfo(cwd: string): GitInfo | null {
  const status = git(cwd, "status", "--porcelain", "-b");
  if (status === null) return null;
  const branch = git(cwd, "symbolic-ref", "--short", "HEAD");
  const detachedSha =
    branch === null ? git(cwd, "rev-parse", "--short", "HEAD") : null;
  const info: GitInfo = {
    branch: branch ?? (detachedSha === null ? null : `@${detachedSha}`),
    staged: 0,
    modified: 0,
    untracked: 0,
    ahead: null,
    behind: null,
  };
  for (const line of status.split("\n")) {
    if (line.startsWith("## ")) {
      const ahead = line.match(/ahead (\d+)/);
      const behind = line.match(/behind (\d+)/);
      info.ahead = ahead === null ? null : Number(ahead[1]);
      info.behind = behind === null ? null : Number(behind[1]);
    } else if (line.startsWith("?? ")) {
      info.untracked += 1;
    } else if (line.length >= 2) {
      if (line[0] !== " " && line[0] !== "?") info.staged += 1;
      if (line[1] !== " ") info.modified += 1;
    }
  }
  return info;
}

// ---------------------------------------------------------------- snapshot

type Totals = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: number;
};

type TodoTaskRow = {
  id: number;
  subject: string;
  status: "pending" | "in_progress";
  activeForm?: string;
};

type TodoCounts = {
  pending: number;
  inProgress: number;
  completed: number;
  total: number;
  more: number;
  tasks: TodoTaskRow[];
};

type TodoStateEvent = {
  version: 1;
  sessionId: string;
  pending: number;
  inProgress: number;
  completed: number;
  total: number;
  more: number;
  tasks: TodoTaskRow[];
};

// One MCP server row for the panel, derived from builtin MCP state below.
type McpServerRow = {
  name: string;
  status: string;
};

// Lens panel state, reduced from pi-lens's analysis-complete bus event. The
// pi-lens widget is off (widget.visible:false in the pi-lens global config),
// so this row is the panel's view of code health.
type LensTier = "blocker" | "warning" | "info";

type LensFileRow = {
  path: string;
  line: number | undefined;
  tier: LensTier;
};

type LensState = {
  blockers: number;
  warnings: number;
  infos: number;
  fixed: number;
  files: LensFileRow[];
  more: number;
};

type PanelData = {
  sessionName: string | undefined;
  repoName: string;
  modelId: string | undefined;
  thinkingLevel: string | undefined;
  contextTokens: number | null;
  contextWindow: number;
  contextPercent: number | null;
  totals: Totals;
  git: GitInfo | null;
  todo: TodoCounts | null;
  lens: LensState | null; // null until the first analysis-complete event
  mcp: McpServerRow[] | null; // null until the first derivation
  subagents: FleetRowView[];
  fleetMore?: number;
  queue: string[];
  configRevision: number; // bumps on every config load; equality-relevant
};

// One unit dialect everywhere (panel, strip, telemetry): uppercase K/M. The
// K branch stops just under the rounding boundary so 999950 reads 1.0M, not
// 1000.0K.
function fmtTokens(n: number): string {
  if (n < 1000) return `${n}`;
  if (n < 999_950) return `${(n / 1000).toFixed(1)}K`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

function fmtCost(n: number): string {
  return `$${n.toFixed(n < 1 ? 4 : 2)}`;
}

// Task state replays from compatible session entries, with live updates from pengus-todo.
function todoCounts(ctx: ExtensionContext, live?: TodoStateEvent): TodoCounts | null {
  try {
    if (live?.sessionId === ctx.sessionManager.getSessionId()) {
      return {
        pending: live.pending,
        inProgress: live.inProgress,
        completed: live.completed,
        total: live.total,
        more: live.more,
        tasks: live.tasks,
      };
    }
    const selection = selectTodoSidebar(replayFromBranch(ctx));
    const shown = selection.tasks.map((task) => ({
      id: task.id,
      subject: sanitizeStatus(task.subject),
      status: task.status as "pending" | "in_progress",
      ...(task.activeForm ? { activeForm: sanitizeStatus(task.activeForm) } : {}),
    }));
    return {
      pending: selection.pending,
      inProgress: selection.inProgress,
      completed: selection.completed,
      total: selection.total,
      more: selection.more,
      tasks: shown,
    };
  } catch {
    return null;
  }
}

function queueTexts(
  footerData: ReadonlyFooterDataProvider | undefined,
  ctx: ExtensionContext,
): string[] {
  const texts: string[] = [];
  if (footerData !== undefined) {
    for (const text of footerData.getExtensionStatuses().values()) {
      const clean = sanitizeStatus(text);
      if (clean) texts.push(clean);
    }
  }
  if (ctx.hasPendingMessages()) texts.push("messages queued");
  return texts;
}

function buildSnapshot(
  ctx: ExtensionContext,
  footerData: ReadonlyFooterDataProvider | undefined,
  git: GitInfo | null,
  live: { mcp: McpServerRow[] | null; subagents: FleetRowView[]; fleetMore?: number; configRevision: number; todoState?: TodoStateEvent; lens?: LensState },
): PanelData {
  const sm = ctx.sessionManager;
  const totals: Totals = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: 0,
  };
  for (const entry of sm.getBranch()) {
    let entryUsage: Usage | undefined;
    if (entry.type === "message" && entry.message.role === "assistant") {
      entryUsage = (entry.message as AssistantMessage).usage;
    } else if (entry.type === "usage") {
      entryUsage = entry.usage;
    }
    if (entryUsage === undefined) continue;
    totals.input += entryUsage.input;
    totals.output += entryUsage.output;
    totals.cacheRead += entryUsage.cacheRead;
    totals.cacheWrite += entryUsage.cacheWrite;
    totals.totalTokens += entryUsage.totalTokens;
    totals.cost += entryUsage.cost.total;
  }
  const usage = ctx.getContextUsage();
  return {
    sessionName: sanitizeStatus(sm.getSessionName() ?? "") || undefined,
    repoName: sanitizeStatus(basename(ctx.cwd) || ctx.cwd) || ".",
    modelId: ctx.model?.id,
    thinkingLevel: ctx.thinkingLevel,
    contextTokens: usage?.tokens ?? null,
    contextWindow: usage?.contextWindow ?? ctx.model?.contextWindow ?? 0,
    contextPercent: usage?.percent ?? null,
    totals,
    git,
    todo: todoCounts(ctx, live.todoState),
    lens: live.lens ?? null,
    mcp: live.mcp,
    subagents: live.subagents,
    fleetMore: live.fleetMore,
    queue: queueTexts(footerData, ctx),
    configRevision: live.configRevision,
  };
}

// Field-wise equality so an unchanged snapshot keeps its identity and skips
// the render it would otherwise trigger.
function gitEquals(a: GitInfo | null, b: GitInfo | null): boolean {
  if (a === null || b === null) return a === b;
  return a.branch === b.branch && a.staged === b.staged && a.modified === b.modified
    && a.untracked === b.untracked && a.ahead === b.ahead && a.behind === b.behind;
}

function todoEquals(a: TodoCounts | null, b: TodoCounts | null): boolean {
  if (a === null || b === null) return a === b;
  return a.pending === b.pending && a.inProgress === b.inProgress
    && a.completed === b.completed && a.total === b.total && a.more === b.more
    && a.tasks.length === b.tasks.length && a.tasks.every((task, index) => {
      const next = b.tasks[index];
      return task.id === next?.id && task.subject === next.subject && task.status === next.status
        && task.activeForm === next.activeForm;
    });
}

function mcpEquals(a: McpServerRow[] | null, b: McpServerRow[] | null): boolean {
  if (a === null || b === null) return a === b;
  return a.length === b.length && a.every((row, index) =>
    row.name === b[index]?.name && row.status === b[index]?.status);
}

function lensEquals(a: LensState | null, b: LensState | null): boolean {
  if (a === null || b === null) return a === b;
  return a.blockers === b.blockers && a.warnings === b.warnings && a.infos === b.infos
    && a.fixed === b.fixed && a.more === b.more
    && a.files.length === b.files.length && a.files.every((file, index) => {
      const next = b.files[index];
      return next !== undefined && file.path === next.path
        && file.line === next.line && file.tier === next.tier;
    });
}

function snapshotEquals(a: PanelData | undefined, b: PanelData): boolean {
  if (a === undefined) return false;
  return a.sessionName === b.sessionName && a.repoName === b.repoName
    && a.modelId === b.modelId && a.thinkingLevel === b.thinkingLevel
    && a.contextTokens === b.contextTokens && a.contextWindow === b.contextWindow
    && a.contextPercent === b.contextPercent
    && a.totals.input === b.totals.input && a.totals.output === b.totals.output
    && a.totals.cacheRead === b.totals.cacheRead
    && a.totals.cacheWrite === b.totals.cacheWrite
    && a.totals.totalTokens === b.totals.totalTokens
    && a.totals.cost === b.totals.cost
    && gitEquals(a.git, b.git) && todoEquals(a.todo, b.todo)
    && lensEquals(a.lens, b.lens)
    && mcpEquals(a.mcp, b.mcp)
    && a.subagents.map((run) => `${run.id}:${run.status}:${run.completedAt ?? ""}`).join("\u0000")
      === b.subagents.map((run) => `${run.id}:${run.status}:${run.completedAt ?? ""}`).join("\u0000")
    && a.fleetMore === b.fleetMore
    && a.queue.join("\u0000") === b.queue.join("\u0000")
    && a.configRevision === b.configRevision;
}

// ---------------------------------------------------------------- header & panel

// Braille frames cycled by the pulse timer's phase while a turn runs.
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧"];

function fleetLine(run: FleetRowView, theme: Theme, phase: number): string {
  const active = run.status === "starting" || run.status === "running" || run.status === "stopping";
  const glyph = active ? theme.fg("accent", SPINNER_FRAMES[phase % SPINNER_FRAMES.length])
    : run.status === "failed" ? theme.fg("warning", GLYPHS.stall)
    : theme.fg("success", GLYPHS.done);
  const status = active ? run.status : run.status === "failed" ? "failed" : "done";
  return `${glyph} ${run.agent} · ${status}`;
}

function buildHeader(
  theme: Theme,
  getData: () => PanelData | undefined,
  getState: () => { running: boolean; pulsePhase: number },
): Component {
  return {
    render(width: number): string[] {
      const data = getData();
      const state = getState();
      const name = data?.sessionName ?? data?.repoName ?? basename(process.cwd());
      // opencode parks the working spinner on the session title row; static
      // (absent) when idle.
      const spinner = state.running
        ? theme.fg("accent", SPINNER_FRAMES[state.pulsePhase % SPINNER_FRAMES.length]) + " "
        : "";
      const left = ` ${theme.fg("accent", "π")} ${spinner}${theme.fg("text", theme.bold(name))}`;
      return [truncateToWidth(left, width, "…")];
    },
    invalidate() {},
  };
}

// opencode's status line, rendered into the main column's footer slot. One
// line; segments in priority order and the lowest-priority tail drops when the
// main column is narrow. Key hints sit right-aligned.
type StripState = {
  running: boolean;
  subagents: number;
  tools: number;
  pulsePhase: number;
};

function buildStrip(
  getData: () => PanelData | undefined,
  getState: () => StripState,
  theme: Theme,
): Component & { dispose?(): void } {
  return {
    render(width: number): string[] {
      const data = getData();
      const state = getState();
      // Runtime-only segments: model, cost and git live in the panel alone.
      // The config order and on/off decide what appears; hints stay right.
      const segments: string[] = [];
      let hintsOn = false;
      let context = "";
      for (const entry of shellConfig.stripSegments) {
        if (!entry.on) continue;
        if (entry.id === "hints") {
          hintsOn = true;
          continue;
        }
        if (entry.id === "interrupt") {
          if (state.running) {
            // Chase: one bright dot cycles through the row while a turn runs.
            const hot = state.pulsePhase % 8;
            const dots = Array.from({ length: 8 }, (_, index) =>
              theme.fg(index === hot ? "accent" : "dim", "·")).join("");
            segments.push(dots + " " + theme.fg("text", "esc") + theme.fg("dim", " interrupt"));
          }
          continue;
        }
        if (entry.id === "counts") {
          const counts: string[] = [];
          if (state.subagents > 0) {
            counts.push(theme.fg("text", `↓ ${state.subagents}`)
              + theme.fg("dim", ` subagent${state.subagents === 1 ? "" : "s"}`));
          }
          if (state.tools > 0) {
            counts.push(theme.fg("text", `${state.tools}`)
              + theme.fg("dim", ` tool${state.tools === 1 ? "" : "s"}`));
          }
          if (counts.length > 0) segments.push(counts.join(theme.fg("dim", " · ")));
          continue;
        }
        if (entry.id === "context" && data !== undefined && data.contextTokens !== null) {
          const percent = data.contextPercent
            ?? (data.contextTokens / Math.max(1, data.contextWindow)) * 100;
          const clamped = Math.min(100, Math.max(0, percent));
          context = theme.fg("muted", `${fmtTokens(data.contextTokens)} (${Math.round(clamped)}%)`);
        }
      }
      const hints = theme.fg("text", "ctrl+p") + theme.fg("dim", " model")
        + theme.fg("dim", " · ") + theme.fg("text", "/") + theme.fg("dim", " commands");
      const leftInset = width >= 26 ? CARD_LEFT_INSET : 0;
      const usable = width - leftInset - (leftInset ? CARD_RIGHT_INSET : 0);
      const separator = theme.fg("dim", " · ");
      const left = truncateToWidth(segments.join(separator), usable, "…");
      const used = visibleWidth(left);
      const available = usable - used - (used ? 2 : 0);
      const right = [context, hintsOn ? hints : ""].filter(Boolean).join("  ");
      const fitted = visibleWidth(right) <= available ? right
        : visibleWidth(context) <= available ? context : "";
      return [" ".repeat(leftInset) + left
        + " ".repeat(Math.max(0, usable - used - visibleWidth(fitted))) + fitted];
    },
    invalidate() {},
    dispose() {},
  };
}

// opencode's teal bar on the editor box: wrap the configured (or default)
// editor and paint an accent column over its left edge. Input, submit,
// history, keybindings and the embedded working status all delegate to the
// inner editor.

// pi's duck-typed editor extras (callbacks, autocomplete wiring, the embedded
// working status, focus). All optional, so an EditorComponent fits structurally.
type EditorFieldBag = {
  onSubmit?: EditorComponent["onSubmit"];
  onChange?: EditorComponent["onChange"];
  addToHistory?: EditorComponent["addToHistory"];
  insertTextAtCursor?: EditorComponent["insertTextAtCursor"];
  getExpandedText?: EditorComponent["getExpandedText"];
  getCursor?: () => { line: number; col: number };
  getPaddingX?: () => number;
  setAutocompleteProvider?: EditorComponent["setAutocompleteProvider"];
  setPaddingX?: EditorComponent["setPaddingX"];
  setAutocompleteMaxVisible?: EditorComponent["setAutocompleteMaxVisible"];
  setWorkingStatusIndicator?: (indicator: unknown) => void;
  embedWorkingStatus?: boolean;
  disableSubmit?: boolean;
  // app-level key wiring pi copies onto the factory editor by duck typing
  actionHandlers?: Map<unknown, () => void>;
  onEscape?: () => void;
  onCtrlD?: () => void;
  onPasteImage?: () => void;
  onExtensionShortcut?: (data: string) => boolean;
  handleMouse?: (event: TuiMouseEvent) => TuiMouseEventResult | undefined;
};

class ShellEditor extends CustomEditor {
  bottomRow = "";

  // boxedEditor reads bottomRow to separate the editable rows from the
  // completion menu. The model + thinking level that used to render here moved
  // to the panel's model row; the native (borderColor-blanked) rule stays.
  protected override renderBottomBorder(width: number, hiddenLineCount: number): string {
    this.bottomRow = super.renderBottomBorder(width, hiddenLineCount);
    return this.bottomRow;
  }
}

// Clipboard pastes land in the editor as a bare /tmp/pi-clipboard-*.png path.
// Display-only chip: submit still sends the path, so the model reads the file.
const CLIPBOARD_IMAGE_PATH = /\/[^\s]*pi-clipboard-[0-9a-f-]+\.(?:png|jpe?g|webp|gif)/i;
const imageChipCache = new Map<string, string>();
function imageChip(filePath: string): string {
  const cached = imageChipCache.get(filePath);
  if (cached !== undefined) return cached;
  let chip = `🖼 ${basename(filePath)}`;
  try {
    const head = readFileSync(filePath).subarray(0, 24);
    if (head.length >= 24 && head[0] === 0x89 && head.subarray(1, 4).toString("ascii") === "PNG") {
      const width = head.readUInt32BE(16);
      const height = head.readUInt32BE(20);
      if (width > 0 && height > 0) chip += ` (${width}×${height})`;
    }
  } catch {
    // Unreadable or truncated file: chip without dimensions.
  }
  imageChipCache.set(filePath, chip);
  return chip;
}
function chipifyImages(line: string): string {
  return CLIPBOARD_IMAGE_PATH.test(line)
    ? line.replace(CLIPBOARD_IMAGE_PATH, (match) => imageChip(match))
    : line;
}

function boxedEditor(inner: EditorComponent, getTheme: () => Theme, getTintRatio: () => number): EditorComponent {
  const innerFields = inner as EditorFieldBag;
  // Flush cards: the accent bar takes column 0 and the text starts at column 1,
  // the same column transcript prose uses. Pi uses the same padding for cursor
  // and mouse placement.
  innerFields.setPaddingX?.(COMPOSER_PADDING);
  // pi repaints the editor's top/bottom rules with the thinking-level border
  // colour on every level change; the card grammar has no rules, so own the
  // property here and blank the ─ glyphs to spaces — the line heights stay,
  // the fill block floats without a frame. Blanking (not repainting fg/bg:
  // userMessageBg is a background slot, fg() throws on it) keeps glyphs that
  // carry their own fg, like the working status, intact.
  inner.borderColor = (text) => text.replaceAll("─", " ");
  // The working status belongs on the header spinner, not inside the card:
  // pi keeps wiring the indicator onto the wrapper (embedWorkingStatus below)
  // so statusContainer stays empty, but the inner editor renders its plain
  // border — blanked above — so no spinner row survives inside the box.
  innerFields.embedWorkingStatus = false;
  let inputRows: Array<number | undefined> = [];
  let contentWidth = 0;
  let leftInset = 0;
  const boxed: EditorComponent = {
    render(width: number): string[] {
      const theme = getTheme();
      ({ leftInset, contentWidth } = cardGeometry(width));
      const lines = inner.render(contentWidth).map(chipifyImages);
      inputRows = lines.map((_, index) => index);
      if (width < 5) return lines;

      const outerPad = " ".repeat(leftInset);
      const bg = tintedCardBg(theme, getTintRatio());
      const paintCard = (line: string) => paintCardRow(line, theme, bg, leftInset, contentWidth);
      if (!(inner instanceof ShellEditor)) return lines.map(paintCard);

      // The native bottom rule separates the editable rows from its completion list.
      const bottom = lines.lastIndexOf(inner.bottomRow);
      if (bottom < 1) return lines.map(paintCard);
      const menu = lines.slice(bottom + 1);
      const menuBg = tintedPanelBg(theme, 0.55);
      const selectedBg = tintedCardBg(theme, Math.max(0.18, getTintRatio()));
      inputRows = [
        ...inputRows.slice(bottom + 1),
        ...inputRows.slice(0, bottom),
        bottom,
      ];
      // The text block is vertically centered for free: the blanked top and
      // bottom rules are the card's only filler rows, so the text always sits
      // with one fill row above and one below. The old one-sided spacer row
      // (fill, TEXT, fill, fill) pushed it high in the box.
      return [
        ...menu.map((line) => outerPad + fillRow(line,
          sanitizeStatus(line).startsWith("→ ") ? selectedBg : menuBg, contentWidth)),
        ...lines.slice(0, bottom).map(paintCard),
        paintCard(lines[bottom]),
      ];
    },
    invalidate(): void { inner.invalidate(); },
    getText(): string { return inner.getText(); },
    setText(text: string): void { inner.setText(text); },
    handleInput(data: string): void { inner.handleInput(data); },
    handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
      const y = inputRows[event.y];
      if (y === undefined) return;
      return innerFields.handleMouse?.({ ...event, y, x: event.x - leftInset,
        width: contentWidth, height: inputRows.length });
    },
  };
  const boxedFields = boxed as EditorFieldBag;
  // pi assigns these on the factory editor after the call; forward them so the
  // inner editor still fires submit/onChange from its own key handling.
  // borderColor is excluded: boxedEditor owns it (see above).
  for (const key of ["onSubmit", "onChange", "disableSubmit"] as const) {
    Object.defineProperty(boxed, key, {
      get: () => innerFields[key],
      set: (value: EditorFieldBag[typeof key]) => { innerFields[key] = value; },
    });
  }
  // pi copies its app-key wiring onto whatever the factory returns; forward it
  // so the inner CustomEditor keeps clear/exit, escape and the rest.
  Object.defineProperty(boxed, "actionHandlers", {
    get: () => innerFields.actionHandlers,
    set: (value: EditorFieldBag["actionHandlers"]) => { innerFields.actionHandlers = value; },
  });
  for (const key of ["onEscape", "onCtrlD", "onPasteImage", "onExtensionShortcut"] as const) {
    Object.defineProperty(boxed, key, {
      get: () => innerFields[key],
      set: (value: EditorFieldBag[typeof key]) => { innerFields[key] = value; },
    });
  }
  for (const key of ["addToHistory", "insertTextAtCursor", "getExpandedText",
    "getCursor", "getPaddingX", "setAutocompleteProvider", "setAutocompleteMaxVisible",
    "setWorkingStatusIndicator"] as const) {
    const method = innerFields[key];
    if (typeof method === "function") {
      boxedFields[key] = method.bind(inner) as EditorFieldBag[typeof key];
    }
  }
  // pi re-copies the settings paddingX (default 0) onto every editor it
  // creates and on every padding change; unclamped that would slide the first
  // grapheme back under the accent bar and gap.
  boxedFields.setPaddingX = (padding: number): void => {
    innerFields.setPaddingX?.(Math.max(COMPOSER_PADDING, padding));
  };
  if (typeof innerFields.setWorkingStatusIndicator === "function") {
    boxedFields.embedWorkingStatus = true;
  }
  // TuiAltScreen.shouldDeferViewportInput reads the focused component's
  // capturesViewportInput (the base Editor returns true while the autocomplete
  // menu is open); without this the wrapper reports undefined and page keys
  // scroll the transcript instead of moving the open menu.
  Object.defineProperty(boxed, "capturesViewportInput", {
    get: () => (inner as { capturesViewportInput?: boolean }).capturesViewportInput,
  });
  Object.defineProperty(boxed, "focused", {
    get: () => (inner as { focused?: boolean }).focused,
    set: (value: boolean | undefined) => { (inner as { focused?: boolean }).focused = value; },
  });
  return boxed;
}

function contextBar(data: PanelData, theme: Theme): string {
  if (data.contextTokens === null || data.contextWindow <= 0) {
    const window = data.contextWindow > 0 ? fmtTokens(data.contextWindow) : "?";
    return theme.fg("dim", data.contextTokens === null ? `— / ${window}` : `${fmtTokens(data.contextTokens)} / ${window}`);
  }
  const percent = data.contextPercent ?? (data.contextTokens / data.contextWindow) * 100;
  const clamped = Math.max(0, Math.min(100, percent));
  const filled = Math.round((clamped / 100) * BAR_WIDTH);
  let color: ThemeColor = "success";
  if (clamped >= 70) color = "warning";
  if (clamped >= 90) color = "error";
  const bar =
    theme.fg(color, "█".repeat(filled)) +
    theme.fg("dim", "░".repeat(BAR_WIDTH - filled));
  return `${bar} ${theme.fg("text", `${Math.round(clamped)}%`)}`;
}

function gitText(gitInfoData: GitInfo | null, theme: Theme): string {
  if (gitInfoData === null) return theme.fg("dim", "—");
  const parts: string[] = [
    gitInfoData.branch === null
      ? theme.fg("dim", "(detached)")
      : theme.fg("text", gitInfoData.branch),
  ];
  const dirty = gitInfoData.staged + gitInfoData.modified + gitInfoData.untracked;
  if (dirty > 0) parts.push(theme.fg("warning", `*${dirty}`));
  if (gitInfoData.ahead !== null || gitInfoData.behind !== null) {
    parts.push(theme.fg("muted", `↑${gitInfoData.ahead ?? 0}↓${gitInfoData.behind ?? 0}`));
  }
  return parts.join(theme.fg("dim", " "));
}

function todoText(todo: TodoCounts, theme: Theme): string {
  const parts: string[] = [];
  if (todo.pending > 0) parts.push(`${todo.pending} open`);
  if (todo.inProgress > 0) parts.push(`${todo.inProgress} active`);
  if (todo.completed > 0) parts.push(`${todo.completed} done`);
  return theme.fg("text", parts.join(" · "));
}

function mcpStatusColor(status: string): ThemeColor {
  if (status === "connected") return "success";
  if (status === "failed" || status === "blocked") return "error";
  if (status === "needs-auth") return "warning";
  return "dim";
}

// Pi recognizes OSC 133 markers only at the start of a transcript row.
const OSC_ZONE_PREFIX = /^(?:\x1b\]133;[ABC](?:\x07|\x1b\\))+/;
function liftZone(line: string): [string, string] {
  const zone = OSC_ZONE_PREFIX.exec(line)?.[0] ?? "";
  return [zone, line.slice(zone.length)];
}

function cardGeometry(width: number, reservedRight = 0) {
  const outerWidth = width + reservedRight;
  const leftInset = outerWidth >= 26 ? CARD_LEFT_INSET : 0;
  const rightInset = outerWidth >= 5 ? Math.max(0, CARD_RIGHT_INSET - reservedRight) : 0;
  return { leftInset, contentWidth: width - leftInset - rightInset };
}

function paintCardRow(line: string, theme: Theme, bg: string, leftInset: number, contentWidth: number): string {
  const rail = theme.fg("accent", "▎");
  return " ".repeat(leftInset) + fillRow(compositeTuiLine(line, rail, 0, 1, contentWidth), bg, contentWidth);
}

function fillRow(text: string, bg: string, width: number): string {
  // Pi's truncation and compositing insert resets inside rows with trailing padding.
  const painted = text.replace(/\x1b\[(?:0?|49)m/g, (reset) => reset + bg);
  return styleTextWithAnsi(painted + " ".repeat(Math.max(0, width - visibleWidth(text))), undefined, bg, {});
}

/** Bubble/editor fill: the accent mixed into the user-message background so
 *  fill and accent column read as one family; ratio from the shell config.
 *  mixColors' amount weights the SECOND argument, so the bg leads. */
function tintedCardBg(theme: Theme, ratio: number): string {
  return backgroundAnsi(mixColors(theme.colors.userMessageBg, theme.colors.accent, ratio),
    theme.getColorMode());
}

/** Panel column fill: the painted BG mixed toward the theme surface (kengus
 *  exposes that value as the borderMuted/element var); ratio from the config. */
function tintedPanelBg(theme: Theme, ratio: number): string {
  return backgroundAnsi(mixColors(parseColor(BG), theme.colors.borderMuted, ratio),
    theme.getColorMode());
}

const MCP_LABELS: Record<string, string> = {
  connected: "Connected",
  connecting: "Connecting",
  cached: "Cached",
  "not-connected": "Idle",
  "needs-auth": "Sign in",
  failed: "Failed",
  blocked: "Blocked",
  disabled: "Disabled",
};

// Native MCP status: pi's builtin MCP extension publishes nothing on the event
// bus, so rows are derived from what an extension can observe — the mcp.json
// configs (agent dir, then a trusted project replacing same names), extension-
// registered servers, and the mcp__<server>__* tools a connected server
// registers. Configured + enabled with no tools reads "connecting" for a grace
// window, then "failed" until tools appear.
const MCP_GRACE_MS = 15_000;

// Tool naming replaces every non-alphanumeric/underscore character with "_",
// so a server name must be keyed the same way to find its tools.
function sanitizeServerKey(name: string): string {
  return name.replace(/[^A-Za-z0-9_]/g, "_");
}

function readMcpConfigured(path: string): Map<string, boolean> {
  const out = new Map<string, boolean>();
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch {
    return out;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    const servers = typeof parsed === "object" && parsed !== null
      ? (parsed as { mcpServers?: unknown }).mcpServers : undefined;
    if (typeof servers !== "object" || servers === null || Array.isArray(servers)) return out;
    for (const [name, entry] of Object.entries(servers as Record<string, unknown>)) {
      const enabled = typeof entry === "object" && entry !== null
        ? (entry as { enabled?: unknown }).enabled !== false
        : true;
      out.set(name, enabled);
    }
  } catch {
    // Malformed file counts as no servers from it.
  }
  return out;
}

function mcpToolCount(toolNames: ReadonlySet<string>, serverName: string): number {
  const prefix = `mcp__${sanitizeServerKey(serverName)}__`;
  let count = 0;
  for (const name of toolNames) if (name.startsWith(prefix)) count += 1;
  return count;
}

const LENS_ANALYSIS_CHANNEL = "pi-lens/analysis-complete";
const LENS_MAX_FILE_ROWS = 3;
const LENS_TIER_ORDER: readonly LensTier[] = ["blocker", "warning", "info"];

function lensFileRow(entry: unknown, tier: LensTier): LensFileRow | undefined {
  if (typeof entry !== "object" || entry === null) return undefined;
  const diagnostic = entry as { filePath?: unknown; displayPath?: unknown; line?: unknown };
  const raw = typeof diagnostic.displayPath === "string" && diagnostic.displayPath
    ? diagnostic.displayPath
    : typeof diagnostic.filePath === "string" ? diagnostic.filePath : "";
  const path = sanitizeStatus(raw);
  if (!path) return undefined;
  return {
    path,
    line: typeof diagnostic.line === "number" && Number.isSafeInteger(diagnostic.line)
      ? diagnostic.line : undefined,
    tier,
  };
}

// The bus events are observational and undocumented: a malformed payload must
// not break the shell, so the reducer returns undefined and the caller keeps
// the last good state.
function reduceLensPayload(raw: unknown): LensState | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const event = raw as {
    version?: unknown; blockers?: unknown; warnings?: unknown;
    diagnostics?: unknown; fixed?: unknown;
  };
  if (event.version !== 1) return undefined;
  const tierLists: Array<[LensTier, unknown]> = [
    ["blocker", event.blockers], ["warning", event.warnings], ["info", event.diagnostics],
  ];
  const counts: Record<LensTier, number> = { blocker: 0, warning: 0, info: 0 };
  const byPath = new Map<string, LensFileRow>();
  for (const [tier, list] of tierLists) {
    if (!Array.isArray(list)) continue;
    counts[tier] = list.length;
    for (const entry of list) {
      const row = lensFileRow(entry, tier);
      if (row === undefined) continue;
      const existing = byPath.get(row.path);
      // One row per file: keep the worst tier, first line seen.
      if (existing === undefined
        || LENS_TIER_ORDER.indexOf(row.tier) < LENS_TIER_ORDER.indexOf(existing.tier)) {
        byPath.set(row.path, row);
      }
    }
  }
  const ranked = [...byPath.values()].sort((a, b) =>
    LENS_TIER_ORDER.indexOf(a.tier) - LENS_TIER_ORDER.indexOf(b.tier)
    || a.path.localeCompare(b.path));
  return {
    blockers: counts.blocker,
    warnings: counts.warning,
    infos: counts.info,
    fixed: Array.isArray(event.fixed) ? event.fixed.length : 0,
    files: ranked.slice(0, LENS_MAX_FILE_ROWS),
    more: Math.max(0, ranked.length - LENS_MAX_FILE_ROWS),
  };
}

function buildPanel(
  getTheme: () => Theme | undefined,
  getData: () => PanelData | undefined,
  getHeight: () => number,
  getPhase: () => number,
): Component {
  return {
    render(width: number): string[] {
      const theme = getTheme();
      if (theme === undefined) return [];
      const data = getData();
      const panelBg = tintedPanelBg(theme, shellConfig.panelTintRatio);
      const innerWidth = width - 4;
      const clip = (text: string) => truncateToWidth(text, innerWidth, "…");
      const heading = (title: string) => theme.fg("text", theme.bold(title));
      const value = (text: string) => theme.fg("muted", text);
      const lines: string[] = [""];
      if (data !== undefined) {
        const builders: Record<PanelRowId, () => string[]> = {
          session: () => [
            heading(data.sessionName ?? data.repoName),
            ...(data.sessionName ? [value(data.repoName)] : []),
          ],
          model: () => data.modelId ? [
            clip(value("Model  ") + theme.fg("text", data.modelId)
              + (data.thinkingLevel && data.thinkingLevel !== "off"
                ? theme.fg("dim", " · ") + theme.fg("accent", data.thinkingLevel)
                : "")),
          ] : [],
          context: () => [
            heading("Context"),
            contextBar(data, theme),
            ...(data.contextTokens === null ? [] : [
              value(`${fmtTokens(data.contextTokens)} of ${data.contextWindow > 0 ? fmtTokens(data.contextWindow) : "?"} tokens`),
            ]),
          ],
          tokens: () => data.totals.totalTokens > 0 ? [
            value(`In ${fmtTokens(data.totals.input)}  ·  Out ${fmtTokens(data.totals.output)}`),
            ...(data.totals.cacheRead > 0 ? [value(`Cached ${fmtTokens(data.totals.cacheRead)}`)] : []),
          ] : [],
          cost: () => data.totals.cost > 0 ? [value(`Spend  ${fmtCost(data.totals.cost)}`)] : [],
          git: () => data.git ? [heading("Git"), gitText(data.git, theme)] : [],
          todo: () => {
            const todo = data.todo;
            if (!todo || todo.total === 0) return [];
            const taskRows = todo.tasks.map((task) => {
              const glyph = task.status === "in_progress"
                ? theme.fg("accent", "◐") : theme.fg("dim", "○");
              const label = task.status === "in_progress" && task.activeForm
                ? task.activeForm : task.subject;
              return value(`${glyph} ${truncateToWidth(label, Math.max(1, innerWidth - 2), "…")}`);
            });
            if (todo.more > 0) taskRows.push(value(`+ ${todo.more} more`));
            return [heading("Tasks"), todoText(todo, theme), ...taskRows];
          },
          mcp: () => {
            if (!data.mcp?.length) return [];
            return [heading("MCP"), ...data.mcp.map((server) => {
              const color = mcpStatusColor(server.status);
              const label = Object.hasOwn(MCP_LABELS, server.status) ? MCP_LABELS[server.status] : "Unknown";
              const state = theme.fg(color, label);
              const name = truncateToWidth(
                theme.fg(color, "•") + " " + theme.fg("text", server.name),
                Math.max(1, innerWidth - visibleWidth(state) - 1), "…");
              const gap = Math.max(1, innerWidth - visibleWidth(name) - visibleWidth(state));
              return name + " ".repeat(gap) + state;
            })];
          },
          lens: () => {
            const lens = data.lens;
            if (lens === null) return [];
            const total = lens.blockers + lens.warnings + lens.infos;
            if (total === 0 && lens.fixed === 0) return [];
            const summary = [
              lens.blockers > 0 ? theme.fg("error", `●${lens.blockers} blocking`) : "",
              lens.warnings > 0 ? theme.fg("warning", `!${lens.warnings} warnings`) : "",
              lens.infos > 0 ? theme.fg("dim", `${lens.infos} info`) : "",
              lens.fixed > 0 ? theme.fg("success", `${lens.fixed} fixed`) : "",
            ].filter((part) => part !== "").join(theme.fg("dim", " · "));
            const rows = lens.files.map((file) => {
              const glyph = file.tier === "blocker" ? theme.fg("error", "●")
                : file.tier === "warning" ? theme.fg("warning", "◐") : theme.fg("dim", "○");
              const label = file.line !== undefined ? `${file.path}:${file.line}` : file.path;
              return value(`${glyph} ${truncateToWidth(label, Math.max(1, innerWidth - 2), "…")}`);
            });
            if (lens.more > 0) rows.push(value(`+ ${lens.more} more`));
            return [heading("Lens"), summary, ...rows];
          },
          subagents: () => data.subagents.length
            ? [heading("Subagents"),
              ...data.subagents.map((run) => value(clip(fleetLine(run, theme, getPhase())))),
              ...(data.fleetMore ? [value(theme.fg("dim", `+${data.fleetMore} more`))] : [])]
            : [],
          statuses: () => data.queue.length
            ? [heading("Activity"), ...data.queue.flatMap((status) =>
              wrapTextWithAnsi(value(status), innerWidth))] : [],
        };
        for (const entry of shellConfig.panelRows) {
          if (!entry.on) continue;
          const rows = builders[entry.id]();
          if (rows.length === 0) continue;
          if (lines.length > 1 && ["context", "git", "todo", "lens", "mcp", "subagents", "statuses"].includes(entry.id)) {
            lines.push("");
          }
          lines.push(...rows);
        }
      }
      const blank = fillRow("", panelBg, width);
      return Array.from({ length: getHeight() }, (_, index) => {
        const line = lines[index];
        return line ? fillRow(`  ${clip(line)}`, panelBg, width) : blank;
      });
    },
    invalidate() {},
  };
}

// ---------------------------------------------------------------- telemetry

type TelemetryEvent =
  | AgentStartEvent
  | AgentSettledEvent
  | TurnStartEvent
  | MessageStartEvent
  | MessageUpdateEvent
  | MessageEndEvent
  | ToolExecutionStartEvent
  | TurnEndEvent;
type AgentMessage = MessageStartEvent["message"];
type AssistantMessageOfAgent = Extract<AgentMessage, { role: "assistant" }>;

const STALL_THRESHOLD_MS = 1000;

interface MessageTiming {
  lastUpdateMs: number;
  firstOutputMs: number | null;
  inStall: boolean;
}

interface TurnTiming {
  startMs: number;
  firstTokenMs: number | null;
  currentMessage: MessageTiming | null;
  messages: AssistantMessageOfAgent[];
  generationMs: number;
  stallMs: number;
  stallCount: number;
}

interface TurnTelemetry {
  tps: number | null;
  ttftMs: number;
  totalMs: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  stallMs: number;
  stallCount: number;
  rateUsdPerMTokens: number | null;
  generationMs: number;
  totalTokens: number;
  costUsd: number;
  measurementMs: number | null;
}

function isAssistantMessage(message: AgentMessage): message is AssistantMessageOfAgent {
  return message.role === "assistant";
}

function round(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function finiteOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function formatInputBreakdown(uncached: number, cacheRead: number): string {
  const total = fmtTokens(uncached + cacheRead);
  return cacheRead > 0
    ? `${total} (U ${fmtTokens(uncached)} + R ${fmtTokens(cacheRead)})`
    : total;
}

function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const s = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}m ${s}s`;
  const m = totalMinutes % 60;
  const h = Math.floor(totalMinutes / 60);
  return `${h}h ${m}m ${s}s`;
}

function formatTurnDuration(ms: number): string {
  return ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : formatDuration(ms);
}

class TurnTelemetryTracker {
  private readonly now: () => number;
  private turn: TurnTiming | undefined;
  private agentStartMs: number | null = null;
  private agentTurns: TurnTelemetry[] = [];

  constructor(now: () => number = () => performance.now()) {
    this.now = now;
  }

  handle(event: TelemetryEvent): TurnTelemetry | undefined {
    switch (event.type) {
      case "agent_start":
        if (this.agentStartMs === null) {
          this.agentStartMs = this.now();
          this.agentTurns = [];
        }
        return;
      case "agent_settled":
        return this.endAgent();
      case "turn_start":
        this.startTurn();
        return;
      case "message_start":
        this.startMessage(event.message);
        return;
      case "message_update":
        this.updateMessage(event);
        return;
      case "message_end":
        this.endMessage(event.message);
        return;
      case "tool_execution_start":
        return;
      case "turn_end":
        return this.endTurnAndCollect();
      default:
        return;
    }
  }

  private startTurn(): void {
    this.turn = {
      startMs: this.now(),
      firstTokenMs: null,
      currentMessage: null,
      messages: [],
      generationMs: 0,
      stallMs: 0,
      stallCount: 0,
    };
  }

  private startMessage(message: AgentMessage): void {
    if (!this.turn || !isAssistantMessage(message)) return;
    const now = this.now();
    this.turn.currentMessage = {
      lastUpdateMs: now,
      firstOutputMs: null,
      inStall: false,
    };
  }

  private updateMessage(event: MessageUpdateEvent): void {
    const turn = this.turn;
    const current = turn?.currentMessage;
    const streamEvent = event.assistantMessageEvent;
    if (
      streamEvent.type !== "text_delta" &&
      streamEvent.type !== "thinking_delta" &&
      streamEvent.type !== "toolcall_delta"
    ) return;
    if (streamEvent.delta.length === 0) return;
    if (!turn || !current || !isAssistantMessage(event.message)) return;

    const now = this.now();
    if (current.firstOutputMs === null) {
      current.firstOutputMs = now;
      turn.firstTokenMs ??= now;
      current.lastUpdateMs = now;
      return;
    }

    const gap = now - current.lastUpdateMs;
    if (gap >= STALL_THRESHOLD_MS) {
      if (!current.inStall) turn.stallCount++;
      current.inStall = true;
      turn.stallMs += gap;
    } else {
      current.inStall = false;
    }
    current.lastUpdateMs = now;
  }

  private endMessage(message: AgentMessage): void {
    const turn = this.turn;
    if (!turn || !isAssistantMessage(message)) return;

    const current = turn.currentMessage;
    if (current) {
      const endMs = this.now();
      turn.generationMs = endMs - turn.startMs;
      if (current.firstOutputMs === null && finiteOrZero(message.usage?.output) > 0) {
        turn.firstTokenMs ??= endMs;
      }
      turn.currentMessage = null;
    }
    turn.messages.push(message);
  }

  private endTurnAndCollect(): TurnTelemetry | undefined {
    const telemetry = this.endTurn();
    if (telemetry && this.agentStartMs !== null) this.agentTurns.push(telemetry);
    return telemetry;
  }

  private endTurn(): TurnTelemetry | undefined {
    const turn = this.turn;
    this.turn = undefined;
    if (!turn || turn.firstTokenMs === null || turn.messages.length === 0) return;

    const endMs = this.now();
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let totalTokens = 0;
    let costUsd = 0;
    for (const message of turn.messages) {
      // match /session's "uncached" total: cacheWrite is fresh, near-full-price
      // content; only cacheRead is discounted repeat content.
      inputTokens += finiteOrZero(message.usage?.input) + finiteOrZero(message.usage?.cacheWrite);
      outputTokens += finiteOrZero(message.usage?.output);
      cacheReadTokens += finiteOrZero(message.usage?.cacheRead);
      totalTokens += finiteOrZero(message.usage?.totalTokens);
      costUsd += finiteOrZero(message.usage?.cost?.total);
    }

    const measurementMs = outputTokens > 0 && turn.generationMs > 0 ? turn.generationMs : null;
    const tps = measurementMs === null
      ? null
      : round(outputTokens / (measurementMs / 1000), 1);
    const validCost = Number.isFinite(costUsd) && costUsd > 0;
    const validTokens = Number.isFinite(totalTokens) && totalTokens > 0;
    return {
      tps,
      ttftMs: turn.firstTokenMs - turn.startMs,
      totalMs: endMs - turn.startMs,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      stallMs: turn.stallMs,
      stallCount: turn.stallCount,
      rateUsdPerMTokens: validCost && validTokens
        ? round(costUsd / (totalTokens / 1_000_000), 2)
        : null,
      generationMs: turn.generationMs,
      totalTokens,
      costUsd: validCost ? costUsd : 0,
      measurementMs,
    };
  }

  private endAgent(): TurnTelemetry | undefined {
    const startMs = this.agentStartMs;
    const turns = this.agentTurns;
    this.agentStartMs = null;
    this.agentTurns = [];
    if (startMs === null || turns.length === 0) return;
    const firstTurn = turns[0];
    if (firstTurn === undefined) return;

    const outputTokens = turns.reduce((sum, turn) => sum + turn.outputTokens, 0);
    const inputTokens = turns.reduce((sum, turn) => sum + turn.inputTokens, 0);
    const cacheReadTokens = turns.reduce((sum, turn) => sum + turn.cacheReadTokens, 0);
    const totalTokens = turns.reduce((sum, turn) => sum + turn.totalTokens, 0);
    const costUsd = turns.reduce((sum, turn) => sum + turn.costUsd, 0);
    const stallMs = turns.reduce((sum, turn) => sum + turn.stallMs, 0);
    const stallCount = turns.reduce((sum, turn) => sum + turn.stallCount, 0);
    const generationMs = turns.reduce((sum, turn) => sum + turn.generationMs, 0);
    const measurementMs = outputTokens > 0 && generationMs > 0 ? generationMs : null;
    const tps = measurementMs === null
      ? null
      : round(outputTokens / (measurementMs / 1000), 1);
    const validRate = costUsd > 0 && totalTokens > 0;
    return {
      tps,
      ttftMs: firstTurn.ttftMs,
      totalMs: this.now() - startMs,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      stallMs,
      stallCount,
      rateUsdPerMTokens: validRate ? round(costUsd / (totalTokens / 1_000_000), 2) : null,
      generationMs,
      totalTokens,
      costUsd,
      measurementMs,
    };
  }
}

function formatTurnTelemetry(telemetry: TurnTelemetry, theme: Theme): string {
  const parts: string[] = [];
  const tpsValue = telemetry.tps === null ? "—" : `${telemetry.tps.toFixed(1)} tok/s`;
  parts.push(theme.fg(telemetry.tps === null ? "muted" : "accent", `${GLYPHS.speed} TPS ${tpsValue}`));
  parts.push(theme.fg("text", `${GLYPHS.latency} TTFT ${formatTurnDuration(telemetry.ttftMs)}`));
  parts.push(theme.fg("success", `${GLYPHS.done} ${formatTurnDuration(telemetry.totalMs)}`));
  parts.push(theme.fg("accent", `${GLYPHS.input} ${formatInputBreakdown(telemetry.inputTokens, telemetry.cacheReadTokens)}`));
  parts.push(theme.fg("success", `${GLYPHS.output} ${fmtTokens(telemetry.outputTokens)}`));
  if (telemetry.stallMs > 0) {
    parts.push(theme.fg("warning", `${GLYPHS.stall} stall ${telemetry.stallCount}x / ${formatTurnDuration(telemetry.stallMs)}`));
  }
  if (telemetry.rateUsdPerMTokens !== null) {
    parts.push(theme.fg("warning", `${GLYPHS.cost} $${telemetry.rateUsdPerMTokens.toFixed(2)}/M`));
  }
  return parts.join(` ${theme.fg("dim", "|")} `);
}

// ---------------------------------------------------------------- copy buttons
// Ported from pi-open-tui (editor support dropped — this shell has no editor
// extension): rounded frames with a [Copy] label around assistant code blocks,
// and a [Copy] button on user message bubbles.

const LABEL = "[Copy]";
// Below this width a frame plus label would crowd the code, so Pi's plain fences are kept.
const MIN_FRAME_WIDTH = 8;
// Zero-width APC sequence: survives wrapping and padding, and marks the label column before we strip it.
const MARKER_PREFIX = "\x1b_pengus-shell:cb:";
const PATCH_KEY = Symbol.for("pengus-shell.copy-buttons");
// Pi only synthesizes `click` for a zero-movement release, so allow a little jitter.
const RELEASE_TOLERANCE = 2;

interface CopyRegion {
  row: number;
  col: number;
  width: number;
  text: string;
}

interface Press {
  owner: CopyOwner;
  region: CopyRegion;
  x: number;
  y: number;
  onCopy: (text: string, event: TuiMouseEvent) => void;
}

// Identity token for a copy region: only reference equality matters, but the
// two owners are the only components that ever record regions.
type CopyOwner = MarkdownInternals | UserMessageInternals;

interface RawMouseEvent {
  button: number;
  x: number;
  y: number;
  release: boolean;
}

interface AltScreenInternals {
  children: TUI["children"];
  handleMouseEvent(event: RawMouseEvent): void;
  createMouseEvent(type: TuiMouseEvent["type"], button: number, x: number, y: number): TuiMouseEvent;
  hasOverlay(): boolean;
  resetTextSelection(): void;
  requestRender(): void;
}

// Pi's private fields; checked at runtime because they can change between releases.
interface MarkdownInternals {
  text?: unknown;
  theme: MarkdownTheme;
  /** pi-tui's per-block highlight cache, set only while `renderBlock` runs; shared with Pi's own code blocks. */
  blockHighlightedCode?: unknown;
  invalidate(): void;
  render(width: number): readonly string[];
  renderToken(token: Token, width: number, nextTokenType?: string, styleContext?: unknown): string[];
  handleMouse?(event: TuiMouseEvent): TuiMouseEventResult | undefined;
}
interface UserMessageInternals {
  text?: unknown;
  outputPad?: unknown;
  render(width: number): readonly string[];
  handleMouse?(event: TuiMouseEvent): TuiMouseEventResult | undefined;
}

interface MarkdownState {
  active: boolean;
  policy?: { frame: boolean; label: boolean };
  source?: readonly string[];
  lines?: readonly string[];
  horizontalShift?: number;
  regions: CopyRegion[];
  descriptors: Map<number, { text: string; label: boolean }>;
  nextId: number;
}

/** Set by our Markdown transformer while a transcript Markdown renders. */
let renderScope: { owner: MarkdownInternals; state: MarkdownState; active: boolean; frame: boolean; label: boolean } | undefined;
let press: Press | undefined;
const regionTargets = new WeakMap<CopyRegion, string>();

// pi-tui handles the common ANSI/OSC/APC forms. Keep a generic CSI pass for
// valid sequences whose final byte is outside its intentionally narrow set.
const CSI_SEQUENCE = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g;

function stripAnsi(text: string): string {
  // Remove CSI first so pi-tui's parser cannot mistake an unsupported CSI
  // final byte for part of a later sequence and swallow intervening text.
  return stripTerminalSequences(text.replace(CSI_SEQUENCE, ""));
}

/**
 * Pi calls the transform before consulting its native block cache, so policy changes can invalidate it in this pass.
 * Thinking blocks keep Pi's fences. Streaming replies get the frame but no label: it would copy unfinished code.
 */
function markCopyScope(markdown: string, context: MarkdownTransformContext): string {
  if (renderScope) {
    renderScope.frame = renderScope.active && context.messageType !== "assistant-thinking";
    renderScope.label = renderScope.frame && !context.isStreaming;
    const previous = renderScope.state.policy;
    if (previous && (previous.frame !== renderScope.frame || previous.label !== renderScope.label)) {
      renderScope.owner.invalidate();
    }
    renderScope.state.policy = { frame: renderScope.frame, label: renderScope.label };
  }
  return markdown;
}

/**
 * Rounded frame with the language and the label in the top border:
 * `╭─ ts ───── [Copy] ╮`. It replaces the two fence rows, so the block keeps its height.
 */
function renderFramedCode(
  theme: MarkdownTheme,
  code: string,
  lang: string | undefined,
  width: number,
  label: string | undefined,
  border: (text: string) => string = theme.codeBlockBorder,
  marker = "",
  highlightCache?: Map<string, string[]>,
): string[] {
  const inner = width - 4;
  // Reuse pi-tui's per-block highlighting across width changes and block reordering.
  // invalidate() discards the block cache so theme changes are highlighted again.
  let highlighted: string[];
  if (theme.highlightCode) {
    const cacheKey = `${lang ?? ""}\0${code}`;
    const cached = highlightCache?.get(cacheKey);
    if (Array.isArray(cached) && cached.every((line): line is string => typeof line === "string")) {
      highlighted = cached;
    } else {
      highlighted = theme.highlightCode(code, lang);
      if (cached === undefined) highlightCache?.set(cacheKey, highlighted);
    }
  } else {
    highlighted = code.split("\n").map((line) => theme.codeBlock(line));
  }
  const rows = highlighted.flatMap((line) => {
    const wrapped = wrapTextWithAnsi(line, inner);
    return wrapped.length > 0 ? wrapped : [""];
  });
  const suffix = label === undefined ? "" : ` ${LABEL} `;
  const name = truncateToWidth(lang?.trim().split(/\s+/, 1)[0] || "code", Math.max(1, width - 6 - visibleWidth(suffix)), "…");
  const prefix = `╭─ ${name} `;
  const widest = Math.max(0, ...rows.map((row) => visibleWidth(row)));
  const frameWidth = Math.min(width, Math.max(widest + 4, visibleWidth(prefix) + 3 + visibleWidth(suffix) + 1));
  const fill = Math.max(0, frameWidth - visibleWidth(prefix) - visibleWidth(suffix) - 1);
  const top = (label === undefined ? marker : "") + border("╭─ ") + theme.codeBlockBorder(`${name} `) + border("─".repeat(fill))
    + (label === undefined ? "" : ` ${marker}${label} `) + border("╮");
  const body = rows.map((row) => border("│ ") + row + " ".repeat(Math.max(0, frameWidth - 4 - visibleWidth(row))) + border(" │"));
  return [top, ...body, border(`╰${"─".repeat(frameWidth - 2)}╯`)];
}

/** Hit-test press/drag/release on recorded regions. Anything else returns undefined so Pi keeps its selection. */
function handleCopyMouse(
  owner: CopyOwner,
  regions: readonly CopyRegion[],
  event: TuiMouseEvent,
  onCopy: (text: string, event: TuiMouseEvent) => void,
): TuiMouseEventResult | undefined {
  if (event.type === "press") {
    if (press?.owner === owner) press = undefined;
    if (event.button !== "left" || event.shift || event.alt || event.ctrl) return undefined;
    const region = regions.find((r) => event.y === r.row && event.x >= r.col && event.x < r.col + r.width);
    if (region) press = { owner, region, x: event.screenX, y: event.screenY, onCopy };
    return undefined;
  }
  if (press?.owner !== owner || (event.type !== "drag" && event.type !== "release")) return undefined;
  const pending = press;
  const nearby = event.screenY === pending.y && Math.abs(event.screenX - pending.x) <= RELEASE_TOLERANCE;
  const primary = event.button === "left" || (event.type === "release" && event.button === "none");
  if (!nearby || !primary || event.shift || event.alt || event.ctrl) {
    press = undefined;
    return undefined;
  }
  if (event.type === "drag") return undefined;
  press = undefined;
  pending.onCopy(pending.region.text, event);
  return { handled: true, render: false };
}

/** Cancel a held click when rendering moves, removes, or changes its copy target. */
function cancelStalePress(owner: CopyOwner, regions: readonly CopyRegion[]): void {
  if (press?.owner !== owner) return;
  const previous = press.region;
  if (!regions.some((region) => region.row === previous.row && region.col === previous.col
    && region.width === previous.width && region.text === previous.text
    && regionTargets.get(region) === regionTargets.get(previous))) {
    press = undefined;
  }
}

/**
 * Markdown.render normalizes tabs to three spaces before lexing, so token text loses them.
 * Match the normalized tokens back to source lines: lexing raw lists would expand their tabs first.
 */
function restoreTabs(source: string, ordinal: number, rendered: string): string {
  if (!source.includes("\t")) return rendered;
  const sourceLines = source.replace(/\r\n?/g, "\n").split("\n");
  const normalized = sourceLines.map((line) => line.replace(/\t/g, "   "));
  const blocks: { raw: string; text: string }[] = [];
  const parser = new Marked();
  parser.walkTokens(parser.lexer(normalized.join("\n")), (token) => {
    if (token.type === "code") blocks.push({ raw: token.raw, text: token.text });
  });
  const block = blocks[ordinal];
  if (!block || block.text !== rendered || rendered === "") return rendered;
  const rawLines = block.raw.replace(/\n+$/, "").split("\n");
  let marker = "\ue000";
  while (source.includes(marker)) marker += "\ue000";
  const expected = rendered.split("\n");
  expected[0] += marker;
  for (let start = 0; start < sourceLines.length; start++) {
    // List/quote parsing removes container prefixes, but leaves the code's raw line suffixes intact.
    if (!rawLines.every((raw, offset) => normalized[start + offset]?.endsWith(raw))) continue;
    const body = start + (/^ {0,3}(?:`{3,}|~{3,})/.test(block.raw) ? 1 : 0);
    const probe = [...normalized];
    probe[body] += marker;
    let index = 0;
    let matched = false;
    // Confirm the source row belongs to this token, not identical code in HTML or an earlier block.
    parser.walkTokens(parser.lexer(probe.join("\n")), (token) => {
      if (token.type === "code" && index++ === ordinal) matched = token.text === expected.join("\n");
    });
    if (!matched) continue;
    const restored = rendered.split("\n").map((text, offset) => {
      const line = sourceLines[body + offset];
      const expanded = normalized[body + offset];
      if (line === undefined || !expanded?.endsWith(text)) return text;
      const skip = expanded.length - text.length;
      let column = 0;
      for (let char = 0; char < line.length; char++) {
        if (column === skip) return line.slice(char);
        column += line[char] === "\t" ? 3 : 1;
        if (column > skip) return " ".repeat(column - skip) + line.slice(char + 1);
      }
      return "";
    }).join("\n");
    return restored.replace(/\t/g, "   ") === rendered ? restored : rendered;
  }
  return rendered;
}

function patch<T extends object, K extends keyof T>(target: T, key: K, value: T[K]): () => void {
  const had = Object.prototype.hasOwnProperty.call(target, key);
  const original = target[key];
  target[key] = value;
  return () => {
    // Another extension may have wrapped ours; leave its wrapper in place then.
    if (target[key] !== value) return;
    if (had) target[key] = original;
    else Reflect.deleteProperty(target, key);
  };
}

type ToolRenderInternals = {
  result?: { isError?: boolean };
  render(width: number): string[];
};

type ImageRenderInternals = {
  dimensions?: { widthPx: number; heightPx: number };
  options: { maxWidthCells?: number };
  cachedLines?: string[];
  cachedWidth?: number;
  render(width: number): string[];
};

function installCopyButtons(options: {
  getTui: () => TUI | undefined;
  getTheme: () => Theme;
  getTintRatio: () => number;
  getTranscriptGutter: () => number;
  isEnabled: () => boolean;
}): { cleanup: () => void; refresh: () => void } {
  // SAFETY: Pi's own prototype — the private fields listed in
  // MarkdownInternals are what it actually carries; installCopyButtons
  // checks the method shapes at runtime before patching.
  const markdownProto = Markdown.prototype as unknown as MarkdownInternals & Record<symbol, unknown>;
  // SAFETY: prototype cast, same invariant as markdownProto above.
  const userProto = UserMessageComponent.prototype as unknown as UserMessageInternals;
  // SAFETY: prototype cast, same invariant as markdownProto above.
  const altScreenProto = TuiAltScreen.prototype as unknown as AltScreenInternals;

  const refresh = () => {
    press = undefined;
    const tui = options.getTui();
    tui?.invalidate();
    tui?.requestRender();
  };
  if (markdownProto[PATCH_KEY]) return { cleanup: () => {}, refresh };

  if (typeof markdownProto.render !== "function" || typeof markdownProto.renderToken !== "function"
    || typeof markdownProto.invalidate !== "function" || typeof altScreenProto.handleMouseEvent !== "function"
    || typeof altScreenProto.createMouseEvent !== "function") {
    return { cleanup: () => {}, refresh };
  }
  let installed = true;
  const active = () => installed && options.isEnabled() && options.getTui()?.mode === "fullscreen";
  // Markdown copy targets keep their coordinates relative to the outer message.
  let userBlockShift = 0;
  let markdownRegions = new WeakMap<object, MarkdownState>();
  let userRegions = new WeakMap<object, { region: CopyRegion; source: readonly string[]; label: string; width: number; lines: readonly string[] }>();
  const markerPrefix = `${MARKER_PREFIX}${randomUUID()}:`;
  const markerPattern = new RegExp(`${markerPrefix}(\\d+):([01])\x07`, "g");
  const copy = (text: string) => {
    const tui = options.getTui();
    const flash = (message: string) => {
      if (installed && tui === options.getTui() && tui instanceof TuiAltScreen) tui.flash(message);
    };
    copyToClipboard(text).then(() => flash("Copied!"), () => flash("Copy failed"));
  };
  const label = () => options.getTheme().fg("muted", LABEL);

  const originalRender = markdownProto.render;
  const originalRenderToken = markdownProto.renderToken;
  const originalMarkdownMouse = markdownProto.handleMouse;
  const originalUserRender = userProto.render;
  const originalUserMouse = userProto.handleMouse;
  const originalAltScreenMouse = altScreenProto.handleMouseEvent;

  const restores = [
    patch(altScreenProto, "handleMouseEvent", function (this: AltScreenInternals, raw) {
      // Pi's stable TUI Proxy binds methods to the real renderer and forwards fields.
      // The child list identifies that renderer, even when mode switches reuse a terminal.
      if (!active() || this.children !== options.getTui()?.children) {
        press = undefined;
        return originalAltScreenMouse.call(this, raw);
      }
      const motion = (raw.button & 32) !== 0;
      if (!raw.release && !motion) press = undefined;
      // Leave press/drag to Pi's selection; intercept only a qualifying release before copy-on-select runs.
      if (press && (raw.release || motion)) {
        const event = this.createMouseEvent(raw.release ? "release" : "drag", raw.button, raw.x, raw.y);
        if (handleCopyMouse(press.owner, [], event, press.onCopy)) {
          this.resetTextSelection();
          this.requestRender();
          return;
        }
      }
      return originalAltScreenMouse.call(this, raw);
    }),
    patch(markdownProto, "renderToken", function (this: MarkdownInternals, token, width, nextTokenType, styleContext) {
      const scope = renderScope;
      if (!installed || !scope?.active || scope.owner !== this || token.type !== "code") {
        return originalRenderToken.call(this, token, width, nextTokenType, styleContext);
      }
      const showLabel = scope.label && width >= MIN_FRAME_WIDTH + LABEL.length + 2;
      const id = scope.state.nextId++;
      const marker = `${markerPrefix}${id}:${showLabel ? 1 : 0}\x07`;
      let lines: string[];
      if (scope.frame && width >= MIN_FRAME_WIDTH) {
        const theme = options.getTheme();
        const highlightCache = this.blockHighlightedCode instanceof Map ? this.blockHighlightedCode : undefined;
        lines = renderFramedCode(this.theme, token.text, token.lang, width, showLabel ? label() : undefined,
          (text) => theme.fg("borderMuted", text), marker, highlightCache);
        // Same spacing rule as Pi's own code-block rendering.
        if (nextTokenType && nextTokenType !== "space") lines.push("");
      } else {
        lines = originalRenderToken.call(this, token, width, nextTokenType, styleContext);
        // Unlabeled occurrences still count toward the current source ordinal.
        lines[0] = marker + (lines[0] ?? "");
      }
      scope.state.descriptors.set(id, { text: token.text, label: showLabel });
      return lines;
    }),
    patch(markdownProto, "render", function (this: MarkdownInternals, width) {
      if (!installed) return originalRender.call(this, width);
      const enabled = active();
      const previous = markdownRegions.get(this);
      const state: MarkdownState = previous ?? { active: enabled, regions: [], descriptors: new Map(), nextId: 0 };
      if (!previous) {
        markdownRegions.set(this, state);
        // A component may already have cached native fences before this installation.
        this.invalidate();
      } else if (state.active !== enabled) {
        this.invalidate();
        cancelStalePress(this, []);
        state.active = enabled;
        state.policy = undefined;
      }
      const run = () => {
        const outer = renderScope;
        renderScope = { owner: this, state, active: enabled, frame: false, label: false };
        try { return originalRender.call(this, width); }
        finally { renderScope = outer; }
      };
      try {
        let nativeLines = run();
        if (state.source === nativeLines && state.lines && state.horizontalShift === userBlockShift) return state.lines;
        // A retained native block can outlive its description after a renderer change.
        const missing = nativeLines.some((line) => [...line.matchAll(markerPattern)].some((match) => !state.descriptors.has(Number(match[1]))));
        if (missing) {
          this.invalidate();
          nativeLines = run();
        }
        // Pi shares cached output across frames; strip markers only in our own array.
        const lines = [...nativeLines];
        const source = typeof this.text === "string" ? this.text : "";
        const regions: CopyRegion[] = [];
        const live = new Set<number>();
        let ordinal = 0;
        for (const [row, line] of lines.entries()) {
          let clean = "";
          let from = 0;
          for (const match of line.matchAll(markerPattern)) {
            clean += line.slice(from, match.index);
            from = match.index + match[0].length;
            const id = Number(match[1]);
            const block = state.descriptors.get(id);
            const currentOrdinal = ordinal++;
            if (block) live.add(id);
            if (match[2] !== "1") continue;
            const suffix = line.slice(from);
            const labelAt = suffix.indexOf(LABEL);
            if (labelAt < 0 || stripAnsi(suffix.slice(0, labelAt)) !== "") continue;
            if (!block?.label || !enabled) {
              // Preserve styles and width while removing an unresolved extension label.
              clean += suffix.slice(0, labelAt) + " ".repeat(LABEL.length);
              from += labelAt + LABEL.length;
              continue;
            }
            const region = { row, col: visibleWidth(clean) + userBlockShift, width: LABEL.length,
              text: restoreTabs(source, currentOrdinal, block.text) };
            regionTargets.set(region, `${currentOrdinal}\0${source}`);
            regions.push(region);
          }
          // Only sanitize the final array; native block lines retain their descriptor IDs.
          lines[row] = clean + line.slice(from);
        }
        for (const id of state.descriptors.keys()) if (!live.has(id)) state.descriptors.delete(id);
        cancelStalePress(this, regions);
        state.source = nativeLines;
        state.horizontalShift = userBlockShift;
        state.lines = lines;
        state.regions = regions;
        return lines;
      } catch (error) {
        cancelStalePress(this, []);
        state.source = undefined;
        state.lines = undefined;
        state.regions = [];
        state.descriptors.clear();
        state.policy = undefined;
        this.invalidate();
        throw error;
      }
    }),
    patch(markdownProto, "handleMouse", function (this: MarkdownInternals, event) {
      if (!active()) {
        cancelStalePress(this, []);
        return originalMarkdownMouse?.call(this, event);
      }
      const regions = markdownRegions.get(this)?.regions ?? [];
      return handleCopyMouse(this, regions, event, copy) ?? originalMarkdownMouse?.call(this, event);
    }),
    patch(userProto, "render", function (this: UserMessageInternals, width) {
      if (!installed) return originalUserRender.call(this, width);
      const pad = typeof this.outputPad === "number" ? this.outputPad : 1;
      const { leftInset, contentWidth } = cardGeometry(width, options.getTranscriptGutter());
      const beforeBody = Math.max(0, COMPOSER_PADDING - pad);
      const bodyWidth = contentWidth - beforeBody;
      if (!active() || bodyWidth < 2) {
        cancelStalePress(this, []);
        userRegions.delete(this);
        return originalUserRender.call(this, width);
      }
      const previousShift = userBlockShift;
      userBlockShift = leftInset + beforeBody;
      let nativeLines: readonly string[];
      try {
        nativeLines = originalUserRender.call(this, bodyWidth);
      } finally {
        userBlockShift = previousShift;
      }
      const theme = options.getTheme();
      const tint = tintedCardBg(theme, options.getTintRatio());
      const nativeBg = backgroundAnsi(theme.colors.userMessageBg, theme.getColorMode());
      const buttonColumn = contentWidth - Math.max(1, pad) - LABEL.length;
      const col = leftInset + buttonColumn;
      const card = (line: string, button?: string): string => {
        const [zone, body] = liftZone(line);
        const insetBody = " ".repeat(beforeBody) + chipifyImages(body).split(nativeBg).join(tint);
        const content = button === undefined ? insetBody
          : compositeTuiLine(insetBody, button, buttonColumn, LABEL.length, contentWidth);
        return zone + paintCardRow(content, theme, tint, leftInset, contentWidth);
      };
      if (nativeLines.length < 2 || buttonColumn < beforeBody || typeof this.text !== "string") {
        cancelStalePress(this, []);
        userRegions.delete(this);
        return nativeLines.map((line) => card(line));
      }
      // The bottom padding holds the whole-message copy button without covering Markdown.
      const row = nativeLines.length - 1;
      const button = styleTextWithAnsi(label(), undefined, tint, {});
      const cached = userRegions.get(this);
      if (cached && cached.source === nativeLines && cached.label === button && cached.width === width
        && cached.region.row === row && cached.region.col === col && cached.region.text === this.text) {
        return cached.lines;
      }
      const lines = nativeLines.map((line, index) => card(line, index === row ? button : undefined));
      const region = { row, col, width: LABEL.length, text: this.text };
      cancelStalePress(this, [region]);
      userRegions.set(this, {
        region,
        source: nativeLines, label: button, width, lines,
      });
      return lines;
    }),
    patch(userProto, "handleMouse", function (this: UserMessageInternals, event) {
      if (!active()) {
        cancelStalePress(this, []);
        return originalUserMouse?.call(this, event);
      }
      const region = userRegions.get(this)?.region;
      return handleCopyMouse(this, region ? [region] : [], event, copy) ?? originalUserMouse?.call(this, event);
    }),
    // ToolExecution appends its image rows outside every card fill: the blank
    // separator, the spacer and the image placeholder rows land on the terminal
    // background and read as holes in the tinted cards. Fill them with the
    // same bg the card uses for its current status.
    (function () {
      // SAFETY: pi's own prototype — `result` is the only field the fill reads,
      // and render() is the documented component entry point.
      const toolProto = ToolExecutionComponent.prototype as unknown as ToolRenderInternals;
      const originalToolRender = toolProto.render;
      return patch(toolProto, "render", function (this: ToolRenderInternals, width: number): string[] {
        const lines = originalToolRender.call(this, width);
        if (!active()) return lines;
        const toolTheme = options.getTheme();
        const bg = this.result === undefined ? "toolPendingBg"
          : this.result.isError ? "toolErrorBg" : "toolSuccessBg";
        // Same ansi the card's own Box fill uses (statusBg → theme.bg).
        const bgAnsi = toolTheme.bg(bg, "");
        // Only fill the blanks when the card's rows actually carry that bg
        // (the image case); untinted cards keep their blanks transparent.
        const tinted = bgAnsi !== "" && lines.some((line) => line !== "" && line.includes(bgAnsi));
        return lines.map((line) => line === "" && tinted ? fillRow(line, bgAnsi, width) : line);
      });
    })(),
    // Kitty upscales an image to fill the requested cell width; a small
    // clipboard crop stretched to the transcript column reads as huge text.
    // Cap every render at the image's natural cell width instead.
    (function () {
      // SAFETY: pi's own component prototype — dimensions/options/cachedLines
      // are the fields render() itself reads and writes.
      const imageProto = Image.prototype as unknown as ImageRenderInternals;
      const originalImageRender = imageProto.render;
      return patch(imageProto, "render", function (this: ImageRenderInternals, width: number): string[] {
        const dims = this.dimensions;
        if (dims !== undefined && dims.widthPx > 0) {
          const natural = Math.ceil(dims.widthPx / getCellDimensions().widthPx);
          if (natural < width - 2) {
            const options = this.options;
            if (options.maxWidthCells === undefined || options.maxWidthCells > natural) {
              this.cachedLines = undefined;
              options.maxWidthCells = natural;
            }
          }
        }
        return originalImageRender.call(this, width);
      });
    })(),
  ];
  markdownProto[PATCH_KEY] = true;
  refresh();

  return {
    cleanup: () => {
      if (!installed) return;
      installed = false;
      for (const restore of restores) restore();
      delete markdownProto[PATCH_KEY];
      press = undefined;
      markdownRegions = new WeakMap();
      userRegions = new WeakMap();
      try {
        refresh();
      } catch {
        // The TUI may already be stopping during shutdown.
      }
    },
    refresh,
  };
}

// ---------------------------------------------------------------- compact tool view
// Ported from pi-open-tui's tool-view, generic branch only: builtin-tool-renderer.ts
// owns the builtins; every other (extension/MCP) tool gets a compact one-line
// row, with the native renderer's card on expansion.

type RenderCall = NonNullable<ToolRenderers["renderCall"]>;
type RenderResult = NonNullable<ToolRenderers["renderResult"]>;
type RenderContext = Parameters<RenderCall>[2];
type ToolResult = Parameters<RenderResult>[0];
type Args = Record<string, unknown>;

// Label overrides for the tools this view recognizes; everything else (MCP,
// extension tools) falls back to a sanitized display of its raw name.
const TOOL_LABELS = {
  read: "Read",
  bash: "Bash",
  powershell: "PowerShell",
  edit: "Edit",
  write: "Write",
  grep: "Grep",
  find: "Find",
  ls: "LS",
  codemode: "Codemode",
  tool_search: "Tool Search",
} satisfies Record<string, string>;

// builtin-tool-renderer.ts re-registers these under the same names; it owns
// their display, so the compact wrapper skips them. powershell is not
// re-registered there and stays on the compact path (TOOL_LABELS covers it).
const BUILTIN_TOOL_NAMES = new Set([
  "read", "bash", "edit", "write", "grep", "find", "ls",
]);

/** Arguments that best identify a call to a tool this view knows nothing else about. */
const GENERIC_DETAIL_KEYS = ["command", "query", "sql", "pattern", "prompt", "task", "url", "path", "file_path"];
const GENERIC_DETAIL_ARGS = 3;
const GENERIC_DETAIL_VALUE_CHARS = 80;

/** Per-row slots: the native renderers keep their own state and components here. */
interface RowState {
  nativeState: Record<string, unknown>;
  nativeCall?: Component;
  nativeResult?: Component;
  callCard?: Box;
  callCardBottom?: Spacer;
  resultCard?: Box;
  startedAt?: number;
  // Pre-coloured done summary, stashed by renderResult and folded into the
  // collapsed single line renderCall draws (opencode: one dim row at rest).
  doneSummary?: string;
  pulse?: ReturnType<typeof setInterval>;
  pulseBright?: boolean;
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * Streaming output arrives raw: drop escape sequences and control characters as Pi does,
 * and keep only the text after a lone `\r` so progress bars show their latest frame.
 */
function cleanOutput(text: string): string {
  return stripAnsi(text)
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => {
      const frames = line.replace(/\r+$/, "");
      return frames.slice(frames.lastIndexOf("\r") + 1);
    })
    .join("\n")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFF9-\uFFFB]/g, "");
}

function textOutput(result: ToolResult): string {
  return cleanOutput(result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n"));
}

function sanitizeStatus(text: string): string {
  return stripAnsi(text)
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/ +/g, " ")
    .trim();
}

/** `rel` when `path` is `base` or inside it; undefined for siblings such as `/home/sam-old`. */
function inside(base: string, path: string): string | undefined {
  const rel = relative(base, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? rel.split(sep).join("/") : undefined;
}

function displayPath(path: string, cwd: string, home = homedir()): string {
  if (!path || !isAbsolute(path)) return path;
  const inCwd = inside(cwd, path);
  if (inCwd) return inCwd;
  const inHome = inside(home, path);
  if (inHome === undefined) return path;
  return inHome === "" ? "~" : `~/${inHome}`;
}

/** First command line, with a `… (+N lines)` hint for multi-line commands. */
function firstLine(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").trim().split("\n");
  const head = lines[0] ?? "";
  return lines.length > 1 ? `${head} … (+${lines.length - 1} lines)` : head;
}

/** `Tool(...)` for tools with unknown arguments: the most identifying one, else the first few as `key=value`. */
function genericDetail(args: Args, cwd: string): string {
  for (const key of GENERIC_DETAIL_KEYS) {
    const value = args[key];
    if (typeof value !== "string" || !value.trim()) continue;
    return key === "path" || key === "file_path" ? displayPath(value, cwd) : firstLine(value);
  }
  return Object.entries(args)
    .filter(([, value]) => value !== undefined && value !== null)
    .slice(0, GENERIC_DETAIL_ARGS)
    .map(([key, value]) => {
      const shown = typeof value === "string" ? firstLine(value) : JSON.stringify(value) ?? String(value);
      return `${key}=${shown.slice(0, GENERIC_DETAIL_VALUE_CHARS)}`;
    })
    .join(", ");
}

function details(result: ToolResult): Record<string, unknown> {
  const value: unknown = result.details;
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function truncation(result: ToolResult): { truncated: boolean; totalLines?: number } {
  const value = details(result).truncation;
  if (typeof value !== "object" || value === null) return { truncated: false };
  const { truncated, totalLines } = value as { truncated?: unknown; totalLines?: unknown };
  return { truncated: truncated === true, totalLines: typeof totalLines === "number" ? totalLines : undefined };
}

/**
 * One-line summary for a tool whose output format is unknown, so nothing is parsed out of it.
 * The first line goes last so narrow rows cut it before the counts and duration.
 */
function summarizeGeneric(result: ToolResult, duration = ""): string {
  const body = textOutput(result).split("\n").filter((line) => line.trim());
  const images = result.content.filter((block) => block.type === "image").length;
  const head = sanitizeStatus((body[0] ?? "").replace(/^#+\s+/, ""));
  const info = truncation(result);
  const totalLines = info.truncated && typeof info.totalLines === "number"
    && Number.isSafeInteger(info.totalLines) && info.totalLines >= body.length
    ? info.totalLines : body.length;
  const counts = [
    ...(totalLines ? [plural(totalLines, "line")] : []),
    ...(images ? [plural(images, "image")] : []),
  ].join(" · ");
  return (counts || "Done") + (info.truncated ? " · truncated" : "") + duration + (head ? ` · ${head}` : "");
}

/** One-line summary for a failed call: the error's first line. */
function summarizeError(result: ToolResult): string {
  const text = textOutput(result).trim();
  return text.split("\n").find((line) => line.trim())?.trim() ?? "Failed";
}

function formatElapsed(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/** Stable rows reuse their final lines until width, theme, or invalidation changes them. */
function stableLines(build: (width: number) => string[], theme: Theme): Component {
  let cache: { width: number; colors: Theme["colors"]; lines: string[] } | undefined;
  return {
    render(width) {
      const colors = theme.colors;
      if (cache && cache.width === width && cache.colors === colors) return cache.lines;
      const rendered = build(width).map((line) => truncateToWidth(line, Math.max(0, width), "…"));
      cache = { width, colors, lines: rendered };
      return rendered;
    },
    invalidate() { cache = undefined; },
  };
}

/** Streaming (partial) rows re-render every frame, so they never cache. */
function liveLines(build: (width: number) => string[], _theme: Theme): Component {
  return {
    render(width) {
      return build(width).map((line) => truncateToWidth(line, Math.max(0, width), "…"));
    },
    invalidate() {},
  };
}

function rowState(context: RenderContext): RowState {
  const state = context.state as Partial<RowState>;
  state.nativeState ??= {};
  return state as RowState;
}

function nativeContext(context: RenderContext, row: RowState, lastComponent: Component | undefined): RenderContext {
  return { ...context, state: row.nativeState, lastComponent };
}

function statusBg(theme: Theme, context: RenderContext): (text: string) => string {
  let bg: ThemeBg;
  if (context.isPartial) bg = "toolPendingBg";
  else if (context.isError) bg = "toolErrorBg";
  else bg = "toolSuccessBg";
  return (text) => theme.bg(bg, text);
}

function stopRowPulse(row: RowState): void {
  if (row.pulse) clearInterval(row.pulse);
  row.pulse = undefined;
}

/** Pi's expanded card for a tool without its own call renderer. */
function genericCall(toolName: string, args: unknown, theme: Theme): Component {
  const entries = typeof args === "object" && args !== null ? Object.entries(args) : [];
  const rows = entries.map(([key, value]) => {
    const shown = typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? String(value);
    return `  ${sanitizeStatus(key)}: ${cleanOutput(shown).replace(/\t/g, "   ").split("\n").join("\n    ")}`;
  });
  const title = theme.fg("toolTitle", theme.bold(sanitizeStatus(toolName)));
  return new Text(rows.length ? `${title}\n${theme.fg("muted", rows.join("\n"))}` : title, 0, 0);
}

/** Pi's expanded card for a tool without its own result renderer. Pi still draws images it can show. */
function genericResult(result: ToolResult, theme: Theme, context: RenderContext): Component {
  const inline = getCapabilities().images && context.showImages;
  const missing: string[] = [];
  if (!inline) {
    for (const block of result.content) {
      if (block.type === "image") {
        missing.push(imageFallback(block.mimeType, getImageDimensions(block.data, block.mimeType) ?? undefined));
      }
    }
  }
  const output = [textOutput(result).replace(/\t/g, "   "), ...missing].filter(Boolean).join("\n");
  return new Text(output ? theme.fg("toolOutput", output) : "", 0, 0);
}

// ---------------------------------------------------------------- questions view
// ask_user_question gets its own view: the compact generic path dumps the
// questions as indented JSON walls and shows a JSON fragment as the collapsed
// row's detail. This keeps the row grammar (one dim line at rest, structured
// card expanded) and wraps every text at its own width.

type QuestionOptionShape = { label?: string; description?: string };
type QuestionShape = { question?: string; header?: string; options?: QuestionOptionShape[] };
type AnswerShape = {
  questionIndex?: number;
  question?: string;
  kind?: string;
  answer?: string | null;
  selected?: string[];
  notes?: string;
};
type QuestionDetails = {
  answers?: AnswerShape[];
  cancelled?: boolean;
  globalNote?: string;
};

interface WrappedLine { indent: number; text: string; color: ThemeColor }

/** One card of pre-indented lines, each wrapped with a hanging indent. */
class WrappedCard implements Component {
  constructor(private readonly lines: WrappedLine[], private readonly getTheme: () => Theme) {}

  render(width: number): string[] {
    const theme = this.getTheme();
    const rows: string[] = [];
    for (const line of this.lines) {
      const pad = " ".repeat(line.indent);
      const wrapped = line.text
        ? wrapTextWithAnsi(theme.fg(line.color, line.text), Math.max(4, width - line.indent))
        : [""];
      rows.push(...wrapped.map((part) => pad + part));
    }
    return rows;
  }

  invalidate(): void {}
}

function questionSummary(result: ToolResult): string {
  const details = result.details as QuestionDetails | undefined;
  if (details?.cancelled) return "cancelled";
  const labels = (details?.answers ?? [])
    .map((answer) => answer.kind === "multi" ? (answer.selected ?? []).join(", ") : answer.answer ?? "")
    .filter(Boolean);
  if (labels.length === 0) return "asked";
  return truncateToWidth(labels.join("; "), 60, "…");
}

function questionRenderers(running: Map<string, RowState | undefined>): ToolRenderers {
  return {
    renderShell: "self",
    renderCall(args, theme, context) {
      const row = rowState(context);
      const callArgs = (args ?? {}) as Args;
      const questions = Array.isArray(callArgs.questions) ? callArgs.questions as QuestionShape[] : [];
      if (context.expanded) {
        const lines: WrappedLine[] = [{ indent: 0, text: "Questions", color: "accent" }];
        questions.forEach((question, index) => {
          lines.push({ indent: 0, text: `${index + 1}. ${question.question ?? ""}`, color: "text" });
          for (const option of question.options ?? []) {
            lines.push({ indent: 4, text: `○ ${option.label ?? ""}`, color: "text" });
            if (option.description) lines.push({ indent: 7, text: option.description, color: "muted" });
          }
        });
        return new WrappedCard(lines, () => theme);
      }
      if (context.executionStarted) row.startedAt ??= Date.now();
      const live = context.executionStarted && context.isPartial && !context.isError
        && running.has(context.toolCallId);
      if (live) {
        running.set(context.toolCallId, row);
        if (!row.pulse) {
          row.pulseBright = true;
          row.pulse = setInterval(() => {
            row.pulseBright = !row.pulseBright;
            context.invalidate();
          }, 1000);
          row.pulse.unref();
        }
      } else {
        stopRowPulse(row);
      }
      const detail = `${questions.length} question${questions.length === 1 ? "" : "s"}`;
      const pad = " ".repeat(context.outputPad);
      if (live) {
        const elapsed = row.startedAt === undefined ? "" : ` ${formatElapsed(Date.now() - row.startedAt)}`;
        const glyph: ThemeColor = row.pulseBright === false ? "dim" : "accent";
        return liveLines(() => [pad + theme.fg(glyph, GLYPHS.toolCall) + " "
          + theme.fg("dim", `Running questions…${elapsed}`)], theme);
      }
      return stableLines(() => {
        const summary = row.doneSummary === undefined ? "" : theme.fg("dim", " — ") + row.doneSummary;
        return [pad + theme.fg("dim", GLYPHS.toolCall) + " " + theme.fg("dim", "Questions")
          + theme.fg("dim", ` (${detail})`) + summary];
      }, theme);
    },

    renderResult(result, options, theme, context) {
      const row = rowState(context);
      const partial = options.isPartial && !context.isError;
      if (!partial || context.isError) stopRowPulse(row);
      if (context.expanded) {
        const details = result.details as QuestionDetails | undefined;
        const lines: WrappedLine[] = [];
        for (const answer of details?.answers ?? []) {
          lines.push({ indent: 0, text: answer.question ?? "", color: "text" });
          const value = answer.kind === "multi" ? (answer.selected ?? []).join(", ") : answer.answer ?? "";
          lines.push({ indent: 4, text: value ? `→ ${value}` : "→ (typed answer)", color: "success" });
          if (answer.notes) lines.push({ indent: 7, text: `note: ${answer.notes}`, color: "muted" });
        }
        if (details?.globalNote) lines.push({ indent: 0, text: `Global note: ${details.globalNote}`, color: "muted" });
        if (details?.cancelled && lines.length === 0) lines.push({ indent: 0, text: "Cancelled", color: "warning" });
        return new WrappedCard(lines, () => theme);
      }
      if (!partial) {
        const summary = context.isError ? summarizeError(result) : questionSummary(result);
        const coloured = theme.fg(context.isError ? "error" : "dim", summary);
        // renderCall draws the collapsed row ahead of renderResult in the same
        // pass, so a fresh summary needs one more pass to reach it.
        if (row.doneSummary !== coloured) {
          row.doneSummary = coloured;
          context.invalidate();
        }
      }
      return stableLines(() => [], theme);
    },
  };
}

function createCompactRenderers(
  toolName: string,
  native: ToolRenderers | undefined,
  running: Map<string, RowState | undefined>,
): ToolRenderers {
  const label = Object.hasOwn(TOOL_LABELS, toolName)
    ? TOOL_LABELS[toolName as keyof typeof TOOL_LABELS]
    : sanitizeStatus(toolName);
  const nativeShell = native?.renderShell;
  const renderNativeCall: RenderCall | undefined = native?.renderCall
    ?? ((args, theme) => genericCall(toolName, args, theme));
  const renderNativeResult: RenderResult | undefined = native?.renderResult
    ?? ((result, _options, theme, context) => genericResult(result, theme, context));
  // Expanded rows hand off to the native renderer so nothing is hidden.
  const showNative = (context: RenderContext) => context.expanded;
  // A collapsed row still feeds its native renderer on completion, for its own timers.
  const feedCollapsedNative = (row: RowState, isPartial: boolean, isError: boolean) =>
    row.nativeCall !== undefined && (!isPartial || isError);

  return {
    renderShell: "self",
    renderCall(args, theme, context) {
      const row = rowState(context);
      if (context.expanded || feedCollapsedNative(row, context.isPartial, context.isError)) {
        row.nativeCall = renderNativeCall(args, theme, nativeContext(context, row, row.nativeCall));
      }
      if (context.executionStarted) row.startedAt ??= Date.now();
      // Actual execution events exclude history rebuilding and HTML export's
      // partial call context: only a toolCallId live in `running` pulses or
      // shows the running row.
      const live = context.executionStarted && context.isPartial && !context.isError
        && running.has(context.toolCallId);
      if (live && !context.expanded) {
        running.set(context.toolCallId, row);
        if (!row.pulse) {
          row.pulseBright = true;
          row.pulse = setInterval(() => {
            row.pulseBright = !row.pulseBright;
            context.invalidate();
          }, 1000);
          row.pulse.unref();
        }
      } else {
        stopRowPulse(row);
      }
      if (showNative(context) && row.nativeCall) {
        if (nativeShell === "self") return row.nativeCall;
        // Recreate Pi's default card: top padding, call, then result (or bottom padding while pending).
        row.callCard ??= new Box(context.outputPad, 0);
        row.callCardBottom ??= new Spacer(1);
        row.callCard.setBgFn(statusBg(theme, context));
        row.callCard.setPaddingX(context.outputPad);
        row.callCard.clear();
        row.callCard.addChild(new Spacer(1));
        row.callCard.addChild(row.nativeCall);
        row.callCard.addChild(row.callCardBottom);
        return row.callCard;
      }
      // At rest opencode shows one dim row per tool: the glyph pulses while
      // the tool runs and the row folds in the result summary once done.
      const callArgs = (args ?? {}) as Args;
      const detail = sanitizeStatus(genericDetail(callArgs, context.cwd));
      const pad = " ".repeat(context.outputPad);
      if (live) {
        const elapsed = row.startedAt === undefined ? "" : ` ${formatElapsed(Date.now() - row.startedAt)}`;
        const glyph: ThemeColor = row.pulseBright === false ? "dim" : "accent";
        return liveLines(() => [pad + theme.fg(glyph, GLYPHS.toolCall) + " "
          + theme.fg("dim", `Running ${label.toLowerCase()}…${elapsed}`)], theme);
      }
      return stableLines(() => {
        const summary = row.doneSummary === undefined ? "" : theme.fg("dim", " — ") + row.doneSummary;
        return [pad + theme.fg("dim", GLYPHS.toolCall) + " " + theme.fg("dim", label)
          + (detail ? theme.fg("dim", ` (${detail})`) : "") + summary];
      }, theme);
    },

    renderResult(result, options, theme, context) {
      const row = rowState(context);
      const partial = options.isPartial && !context.isError;
      if (!options.isPartial || context.isError) stopRowPulse(row);
      if (context.expanded || feedCollapsedNative(row, options.isPartial, context.isError)) {
        row.nativeResult = renderNativeResult(result, options, theme, nativeContext(context, row, row.nativeResult));
      }
      if (showNative(context) && row.nativeResult) {
        if (nativeShell === "self") return row.nativeResult;
        // The result now closes the card, so the call card drops its pending bottom padding.
        if (row.callCard && row.callCardBottom) row.callCard.removeChild(row.callCardBottom);
        row.resultCard ??= new Box(context.outputPad, 0);
        row.resultCard.setBgFn(statusBg(theme, context));
        row.resultCard.setPaddingX(context.outputPad);
        row.resultCard.clear();
        row.resultCard.addChild(row.nativeResult);
        row.resultCard.addChild(new Spacer(1));
        return row.resultCard;
      }
      const duration = context.durationMs !== undefined ? ` · ${formatElapsed(context.durationMs)}` : "";
      if (!partial) {
        const summary = context.isError ? summarizeError(result) : summarizeGeneric(result, duration);
        const coloured = theme.fg(context.isError ? "error" : "dim", summary);
        // renderCall draws the collapsed row ahead of renderResult in the same
        // pass, so a fresh summary needs one more pass (invalidate re-runs
        // updateDisplay) to reach it; the equality guard ends the recursion.
        if (row.doneSummary !== coloured) {
          row.doneSummary = coloured;
          context.invalidate();
        }
      }
      // The collapsed call row owns the single dim line; the result text only
      // surfaces on expand, where the native card above takes over.
      return stableLines(() => [], theme);
    },
  };
}

function registerCompactToolViews(pi: ExtensionAPI): void {
  const running = new Map<string, RowState | undefined>();
  pi.on("tool_execution_start", (event) => { running.set(event.toolCallId, undefined); });
  pi.on("tool_execution_end", (event) => {
    const row = running.get(event.toolCallId);
    if (row) stopRowPulse(row);
    running.delete(event.toolCallId);
  });
  pi.on("session_shutdown", () => {
    for (const row of running.values()) if (row) stopRowPulse(row);
    running.clear();
  });
  pi.registerToolRenderer((toolName, next) => {
    const native = next();
    // Builtins keep the renderers builtin-tool-renderer.ts registered.
    if (BUILTIN_TOOL_NAMES.has(toolName)) return native;
    if (toolName === "ask_user_question") return questionRenderers(running);
    return createCompactRenderers(toolName, native, running);
  });
}

function isTodoCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// ---------------------------------------------------------------- extension

export default function pengusShell(pi: ExtensionAPI): void {
  let liveTui: TUI | undefined;
  let liveTheme: Theme | undefined;
  let footerData: ReadonlyFooterDataProvider | undefined;
  let myRoot: Component | undefined;
  let innerRoot: Component | undefined;
  let bgPaintedFor: TUI | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let lastCtx: ExtensionContext | undefined;
  let snapshot: PanelData | undefined;
  let lastGitAt = 0;
  let lastGit: GitInfo | null = null;
  let copyButtons: { cleanup: () => void; refresh: () => void } | undefined;
  let running = false;
  let pulsePhase = 0;
  let pulseTimer: ReturnType<typeof setInterval> | undefined;
  const activeTools = new Set<string>();
  let fleet: FleetRowView[] = [];
  let fleetMore: number | undefined;
  let fleetTotal = 0;
  const mcpFirstSeen = new Map<string, number>();
  let todoState: TodoStateEvent | undefined;
  let lensState: LensState | undefined;
  let editorBase: EditorFactory | undefined;
  let editorBaseCaptured = false;

  const telemetry = new TurnTelemetryTracker();

  registerCompactToolViews(pi);
  pi.registerMarkdownTransformer(markCopyScope);

  const nudge = (): void => {
    // force: one full redraw per change frame. pi-tui seeds screen rows with
    // "" and the row diff skips rows equal to previousScreen, so a row that
    // once screened "" (paintBox skips undefined lines) could freeze blank at
    // idle; resetRenderState clears previousScreen so every change repaints.
    // Without the force flag the header spinner freezes on its first frame.
    liveTui?.requestRender(true);
  };

  // Same machinery as the tool-row pulses: an unref'd interval that only exists
  // while something is moving, flipping a phase the strip reads at render time.
  const startPulse = (): void => {
    running = true;
    if (pulseTimer !== undefined) return;
    pulseTimer = setInterval(() => {
      pulsePhase = (pulsePhase + 1) % SPINNER_FRAMES.length;
      nudge();
    }, PULSE_MS);
    pulseTimer.unref();
  };

  const stopPulse = (): void => {
    running = false;
    if (pulseTimer !== undefined) clearInterval(pulseTimer);
    pulseTimer = undefined;
    pulsePhase = 0;
  };

  // git subprocesses coalesce: a refresh younger than 2s reuses the last one
  // (same idea as pi-open-tui's GitStatusRefresher).
  const gitRefreshed = (cwd: string): GitInfo | null => {
    const now = Date.now();
    if (now - lastGitAt >= GIT_REFRESH_MS) {
      lastGitAt = now;
      lastGit = gitInfo(cwd);
    }
    return lastGit;
  };

  const collectMcpRows = (ctx: ExtensionContext): McpServerRow[] => {
    const configured = readMcpConfigured(join(getAgentDir(), "mcp.json"));
    if (ctx.isProjectTrusted()) {
      for (const [name, enabled] of readMcpConfigured(join(ctx.cwd, ".pi", "mcp.json"))) {
        configured.set(name, enabled);
      }
    }
    try {
      for (const server of pi.getMcpServers()) {
        if (configured.has(server.name)) continue;
        const entry = server.config as { enabled?: unknown } | undefined;
        configured.set(server.name, entry?.enabled !== false);
      }
    } catch {
      // Registry unavailable: the config files still drive the panel.
    }
    const toolNames = new Set<string>();
    try {
      for (const tool of pi.getAllTools()) toolNames.add(tool.name);
    } catch {
      // Tool list unavailable: servers read as connecting/failed.
    }
    const now = Date.now();
    const rows: McpServerRow[] = [];
    for (const [name, enabled] of configured) {
      if (mcpToolCount(toolNames, name) > 0) {
        mcpFirstSeen.delete(name);
        rows.push({ name, status: "connected" });
      } else if (!enabled) {
        mcpFirstSeen.delete(name);
        rows.push({ name, status: "disabled" });
      } else {
        const first = mcpFirstSeen.get(name) ?? now;
        mcpFirstSeen.set(name, first);
        rows.push({ name, status: now - first < MCP_GRACE_MS ? "connecting" : "failed" });
      }
    }
    return rows;
  };

  const refreshSnapshot = (): void => {
    if (lastCtx === undefined) return;
    const next = buildSnapshot(lastCtx, footerData, gitRefreshed(lastCtx.cwd),
      { mcp: collectMcpRows(lastCtx), subagents: fleet.filter(fleetFresh), fleetMore, configRevision, todoState, lens: lensState });
    if (snapshotEquals(snapshot, next)) return;
    snapshot = next;
    nudge();
  };

  const paintBackground = (tui: TUI): void => {
    if (bgPaintedFor === tui) return;
    bgPaintedFor = tui;
    tui.terminal.write(escapeSequence(`]11;${BG}\x1b\\`));
  };

  // Kitty-encodes tool-result images at a fixed widthCells (default 60); inside
  // a narrower transcript column or card the overlay spills past the card edge
  // and breaks the rows around it. Follow the real available width instead.
  let lastImageWidth = 0;
  const syncImageWidth = (tui: TUI): void => {
    const columns = tui.terminal.columns;
    const panelVisible = columns >= shellConfig.minWidthForPanel;
    const transcript = columns - (panelVisible ? shellConfig.panelWidth + PANEL_GAP : 0);
    const target = Math.max(8, transcript - 4); // card padding + safety margin
    if (target === lastImageWidth) return;
    lastImageWidth = target;
    const walk = (node: { children?: unknown[] }): void => {
      for (const child of node.children ?? []) {
        const candidate = child as { children?: unknown[]; setImageWidthCells?: (width: number) => void };
        if (typeof candidate.setImageWidthCells === "function") candidate.setImageWidthCells(target);
        if (Array.isArray(candidate.children)) walk(candidate);
      }
    };
    const transcriptView = innerRoot instanceof VStack ? innerRoot.children[0] : undefined;
    if (transcriptView instanceof ScrollView) walk(transcriptView);
  };

  const ensureWrapped = (tui: TUI, theme: Theme): void => {
    if (!isViewportTui(tui)) return; // regular mode has no layout root
    const root = tui.getMountedRoots()[0];
    if (!root || root === myRoot) return; // already wrapped
    // Remember the core root: session_shutdown puts it back before pi's next
    // session starts, so the old wrapper can never be wrapped a second time.
    innerRoot = root;
    myRoot = new HStack([
      { component: root, basis: 0, grow: 1, shrink: 1, minSize: 1 },
      {
        component: buildPanel(() => liveTheme ?? theme, () => snapshot, () => tui.terminal.rows, () => pulsePhase),
        basis: shellConfig.panelWidth,
        grow: 0,
        shrink: 0,
        visible: (viewport) => viewport.width >= shellConfig.minWidthForPanel,
      },
    ], { gap: PANEL_GAP });
    tui.setLayoutRoot(myRoot);
  };

  pi.on("session_start", (_event, ctx) => {
    lastCtx = ctx;
    shellConfig = loadShellConfig(join(getAgentDir(), "pengus-shell.json"), (message) => {
      if (ctx.hasUI) ctx.ui.notify(`pengus-shell: ${message}`, "warning");
    });
    configRevision += 1;
    refreshSnapshot();
    if (ctx.mode !== "tui") return;
    copyButtons ??= installCopyButtons({
      getTui: () => liveTui,
      getTheme: () => liveTheme ?? ctx.ui.theme,
      getTintRatio: () => shellConfig.bubbleTintRatio,
      getTranscriptGutter: () => {
        const transcript = innerRoot instanceof VStack ? innerRoot.children[0] : undefined;
        return transcript instanceof ScrollView && transcript.scrollbar === "always" ? 1 : 0;
      },
      isEnabled: () => true,
    });
    const factory = (tui: TUI, theme: Theme): Component => {
      liveTui = tui;
      liveTheme = theme;
      paintBackground(tui);
      ensureWrapped(tui, theme);
      syncImageWidth(tui);
      return buildHeader(theme, () => snapshot, () => ({ running, pulsePhase }));
    };
    ctx.ui.setHeader(factory);
    ctx.ui.setFooter((_tui, theme, data) => {
      footerData = data;
      return buildStrip(() => snapshot, () => ({
        running,
        subagents: fleetTotal,
        tools: activeTools.size,
        pulsePhase,
      }), theme);
    });
    // Accent-boxed editor: wrap whatever editor pi or another extension
    // configured (captured once per extension load; extensions reload on
    // session replacement) or pi's default CustomEditor.
    const configuredEditor = ctx.ui.getEditorComponent();
    if (!editorBaseCaptured) {
      editorBaseCaptured = true;
      editorBase = configuredEditor;
    }
    ctx.ui.setEditorComponent((tui, editorTheme, keybindings) => boxedEditor(
      editorBase !== undefined
        ? editorBase(tui, editorTheme, keybindings)
        : new ShellEditor(tui, editorTheme, keybindings),
      () => liveTheme ?? ctx.ui.theme,
      () => shellConfig.bubbleTintRatio,
    ));
    timer ??= setInterval(() => {
      // Keep panel data fresh (git subprocesses coalesce) and re-assert the
      // layout wrap only when something unmounted it — a mode switch or a
      // session replacement resets the root, a healthy wrap needs no re-set.
      refreshSnapshot();
      if (liveTui === undefined || !isViewportTui(liveTui)) return;
      if (liveTui.getMountedRoots()[0] !== myRoot) {
        lastCtx?.ui.setHeader(factory);
      }
      syncImageWidth(liveTui);
    }, REASSERT_MS);
    timer.unref();
  });

  pi.on("session_shutdown", (event) => {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
    copyButtons?.cleanup();
    copyButtons = undefined;
    // pi resets layoutRoot only in switchTuiMode, not on session
    // replacement: put the core root back or the next session_start wraps
    // the stale wrapper and the panels accumulate.
    if (liveTui !== undefined && myRoot !== undefined && innerRoot !== undefined
      && isViewportTui(liveTui)) {
      liveTui.setLayoutRoot(innerRoot);
    }
    if (event.reason === "quit") {
      liveTui?.terminal.write(escapeSequence("]111\x1b\\")); // reset bg (OSC 111)
      bgPaintedFor = undefined;
    }
    stopPulse();
    activeTools.clear();
    fleet = [];
    fleetTotal = 0;
    mcpFirstSeen.clear();
    lensState = undefined;
    todoState = undefined;
    myRoot = undefined;
    innerRoot = undefined;
    liveTui = undefined;
    liveTheme = undefined;
    footerData = undefined;
    lastCtx = undefined;
    snapshot = undefined;
    lastGitAt = 0;
    lastGit = null;
  });

  pi.events.on("pengus-todo/state/v1", (payload) => {
    const state = payload as Partial<TodoStateEvent> | undefined;
    if (state?.version !== 1 || typeof state.sessionId !== "string"
      || !isTodoCount(state.pending) || !isTodoCount(state.inProgress)
      || !isTodoCount(state.completed) || !isTodoCount(state.total)
      || !isTodoCount(state.more) || !Array.isArray(state.tasks)) return;
    const tasks = state.tasks.flatMap((task) => {
      if (!task || !Number.isSafeInteger(task.id) || typeof task.subject !== "string"
        || (task.status !== "pending" && task.status !== "in_progress")
        || (task.activeForm !== undefined && typeof task.activeForm !== "string")) return [];
      return [{
        id: task.id,
        subject: sanitizeStatus(task.subject),
        status: task.status,
        ...(task.activeForm ? { activeForm: sanitizeStatus(task.activeForm) } : {}),
      }];
    }).slice(0, 3);
    todoState = {
      version: 1,
      sessionId: state.sessionId,
      pending: state.pending,
      inProgress: state.inProgress,
      completed: state.completed,
      total: state.total,
      more: state.more,
      tasks,
    };
    refreshSnapshot();
  });

  // Builtin MCP registers no bus channel; refresh rows when extension-
  // registered servers change, and let the re-assert timer track connects.
  pi.on("mcp_servers_change", () => {
    mcpFirstSeen.clear();
    refreshSnapshot();
  });

  // pi-lens publishes analysis results on the shared bus; its widget is off,
  // so this row is the panel's view of code health. A malformed payload keeps
  // the last good state (the reducer returns undefined).
  // Dim the terminal background while the questionnaire modal is open, so the
  // modal reads as a layer above the transcript instead of another panel.
  pi.events.on("rpiv:ask-user:blocked", (payload) => {
    if (liveTui === undefined) return;
    const active = (payload as { active?: boolean } | undefined)?.active === true;
    liveTui.terminal.write(escapeSequence(`]11;${active ? BG_DIM : BG}\x1b\\`));
  });

  pi.events.on(LENS_ANALYSIS_CHANNEL, (payload) => {
    const reduced = reduceLensPayload(payload);
    if (reduced !== undefined) lensState = reduced;
    refreshSnapshot();
  });
  pi.events.on(FLEET_STATUS_CHANNEL, (raw) => {
    const update = raw as FleetStatusPayload | undefined;
    if (update?.version !== 1 || !Array.isArray(update.runs)) return;
    const rows: FleetRowView[] = [];
    for (const run of update.runs.slice(0, 8)) {
      if (typeof run?.agent !== "string" || typeof run.status !== "string") continue;
      const agent = sanitizeStatus(run.agent);
      if (!agent || !FLEET_STATUSES.has(run.status)) continue;
      const completedAt = typeof run.completedAt === "string" ? Date.parse(run.completedAt) : NaN;
      rows.push({
        id: typeof run.id === "string" ? run.id : `row-${rows.length}`,
        agent,
        task: typeof run.task === "string" ? sanitizeStatus(run.task) : "",
        status: run.status as FleetRowView["status"],
        ...(Number.isFinite(completedAt) ? { completedAt } : {}),
      });
    }
    fleet = rows;
    fleetMore = typeof update.totalActive === "number" && Number.isSafeInteger(update.totalActive)
      ? Math.max(0, update.totalActive - rows.length) || undefined
      : undefined;
    fleetTotal = rows.length + (fleetMore ?? 0);
    refreshSnapshot();
    nudge();
    // The panel spinner animates off the pulse phase; keep it spinning while
    // children work even if the main agent itself is idle.
    const anyActive = rows.some((run) =>
      run.status === "starting" || run.status === "running" || run.status === "stopping");
    if (anyActive) startPulse();
    else if (!running) stopPulse();
  });

  pi.on("agent_start", (event) => {
    telemetry.handle(event);
    startPulse();
    nudge();
  });
  pi.on("turn_start", (event) => {
    telemetry.handle(event);
  });
  pi.on("message_start", (event) => {
    telemetry.handle(event);
  });
  pi.on("message_update", (event) => {
    telemetry.handle(event);
  });
  pi.on("message_end", (event, ctx) => {
    telemetry.handle(event);
    lastCtx = ctx;
    refreshSnapshot();
  });
  pi.on("tool_execution_start", (event) => {
    telemetry.handle(event);
    activeTools.add(event.toolCallId);
    nudge();
  });
  pi.on("tool_execution_end", (event, ctx) => {
    lastCtx = ctx;
    refreshSnapshot();
    activeTools.delete(event.toolCallId);
    nudge();
  });
  pi.on("turn_end", (event) => {
    telemetry.handle(event);
  });
  pi.on("agent_end", (_event, ctx) => {
    lastCtx = ctx;
    refreshSnapshot();
    stopPulse();
    nudge();
  });
  pi.on("agent_settled", (event, ctx) => {
    lastCtx = ctx;
    const turnTelemetry = telemetry.handle(event);
    if (turnTelemetry !== undefined && ctx.mode === "tui") {
      const message = formatTurnTelemetry(turnTelemetry, ctx.ui.theme);
      if (message) ctx.ui.notify(message, "info");
    }
    refreshSnapshot();
    stopPulse();
    nudge();
  });
  pi.on("model_select", (_event, ctx) => {
    lastCtx = ctx;
    refreshSnapshot();
  });
  pi.on("thinking_level_select", (_event, ctx) => {
    lastCtx = ctx;
    refreshSnapshot();
  });
  pi.on("session_compact", (_event, ctx) => {
    lastCtx = ctx;
    refreshSnapshot();
  });
  pi.on("session_tree", (_event, ctx) => {
    lastCtx = ctx;
    refreshSnapshot();
  });
}
