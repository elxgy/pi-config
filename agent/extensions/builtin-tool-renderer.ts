/**
 * builtin-tool-renderer — compact display for pi's built-in file/shell tools.
 *
 * Re-registers read/grep/find/ls/bash/edit/write under the same names and
 * delegates execution to the original definitions (create*ToolDefinition);
 * only renderCall/renderResult are replaced. pi-subagents selects tools by
 * name, so re-registration keeps them visible to subagents. Execute resolves
 * paths against ctx.cwd, so the captured cwd is only a fallback.
 */

import type {
  BashToolDetails,
  EditToolDetails,
  ExtensionAPI,
  FindToolDetails,
  GrepToolDetails,
  LsToolDetails,
  ReadToolDetails,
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
import { Text } from "@earendil-works/pi-tui";

// ---------------------------------------------------------------- helpers

const GREP_MATCH_LINE = /^(.+?):(\d+): /;

// Display caps. Collapsed rows stay one or two lines; expanded views cap here.
const PREVIEW_LINES = 15;
const GREP_HITS_COLLAPSED = 3;
const FIND_SAMPLES = 3;
const LS_PREVIEW = 30;
const DIFF_PREVIEW = 30;
const BASH_HEAD = 10;
const BASH_TAIL = 5;
const COMMAND_WIDTH = 80;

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

// ---------------------------------------------------------------- extension

export default function (pi: ExtensionAPI) {
  const cwd = process.cwd();

  // --- read: path + offset/limit on the call; line count, image or truncation on the result
  pi.registerTool({
    ...createReadToolDefinition(cwd),

    renderCall(args, theme, _context) {
      let text = theme.fg("toolTitle", theme.bold("read ")) + theme.fg("accent", args.path);
      if (args.offset || args.limit) {
        const parts: string[] = [];
        if (args.offset) parts.push(`offset=${args.offset}`);
        if (args.limit) parts.push(`limit=${args.limit}`);
        text += theme.fg("dim", ` (${parts.join(", ")})`);
      }
      return new Text(text, 0, 0);
    },

    renderResult(result, { expanded, isPartial }, theme, context) {
      if (isPartial) return new Text(theme.fg("warning", "Reading..."), 0, 0);

      const content = result.content[0];
      if (content?.type === "image") {
        return new Text(theme.fg("success", "Image loaded"), 0, 0);
      }
      const output = contentText(result.content);
      if (content?.type !== "text") return new Text(theme.fg("error", "No content"), 0, 0);
      if (context.isError) return new Text(theme.fg("error", firstLine(output)), 0, 0);

      const details = result.details as ReadToolDetails | undefined;
      const lines = output.split("\n");
      let text = theme.fg("success", `${lines.length} lines`);
      if (details?.truncation?.truncated) {
        text += theme.fg("warning", ` (truncated from ${details.truncation.totalLines})`);
      }
      if (expanded) {
        for (const line of lines.slice(0, PREVIEW_LINES)) {
          text += `\n${theme.fg("dim", line)}`;
        }
        if (lines.length > PREVIEW_LINES) {
          text += `\n${theme.fg("muted", `... ${lines.length - PREVIEW_LINES} more lines`)}`;
        }
      }
      return new Text(text, 0, 0);
    },
  });

  // --- grep: pattern (+ glob/path); match count and a few file:line hits, more when expanded
  pi.registerTool({
    ...createGrepToolDefinition(cwd),

    renderCall(args, theme, _context) {
      let text = theme.fg("toolTitle", theme.bold("grep ")) + theme.fg("accent", singleLine(args.pattern, COMMAND_WIDTH));
      if (args.glob) text += theme.fg("dim", ` --glob ${args.glob}`);
      if (args.path) text += theme.fg("muted", ` in ${args.path}`);
      return new Text(text, 0, 0);
    },

    renderResult(result, { expanded, isPartial }, theme, context) {
      if (isPartial) return new Text(theme.fg("warning", "Searching..."), 0, 0);

      const output = contentText(result.content);
      if (context.isError) return new Text(theme.fg("error", firstLine(output)), 0, 0);
      if (!output.trim() || output.startsWith("No matches")) {
        return new Text(theme.fg("dim", "No matches"), 0, 0);
      }

      const details = result.details as GrepToolDetails | undefined;
      const hits = grepMatchLines(output);
      const files = grepFiles(hits);
      const shown = expanded ? PREVIEW_LINES : GREP_HITS_COLLAPSED;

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
    },
  });

  // --- find: pattern (+ path); file count with samples, listed when expanded
  pi.registerTool({
    ...createFindToolDefinition(cwd),

    renderCall(args, theme, _context) {
      let text = theme.fg("toolTitle", theme.bold("find ")) + theme.fg("accent", args.pattern);
      if (args.path) text += theme.fg("muted", ` in ${args.path}`);
      return new Text(text, 0, 0);
    },

    renderResult(result, { expanded, isPartial }, theme, context) {
      if (isPartial) return new Text(theme.fg("warning", "Finding..."), 0, 0);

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

      if (expanded) {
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
    },
  });

  // --- ls: path; entry count with dirs/files breakdown, listed when expanded
  pi.registerTool({
    ...createLsToolDefinition(cwd),

    renderCall(args, theme, _context) {
      const path = args.path ?? ".";
      return new Text(theme.fg("toolTitle", theme.bold("ls ")) + theme.fg("accent", path), 0, 0);
    },

    renderResult(result, { expanded, isPartial }, theme, context) {
      if (isPartial) return new Text(theme.fg("warning", "Listing..."), 0, 0);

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

      if (expanded) {
        for (const entry of entries.slice(0, LS_PREVIEW)) {
          text += `\n${theme.fg("dim", entry)}`;
        }
        if (entries.length > LS_PREVIEW) {
          text += `\n${theme.fg("muted", `... ${entries.length - LS_PREVIEW} more`)}`;
        }
      }
      return new Text(text, 0, 0);
    },
  });

  // --- bash: single-line command; exit code, duration and line count; head/tail of output when expanded
  pi.registerTool({
    ...createBashToolDefinition(cwd),

    renderCall(args, theme, _context) {
      let text = theme.fg("toolTitle", theme.bold("bash ")) + theme.fg("accent", singleLine(args.command, COMMAND_WIDTH));
      if (args.timeout) text += theme.fg("dim", ` (timeout: ${args.timeout}s)`);
      return new Text(text, 0, 0);
    },

    renderResult(result, { expanded, isPartial }, theme, context) {
      if (isPartial) return new Text(theme.fg("warning", "Running..."), 0, 0);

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

      if (expanded) {
        const all = output.split("\n");
        const hidden = all.length - BASH_HEAD - BASH_TAIL;
        const head = hidden > 0 ? all.slice(0, BASH_HEAD) : all;
        const tail = hidden > 0 ? all.slice(-BASH_TAIL) : [];
        for (const line of head) text += `\n${theme.fg("dim", line)}`;
        if (hidden > 0) text += `\n${theme.fg("muted", `... ${hidden} more lines`)}`;
        for (const line of tail) text += `\n${theme.fg("dim", line)}`;
      }
      return new Text(text, 0, 0);
    },
  });

  // --- edit: path; +n/-n diff stats, diff preview when expanded
  pi.registerTool({
    ...createEditToolDefinition(cwd),

    renderCall(args, theme, _context) {
      return new Text(theme.fg("toolTitle", theme.bold("edit ")) + theme.fg("accent", args.path), 0, 0);
    },

    renderResult(result, { expanded, isPartial }, theme, context) {
      if (isPartial) return new Text(theme.fg("warning", "Editing..."), 0, 0);

      const output = contentText(result.content);
      if (context.isError) return new Text(theme.fg("error", firstLine(output)), 0, 0);

      const details = result.details as EditToolDetails | undefined;
      if (!details?.diff) return new Text(theme.fg("success", "Applied"), 0, 0);

      const diffLines = details.diff.split("\n");
      const { additions, removals } = diffStats(details.diff);
      let text = theme.fg("success", `+${additions}`) + theme.fg("dim", " / ") + theme.fg("error", `-${removals}`);

      if (expanded) {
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
    },
  });

  // --- write: path; line count written, content preview when expanded
  pi.registerTool({
    ...createWriteToolDefinition(cwd),

    renderCall(args, theme, _context) {
      return new Text(theme.fg("toolTitle", theme.bold("write ")) + theme.fg("accent", args.path), 0, 0);
    },

    renderResult(result, { expanded, isPartial }, theme, context) {
      if (isPartial) return new Text(theme.fg("warning", "Writing..."), 0, 0);

      const output = contentText(result.content);
      if (context.isError) return new Text(theme.fg("error", firstLine(output)), 0, 0);

      const written = context.args?.content ?? "";
      const lines = written ? written.split("\n") : [];
      let text = theme.fg("success", `${lines.length} lines written`);
      if (expanded) {
        for (const line of lines.slice(0, PREVIEW_LINES)) {
          text += `\n${theme.fg("dim", line)}`;
        }
        if (lines.length > PREVIEW_LINES) {
          text += `\n${theme.fg("muted", `... ${lines.length - PREVIEW_LINES} more lines`)}`;
        }
      }
      return new Text(text, 0, 0);
    },
  });
}


