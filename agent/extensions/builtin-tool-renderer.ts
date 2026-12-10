/**
 * builtin-tool-renderer — compact display for pi's built-in file/shell tools.
 *
 * Re-registers read/grep/find/ls/bash/edit/write under the same names and
 * delegates execution to the original definitions (create*ToolDefinition);
 * only renderCall/renderResult are replaced. pi-subagents selects tools by
 * name, so re-registration keeps them visible to subagents. Execute resolves
 * paths against ctx.cwd, so the captured cwd is only a fallback.
 *
 * Display follows opencode's flat-row grammar (same as the compact port in
 * pengus-shell.ts): at rest one dim row per tool — glyph, label, detail and
 * the folded-in result summary; while the tool runs the glyph pulses on a
 * "Running …" row. Expanded rows get the filled card back.
 */

import type {
  BashToolDetails,
  EditToolDetails,
  ExtensionAPI,
  FindToolDetails,
  GrepToolDetails,
  LsToolDetails,
  ReadToolDetails,
  Theme,
  ThemeBg,
  ThemeColor,
  ToolRenderers,
} from "@earendil-works/pi-coding-agent";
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

// Display caps. Collapsed rows stay one line; expanded views cap here.
const PREVIEW_LINES = 15;
const GREP_HITS_COLLAPSED = 3;
const FIND_SAMPLES = 3;
const LS_PREVIEW = 30;
const DIFF_PREVIEW = 30;
const BASH_HEAD = 10;
const BASH_TAIL = 5;
const COMMAND_WIDTH = 80;

type RenderCall = NonNullable<ToolRenderers["renderCall"]>;
type RenderResult = NonNullable<ToolRenderers["renderResult"]>;
type RenderContext = Parameters<RenderCall>[2];
type RenderResultOptions = Parameters<RenderResult>[1];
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

// ---------------------------------------------------------------- flat rows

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

/** Streaming (partial) rows re-render every frame, so they never cache. */
function liveLines(build: (width: number) => string[], _theme: Theme): Component {
  return {
    render(width) {
      return build(width).map((line) => truncateToWidth(line, Math.max(0, width), "…"));
    },
    invalidate() {},
  };
}

/**
 * opencode's flat grammar shared by every builtin: one dim row at rest, the
 * glyph pulsing while the tool streams; the result summary folds into the row
 * once done. Expanded rows hand call and result to the filled-card builders.
 */
function flatCallRow(
  theme: Theme,
  context: RenderContext,
  running: Map<string, RowState | undefined>,
  spec: { label: string; detail: string },
): Component {
  const row = rowState(context);
  const pad = " ".repeat(context.outputPad);
  // Actual execution events exclude history rebuilding and HTML export's
  // partial call context: only a toolCallId live in `running` pulses or shows
  // the running row.
  const live = context.executionStarted && context.isPartial && !context.isError
    && running.has(context.toolCallId);
  if (live) {
    running.set(context.toolCallId, row);
    if (!row.pulse) {
      row.pulseBright = true;
      row.pulse = setInterval(() => {
        row.pulseBright = !row.pulseBright;
        context.invalidate();
      }, PULSE_MS);
      row.pulse.unref();
    }
  } else {
    stopRowPulse(row);
  }
  if (live) {
    const elapsed = row.startedAt === undefined ? "" : ` ${formatDuration(Date.now() - row.startedAt)}`;
    const glyph: ThemeColor = row.pulseBright === false ? "dim" : "accent";
    return liveLines(() => [pad + theme.fg(glyph, GLYPH) + " "
      + theme.fg("dim", `Running ${spec.label}…${elapsed}`)], theme);
  }
  return stableLines(() => {
    const summary = row.doneSummary === undefined ? "" : theme.fg("dim", " — ") + row.doneSummary;
    return [pad + theme.fg("dim", GLYPH) + " " + theme.fg("dim", spec.label)
      + (spec.detail ? theme.fg("dim", ` (${spec.detail})`) : "") + summary];
  }, theme);
}

function expandedCallCard(theme: Theme, context: RenderContext, row: RowState, call: Component): Component {
  stopRowPulse(row);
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

// ------------------------------------------------------------- summaries
// Plain one-line summaries for the collapsed row; the expanded cards keep
// their own richer heads and previews.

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

function bashSummary(result: ToolResult, context: RenderContext): string {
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
  if (meta) text += ` (${meta})`;
  if (details?.truncation?.truncated) text += " [truncated]";
  return text;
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
// The pre-round-5 rich bodies, kept verbatim for the expanded view; the
// collapsed row above carries only the plain summaries.

function readExpanded(result: ToolResult, options: RenderResultOptions, theme: Theme, context: RenderContext): Component {
  if (options.isPartial) return new Text(theme.fg("warning", "Reading..."), 0, 0);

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
  if (options.expanded) {
    for (const line of lines.slice(0, PREVIEW_LINES)) {
      text += `\n${theme.fg("dim", line)}`;
    }
    if (lines.length > PREVIEW_LINES) {
      text += `\n${theme.fg("muted", `... ${lines.length - PREVIEW_LINES} more lines`)}`;
    }
  }
  return new Text(text, 0, 0);
}

function grepExpanded(result: ToolResult, options: RenderResultOptions, theme: Theme, context: RenderContext): Component {
  if (options.isPartial) return new Text(theme.fg("warning", "Searching..."), 0, 0);

  const output = contentText(result.content);
  if (context.isError) return new Text(theme.fg("error", firstLine(output)), 0, 0);
  if (!output.trim() || output.startsWith("No matches")) {
    return new Text(theme.fg("dim", "No matches"), 0, 0);
  }

  const details = result.details as GrepToolDetails | undefined;
  const hits = grepMatchLines(output);
  const files = grepFiles(hits);
  const shown = options.expanded ? PREVIEW_LINES : GREP_HITS_COLLAPSED;

  let text = theme.fg("success", `${hits.length} matches`);
  text += theme.fg("dim", ` in ${files.size} files`);
  if (details?.matchLimitReached) text += theme.fg("warning", ` (limit ${details.matchLimitReached})`);
  if (details?.truncation?.truncated) text += theme.fg("warning", " (truncated)");
  for (const line of hits.slice(0, shown)) {
    text += `\n${theme.fg("dim", line)}`;
  }
  if (hits.length > shown) {
    text += `\n${theme.fg("muted", `... ${hits.length - shown} more matches`)}`;
  }
  return new Text(text, 0, 0);
}

function findExpanded(result: ToolResult, options: RenderResultOptions, theme: Theme, context: RenderContext): Component {
  if (options.isPartial) return new Text(theme.fg("warning", "Finding..."), 0, 0);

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

  if (options.expanded) {
    for (const file of files.slice(0, PREVIEW_LINES)) {
      text += `\n${theme.fg("dim", file)}`;
    }
    if (files.length > PREVIEW_LINES) {
      text += `\n${theme.fg("muted", `... ${files.length - PREVIEW_LINES} more`)}`;
    }
  } else {
    const sample = files.slice(0, FIND_SAMPLES).join(", ");
    text += files.length > FIND_SAMPLES
      ? theme.fg("dim", ` (${sample} +${files.length - FIND_SAMPLES} more)`)
      : theme.fg("dim", ` (${sample})`);
  }
  return new Text(text, 0, 0);
}

function lsExpanded(result: ToolResult, options: RenderResultOptions, theme: Theme, context: RenderContext): Component {
  if (options.isPartial) return new Text(theme.fg("warning", "Listing..."), 0, 0);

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

  if (options.expanded) {
    for (const entry of entries.slice(0, LS_PREVIEW)) {
      text += `\n${theme.fg("dim", entry)}`;
    }
    if (entries.length > LS_PREVIEW) {
      text += `\n${theme.fg("muted", `... ${entries.length - LS_PREVIEW} more`)}`;
    }
  }
  return new Text(text, 0, 0);
}

function bashExpanded(result: ToolResult, options: RenderResultOptions, theme: Theme, context: RenderContext): Component {
  if (options.isPartial) return new Text(theme.fg("warning", "Running..."), 0, 0);

  const output = contentText(result.content);
  const details = result.details as BashToolDetails | undefined;
  const structured = result.structuredContent as { exit_code?: number } | undefined;
  const exitMatch = output.match(/exited with code (\d+)/);
  const exitCode = structured?.exit_code ?? (exitMatch ? Number(exitMatch[1]) : undefined);

  let text: string;
  if (exitCode !== undefined && exitCode !== 0) text = theme.fg("error", `exit ${exitCode}`);
  else if (context.isError) text = theme.fg("error", "failed");
  else text = theme.fg("success", "done");

  const duration = formatDuration(context.durationMs);
  const lineCount = output.split("\n").filter((line) => line.trim()).length;
  const meta = [duration, `${lineCount} lines`].filter(Boolean).join(" · ");
  if (meta) text += theme.fg("dim", ` (${meta})`);
  if (details?.truncation?.truncated) text += theme.fg("warning", " [truncated]");

  if (options.expanded) {
    const all = output.split("\n");
    const hidden = all.length - BASH_HEAD - BASH_TAIL;
    const head = hidden > 0 ? all.slice(0, BASH_HEAD) : all;
    const tail = hidden > 0 ? all.slice(-BASH_TAIL) : [];
    for (const line of head) text += `\n${theme.fg("dim", line)}`;
    if (hidden > 0) text += `\n${theme.fg("muted", `... ${hidden} more lines`)}`;
    for (const line of tail) text += `\n${theme.fg("dim", line)}`;
  }
  return new Text(text, 0, 0);
}

function editExpanded(result: ToolResult, options: RenderResultOptions, theme: Theme, context: RenderContext): Component {
  if (options.isPartial) return new Text(theme.fg("warning", "Editing..."), 0, 0);

  const output = contentText(result.content);
  if (context.isError) return new Text(theme.fg("error", firstLine(output)), 0, 0);

  const details = result.details as EditToolDetails | undefined;
  if (!details?.diff) return new Text(theme.fg("success", "Applied"), 0, 0);

  const diffLines = details.diff.split("\n");
  const { additions, removals } = diffStats(details.diff);
  let text = theme.fg("success", `+${additions}`) + theme.fg("dim", " / ") + theme.fg("error", `-${removals}`);

  if (options.expanded) {
    for (const line of diffLines.slice(0, DIFF_PREVIEW)) {
      let color: "success" | "error" | "dim" = "dim";
      if (line.startsWith("+") && !line.startsWith("+++")) color = "success";
      else if (line.startsWith("-") && !line.startsWith("---")) color = "error";
      text += `\n${theme.fg(color, line)}`;
    }
    if (diffLines.length > DIFF_PREVIEW) {
      text += `\n${theme.fg("muted", `... ${diffLines.length - DIFF_PREVIEW} more diff lines`)}`;
    }
  }
  return new Text(text, 0, 0);
}

function writeExpanded(result: ToolResult, options: RenderResultOptions, theme: Theme, context: RenderContext): Component {
  if (options.isPartial) return new Text(theme.fg("warning", "Writing..."), 0, 0);

  const output = contentText(result.content);
  if (context.isError) return new Text(theme.fg("error", firstLine(output)), 0, 0);

  const lines = writtenLines(context);
  let text = theme.fg("success", `${lines.length} lines written`);
  if (options.expanded) {
    for (const line of lines.slice(0, PREVIEW_LINES)) {
      text += `\n${theme.fg("dim", line)}`;
    }
    if (lines.length > PREVIEW_LINES) {
      text += `\n${theme.fg("muted", `... ${lines.length - PREVIEW_LINES} more lines`)}`;
    }
  }
  return new Text(text, 0, 0);
}

// ---------------------------------------------------------------- extension

/** The expanded card's call line for read (the collapsed row uses the plain summary). */
function readCallCard(args: { path: string; offset?: number; limit?: number }, theme: Theme): Component {
  const parts: string[] = [];
  if (args.offset) parts.push(`offset=${args.offset}`);
  if (args.limit) parts.push(`limit=${args.limit}`);
  let text = theme.fg("toolTitle", theme.bold("read ")) + theme.fg("accent", args.path);
  if (parts.length) text += theme.fg("dim", ` (${parts.join(", ")})`);
  return new Text(text, 0, 0);
}

export default function (pi: ExtensionAPI) {
  const cwd = process.cwd();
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

  // --- read: path + offset/limit on the call; line count, image or truncation on the result
  pi.registerTool({
    ...createReadToolDefinition(cwd),
    renderShell: "self",

    renderCall(args, theme, context) {
      const row = rowState(context);
      if (context.executionStarted) row.startedAt ??= Date.now();
      if (context.expanded) return expandedCallCard(theme, context, row, readCallCard(args, theme));
      return flatCallRow(theme, context, running, { label: "read", detail: args.path });
    },

    renderResult(result, options, theme, context) {
      const row = rowState(context);
      const partial = options.isPartial && !context.isError;
      if (!partial) stopRowPulse(row);
      stashSummary(context, theme, options.isPartial, readSummary(result, context));
      if (!options.expanded) return stableLines(() => [], theme);
      return expandedResultCard(theme, context, row, readExpanded(result, options, theme, context));
    },
  });

  // --- grep: pattern (+ glob/path); match count and a few file:line hits, more when expanded
  pi.registerTool({
    ...createGrepToolDefinition(cwd),
    renderShell: "self",

    renderCall(args, theme, context) {
      const row = rowState(context);
      if (context.executionStarted) row.startedAt ??= Date.now();
      if (context.expanded) {
        let text = theme.fg("toolTitle", theme.bold("grep ")) + theme.fg("accent", singleLine(args.pattern, COMMAND_WIDTH));
        if (args.glob) text += theme.fg("dim", ` --glob ${args.glob}`);
        if (args.path) text += theme.fg("muted", ` in ${args.path}`);
        return expandedCallCard(theme, context, row, new Text(text, 0, 0));
      }
      return flatCallRow(theme, context, running, { label: "grep", detail: singleLine(args.pattern, COMMAND_WIDTH) });
    },

    renderResult(result, options, theme, context) {
      const row = rowState(context);
      const partial = options.isPartial && !context.isError;
      if (!partial) stopRowPulse(row);
      stashSummary(context, theme, options.isPartial, grepSummary(result, context));
      if (!options.expanded) return stableLines(() => [], theme);
      return expandedResultCard(theme, context, row, grepExpanded(result, options, theme, context));
    },
  });

  // --- find: pattern (+ path); file count with samples, listed when expanded
  pi.registerTool({
    ...createFindToolDefinition(cwd),
    renderShell: "self",

    renderCall(args, theme, context) {
      const row = rowState(context);
      if (context.executionStarted) row.startedAt ??= Date.now();
      if (context.expanded) {
        let text = theme.fg("toolTitle", theme.bold("find ")) + theme.fg("accent", args.pattern);
        if (args.path) text += theme.fg("muted", ` in ${args.path}`);
        return expandedCallCard(theme, context, row, new Text(text, 0, 0));
      }
      return flatCallRow(theme, context, running, { label: "find", detail: args.pattern });
    },

    renderResult(result, options, theme, context) {
      const row = rowState(context);
      const partial = options.isPartial && !context.isError;
      if (!partial) stopRowPulse(row);
      stashSummary(context, theme, options.isPartial, findSummary(result, context));
      if (!options.expanded) return stableLines(() => [], theme);
      return expandedResultCard(theme, context, row, findExpanded(result, options, theme, context));
    },
  });

  // --- ls: path; entry count with dirs/files breakdown, listed when expanded
  pi.registerTool({
    ...createLsToolDefinition(cwd),
    renderShell: "self",

    renderCall(args, theme, context) {
      const row = rowState(context);
      if (context.executionStarted) row.startedAt ??= Date.now();
      const path = args.path ?? ".";
      if (context.expanded) {
        return expandedCallCard(theme, context, row,
          new Text(theme.fg("toolTitle", theme.bold("ls ")) + theme.fg("accent", path), 0, 0));
      }
      return flatCallRow(theme, context, running, { label: "ls", detail: path });
    },

    renderResult(result, options, theme, context) {
      const row = rowState(context);
      const partial = options.isPartial && !context.isError;
      if (!partial) stopRowPulse(row);
      stashSummary(context, theme, options.isPartial, lsSummary(result, context));
      if (!options.expanded) return stableLines(() => [], theme);
      return expandedResultCard(theme, context, row, lsExpanded(result, options, theme, context));
    },
  });

  // --- bash: single-line command; exit code, duration and line count; head/tail of output when expanded
  pi.registerTool({
    ...createBashToolDefinition(cwd),
    renderShell: "self",

    renderCall(args, theme, context) {
      const row = rowState(context);
      if (context.executionStarted) row.startedAt ??= Date.now();
      if (context.expanded) {
        let text = theme.fg("toolTitle", theme.bold("bash ")) + theme.fg("accent", singleLine(args.command, COMMAND_WIDTH));
        if (args.timeout) text += theme.fg("dim", ` (timeout: ${args.timeout}s)`);
        return expandedCallCard(theme, context, row, new Text(text, 0, 0));
      }
      return flatCallRow(theme, context, running, { label: "bash", detail: singleLine(args.command, COMMAND_WIDTH) });
    },

    renderResult(result, options, theme, context) {
      const row = rowState(context);
      const partial = options.isPartial && !context.isError;
      if (!partial) stopRowPulse(row);
      stashSummary(context, theme, options.isPartial, bashSummary(result, context));
      if (!options.expanded) return stableLines(() => [], theme);
      return expandedResultCard(theme, context, row, bashExpanded(result, options, theme, context));
    },
  });

  // --- edit: path; +n/-n diff stats, diff preview when expanded
  pi.registerTool({
    ...createEditToolDefinition(cwd),
    renderShell: "self",

    renderCall(args, theme, context) {
      const row = rowState(context);
      if (context.executionStarted) row.startedAt ??= Date.now();
      if (context.expanded) {
        return expandedCallCard(theme, context, row,
          new Text(theme.fg("toolTitle", theme.bold("edit ")) + theme.fg("accent", args.path), 0, 0));
      }
      return flatCallRow(theme, context, running, { label: "edit", detail: args.path });
    },

    renderResult(result, options, theme, context) {
      const row = rowState(context);
      const partial = options.isPartial && !context.isError;
      if (!partial) stopRowPulse(row);
      stashSummary(context, theme, options.isPartial, editSummary(result, context));
      if (!options.expanded) return stableLines(() => [], theme);
      return expandedResultCard(theme, context, row, editExpanded(result, options, theme, context));
    },
  });

  // --- write: path; line count written, content preview when expanded
  pi.registerTool({
    ...createWriteToolDefinition(cwd),
    renderShell: "self",

    renderCall(args, theme, context) {
      const row = rowState(context);
      if (context.executionStarted) row.startedAt ??= Date.now();
      if (context.expanded) {
        return expandedCallCard(theme, context, row,
          new Text(theme.fg("toolTitle", theme.bold("write ")) + theme.fg("accent", args.path), 0, 0));
      }
      return flatCallRow(theme, context, running, { label: "write", detail: args.path });
    },

    renderResult(result, options, theme, context) {
      const row = rowState(context);
      const partial = options.isPartial && !context.isError;
      if (!partial) stopRowPulse(row);
      stashSummary(context, theme, options.isPartial, writeSummary(result, context));
      if (!options.expanded) return stableLines(() => [], theme);
      return expandedResultCard(theme, context, row, writeExpanded(result, options, theme, context));
    },
  });
}
