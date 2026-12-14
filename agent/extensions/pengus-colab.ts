import { getAgentDir, type ExtensionAPI, type ExtensionContext, type ExtensionToolContext, type Theme } from "@earendil-works/pi-coding-agent";
import { backgroundAnsi, matchesKey, stripTerminalSequences, truncateToWidth, visibleWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import { mkdtemp, readFile, writeFile, rm, rename } from "node:fs/promises";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { Type } from "typebox";
import { modalHeight, MODAL_OPTIONS, SHELL_MODAL } from "./pengus-ui/modal.ts";

const GPU_TYPES = ["T4", "L4", "G4", "H100", "A100"] as const;
const TPU_TYPES = ["V5E1", "V6E1"] as const;
const accelerators = {
  gpu: Type.Optional(Type.Union(GPU_TYPES.map((value) => Type.Literal(value)))),
  tpu: Type.Optional(Type.Union(TPU_TYPES.map((value) => Type.Literal(value)))),
};
const sessionName = Type.Optional(Type.String({ minLength: 1, maxLength: 80, description: "Colab session name" }));
const idleTimeout = Type.Optional(Type.Number({ minimum: 0, maximum: 3600, description: "Remote idle timeout in seconds. Zero disables it." }));
const cliEnv = { ...process.env, PATH: [join(homedir(), ".local", "bin"), process.env.PATH].filter(Boolean).join(delimiter),
  NO_COLOR: "1", TERM: "dumb" };
const exec = promisify(execFile);
type CmdResult = { output: string; exitCode: number };
type RunCtx = ExtensionContext | ExtensionToolContext;

type SessionRec = {
  name: string;
  accelerator: string;
  owner: string;
  createdAt: number;
  lastActivity: number;
  status: "running" | "stopped";
};
type ColabState = { sessions: Record<string, SessionRec> };

const statePath = () => join(getAgentDir(), "colab-state.json");
const clean = (text: string) => stripTerminalSequences(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
let pendingWrite: Promise<unknown> = Promise.resolve();

async function readState(): Promise<ColabState> {
  const sessions: Record<string, SessionRec> = Object.create(null);
  try {
    const data = JSON.parse(await readFile(statePath(), "utf8")) as Partial<ColabState>;
    for (const rec of Object.values(data.sessions ?? {})) {
      if (rec && typeof rec.name === "string" && typeof rec.accelerator === "string" && typeof rec.owner === "string"
        && Number.isFinite(rec.createdAt) && Number.isFinite(rec.lastActivity)
        && (rec.status === "running" || rec.status === "stopped")) sessions[rec.name] = rec;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return { sessions };
}

function mutateState(fn: (state: ColabState) => void): Promise<ColabState> {
  const operation = pendingWrite.then(async () => {
    const path = statePath();
    const temporary = `${path}.${randomUUID()}.tmp`;
    const state = await readState();
    fn(state);
    try {
      await writeFile(temporary, JSON.stringify(state, null, 2), { mode: 0o600, flag: "wx" });
      await rename(temporary, path);
    } finally {
      await rm(temporary, { force: true });
    }
    return state;
  });
  pendingWrite = operation.catch(() => {});
  return operation;
}

function ownerLabel(ctx: ExtensionContext): string {
  return ctx.sessionManager.getSessionId()?.slice(0, 8) ?? "cli";
}

async function trackSession(ctx: ExtensionContext, name: string, accelerator: string, status: SessionRec["status"]): Promise<void> {
  const now = Date.now();
  await mutateState((state) => {
    const existing = state.sessions[name];
    state.sessions[name] = {
      name,
      accelerator,
      owner: existing?.owner ?? ownerLabel(ctx),
      createdAt: existing?.createdAt ?? now,
      lastActivity: now,
      status,
    };
  });
  await refreshIndicator();
}

async function touchSession(name: string): Promise<void> {
  await mutateState((state) => {
    const rec = state.sessions[name];
    if (rec) {
      rec.lastActivity = Date.now();
      rec.status = "running";
    }
  });
  await refreshIndicator();
}

async function syncServer(ctx: RunCtx, signal?: AbortSignal): Promise<ColabState> {
  const listing = await run(ctx, ["sessions"], 60, signal);
  return reconcileListing(listing);
}

async function reconcileListing(listing: CmdResult): Promise<ColabState> {
  if (listing.exitCode !== 0) throw new Error(listing.output || "Could not list Colab sessions.");
  const names = new Map<string, string>();
  let recognized = /No active sessions found on server\./i.test(listing.output);
  for (const line of listing.output.split("\n")) {
    const match = /^\s*\[([^\]]+)\] \S+ \| Hardware: ([^|]+)/.exec(line);
    if (!match) continue;
    recognized = true;
    if (match[1] !== "?") names.set(match[1], match[2].trim());
  }
  if (!recognized) throw new Error("Colab returned an unrecognized session list.");
  const now = Date.now();
  return mutateState((state) => {
    for (const rec of Object.values(state.sessions)) {
      rec.status = names.has(rec.name) ? "running" : "stopped";
    }
    for (const [name, accelerator] of names) {
      state.sessions[name] ??= { name, accelerator, owner: "cli", createdAt: now, lastActivity: now, status: "running" };
    }
  });
}

let indicatorUi: ExtensionContext["ui"] | undefined;
let indicatorTimer: ReturnType<typeof setInterval> | undefined;

function agoLabel(ts: number): string {
  const secs = Math.max(0, (Date.now() - ts) / 1000);
  return secs < 60 ? `${Math.floor(secs)}s` : secs < 3600 ? `${Math.floor(secs / 60)}m` : `${Math.floor(secs / 3600)}h`;
}

async function refreshIndicator(): Promise<void> {
  const ui = indicatorUi;
  if (!ui) return;
  let running: SessionRec[];
  try {
    running = Object.values((await readState()).sessions).filter((rec) => rec.status === "running");
  } catch {
    return;
  }
  if (ui !== indicatorUi) return;
  const first = running[0];
  ui.setStatus("pengus-colab", first
    ? `Colab · ${clean(first.name)} · ${clean(first.accelerator)} · ${agoLabel(first.lastActivity)}${running.length > 1 ? ` · +${running.length - 1}` : ""}`
    : undefined);
}

function quote(arg: string): string {
  return "'" + arg.split("'").join("'\"'\"'") + "'";
}

function cleanResult(output: string, exitCode: number): CmdResult {
  const text = clean(output).trim();
  if (/To authorize colab-cli|Enter the authorization code:/i.test(text)) {
    return { output: "Colab sign-in required. Run colab_setup in an interactive Pi session.", exitCode: 1 };
  }
  return { output: text, exitCode };
}

async function run(ctx: RunCtx, args: string[], timeout?: number, signal?: AbortSignal): Promise<CmdResult> {
  if ("executeTool" in ctx) {
    if (!ctx.tools.some((tool) => tool.name === "bash")) {
      return { output: "The Colab tools require Bash in this Pi session.", exitCode: 1 };
    }
    const command = `export PATH="$HOME/.local/bin:$PATH"; NO_COLOR=1 TERM=dumb colab ${args.map(quote).join(" ")}`;
    const { result, isError } = await ctx.executeTool("bash", { command, timeout }, { signal });
    const value = result.structuredContent;
    const data = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
    const text = result.content.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n");
    return cleanResult(args[0] === "sessions" && data?.truncated !== true && typeof data?.output === "string" ? data.output : text,
      typeof data?.exit_code === "number" ? data.exit_code : isError ? 1 : 0);
  }
  try {
    const { stdout, stderr } = await exec("colab", args, { cwd: ctx.cwd, env: cliEnv, signal, timeout: timeout ? timeout * 1000 : undefined });
    return cleanResult(stdout || stderr, 0);
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; code?: unknown; message?: string };
    return cleanResult([err.stdout, err.stderr].filter(Boolean).join("\n") || err.message || "Colab failed.",
      typeof err.code === "number" ? err.code : 1);
  }
}

const text = (content: string, isError = false) => ({ content: [{ type: "text" as const, text: content }], details: {}, isError });
const sessionArgs = (name?: string) => name ? [`--session=${name}`] : [];
const acceleratorArgs = ({ gpu, tpu }: { gpu?: string; tpu?: string }) => gpu ? ["--gpu", gpu] : tpu ? ["--tpu", tpu] : [];

async function ensureCli(ctx: RunCtx, signal?: AbortSignal): Promise<boolean> {
  if ((await run(ctx, ["--help"], 10, signal)).exitCode === 0) return true;
  if (signal?.aborted) return false;
  for (const bin of ["uv", "pipx"]) {
    try {
      await exec(bin, bin === "uv" ? ["tool", "install", "google-colab-cli"] : ["install", "google-colab-cli"],
        { cwd: ctx.cwd, env: cliEnv, timeout: 600_000, signal });
      return (await run(ctx, ["--help"], 10, signal)).exitCode === 0;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return false;
}

function authorize(ctx: RunCtx, signal?: AbortSignal): Promise<CmdResult> {
  if (!ctx.hasUI || signal?.aborted) {
    return Promise.resolve({ output: "Run colab_setup in an interactive Pi session to sign in.", exitCode: 1 });
  }
  return new Promise((resolve) => {
    const child = spawn("colab", ["usage"], { cwd: ctx.cwd, env: cliEnv, stdio: "pipe", signal, timeout: 330_000 });
    let output = "";
    let awaitingCode = false;
    let resultMessage: string | undefined;
    const prompt = (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-64 * 1024);
      if (awaitingCode) return;
      const url = output.match(/https:\/\/accounts\.google\.com\/[^\s]+(?=\s)/)?.[0];
      if (!url) return;
      awaitingCode = true;
      void ctx.ui.input(`Colab sign-in\n${url}\nPaste the authorization code`, "", { timeout: 300_000 })
        .then((code) => {
          if (child.exitCode !== null || child.signalCode || child.stdin.destroyed) return;
          if (code?.trim()) child.stdin.end(code.trim() + "\n");
          else { resultMessage = "Colab sign-in cancelled."; child.kill(); }
        }).catch(() => { resultMessage = "Colab sign-in prompt failed."; child.kill(); });
    };
    child.stdin.on("error", () => {});
    child.stdout.on("data", prompt);
    child.stderr.on("data", prompt);
    child.on("error", (error) => { resultMessage = error.message; });
    child.on("close", (code) => {
      if (resultMessage) resolve({ output: resultMessage, exitCode: 1 });
      else if (awaitingCode) resolve({ output: code === 0 ? "Colab sign-in complete." : "Colab sign-in failed. Run colab_setup to retry.", exitCode: code ?? 1 });
      else resolve(cleanResult(output, code ?? 1));
    });
  });
}

// ---- /colab-sessions modal ----------------------------------------------------------

type SessionsActions = {
  stop: (name: string) => Promise<void>;
  refresh: () => Promise<SessionRec[]>;
};

class ColabSessionsView implements Component {
  readonly [SHELL_MODAL] = true;
  private rows: SessionRec[];
  private selected = 0;
  private note = "";
  private busy = false;
  private closed = false;

  constructor(
    private readonly tui: TUI,
    private readonly theme: Theme,
    private readonly done: () => void,
    initial: SessionRec[],
    private readonly actions: SessionsActions,
  ) {
    this.rows = initial;
    this.reload();
  }

  invalidate(): void {}

  dispose(): void { this.closed = true; }

  private move(delta: number): void {
    if (!this.rows.length) return;
    this.selected = (this.selected + delta + this.rows.length) % this.rows.length;
    this.tui.requestRender();
  }

  private async act(fn: () => Promise<void>): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.note = "";
    this.tui.requestRender();
    try {
      await fn();
    } catch (error) {
      this.note = String(error);
    } finally {
      this.busy = false;
      if (!this.closed) this.tui.requestRender();
    }
  }

  private reload(): void {
    void this.act(async () => {
      const selected = this.rows[this.selected]?.name;
      this.rows = await this.actions.refresh();
      this.selected = Math.max(0, this.rows.findIndex((row) => row.name === selected));
    });
  }

  handleInput(data: string): void {
    if (data === "j" || matchesKey(data, "down")) this.move(1);
    else if (data === "k" || matchesKey(data, "up")) this.move(-1);
    else if (data === "s") {
      const rec = this.rows[this.selected];
      if (rec?.status === "running") void this.act(async () => {
        await this.actions.stop(rec.name);
        this.rows = this.rows.map((row) => row.name === rec.name ? { ...row, status: "stopped" } : row);
      });
    } else if (data === "r") {
      this.reload();
    } else if (data === "q" || matchesKey(data, "escape")) this.done();
  }

  render(width: number): readonly string[] {
    const lineLimit = modalHeight(this.tui.terminal.rows);
    const rows: string[] = [];
    const showNotice = Boolean(this.busy || this.note);
    const capacity = Math.max(0, lineLimit - 3 - Number(showNotice && lineLimit > 3));
    const start = Math.max(0, Math.min(this.selected - Math.floor(capacity / 2), this.rows.length - capacity));
    if (!this.rows.length && capacity > 0) rows.push(this.theme.fg("dim", "  No tracked Colab runtimes."));
    this.rows.slice(start, start + capacity).forEach((rec, offset) => {
      const selected = start + offset === this.selected;
      const status = rec.status === "running" ? this.theme.fg("success", "● Running") : this.theme.fg("dim", "○ Stopped");
      const name = truncateToWidth(clean(rec.name), Math.max(4, width - 29), "…");
      rows.push(` ${selected ? this.theme.fg("accent", "▏") : " "} ${selected ? this.theme.fg("accent", this.theme.bold(name)) : name}  ${status}  ${clean(rec.accelerator)}  ${this.theme.fg("dim", agoLabel(rec.lastActivity))}`);
    });
    if (showNotice && lineLimit > 3) rows.push(this.theme.fg(this.busy ? "accent" : "warning",
      this.busy ? "  Working…" : `  ${clean(this.note).split("\n")[0]}`));
    if (lineLimit > 2) rows.push(this.theme.fg("dim", "  ↑↓ · s stop · r refresh · esc close"));
    const body = rows.slice(0, Math.max(0, lineLimit - 2));
    return this.box(`Colab runtimes (${this.rows.length})`, body, width).slice(0, lineLimit);
  }

  private box(title: string, bodyRows: string[], width: number): string[] {
    const theme = this.theme;
    const edge = (text: string) => theme.fg("borderAccent", text);
    if (width < 2) return [truncateToWidth(title, width, "")];
    const titleText = truncateToWidth(` ${title} `, width - 2, "…");
    const out: string[] = [
      edge("┌") + theme.fg("text", theme.bold(titleText)) + edge("─".repeat(Math.max(0, width - 2 - visibleWidth(titleText)))) + edge("┐"),
    ];
    const bg = backgroundAnsi(theme.colors.userMessageBg, theme.getColorMode());
    for (const row of bodyRows) {
      const line = truncateToWidth(row, width - 2, "…", true);
      out.push(edge("│") + bg + line.replace(/\x1b\[(?:0?|49)m/g, (reset) => reset + bg) + "\x1b[49m" + edge("│"));
    }
    out.push(edge("└") + edge("─".repeat(Math.max(0, width - 2))) + edge("┘"));
    return out;
  }
}

function sortedSessions(state: ColabState): SessionRec[] {
  return Object.values(state.sessions).sort((a, b) =>
    Number(b.status === "running") - Number(a.status === "running")
    || b.lastActivity - a.lastActivity || a.name.localeCompare(b.name));
}

async function stopSessions(ctx: RunCtx, session?: string, all?: boolean, signal?: AbortSignal) {
  const stopped = await run(ctx, ["stop", ...(all ? ["--all"] : sessionArgs(session))], 120, signal);
  if (stopped.exitCode === 0) {
    try {
      await mutateState((state) => {
        for (const rec of Object.values(state.sessions)) {
          if (all || rec.name === session) rec.status = "stopped";
        }
      });
      await refreshIndicator();
    } catch {
      stopped.output = [stopped.output, "Colab stopped the runtime, but Pi could not update its local list."].filter(Boolean).join("\n");
    }
  }
  return stopped;
}

export default function pengusColab(pi: ExtensionAPI): void {
  pi.on("session_start", async (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    indicatorUi = ctx.ui;
    await refreshIndicator();
    indicatorTimer ??= setInterval(() => void refreshIndicator(), 60_000);
    indicatorTimer.unref?.();
  });
  pi.on("session_shutdown", () => {
    if (indicatorTimer) clearInterval(indicatorTimer);
    indicatorTimer = undefined;
    indicatorUi?.setStatus("pengus-colab", undefined);
    indicatorUi = undefined;
  });

  pi.registerTool({
    name: "colab_setup",
    label: "Colab setup",
    description: "Install the official Colab CLI if needed, sign in interactively, and list Colab usage and runtimes.",
    parameters: Type.Object({}, { additionalProperties: false }),
    async execute(_id, _args, signal, _onUpdate, ctx) {
      try {
        if (!(await ensureCli(ctx, signal))) return text("Could not install google-colab-cli with uv or pipx.", true);
        let usage = await run(ctx, ["usage"], 60, signal);
        if (usage.exitCode !== 0 && usage.output.startsWith("Colab sign-in required.")) {
          const auth = await authorize(ctx, signal);
          if (auth.exitCode !== 0) return text(auth.output, true);
          usage = await run(ctx, ["usage"], 60, signal);
        }
        const listing = await run(ctx, ["sessions"], 60, signal);
        if (listing.exitCode === 0) await reconcileListing(listing);
        await refreshIndicator();
        return text([usage.output, listing.output].filter(Boolean).join("\n\n"), usage.exitCode !== 0 || listing.exitCode !== 0);
      } catch (error) {
        return text(clean(String(error)), true);
      }
    },
  });

  pi.registerTool({
    name: "colab_new",
    label: "Colab new runtime",
    description: "Provision a named Colab CPU, GPU, or TPU runtime. Optionally mount Drive.",
    parameters: Type.Object({
      name: sessionName,
      ...accelerators,
      high_mem: Type.Optional(Type.Boolean({ description: "Request high RAM where supported" })),
      drive: Type.Optional(Type.Boolean({ description: "Mount Google Drive after creation" })),
    }, { additionalProperties: false }),
    async execute(_id, args, signal, _onUpdate, ctx) {
      if (args.gpu && args.tpu) return text("Choose either a GPU or a TPU.", true);
      const name = args.name ?? `pi-${randomUUID().slice(0, 8)}`;
      const created = await run(ctx, ["new", ...sessionArgs(name), ...acceleratorArgs(args), ...(args.high_mem ? ["--high-mem"] : [])], 300, signal);
      if (created.exitCode !== 0) return text(created.output, true);
      let note = "";
      try { await trackSession(ctx, name, args.gpu ?? args.tpu ?? "CPU", "running"); }
      catch { note = "The runtime was created, but Pi could not update its local runtime list."; }
      if (!args.drive) return text([created.output, note].filter(Boolean).join("\n"));
      const drive = await run(ctx, ["drivemount", ...sessionArgs(name)], 660, signal);
      const status = drive.exitCode === 0 ? drive.output
        : `Drive mount failed for ${name}. The Colab runtime is still available.\n${drive.output}`;
      return text([created.output, note, status].filter(Boolean).join("\n\n"), drive.exitCode !== 0);
    },
  });

  pi.registerTool({
    name: "colab_exec",
    label: "Colab exec",
    description: "Execute inline Python or a local Python/notebook file on an existing Colab runtime.",
    parameters: Type.Object({
      code: Type.Optional(Type.String({ minLength: 1 })),
      file: Type.Optional(Type.String({ minLength: 1 })),
      session: sessionName,
      timeout: idleTimeout,
    }, { additionalProperties: false }),
    async execute(_id, args, signal, _onUpdate, ctx) {
      if (Boolean(args.code?.trim()) === Boolean(args.file?.trim())) return text("Provide exactly one of code or file.", true);
      let directory: string | undefined;
      try {
        let target: string;
        if (args.file) target = resolve(ctx.cwd, args.file);
        else {
          directory = await mkdtemp(join(tmpdir(), "pi-colab-"));
          target = join(directory, "snippet.py");
          await writeFile(target, args.code!, { mode: 0o600 });
        }
        const result = await run(ctx, ["exec", ...sessionArgs(args.session), "--file", target,
          ...(args.timeout === undefined ? [] : ["--timeout", String(args.timeout)])],
        args.timeout === 0 ? undefined : Math.max(300, (args.timeout ?? 30) * 10 + 120), signal);
        if (args.session && result.exitCode === 0) await touchSession(args.session).catch(() => {});
        return text(result.output, result.exitCode !== 0);
      } finally {
        if (directory) await rm(directory, { recursive: true, force: true });
      }
    },
  });

  pi.registerTool({
    name: "colab_stop",
    label: "Colab stop",
    description: "Terminate a Colab runtime and release its VM. The runtime's in-memory state is lost.",
    parameters: Type.Object({
      session: sessionName,
      all: Type.Optional(Type.Boolean({ description: "Terminate all active runtimes" })),
    }, { additionalProperties: false }),
    async execute(_id, args, signal, _onUpdate, ctx) {
      if (Boolean(args.session?.trim()) === Boolean(args.all)) return text("Provide a session name or all=true.", true);
      const stopped = await stopSessions(ctx, args.session, args.all, signal);
      return text(stopped.output, stopped.exitCode !== 0);
    },
  });

  pi.registerTool({
    name: "colab_files",
    label: "Colab files",
    description: "Transfer a file between the local project and a Colab runtime.",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("upload"), Type.Literal("download")]),
      local_path: Type.String({ minLength: 1 }),
      remote_path: Type.String({ minLength: 1 }),
      session: sessionName,
    }, { additionalProperties: false }),
    async execute(_id, args, signal, _onUpdate, ctx) {
      const local = resolve(ctx.cwd, args.local_path);
      const paths = args.action === "upload" ? [local, args.remote_path] : [args.remote_path, local];
      const moved = await run(ctx, [args.action, ...sessionArgs(args.session), "--", ...paths], 600, signal);
      if (args.session && moved.exitCode === 0) await touchSession(args.session).catch(() => {});
      return text(moved.output, moved.exitCode !== 0);
    },
  });

  pi.registerTool({
    name: "colab_run",
    label: "Colab run",
    description: "Run one local Python script on a fresh Colab runtime. The CLI releases the runtime when it finishes unless keep is set.",
    parameters: Type.Object({
      file: Type.String({ minLength: 1 }),
      ...accelerators,
      keep: Type.Optional(Type.Boolean()),
      timeout: idleTimeout,
    }, { additionalProperties: false }),
    async execute(_id, args, signal, _onUpdate, ctx) {
      if (args.gpu && args.tpu) return text("Choose either a GPU or a TPU.", true);
      const name = `pi-${randomUUID().slice(0, 8)}`;
      const ran = await run(ctx, ["run", ...sessionArgs(name), ...acceleratorArgs(args), ...(args.keep ? ["--keep"] : []),
        ...(args.timeout === undefined ? [] : ["--timeout", String(args.timeout)]), resolve(ctx.cwd, args.file)],
      args.timeout === 0 ? undefined : Math.max(600, (args.timeout ?? 30) * 10 + 300), signal);
      if (args.keep) await syncServer(ctx, signal).catch(() => {});
      await refreshIndicator();
      return text(ran.output, ran.exitCode !== 0);
    },
  });

  pi.registerCommand("colab-sessions", {
    description: "Browse and manage Colab runtimes",
    handler: async (_args, ctx) => {
      if (ctx.mode !== "tui") {
        try {
          const initial = sortedSessions(await syncServer(ctx));
          ctx.ui.notify(initial.map((rec) => `${clean(rec.name)} · ${clean(rec.accelerator)} · ${rec.status}`).join("\n")
            || "No tracked Colab runtimes.", "info");
        } catch (error) { ctx.ui.notify(clean(String(error)), "warning"); }
        return;
      }
      const initial = sortedSessions(await readState().catch((): ColabState => ({ sessions: {} })));
      await ctx.ui.custom<void>((tui, theme, _keybindings, done) => new ColabSessionsView(tui, theme, done, initial, {
        stop: async (name) => {
          const result = await stopSessions(ctx, name);
          if (result.exitCode !== 0) throw new Error(result.output || "Unable to stop the Colab runtime.");
        },
        refresh: async () => {
          const state = await syncServer(ctx);
          await refreshIndicator();
          return sortedSessions(state);
        },
      }), { overlay: true, overlayOptions: MODAL_OPTIONS });
    },
  });

  pi.registerCommand("colab", {
    description: "Show Colab runtime and compute usage",
    handler: async (_args, ctx) => {
      const listing = await run(ctx, ["sessions"], 60);
      if (listing.exitCode !== 0) { ctx.ui.notify(listing.output, "warning"); return; }
      const usage = await run(ctx, ["usage"], 60);
      try { await reconcileListing(listing); }
      catch (error) { ctx.ui.notify(clean(String(error)), "warning"); }
      await refreshIndicator();
      ctx.ui.notify([usage.output, listing.output].filter(Boolean).join("\n\n"), usage.exitCode === 0 ? "info" : "warning");
    },
  });
}
