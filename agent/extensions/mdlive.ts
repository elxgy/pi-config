import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";

const STATE_FILE = join(
  process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi/agent"),
  "mdlive.json",
);
const GUARD =
  "%% mdlive: auto-generated mirror — do not edit; your changes will be overwritten. %%";
// vault.ts stamps its mirrors with its own guard. A file it owns is not ours
// to write; ownership is arbitrated purely from file content, so neither
// extension ever reads the other's state.
const VAULT_GUARD_PREFIX = "%% vault:";
const BLOCK_DEBOUNCE_MS = 800;

// ---------------------------------------------------------------- state

type DocState = {
  title: string;
  model: string;
  order: string[];
  bodies: Record<string, string>;
};

type MdliveState = {
  links: Record<string, string>; // sessionId -> file
  dirs: Record<string, string>; // cwd -> file (new sessions in the dir inherit)
  docs: Record<string, DocState>; // file -> session segments
  cutoffs?: Record<string, string | null>; // sessionId -> entry id to mirror from
  seen?: Record<string, true>; // sessions that linked at least once
  legacy?: string; // old global link, adopted once
};

function loadState(): MdliveState {
  try {
    const parsed = JSON.parse(
      readFileSync(STATE_FILE, "utf8"),
    ) as Partial<MdliveState> & { file?: unknown };
    return {
      links: asRecord(parsed.links),
      dirs: asRecord(parsed.dirs),
      docs: asDocs(parsed.docs),
      cutoffs: asCutoffs(parsed.cutoffs),
      seen:
        parsed.seen && typeof parsed.seen === "object"
          ? (parsed.seen as Record<string, true>)
          : undefined,
      legacy:
        typeof parsed.file === "string" && parsed.file
          ? parsed.file
          : undefined,
    };
  } catch {
    return { links: {}, dirs: {}, docs: {} };
  }
}

function asCutoffs(value: unknown): Record<string, string | null> | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const out: Record<string, string | null> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v === null) out[k] = null;
    else if (typeof v === "string") out[k] = v;
  }
  return out;
}

function asRecord(value: unknown): Record<string, string> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, string>)
    : {};
}

function asDocs(value: unknown): Record<string, DocState> {
  const out: Record<string, DocState> = {};
  if (typeof value !== "object" || value === null) return out;
  for (const [file, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) continue;
    const d = raw as Partial<DocState>;
    if (
      !Array.isArray(d.order) ||
      typeof d.bodies !== "object" ||
      d.bodies === null
    )
      continue;
    out[file] = {
      title: typeof d.title === "string" ? d.title : "pi session",
      model: typeof d.model === "string" ? d.model : "",
      order: d.order.filter((x): x is string => typeof x === "string"),
      bodies: d.bodies as Record<string, string>,
    };
  }
  return out;
}

function saveState(state: MdliveState): void {
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), "utf8");
}

type Resolved = {
  file: string;
  via: "session" | "dir" | "learn-folder" | "legacy";
};

// Session link → dir link (adopted) → auto-link inside .learn/ folders.
function resolveLink(
  state: MdliveState,
  sessionId: string,
  cwd: string,
  name: string,
): Resolved | undefined {
  const direct = state.links[sessionId];
  if (direct) return { file: direct, via: "session" };
  if (state.legacy) {
    const file = state.legacy;
    delete state.legacy;
    state.links[sessionId] = file;
    return { file, via: "legacy" };
  }
  const fromDir = state.dirs[cwd];
  if (fromDir) {
    state.links[sessionId] = fromDir;
    return { file: fromDir, via: "dir" };
  }
  const learnDir = join(cwd, ".learn");
  if (existsSync(learnDir)) {
    const file = join(
      learnDir,
      "sessions",
      `${dateSlug()}-${nameSlug(name)}.live.md`,
    );
    state.links[sessionId] = file;
    state.dirs[cwd] = file;
    return { file, via: "learn-folder" };
  }
  return undefined;
}

function dateSlug(): string {
  // Local calendar day, not UTC — consistent with the vault extension's logs,
  // and a mirror named by a foreign clock files evening work under the wrong day.
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function nameSlug(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return s || "session";
}

// ---------------------------------------------------------------- transcript

type BranchEntry = {
  id?: unknown;
  type?: unknown;
  message?: {
    role?: unknown;
    content?: unknown;
    provider?: unknown;
    model?: unknown;
    toolName?: unknown;
  };
  summary?: unknown;
};

// Some models leak reasoning as plain text (<think>...</think>). Strip it:
// the mirror holds the lesson, never the deliberation.
function stripThinking(text: string): string {
  return text
    .replace(/<think>[\s\S]*?(<\/think>|$)/gi, "")
    .replace(/<\/?think>/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function textOf(content: unknown): string {
  if (typeof content === "string") return stripThinking(content.trimEnd());
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const b = block as { type?: unknown; text?: unknown };
    if (
      b.type === "text" &&
      typeof b.text === "string" &&
      b.text.trim() !== ""
    ) {
      const clean = stripThinking(b.text.trimEnd());
      if (clean !== "") parts.push(clean);
    }
  }
  return parts.join("\n\n");
}

function quote(text: string): string {
  return text
    .split("\n")
    .map((line) => (line.trim() === "" ? ">" : `> ${line}`))
    .join("\n");
}

const QUIZ_PREFIX = "User has answered your questions:";
const QUIZ_SUFFIX = "You can now continue with the user's answers in mind.";

function splitQuizBody(body: string): {
  pairs: Array<[string, string]>;
  notes: string[];
} {
  const pairs: Array<[string, string]> = [];
  const pairRe = /"([^"]+)"="([^"]*)"/g;
  const stripped = body.replace(pairRe, (_m, q: string, a: string) => {
    pairs.push([q, a]);
    return "\u0000";
  });
  const notes = stripped
    .split("\u0000")
    .map((s) =>
      s
        .trim()
        .replace(/^\.+\s*|\s*\.+$/g, "")
        .trim(),
    )
    .filter((s) => s.length > 0 && !/^selected preview:/i.test(s));
  return { pairs, notes };
}

// Quiz answers arrive as ask_user_question tool results, not chat text.
// Render the Q=A pairs (plus notes) so study answers survive in the doc.
function quizBlock(text: string): string | undefined {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  // Degrade to a quoted block when the harness wording changes — answers are
  // never silently dropped.
  if (!trimmed.startsWith(QUIZ_PREFIX)) {
    return `> [!question]- Quiz answers\n${quote(trimmed)}`;
  }
  let body = trimmed.slice(QUIZ_PREFIX.length).trim();
  if (body.endsWith(QUIZ_SUFFIX))
    body = body.slice(0, -QUIZ_SUFFIX.length).trim();
  if (body.length === 0) return undefined;
  const { pairs, notes } = splitQuizBody(body);
  const quoted: string[] =
    pairs.length === 0
      ? [quote(body)]
      : [
          ...pairs.map(([q, a]) => quote(`**${q}**\n\n${a}`)),
          ...notes.map((n) => quote(`_${n}_`)),
        ];
  return `> [!question]- Quiz answers\n${quoted.join("\n>\n")}`;
}

function renderBody(branch: BranchEntry[]): { body: string; model: string } {
  const sections: string[] = [];
  let model = "";
  for (const entry of branch) {
    if (typeof entry !== "object" || entry === null) continue;
    if (
      (entry.type === "compaction" || entry.type === "branch_summary") &&
      typeof entry.summary === "string" &&
      entry.summary.trim() !== ""
    ) {
      const label =
        entry.type === "compaction"
          ? "Earlier context (auto-summary)"
          : "Earlier context (branch summary)";
      sections.push(
        `> [!abstract]- ${label}\n${quote(entry.summary.trimEnd())}`,
      );
      continue;
    }
    if (entry.type !== "message") continue;
    const msg = entry.message;
    if (!msg || typeof msg !== "object") continue;
    if (msg.role === "toolResult" && msg.toolName === "ask_user_question") {
      const block = quizBlock(textOf(msg.content));
      if (block) sections.push(block);
      continue;
    }
    if (msg.role !== "assistant") continue;
    if (typeof msg.provider === "string" && typeof msg.model === "string") {
      model = `${msg.provider}/${msg.model}`;
    }
    const text = textOf(msg.content);
    if (!text) continue;
    sections.push(text);
  }
  return { body: sections.join("\n\n---\n\n"), model };
}

// ---------------------------------------------------------------- file state

function parseFrontmatter(
  content: string,
): { fields: Record<string, string>; body: string } | undefined {
  const m = /^---\n([\s\S]*?)\n---\n+/.exec(content);
  if (!m) return undefined;
  const fields: Record<string, string> = {};
  for (const line of m[1].split("\n")) {
    const f = /^(\w+):\s*(.*)$/.exec(line);
    if (!f) continue;
    fields[f[1]] = f[2].replace(/^"(.*)"$/, "$1");
  }
  let body = content.slice(m[0].length);
  if (body.startsWith(GUARD))
    body = body.slice(GUARD.length).replace(/^\n+/, "");
  const h = /^# [^\n]*\n+/.exec(body);
  if (h) body = body.slice(h[0].length);
  return { fields, body: body.trim() };
}

function freshDoc(title: string): DocState {
  return { title, model: "", order: [], bodies: {} };
}

// Keep prior sessions' segments when a file first appears in state, so a new
// session adopting a shared folder file appends instead of clobbering. Never
// re-import the current session's own disk content: a mid-session relink must
// start clean, not resurrect the pre-relink prefill.
function seedDoc(
  state: MdliveState,
  file: string,
  title: string,
  currentSid: string,
): DocState {
  const existing = state.docs[file];
  if (existing) return existing;
  const doc = freshDoc(title);
  if (existsSync(file)) {
    try {
      const parsed = parseFrontmatter(readFileSync(file, "utf8"));
      const prior = parsed?.fields.session;
      if (parsed && parsed.body && prior && prior !== currentSid) {
        doc.title = parsed.fields.title || title;
        doc.model = parsed.fields.model || "";
        doc.order.push(prior);
        doc.bodies[prior] = parsed.body;
      }
    } catch {
      // unreadable: start fresh
    }
  }
  state.docs[file] = doc;
  return doc;
}

function assemble(doc: DocState, sessionId: string, title: string): string {
  const body = doc.order
    .map((id) => doc.bodies[id])
    .filter(Boolean)
    .join("\n\n---\n\n");
  const fm = [
    "---",
    `title: ${JSON.stringify(doc.title || title)}`,
    `session: ${JSON.stringify(sessionId)}`,
    `updated: ${new Date().toISOString()}`,
    `model: ${JSON.stringify(doc.model)}`,
    "---",
  ].join("\n");
  return `${fm}\n\n${GUARD}\n\n# ${doc.title || title}\n\n${body}\n`;
}

function ensureBackup(file: string): void {
  if (!existsSync(file)) return;
  try {
    const current = readFileSync(file, "utf8");
    if (!current.startsWith("---\ntitle:") && !existsSync(`${file}.bak`)) {
      writeFileSync(`${file}.bak`, current, "utf8");
    }
  } catch {
    // best-effort
  }
}

// Atomic write (tmp + rename) so file watchers like Obsidian see one clean
// change event instead of a truncate/write sequence they can miss or half-read.
function atomicWrite(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.mdlive-tmp`;
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, file);
}

function writeOut(file: string, markdown: string): void {
  if (file === lastWrittenFile && markdown === lastWrittenHash) return;
  lastWrittenFile = file;
  lastWrittenHash = markdown;
  lastWriteAt = Date.now();
  ensureBackup(file);
  atomicWrite(file, markdown);
}

// A vault-owned mirror belongs to the vault extension; back off entirely.
// The guard sits after the frontmatter, so scan the file head, not the start.
function vaultOwned(file: string): boolean {
  try {
    return readFileSync(file, "utf8")
      .slice(0, 600)
      .includes(VAULT_GUARD_PREFIX);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- render loop

type SessionLike = {
  getBranch: () => unknown;
  getSessionName: () => string | undefined;
  getSessionId: () => string;
  getCwd: () => string;
  getLeafId: () => string | null;
};

let lastWrittenFile = "";
let lastWrittenHash = "";
let lastWriteAt = 0;
let pendingTimer: ReturnType<typeof setTimeout> | undefined;
let latestCtx: { sessionManager: SessionLike } | undefined;

// Debounced entry point: coalesces rapid message_end bursts (user msg +
// assistant msg seconds apart) into one file write per pause.
function renderSession(ctx: { sessionManager: SessionLike }): void {
  latestCtx = ctx;
  if (pendingTimer) return; // scheduled run will pick up latestCtx
  const wait = Math.max(0, BLOCK_DEBOUNCE_MS - (Date.now() - lastWriteAt));
  if (wait === 0) {
    doRender();
    return;
  }
  pendingTimer = setTimeout(() => {
    pendingTimer = undefined;
    doRender();
  }, wait);
}

function doRender(): void {
  const ctx = latestCtx;
  latestCtx = undefined;
  if (!ctx) return;
  try {
    const sm = ctx.sessionManager;
    const state = loadState();
    const title = sm.getSessionName() ?? "pi session";
    const link = resolveLink(state, sm.getSessionId(), sm.getCwd(), title);
    if (!link) {
      saveState(state);
      return;
    }
    const raw = sm.getBranch();
    // A vault-owned mirror belongs to the vault extension; back off entirely.
    if (vaultOwned(link.file)) {
      saveState(state);
      return;
    }
    // SAFETY: session entries are plain JSONL-derived objects; BranchEntry keeps
    // every field optional/unknown, so any entry shape narrows safely at use sites.
    const all: BranchEntry[] = Array.isArray(raw) ? (raw as BranchEntry[]) : [];
    const cutoff = state.cutoffs?.[sm.getSessionId()] ?? null;
    let branch = all;
    if (cutoff) {
      const i = all.findIndex((e) => e.id === cutoff);
      if (i >= 0) branch = all.slice(i + 1);
    }
    const { body, model } = renderBody(branch);
    const doc = seedDoc(state, link.file, title, sm.getSessionId());
    const sid = sm.getSessionId();
    const segKey = cutoff ? `${sid}@${cutoff}` : sid;
    if (!doc.order.includes(segKey)) doc.order.push(segKey);
    doc.bodies[segKey] = body;
    if (model) doc.model = model;
    const markdown = assemble(doc, sid, title);
    // Any session that has mirrored content once must cut at the leaf on a
    // later relink — seen tracks rendered, not just linked.
    state.seen = state.seen ?? {};
    state.seen[sid] = true;
    saveState(state);
    writeOut(link.file, markdown);
  } catch {
    // Never break the session over logging.
  }
}

function flushRender(): void {
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    pendingTimer = undefined;
  }
  doRender();
}

const KINDS: Record<string, string> = {
  note: "note",
  tip: "tip",
  warning: "warning",
  example: "example",
  abstract: "abstract",
  question: "question",
};

function calloutBlock(
  kind: string,
  label: string | undefined,
  text: string,
): string {
  const type = KINDS[kind] ?? "note";
  const head = label ? `> [!${type}] ${label}` : `> [!${type}]`;
  return `${head}\n${quote(text.trimEnd())}`;
}

// Curated block written straight into the doc, surviving transcript rebuilds.
function writeBlock(
  ctx: { sessionManager: SessionLike },
  kind: string,
  label: string | undefined,
  text: string,
): string | undefined {
  if (!text.trim()) return undefined;
  const state = loadState();
  const title = ctx.sessionManager.getSessionName() ?? "pi session";
  const link = resolveLink(
    state,
    ctx.sessionManager.getSessionId(),
    ctx.sessionManager.getCwd(),
    title,
  );
  if (!link) {
    saveState(state);
    return undefined;
  }
  // A vault-owned mirror is not ours to write into.
  if (vaultOwned(link.file)) return undefined;
  const doc = seedDoc(
    state,
    link.file,
    title,
    ctx.sessionManager.getSessionId(),
  );
  const id = `block-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  doc.order.push(id);
  doc.bodies[id] = calloutBlock(kind, label, text);
  saveState(state);
  const markdown = assemble(doc, ctx.sessionManager.getSessionId(), title);
  writeOut(link.file, markdown);
  return link.file;
}

// First link mirrors the whole session; a mid-session relink mirrors only
// entries added after the relink point.
function beginLink(
  state: MdliveState,
  sessionId: string,
  cwd: string,
  file: string,
  leafId: string | null,
): void {
  delete state.legacy;
  state.links[sessionId] = file;
  state.dirs[cwd] = file;
  state.cutoffs = state.cutoffs ?? {};
  state.seen = state.seen ?? {};
  state.cutoffs[sessionId] = state.seen[sessionId] ? leafId : null;
  state.seen[sessionId] = true;
}

function clearLink(state: MdliveState, sessionId: string, cwd: string): void {
  delete state.links[sessionId];
  delete state.dirs[cwd];
}

// Drop segment state for an unlinked file so a deleted mirror cannot be
// resurrected from stale state on the next render. Call after clearLink.
function pruneDoc(state: MdliveState, file: string | undefined): void {
  if (!file) return;
  const stillUsed =
    Object.values(state.links).includes(file) ||
    Object.values(state.dirs).includes(file);
  if (!stillUsed) delete state.docs[file];
}

// ---------------------------------------------------------------- extension

export default function mdlive(pi: ExtensionAPI) {
  // Flush the outgoing session's doc before switching; the incoming session
  // renders into its own linked file on session_start.
  pi.on("session_before_switch", async () => {
    flushRender();
  });

  pi.on("session_start", async (_event, ctx) => {
    renderSession(ctx);
  });

  // Rebuild the whole document on every finalized user/assistant message,
  // so the file always mirrors the active branch (including /tree switches).
  pi.on("message_end", async (event, ctx) => {
    const role = (event.message as { role?: unknown } | undefined)?.role;
    if (role !== "user" && role !== "assistant") return;
    renderSession(ctx);
  });

  // Rebuild at turn end too, so quiz-only turns (a toolResult with no
  // following assistant text yet) still land in the doc promptly.
  pi.on("turn_end", async (_event, ctx) => {
    renderSession(ctx);
  });

  pi.registerTool({
    name: "mdlive",
    label: "mdlive",
    description:
      "Live Markdown mirror of the agent's output (Obsidian-friendly). Inside a folder containing .learn/, sessions auto-link to .learn/sessions/<date>-<name>.live.md — never relink what an auto-link made; check status first. Actions: status = report the linked file; link <path> = mirror there for this session and future sessions in this directory (first link mirrors the whole session; a mid-session relink mirrors only what comes after); unlink = stop after flushing, keeping the file as-is; write = append a curated callout block (kind note/tip/warning/example/abstract/question) that stays in the doc through rebuilds. While linked, chat IS the document: no bookkeeping narration, no duplicate rewrites — fix a section by reprinting it once, complete. The file is read-only output.",
    parameters: Type.Object({
      action: Type.Union(
        [
          Type.Literal("link"),
          Type.Literal("unlink"),
          Type.Literal("status"),
          Type.Literal("write"),
        ],
        { description: "What to do" },
      ),
      path: Type.Optional(
        Type.String({ description: "File path for link (required for link)" }),
      ),
      text: Type.Optional(
        Type.String({
          description: "Block content for write (required for write)",
        }),
      ),
      kind: Type.Optional(
        Type.Union(
          [
            Type.Literal("note"),
            Type.Literal("tip"),
            Type.Literal("warning"),
            Type.Literal("example"),
            Type.Literal("abstract"),
            Type.Literal("question"),
          ],
          { description: "Callout kind for write (default: note)" },
        ),
      ),
      label: Type.Optional(
        Type.String({ description: "Optional callout title for write" }),
      ),
    }),
    async execute(
      _toolCallId,
      params,
      _signal,
      _onUpdate,
      ctx: ExtensionContext,
    ) {
      const done = (text: string) => ({
        content: [{ type: "text" as const, text }],
        details: {},
      });
      try {
        const sm = ctx.sessionManager;
        const sessionId = sm.getSessionId();
        const cwd = sm.getCwd();
        if (params.action === "link") {
          if (!params.path) return done("mdlive: link needs a path.");
          const file = isAbsolute(params.path)
            ? params.path
            : resolve(cwd, params.path);
          if (vaultOwned(file)) {
            return done(
              `mdlive: ${file} is a vault-owned mirror — the vault extension mirrors that space. Pick another file or use the vault.`,
            );
          }
          const state = loadState();
          beginLink(state, sessionId, cwd, file, sm.getLeafId());
          saveState(state);
          lastWrittenFile = "";
          lastWrittenHash = "";
          renderSession(ctx);
          return done(
            `mdlive linked: ${file} (this session + future sessions in ${cwd})`,
          );
        }
        if (params.action === "unlink") {
          flushRender();
          const state = loadState();
          const linkedFile = state.links[sessionId];
          clearLink(state, sessionId, cwd);
          pruneDoc(state, linkedFile);
          saveState(state);
          lastWrittenFile = "";
          lastWrittenHash = "";
          return done("mdlive unlinked.");
        }
        if (params.action === "write") {
          if (!params.text) return done("mdlive: write needs text.");
          const file = writeBlock(
            ctx,
            params.kind ?? "note",
            params.label,
            params.text,
          );
          return done(
            file
              ? `mdlive block written to ${file}`
              : "mdlive: nothing written — not linked, or the target is a vault-owned mirror.",
          );
        }
        const current = resolveLink(
          loadState(),
          sessionId,
          cwd,
          sm.getSessionName() ?? "pi session",
        );
        return done(
          current
            ? `mdlive linked: ${current.file} (via ${current.via})`
            : "mdlive: not linked.",
        );
      } catch (error) {
        return done(`mdlive error: ${error}`);
      }
    },
  });

  pi.registerCommand("mdlive", {
    description:
      "Mirror agent output to Markdown (status | link <file> | unlink | write [--kind note|tip|warning|example|abstract|question] [--label <text>] <text>)",
    handler: async (args, ctx: ExtensionCommandContext) => {
      const notify = (
        message: string,
        level: "info" | "warning" | "error" = "info",
      ) => {
        if (ctx.hasUI) ctx.ui.notify(message, level);
      };
      const tokens = (args ?? "").trim().split(/\s+/).filter(Boolean);
      const [sub, ...rest] = tokens;
      const sm = ctx.sessionManager;
      const cwd = sm.getCwd();

      if (sub === "link" && rest.length > 0) {
        const file = isAbsolute(rest.join(" "))
          ? rest.join(" ")
          : resolve(cwd, rest.join(" "));
        if (vaultOwned(file)) {
          notify(
            `mdlive: ${file} is a vault-owned mirror — the vault extension mirrors that space. Pick another file or use the vault.`,
            "error",
          );
          return;
        }
        try {
          const state = loadState();
          beginLink(state, sm.getSessionId(), cwd, file, sm.getLeafId());
          saveState(state);
          lastWrittenFile = "";
          lastWrittenHash = "";
          renderSession(ctx);
          notify(
            `mdlive linked: ${file} (this session + future sessions in ${cwd})`,
            "info",
          );
        } catch (error) {
          notify(`mdlive: cannot link ${file}: ${error}`, "error");
        }
        return;
      }

      if (sub === "unlink" || sub === "off" || sub === "stop") {
        flushRender();
        const state = loadState();
        const linkedFile = state.links[sm.getSessionId()];
        clearLink(state, sm.getSessionId(), cwd);
        pruneDoc(state, linkedFile);
        saveState(state);
        lastWrittenFile = "";
        lastWrittenHash = "";
        notify("mdlive unlinked.", "info");
        return;
      }

      if (sub === "write" || sub === "block") {
        let kind = "note";
        let label: string | undefined;
        const body: string[] = [];
        const words = rest;
        for (let i = 0; i < words.length; i++) {
          const w = words[i];
          if (w === "--kind" && i + 1 < words.length) {
            kind = words[++i];
          } else if (w === "--label" && i + 1 < words.length) {
            label = words[++i];
          } else {
            body.push(w);
          }
        }
        const text = body.join(" ");
        if (!text) {
          notify("mdlive write: pass text after the flags.", "error");
          return;
        }
        const file = writeBlock(ctx, kind, label, text);
        notify(
          file
            ? `mdlive block written to ${file}`
            : "mdlive: nothing written — not linked, or the target is a vault-owned mirror.",
          file ? "info" : "warning",
        );
        return;
      }

      const current = resolveLink(
        loadState(),
        sm.getSessionId(),
        cwd,
        sm.getSessionName() ?? "pi session",
      );
      notify(
        current
          ? `mdlive linked: ${current.file} (via ${current.via})`
          : "mdlive: not linked. Use /mdlive link <file>.",
        "info",
      );
    },
  });
}
