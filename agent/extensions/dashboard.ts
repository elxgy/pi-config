// /dash — a session dashboard overlay (project, git, session, model, context
// usage, token/cost totals). The snapshot is taken when the overlay opens and
// stays static until it is closed.

import type {
  ExtensionAPI,
  ExtensionContext,
  Theme,
  ThemeColor,
} from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import type { Component, TUI } from "@earendil-works/pi-tui";
import {
  Key,
  matchesKey,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { execFileSync } from "node:child_process";
import { basename } from "node:path";

// ---------------------------------------------------------------- snapshot

type GitInfo = {
  branch: string | null;
  staged: number;
  modified: number;
  untracked: number;
  ahead: number | null;
  behind: number | null;
};

type Totals = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: number;
};

type Snapshot = {
  projectName: string;
  projectPath: string;
  git: GitInfo | null;
  sessionName: string | undefined;
  sessionId: string;
  elapsedMs: number | null;
  modelLabel: string;
  thinkingLevel: string | undefined;
  contextTokens: number | null;
  contextWindow: number;
  contextPercent: number | null;
  turns: number;
  totals: Totals;
};

const LABEL_WIDTH = 9;
const BAR_WIDTH = 20;

function git(cwd: string, ...args: string[]): string | null {
  try {
    return execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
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

function formatElapsed(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

function fmtTokens(n: number): string {
  if (n < 1000) return `${n}`;
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

function fmtCost(n: number): string {
  return `$${n.toFixed(n < 1 ? 4 : 2)}`;
}

function snapshot(ctx: ExtensionContext): Snapshot {
  const sm = ctx.sessionManager;
  const branch = sm.getBranch();
  const first = branch[0] ?? sm.getHeader();
  const startedAt = first ? Date.parse(first.timestamp) : Number.NaN;
  const usage = ctx.getContextUsage();
  const totals: Totals = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: 0,
  };
  let turns = 0;
  for (const entry of branch) {
    let entryUsage: Usage | undefined;
    if (entry.type === "message" && entry.message.role === "assistant") {
      turns += 1;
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
  return {
    projectName: basename(ctx.cwd),
    projectPath: ctx.cwd,
    git: gitInfo(ctx.cwd),
    sessionName: sm.getSessionName(),
    sessionId: sm.getSessionId().slice(0, 8),
    elapsedMs: Number.isNaN(startedAt)
      ? null
      : Math.max(0, Date.now() - startedAt),
    modelLabel:
      ctx.model === undefined
        ? "(no model)"
        : `${ctx.model.provider}/${ctx.model.id}`,
    thinkingLevel: ctx.thinkingLevel,
    contextTokens: usage?.tokens ?? null,
    contextWindow: usage?.contextWindow ?? ctx.model?.contextWindow ?? 0,
    contextPercent: usage?.percent ?? null,
    turns,
    totals,
  };
}

// ---------------------------------------------------------------- overlay

function boxLines(
  lines: readonly string[],
  width: number,
  theme: Theme,
  title: string,
): string[] {
  const innerW = Math.max(1, width - 2);
  const titleStr = truncateToWidth(` ${title} `, innerW);
  const titleW = visibleWidth(titleStr);
  const topFill = Math.floor((innerW - titleW) / 2);
  const bottomFill = Math.max(0, innerW - titleW - topFill);
  const out: string[] = [
    theme.fg("border", `╭${"─".repeat(topFill)}`) +
      theme.fg("accent", titleStr) +
      theme.fg("border", `${"─".repeat(bottomFill)}╮`),
  ];
  for (const line of lines) {
    out.push(
      theme.fg("border", "│") +
        truncateToWidth(line, innerW, "...", true) +
        theme.fg("border", "│"),
    );
  }
  out.push(theme.fg("border", `╰${"─".repeat(innerW)}╯`));
  return out;
}

// ---------------------------------------------------------------- panel

function gitCounts(g: GitInfo, th: Theme): string[] {
  const parts: string[] = [];
  if (g.staged > 0) parts.push(th.fg("success", `+${g.staged} staged`));
  if (g.modified > 0) parts.push(th.fg("warning", `${g.modified} modified`));
  if (g.untracked > 0) parts.push(th.fg("muted", `${g.untracked} untracked`));
  return parts;
}

function gitLine(g: GitInfo | null, th: Theme): string {
  if (g === null) return th.fg("dim", "not a git repository");
  const parts: string[] = [
    g.branch === null ? th.fg("dim", "(detached)") : th.fg("accent", g.branch),
  ];
  if (g.ahead !== null || g.behind !== null) {
    parts.push(th.fg("muted", `↑${g.ahead ?? 0} ↓${g.behind ?? 0}`));
  }
  const counts = gitCounts(g, th);
  parts.push(...counts);
  if (counts.length === 0 && g.ahead === null && g.behind === null) {
    parts.push(th.fg("success", "clean"));
  }
  return parts.join(th.fg("dim", " · "));
}

function contextLine(s: Snapshot, th: Theme): string {
  if (s.contextTokens === null || s.contextWindow <= 0) {
    return th.fg("dim", "unknown");
  }
  const percent = s.contextPercent ?? (s.contextTokens / s.contextWindow) * 100;
  const clamped = Math.max(0, Math.min(100, percent));
  const filled = Math.round((clamped / 100) * BAR_WIDTH);
  let color: ThemeColor = "success";
  if (clamped >= 70) color = "warning";
  if (clamped >= 90) color = "error";
  const bar =
    th.fg(color, "█".repeat(filled)) +
    th.fg("dim", "░".repeat(BAR_WIDTH - filled));
  const detail = th.fg(
    "dim",
    `· ${fmtTokens(s.contextTokens)} / ${fmtTokens(s.contextWindow)}`,
  );
  return `${bar} ${th.fg(color, `${Math.round(percent)}%`)} ${detail}`;
}

function bodyLines(s: Snapshot, th: Theme): string[] {
  const row = (label: string, value: string): string =>
    `${th.fg("dim", label.padEnd(LABEL_WIDTH))} ${value}`;
  const sep = th.fg("dim", " · ");
  const lines: string[] = [];

  lines.push(row("Project", th.fg("accent", s.projectName)));
  lines.push(`${" ".repeat(LABEL_WIDTH + 1)}${th.fg("dim", s.projectPath)}`);
  lines.push(row("Git", gitLine(s.git, th)));

  const name =
    s.sessionName === undefined
      ? th.fg("dim", "(untitled)")
      : th.fg("accent", s.sessionName);
  const elapsed =
    s.elapsedMs === null ? th.fg("dim", "?") : formatElapsed(s.elapsedMs);
  lines.push(
    row("Session", [name, th.fg("dim", s.sessionId), elapsed].join(sep)),
  );

  const model =
    s.thinkingLevel === undefined
      ? s.modelLabel
      : `${s.modelLabel}${sep}thinking ${s.thinkingLevel}`;
  lines.push(row("Model", model));

  lines.push(row("Context", contextLine(s, th)));

  const totals = s.totals;
  lines.push(
    row(
      "Tokens",
      [
        `in ${fmtTokens(totals.input)}`,
        `out ${fmtTokens(totals.output)}`,
        `cacheR ${fmtTokens(totals.cacheRead)}`,
        `cacheW ${fmtTokens(totals.cacheWrite)}`,
        `total ${fmtTokens(totals.totalTokens)}`,
      ].join(sep),
    ),
  );
  lines.push(row("Cost", fmtCost(totals.cost)));
  lines.push(row("Turns", `${s.turns}`));
  return lines;
}

function dashboardOverlay(
  tui: TUI,
  theme: Theme,
  snap: Snapshot,
  done: () => void,
): Component & { dispose(): void } {
  const cache = new Map<number, readonly string[]>();
  let offset = 0;

  const invalidate = (): void => {
    cache.clear();
  };

  // Margin is 1 per side; the box adds a top/bottom border and a hint line.
  const visibleRows = (): number => Math.max(3, tui.terminal.rows - 5);

  const scroll = (delta: number, page: number): void => {
    const max = Math.max(0, bodyLines(snap, theme).length - page);
    const next = Math.min(max, Math.max(0, offset + delta));
    if (next === offset) return;
    offset = next;
    invalidate();
  };

  const build = (width: number): readonly string[] => {
    const body = bodyLines(snap, theme);
    const visible = visibleRows();
    const scrollable = body.length > visible;
    const start = scrollable ? Math.min(offset, body.length - visible) : 0;
    const shown = scrollable ? body.slice(start, start + visible) : body;
    const title = scrollable
      ? `Dashboard ${start + 1}-${start + shown.length}/${body.length}`
      : "Dashboard";
    const hint = scrollable ? " esc/q close · ↑/↓ scroll" : " esc/q close";
    return boxLines([...shown, theme.fg("dim", hint)], width, theme, title);
  };

  const render = (width: number): readonly string[] => {
    const cached = cache.get(width);
    if (cached !== undefined) return cached;
    const lines = build(width);
    cache.set(width, lines);
    return lines;
  };

  const handleInput = (data: string): void => {
    if (
      matchesKey(data, "escape") ||
      matchesKey(data, "q") ||
      matchesKey(data, "ctrl+c")
    ) {
      done();
      return;
    }
    const page = visibleRows();
    if (matchesKey(data, "up")) scroll(-1, page);
    else if (matchesKey(data, "down")) scroll(1, page);
    else if (matchesKey(data, "pageUp")) scroll(-page, page);
    else if (matchesKey(data, "pageDown")) scroll(page, page);
  };

  return { handleInput, render, invalidate, dispose: () => {} };
}

// ---------------------------------------------------------------- extension

export default function dashboard(pi: ExtensionAPI): void {
  const open = (ctx: ExtensionContext): void => {
    if (ctx.mode !== "tui") {
      ctx.ui.notify("dash: the overlay needs the interactive UI", "error");
      return;
    }
    const snap = snapshot(ctx);
    void ctx.ui.custom<void>(
      (tui, theme, _keybindings, done) =>
        dashboardOverlay(tui, theme, snap, () => done()),
      { overlay: true, overlayOptions: { anchor: "center", margin: 1 } },
    );
  };

  pi.registerCommand("dash", {
    description: "Show the session dashboard (project, git, tokens, cost)",
    handler: async (_args, ctx) => {
      open(ctx);
    },
  });

  pi.registerShortcut(Key.ctrlShift("d"), {
    description: "Show the session dashboard",
    handler: async (ctx) => {
      open(ctx);
    },
  });
}
