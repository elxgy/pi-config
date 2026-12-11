/**
 * builtin-tool-renderer — three-state display grammar for pi's built-in file/shell tools.
 *
 * Re-registers read/grep/find/ls/bash/edit/write under the same names and
 * delegates execution to the original definitions (create*ToolDefinition);
 * only renderCall/renderResult are replaced. pi-subagents selects tools by
 * name, so re-registration keeps them visible to subagents. Execute resolves
 * paths against ctx.cwd, so the captured cwd is only a fallback.
 *
 * Grammar per tool call:
 *  1. RUNNING (in flight) — the expanded view, live: pulsing glyph with the
 *     Running elapsed, the FULL command/args wrapped at word boundaries, and
 *     for bash the partial output as a tail window (RUNNING_TAIL lines).
 *  2. FINISHED + COLLAPSED — the first tool call of an assistant message
 *     renders ONE dim group summary row ("+ 1 command, 1 thought, 1 read,
 *     1 tool") counted from that message's session-entry blocks; every other
 *     call of the message renders a stable empty row. While the message entry
 *     is still streaming (no stopReason completion marker) the old compact
 *     flat row is the fallback so in-flight messages stay readable.
 *  3. FINISHED + EXPANDED — the full card, uncapped: complete file content
 *     with line numbers, complete diffs with +/− stats, every grep hit, every
 *     path, every ls entry, complete bash output. Error styling and duration
 *     stay where the collapsed grammar kept them.
 *
 * Grouping is memoized per toolCallId from pi's session entries (the session
 * manager arrives on event ctx — ExtensionAPI exposes no direct accessor).
 * Entries are append-only and a completed message's entry is immutable, so a
 * memo is only stale when the entry id + content-length signature changes.
 */

import type {
  BashToolDetails,
  EditToolDetails,
  ExtensionAPI,
  ExtensionContext,
  FindToolDetails,
  GrepToolDetails,
  LsToolDetails,
  ReadToolDetails,
  SessionMessageEntry,
  SessionEntry,
  Theme,
  ThemeBg,
  ThemeColor,
  ToolDefinition,
  ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  Box,
  Spacer,
  Text,
  truncateToWidth,
  type Component,
} from "@earendil-works/pi-tui";

// ---------------------------------------------------------------- helpers

const GREP_MATCH_LINE = /^(.+?):(\d+): /;

// Caps: the running tail window only — expanded views are uncapped, the
// collapsed flat fallback row keeps its one-line detail truncation.
const RUNNING_TAIL = 20;
const COMMAND_WIDTH = 80;
const FIND_SAMPLES = 3;

type RenderCall = NonNullable<ToolRenderers["renderCall"]>;
type RenderResult = NonNullable<ToolRenderers["renderResult"]>;
type RenderContext = Parameters<RenderCall>[2];
type ToolResult = Parameters<RenderResult>[0];

function singleLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function firstLine(text: string): string {
  return text.split("\n")[0] ?? text;
}

function contentText(content: { type: string; text?: string }[]): string {
  const first = content[0];
  return first?.type === "text" ? (first.text ?? "") : "";
}

// Result texts may carry a trailing "[... limit reached]" notice line.
function resultLines(text: string): string[] {
  return text.split("\n").filter((line) => line.trim() && !line.startsWith("["));
}

function grepMatchLines(text: string): string[] {
  return text.split("\n").filter((line) => GREP_MATCH_LINE.test(line));
}

function grepFiles(lines: string[]): Set<string> {
  const files = new Set<string>();
  for (const line of lines) {
    const match = line.match(GREP_MATCH_LINE);
    if (match) files.add(match[1]);
  }
  return files;
}

function formatDuration(ms: number | undefined): string {
  if (ms === undefined) return "";
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

function diffStats(diff: string): { additions: number; removals: number } {
  let additions = 0;
  let removals = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions++;
    if (line.startsWith("-") && !line.startsWith("---")) removals++;
  }
  return { additions, removals };
}

/** Lines the write tool will persist; its args are the only source of truth. */
function writtenLines(context: RenderContext): string[] {
  // ToolRenderContext args land as {} under inferred (tsconfig-less) checking.
  const written = (context.args as { content?: string } | undefined)?.content ?? "";
  return written ? written.split("\n") : [];
}

function readStartLine(context: RenderContext): number {
  return (context.args as { offset?: number } | undefined)?.offset ?? 1;
}

// ---------------------------------------------------------------- row state

const GLYPH = "●"; // the same dot the compact port in pengus-shell.ts uses
const PULSE_MS = 1000;

interface RowState {
  callCard?: Box;
  callCardBottom?: Spacer;
  resultCard?: Box;
  startedAt?: number;
  doneSummary?: string;
  pulse?: ReturnType<typeof setInterval>;
  pulseBright?: boolean;
}

function rowState(context: RenderContext): RowState {
  return context.state as RowState;
}

function stopRowPulse(row: RowState): void {
  if (row.pulse) clearInterval(row.pulse);
  row.pulse = undefined;
}

function statusBg(theme: Theme, context: RenderContext): (text: string) => string {
  let bg: ThemeBg;
  if (context.isPartial) bg = "toolPendingBg";
  else if (context.isError) bg = "toolErrorBg";
  else bg = "toolSuccessBg";
  return (text) => theme.bg(bg, text);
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

/** The running card: pulsing glyph + Running elapsed over the full call header. */
function runningCard(
  theme: Theme,
  context: RenderContext,
  row: RowState,
  running: Map<string, RowState | undefined>,
  label: string,
  call: Component,
): Component {
  if (!row.pulse) {
    row.pulseBright = true;
    row.pulse = setInterval(() => {
      row.pulseBright = !row.pulseBright;
      context.invalidate();
    }, PULSE_MS);
    row.pulse.unref();
  }
  running.set(context.toolCallId, row);
  const glyph: ThemeColor = row.pulseBright === false ? "dim" : "accent";
  const elapsed = row.startedAt === undefined ? "" : ` ${formatDuration(Date.now() - row.startedAt)}`;
  const header = new Text(
    `${theme.fg(glyph, GLYPH)} ${theme.fg("dim", `Running ${label}…${elapsed}`)}`, 0, 0);
  row.callCard ??= new Box(context.outputPad, 0);
  row.callCardBottom ??= new Spacer(1);
  row.callCard.setBgFn(statusBg(theme, context));
  row.callCard.setPaddingX(context.outputPad);
  row.callCard.clear();
  row.callCard.addChild(new Spacer(1));
  row.callCard.addChild(header);
  row.callCard.addChild(call);
  row.callCard.addChild(row.callCardBottom);
  return row.callCard;
}

function expandedCallCard(theme: Theme, context: RenderContext, row: RowState, call: Component): Component {
  // Recreate Pi's default card: top padding, call, then result (or bottom padding while pending).
  row.callCard ??= new Box(context.outputPad, 0);
  row.callCardBottom ??= new Spacer(1);
  row.callCard.setBgFn(statusBg(theme, context));
  row.callCard.setPaddingX(context.outputPad);
  row.callCard.clear();
  row.callCard.addChild(new Spacer(1));
  row.callCard.addChild(call);
  row.callCard.addChild(row.callCardBottom);
  return row.callCard;
}

function expandedResultCard(theme: Theme, context: RenderContext, row: RowState, body: Component): Component {
  // The result now closes the card, so the call card drops its pending bottom padding.
  if (row.callCard && row.callCardBottom) row.callCard.removeChild(row.callCardBottom);
  row.resultCard ??= new Box(context.outputPad, 0);
  row.resultCard.setBgFn(statusBg(theme, context));
  row.resultCard.setPaddingX(context.outputPad);
  row.resultCard.clear();
  row.resultCard.addChild(body);
  row.resultCard.addChild(new Spacer(1));
  return row.resultCard;
}

/**
 * Fold the result summary into the collapsed row. renderCall draws that row
 * ahead of renderResult in the same pass, so a fresh summary needs one more
 * pass (invalidate re-runs updateDisplay) to reach it; the equality guard
 * ends the recursion.
 */
function stashSummary(
  context: RenderContext,
  theme: Theme,
  isPartial: boolean,
  summary: string,
): void {
  if (isPartial && !context.isError) return;
  const row = rowState(context);
  const coloured = theme.fg(context.isError ? "error" : "dim", summary);
  if (row.doneSummary !== coloured) {
    row.doneSummary = coloured;
    context.invalidate();
  }
}

// ------------------------------------------------------------- grouping
// The head tool call of an assistant message carries the message's group
// summary; the counts come from the message's session-entry blocks.

const CATEGORY_BY_TOOL: Record<string, string> = {
  bash: "command",
  read: "read",
  write: "write",
  edit: "edit",
  grep: "grep",
  find: "find",
  ls: "list",
};
const CATEGORY_ORDER = ["command", "thought", "read", "write", "edit", "grep", "find", "list", "tool"];

function summaryOf(messages: AssistantMessage[]): string {
  const counts = new Map<string, number>();
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === "thinking") {
        counts.set("thought", (counts.get("thought") ?? 0) + 1);
      } else if (block.type === "toolCall") {
        const category = CATEGORY_BY_TOOL[block.name] ?? "tool";
        counts.set(category, (counts.get(category) ?? 0) + 1);
      }
    }
  }
  const parts: string[] = [];
  for (const category of CATEGORY_ORDER) {
    const count = counts.get(category);
    if (count) parts.push(`${count} ${category}${count > 1 ? "s" : ""}`);
  }
  return `+ ${parts.join(", ")}`;
}

/** A non-empty text block; assistant text ends a foldable run. */
function hasTextBlock(message: AssistantMessage): boolean {
  return message.content.some((block) => block.type === "text" && (block.text ?? "").trim() !== "");
}

/** Entries that end a foldable run: user messages, assistant text, compaction
 *  and custom message content. Tool results, tool-call customs and entry-kind
 *  metadata sit inside a run without breaking it. */
function isRunTerminator(entry: SessionEntry): boolean {
  switch (entry.type) {
    case "message":
      return entry.message.role === "user" || (entry.message.role === "assistant" && hasTextBlock(entry.message));
    case "compaction":
    case "branch_summary":
    case "custom_message":
      return true;
    default:
      return false;
  }
}

interface ToolGroup {
  entry: SessionMessageEntry;
  signature: string;
  isHead: boolean;
  complete: boolean;
  summary: string;
}

function groupSignature(entry: SessionMessageEntry): string {
  const message = entry.message;
  return `${entry.id}:${message.role === "assistant" ? message.content.length : 0}`;
}

// stopReason "pending" marks a message that has not finished (proxy path);
// anything else is a completion marker.
function messageComplete(message: AssistantMessage): boolean {
  return message.stopReason !== undefined && message.stopReason !== "pending";
}

// ------------------------------------------------------- collapsed rows
// Fallback row for messages whose entry is missing or still streaming, and
// the head's group summary row once the message is complete.

function flatCallRow(theme: Theme, context: RenderContext, label: string, detail: string): Component {
  const row = rowState(context);
  const pad = " ".repeat(context.outputPad);
  return stableLines(() => {
    const summary = row.doneSummary === undefined ? "" : theme.fg("dim", " — ") + row.doneSummary;
    return [pad + theme.fg("dim", GLYPH) + " " + theme.fg("dim", label)
      + (detail ? theme.fg("dim", ` (${detail})`) : "") + summary];
  }, theme);
}

function summaryRow(theme: Theme, context: RenderContext, summary: string): Component {
  const pad = " ".repeat(context.outputPad);
  return stableLines(() => [pad + theme.fg("dim", summary)], theme);
}

// ------------------------------------------------------------- summaries
// Plain one-line summaries for the collapsed fallback row; the expanded
// cards carry their own richer heads.

function readSummary(result: ToolResult, context: RenderContext): string {
  const content = result.content[0];
  if (content?.type === "image") return "Image loaded";
  const output = contentText(result.content);
  if (content?.type !== "text") return "No content";
  if (context.isError) return firstLine(output);
  const details = result.details as ReadToolDetails | undefined;
  const lines = output.split("\n");
  return details?.truncation?.truncated
    ? `${lines.length} lines · truncated from ${details.truncation.totalLines}`
    : `${lines.length} lines`;
}

function grepSummary(result: ToolResult, context: RenderContext): string {
  const output = contentText(result.content);
  if (context.isError) return firstLine(output);
  if (!output.trim() || output.startsWith("No matches")) return "No matches";
  const details = result.details as GrepToolDetails | undefined;
  const hits = grepMatchLines(output);
  const files = grepFiles(hits);
  let text = `${hits.length} matches in ${files.size} files`;
  if (details?.matchLimitReached) text += ` (limit ${details.matchLimitReached})`;
  if (details?.truncation?.truncated) text += " (truncated)";
  return text;
}

function findSummary(result: ToolResult, context: RenderContext): string {
  const output = contentText(result.content);
  if (context.isError) return firstLine(output);
  if (!output.trim() || output.startsWith("No files found")) return "No files";
  const details = result.details as FindToolDetails | undefined;
  const files = resultLines(output);
  let text = `${files.length} files`;
  if (details?.resultLimitReached) text += ` (limit ${details.resultLimitReached})`;
  if (details?.truncation?.truncated) text += " (truncated)";
  const sample = files.slice(0, FIND_SAMPLES).join(", ");
  text += files.length > FIND_SAMPLES
    ? ` (${sample} +${files.length - FIND_SAMPLES} more)`
    : ` (${sample})`;
  return text;
}

function lsSummary(result: ToolResult, context: RenderContext): string {
  const output = contentText(result.content);
  if (context.isError) return firstLine(output);
  if (!output.trim() || output.startsWith("(empty directory)")) return "empty";
  const details = result.details as LsToolDetails | undefined;
  const entries = resultLines(output);
  const dirs = entries.filter((entry) => entry.endsWith("/")).length;
  let text = `${entries.length} entries (${dirs} dirs, ${entries.length - dirs} files)`;
  if (details?.entryLimitReached) text += ` (limit ${details.entryLimitReached})`;
  if (details?.truncation?.truncated) text += " (truncated)";
  return text;
}

function bashMeta(result: ToolResult, context: RenderContext): { text: string; meta: string } {
  const output = contentText(result.content);
  const details = result.details as BashToolDetails | undefined;
  const structured = result.structuredContent as { exit_code?: number } | undefined;
  const exitMatch = output.match(/exited with code (\d+)/);
  const exitCode = structured?.exit_code ?? (exitMatch ? Number(exitMatch[1]) : undefined);
  let text: string;
  if (exitCode !== undefined && exitCode !== 0) text = `exit ${exitCode}`;
  else if (context.isError) text = "failed";
  else text = "done";
  const duration = formatDuration(context.durationMs);
  const lineCount = output.split("\n").filter((line) => line.trim()).length;
  const meta = [duration, `${lineCount} lines`].filter(Boolean).join(" · ");
  return { text, meta: details?.truncation?.truncated ? `${meta} [truncated]`.trim() : meta };
}

function bashSummary(result: ToolResult, context: RenderContext): string {
  const { text, meta } = bashMeta(result, context);
  return meta ? `${text} (${meta})` : text;
}

function editSummary(result: ToolResult, context: RenderContext): string {
  const output = contentText(result.content);
  if (context.isError) return firstLine(output);
  const details = result.details as EditToolDetails | undefined;
  if (!details?.diff) return "Applied";
  const { additions, removals } = diffStats(details.diff);
  return `+${additions} / -${removals}`;
}

function writeSummary(result: ToolResult, context: RenderContext): string {
  const output = contentText(result.content);
  if (context.isError) return firstLine(output);
  return `${writtenLines(context).length} lines written`;
}

// ------------------------------------------------------- expanded cards
// Full, uncapped bodies. The call header builders below feed both the
// expanded card and the running card.

function readCall(args: { path: string; offset?: number; limit?: number }, theme: Theme): Component {
  const parts: string[] = [];
  if (args.offset) parts.push(`offset=${args.offset}`);
  if (args.limit) parts.push(`limit=${args.limit}`);
  let text = theme.fg("toolTitle", theme.bold("read ")) + theme.fg("accent", args.path);
  if (parts.length) text += theme.fg("dim", ` (${parts.join(", ")})`);
  return new Text(text, 0, 0);
}

function grepCall(args: { pattern: string; glob?: string; path?: string }, theme: Theme): Component {
  let text = theme.fg("toolTitle", theme.bold("grep ")) + theme.fg("accent", args.pattern);
  if (args.glob) text += theme.fg("dim", ` --glob ${args.glob}`);
  if (args.path) text += theme.fg("muted", ` in ${args.path}`);
  return new Text(text, 0, 0);
}

function findCall(args: { pattern: string; path?: string }, theme: Theme): Component {
  let text = theme.fg("toolTitle", theme.bold("find ")) + theme.fg("accent", args.pattern);
  if (args.path) text += theme.fg("muted", ` in ${args.path}`);
  return new Text(text, 0, 0);
}

function lsCall(args: { path?: string }, theme: Theme): Component {
  return new Text(theme.fg("toolTitle", theme.bold("ls ")) + theme.fg("accent", args.path ?? "."), 0, 0);
}

function bashCall(args: { command: string; timeout?: number }, theme: Theme): Component {
  let text = theme.fg("muted", "$ ") + theme.fg("accent", args.command);
  if (args.timeout) text += theme.fg("dim", ` (timeout: ${args.timeout}s)`);
  return new Text(text, 0, 0);
}

function pathCall(name: string) {
  return (args: { path: string }, theme: Theme): Component =>
    new Text(theme.fg("toolTitle", theme.bold(`${name} `)) + theme.fg("accent", args.path), 0, 0);
}

const editCall = pathCall("edit");
const writeCall = pathCall("write");

function readFinal(result: ToolResult, context: RenderContext, theme: Theme): Component {
  const content = result.content[0];
  if (content?.type === "image") return new Text(theme.fg("success", "Image loaded"), 0, 0);
  const output = contentText(result.content);
  if (content?.type !== "text") return new Text(theme.fg("error", "No content"), 0, 0);
  if (context.isError) return new Text(theme.fg("error", firstLine(output)), 0, 0);

  const details = result.details as ReadToolDetails | undefined;
  const lines = output.split("\n");
  let text = theme.fg("success", `${lines.length} lines`);
  if (details?.truncation?.truncated) {
    text += theme.fg("warning", ` (truncated from ${details.truncation.totalLines})`);
  }
  const start = readStartLine(context);
  const width = String(start + lines.length - 1).length;
  for (const [index, line] of lines.entries()) {
    const number = String(start + index).padStart(width);
    text += `\n${theme.fg("muted", number)} ${theme.fg("dim", line)}`;
  }
  return new Text(text, 0, 0);
}

function grepFinal(result: ToolResult, context: RenderContext, theme: Theme): Component {
  const output = contentText(result.content);
  if (context.isError) return new Text(theme.fg("error", firstLine(output)), 0, 0);
  if (!output.trim() || output.startsWith("No matches")) {
    return new Text(theme.fg("dim", "No matches"), 0, 0);
  }

  const details = result.details as GrepToolDetails | undefined;
  const hits = grepMatchLines(output);
  const files = grepFiles(hits);
  let text = theme.fg("success", `${hits.length} matches`);
  text += theme.fg("dim", ` in ${files.size} files`);
  if (details?.matchLimitReached) text += theme.fg("warning", ` (limit ${details.matchLimitReached})`);
  if (details?.truncation?.truncated) text += theme.fg("warning", " (truncated)");
  for (const line of hits) {
    text += `\n${theme.fg("dim", line)}`;
  }
  return new Text(text, 0, 0);
}

function findFinal(result: ToolResult, context: RenderContext, theme: Theme): Component {
  const output = contentText(result.content);
  if (context.isError) return new Text(theme.fg("error", firstLine(output)), 0, 0);
  if (!output.trim() || output.startsWith("No files found")) {
    return new Text(theme.fg("dim", "No files"), 0, 0);
  }

  const details = result.details as FindToolDetails | undefined;
  const files = resultLines(output);
  let text = theme.fg("success", `${files.length} files`);
  if (details?.resultLimitReached) text += theme.fg("warning", ` (limit ${details.resultLimitReached})`);
  if (details?.truncation?.truncated) text += theme.fg("warning", " (truncated)");
  for (const file of files) {
    text += `\n${theme.fg("dim", file)}`;
  }
  return new Text(text, 0, 0);
}

function lsFinal(result: ToolResult, context: RenderContext, theme: Theme): Component {
  const output = contentText(result.content);
  if (context.isError) return new Text(theme.fg("error", firstLine(output)), 0, 0);
  if (!output.trim() || output.startsWith("(empty directory)")) {
    return new Text(theme.fg("dim", "empty"), 0, 0);
  }

  const details = result.details as LsToolDetails | undefined;
  const entries = resultLines(output);
  const dirs = entries.filter((entry) => entry.endsWith("/")).length;
  let text = theme.fg("success", `${entries.length} entries`);
  text += theme.fg("dim", ` (${dirs} dirs, ${entries.length - dirs} files)`);
  if (details?.entryLimitReached) text += theme.fg("warning", ` (limit ${details.entryLimitReached})`);
  if (details?.truncation?.truncated) text += theme.fg("warning", " (truncated)");
  for (const entry of entries) {
    text += `\n${theme.fg("dim", entry)}`;
  }
  return new Text(text, 0, 0);
}

function bashFinal(result: ToolResult, context: RenderContext, theme: Theme): Component {
  const output = contentText(result.content);
  const { text: status, meta } = bashMeta(result, context);
  const failed = context.isError || status.startsWith("exit ");
  let text = theme.fg(failed ? "error" : "success", status);
  if (meta) text += theme.fg("dim", ` (${meta})`);
  for (const line of output.split("\n")) {
    text += `\n${theme.fg("dim", line)}`;
  }
  return new Text(text, 0, 0);
}

function bashRunning(result: ToolResult, theme: Theme): Component {
  const lines = contentText(result.content).split("\n");
  const hidden = Math.max(0, lines.length - RUNNING_TAIL);
  const shown = lines.slice(-RUNNING_TAIL);
  const rendered = shown.map((line) => theme.fg("dim", line));
  if (hidden > 0) rendered.unshift(theme.fg("muted", `... ${hidden} more lines`));
  return new Text(rendered.join("\n"), 0, 0);
}

function editFinal(result: ToolResult, context: RenderContext, theme: Theme): Component {
  const output = contentText(result.content);
  if (context.isError) return new Text(theme.fg("error", firstLine(output)), 0, 0);

  const details = result.details as EditToolDetails | undefined;
  if (!details?.diff) return new Text(theme.fg("success", "Applied"), 0, 0);

  const { additions, removals } = diffStats(details.diff);
  let text = theme.fg("success", `+${additions}`) + theme.fg("dim", " / ") + theme.fg("error", `-${removals}`);
  for (const line of details.diff.split("\n")) {
    let color: "success" | "error" | "dim" = "dim";
    if (line.startsWith("+") && !line.startsWith("+++")) color = "success";
    else if (line.startsWith("-") && !line.startsWith("---")) color = "error";
    text += `\n${theme.fg(color, line)}`;
  }
  return new Text(text, 0, 0);
}

function writeFinal(result: ToolResult, context: RenderContext, theme: Theme): Component {
  const output = contentText(result.content);
  if (context.isError) return new Text(theme.fg("error", firstLine(output)), 0, 0);

  const lines = writtenLines(context);
  let text = theme.fg("success", `${lines.length} lines written`);
  for (const line of lines) {
    text += `\n${theme.fg("dim", line)}`;
  }
  return new Text(text, 0, 0);
}

// ------------------------------------------------------------ tool faces

interface ToolFace {
  label: string;
  call: (args: any, theme: Theme) => Component;
  detail: (args: any) => string;
  placeholder: string;
  running?: (result: ToolResult, theme: Theme) => Component;
  final: (result: ToolResult, context: RenderContext, theme: Theme) => Component;
  summary: (result: ToolResult, context: RenderContext) => string;
}

const FACES: Record<string, ToolFace> = {
  read: {
    label: "read",
    call: readCall,
    detail: (args) => args.path,
    placeholder: "Reading...",
    final: readFinal,
    summary: readSummary,
  },
  grep: {
    label: "grep",
    call: grepCall,
    detail: (args) => singleLine(args.pattern, COMMAND_WIDTH),
    placeholder: "Searching...",
    final: grepFinal,
    summary: grepSummary,
  },
  find: {
    label: "find",
    call: findCall,
    detail: (args) => args.pattern,
    placeholder: "Finding...",
    final: findFinal,
    summary: findSummary,
  },
  ls: {
    label: "ls",
    call: lsCall,
    detail: (args) => args.path ?? ".",
    placeholder: "Listing...",
    final: lsFinal,
    summary: lsSummary,
  },
  bash: {
    label: "bash",
    call: bashCall,
    detail: (args) => singleLine(args.command, COMMAND_WIDTH),
    placeholder: "Running...",
    running: bashRunning,
    final: bashFinal,
    summary: bashSummary,
  },
  edit: {
    label: "edit",
    call: editCall,
    detail: (args) => args.path,
    placeholder: "Editing...",
    final: editFinal,
    summary: editSummary,
  },
  write: {
    label: "write",
    call: writeCall,
    detail: (args) => args.path,
    placeholder: "Writing...",
    final: writeFinal,
    summary: writeSummary,
  },
};

// ---------------------------------------------------------------- extension

const CREATE_BY_NAME: Record<string, (cwd: string) => ToolDefinition<any, any, any>> = {
  read: createReadToolDefinition,
  grep: createGrepToolDefinition,
  find: createFindToolDefinition,
  ls: createLsToolDefinition,
  bash: createBashToolDefinition,
  edit: createEditToolDefinition,
  write: createWriteToolDefinition,
};

export default function (pi: ExtensionAPI) {
  const cwd = process.cwd();
  const running = new Map<string, RowState | undefined>();
  const groups = new Map<string, ToolGroup>();
  // A run grows while messages land one after another; every row must redraw
  // when a message ends or its folded summary goes stale.
  const invalidators = new Map<string, () => void>();
  // ExtensionAPI exposes no session accessor; the read-only session manager
  // arrives on every event ctx.
  let sessionManager: ExtensionContext["sessionManager"] | undefined;

  function findGroup(toolCallId: string): ToolGroup | undefined {
    const memo = groups.get(toolCallId);
    if (memo) {
      // Entries are append-only; a completed message's entry is immutable, so
      // only a changed id + content-length signature can stale the memo.
      if (groupSignature(memo.entry) === memo.signature) return memo;
      groups.delete(toolCallId);
    }
    const entries = sessionManager?.getEntries();
    if (!entries) return undefined;
    for (let index = entries.length - 1; index >= 0; index--) {
      const entry = entries[index];
      if (entry.type !== "message" || entry.message.role !== "assistant") continue;
      const message = entry.message;
      let owner = false;
      for (const block of message.content) {
        if (block.type === "toolCall" && block.id === toolCallId) owner = true;
      }
      if (!owner) continue;
      // A run folds every consecutive thinking/tool message around the owner
      // into one summary; text or a non-assistant entry ends it.
      let start = index;
      while (start > 0 && !isRunTerminator(entries[start - 1])) start--;
      let end = index;
      while (end + 1 < entries.length && !isRunTerminator(entries[end + 1])) end++;
      const run: AssistantMessage[] = [];
      for (let cursor = start; cursor <= end; cursor++) {
        const item = entries[cursor];
        if (item.type === "message" && item.message.role === "assistant") run.push(item.message);
      }
      let head: string | undefined;
      for (const message of run) {
        for (const block of message.content) {
          if (block.type === "toolCall") head ??= block.id;
        }
      }
      const group: ToolGroup = {
        entry,
        signature: `${entries[start].id}:${entries[end].id}:${run.reduce((total, m) => total + m.content.length, 0)}`,
        isHead: head === toolCallId,
        complete: run.every((m) => messageComplete(m)),
        summary: summaryOf(run),
      };
      groups.set(toolCallId, group);
      return group;
    }
    return undefined;
  }

  function registerBuiltin(definition: ToolDefinition<any, any, any>, face: ToolFace): void {
    pi.registerTool({
      ...definition,
      renderShell: "self",
      renderCall: (args, theme, context) => {
        const row = rowState(context);
        invalidators.set(context.toolCallId, context.invalidate);
        if (context.executionStarted) row.startedAt ??= Date.now();
        // Actual execution events exclude history rebuilding and HTML export's
        // partial call context: only a toolCallId live in `running` pulses or
        // shows the running card.
        const live = context.executionStarted && context.isPartial && !context.isError
          && running.has(context.toolCallId);
        const group = findGroup(context.toolCallId);
        const call = face.call(args, theme);
        if (live) return runningCard(theme, context, row, running, face.label, call);
        stopRowPulse(row);
        if (context.expanded) return expandedCallCard(theme, context, row, call);
        if (group?.complete) {
          return group.isHead
            ? summaryRow(theme, context, group.summary)
            : stableLines(() => [], theme);
        }
        return flatCallRow(theme, context, face.label, face.detail(args));
      },

      renderResult: (result, options, theme, context) => {
        const row = rowState(context);
        const partial = options.isPartial && !context.isError;
        if (partial) {
          const body = face.running
            ? face.running(result, theme)
            : new Text(theme.fg("warning", face.placeholder), 0, 0);
          return expandedResultCard(theme, context, row, body);
        }
        stopRowPulse(row);
        stashSummary(context, theme, options.isPartial, face.summary(result, context));
        if (!options.expanded) return stableLines(() => [], theme);
        return expandedResultCard(theme, context, row, face.final(result, context, theme));
      },
    });
  }

  pi.on("session_start", (_event, ctx) => {
    sessionManager = ctx.sessionManager;
    groups.clear();
    invalidators.clear();
  });
  pi.on("message_end", () => {
    groups.clear();
    for (const invalidate of invalidators.values()) invalidate();
  });
  pi.on("agent_start", (_event, ctx) => {
    sessionManager = ctx.sessionManager;
  });
  pi.on("tool_execution_start", (event, ctx) => {
    sessionManager = ctx.sessionManager;
    running.set(event.toolCallId, undefined);
  });
  pi.on("tool_execution_end", (event) => {
    const row = running.get(event.toolCallId);
    if (row) stopRowPulse(row);
    running.delete(event.toolCallId);
  });
  pi.on("session_shutdown", () => {
    for (const row of running.values()) if (row) stopRowPulse(row);
    running.clear();
    groups.clear();
    invalidators.clear();
    sessionManager = undefined;
  });

  for (const [name, face] of Object.entries(FACES)) {
    registerBuiltin(CREATE_BY_NAME[name](cwd), face);
  }
}
