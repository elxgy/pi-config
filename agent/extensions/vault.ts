import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { homedir } from "node:os";

// --------------------------------------------------------------------------
// /vault — a knowledge-vault working set for pi.
//
// Deliberately NOT a second mdlive. Three inversions:
//   * The user owns vault files (they edit them in Obsidian). This extension
//     appends and makes targeted edits — it never rebuilds a note from state.
//   * Structure is declarative: <agentDir>/vault/profiles/*.md. Adding a
//     domain means writing markdown, not editing TypeScript.
//   * The space's own index.md is the approved-structure record, so the layout
//     stays user-editable and survives re-installs and re-links.
//
// The durable value is the per-turn injection that makes the agent respect the
// schema. File I/O is what pi's own write/edit tools are already for.
// --------------------------------------------------------------------------

const STATE_FILE = join(agentDir(), "vault.json");
const PROFILE_DIR = join(agentDir(), "vault", "profiles");
const STATUS_KEY = "vault";

// Session mirroring lives in its own state file: vault.json stays pointers-only
// ("never a copy of vault content"), and mirror segment bodies are content.
const MIRROR_STATE_FILE = join(agentDir(), "vault-mirror.json");
const MIRROR_GUARD =
  "%% vault: auto-generated mirror — do not edit; your changes will be overwritten. %%";
// mdlive stamps its mirrors with a guard of its own. A file it owns is not
// ours to write. Ownership is arbitrated purely from file content — neither
// extension ever reads the other's state.
const MDLIVE_GUARD_PREFIX = "%% mdlive:";
const MIRROR_DEBOUNCE_MS = 800;

function agentDir(): string {
  return process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
}

// ---------------------------------------------------------------- state

// Pointers only — never a copy of vault content, so state can't drift from disk.
type VaultState = {
  root?: string; // linked vault folder
  spaces?: Record<string, string>; // cwd -> space folder name
};

function loadState(): VaultState {
  try {
    // SAFETY: hand-edited JSON; every field is re-checked at use sites.
    const parsed = JSON.parse(readFileSync(STATE_FILE, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null) return {};
    const p = parsed as { root?: unknown; spaces?: unknown };
    const spaces: Record<string, string> = {};
    if (typeof p.spaces === "object" && p.spaces !== null) {
      for (const [k, v] of Object.entries(
        p.spaces as Record<string, unknown>,
      )) {
        if (typeof v === "string") spaces[k] = v;
      }
    }
    return {
      root: typeof p.root === "string" && p.root ? p.root : undefined,
      spaces: Object.keys(spaces).length ? spaces : undefined,
    };
  } catch {
    return {};
  }
}

function saveState(state: VaultState): void {
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), "utf8");
}

function linkedRoot(): string | undefined {
  const { root } = loadState();
  return root && existsSync(root) ? root : undefined;
}

function setBinding(cwd: string, space: string): void {
  const state = loadState();
  state.spaces = state.spaces ?? {};
  state.spaces[resolve(cwd)] = space;
  saveState(state);
}

function bindCwd(cwd: string, space: string): void {
  setBinding(cwd, space);
}

function unbindCwd(cwd: string): boolean {
  const state = loadState();
  const key = resolve(cwd);
  if (!state.spaces?.[key]) return false;
  delete state.spaces[key];
  saveState(state);
  return true;
}

// Bindings resolve upward: a session started in ~/repo/src inherits the binding
// made at ~/repo. Exact-key lookup silently dropped injection for subdirs.
function boundSpace(cwd: string, state?: VaultState): string | undefined {
  const spaces = (state ?? loadState()).spaces;
  if (!spaces) return undefined;
  let dir = resolve(cwd);
  for (;;) {
    const hit = spaces[dir];
    if (hit) return hit;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

// ---------------------------------------------------------------- files

// Atomic (tmp + rename) so Obsidian's watcher sees one clean change, and so an
// append can never land as a half-written file.
function atomicWrite(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.vault-tmp`;
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, file);
}

// Refuse to touch anything outside the linked vault.
// Vault roots are often symlinks (Obsidian libraries under a cloud-synced or
// versioned path). resolve() alone would call a file inside the vault "outside"
// it, so follow symlinks on the nearest existing ancestor.
function realExisting(path: string): string {
  const abs = resolve(path);
  const missing: string[] = [];
  let cur = abs;
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) return abs;
    missing.unshift(basename(cur));
    cur = parent;
  }
  try {
    cur = realpathSync(cur);
  } catch {
    return abs;
  }
  return missing.length ? join(cur, ...missing) : cur;
}

function inVault(root: string, file: string): boolean {
  const rel = relative(realExisting(root), realExisting(file));
  return rel === "" || (!!rel && !rel.startsWith("..") && !isAbsolute(rel));
}

function resolvePath(cwd: string, p: string): string {
  return isAbsolute(p) ? resolve(p) : resolve(cwd, p);
}

// Vault paths are space-relative (that is what the injection shows the agent),
// with a vault-root-relative form accepted too. cwd is NEVER a base for vault
// writes — the agent works in a code repo while the vault lives elsewhere.
function resolveVaultPath(
  root: string,
  spaceName: string | undefined,
  target: string,
): string {
  const guard = (file: string): string => {
    if (!inVault(root, file)) {
      throw new Error(`outside the linked vault (${root}): ${file}`);
    }
    return file;
  };
  if (isAbsolute(target)) return guard(resolve(target));
  const clean = target.replace(/^\.\/+/, "");
  if (spaceName && clean.startsWith(`${spaceName}/`)) {
    return guard(resolve(root, clean));
  }
  return guard(resolve(spaceName ? spaceDir(root, spaceName) : root, clean));
}

function readFileOr(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------- markdown bits

type Fields = Record<string, string>;

function parseFrontmatter(content: string): { fields: Fields; body: string } {
  const m = /^---\n([\s\S]*?)\n---\n+/.exec(content);
  if (!m) return { fields: {}, body: content };
  const fields: Fields = {};
  for (const line of m[1].split("\n")) {
    const f = /^([\w-]+):\s*(.*)$/.exec(line);
    if (!f) continue;
    fields[f[1]] = f[2].replace(/^"(.*)"$/, "$1");
  }
  return { fields, body: content.slice(m[0].length) };
}

// Items under a `## <heading>` section: `- path # desc`. Legacy `- [x] path`
// markers parse but are ignored — existence is always recomputed from disk, so a
// checkbox in the file would be a second, staler source of truth.
type Item = { path: string; desc: string; done: boolean };

function parseItemLine(line: string): Item | undefined {
  const m = /^\s*-\s+(?:\[( |x|X)\]\s*)?(.+?)\s*$/.exec(line);
  if (!m) return undefined;
  const rest = m[2];
  const hash = rest.indexOf(" #");
  const path = (hash === -1 ? rest : rest.slice(0, hash)).trim();
  const desc = hash === -1 ? "" : rest.slice(hash + 2).trim();
  if (!path || path.includes(" ")) return undefined;
  return { path, desc, done: m[1] === "x" || m[1] === "X" };
}

function sectionItems(body: string, heading: string): Item[] {
  const lines = body.split("\n");
  const items: Item[] = [];
  let inside = false;
  for (const line of lines) {
    if (/^#{1,3}\s/.test(line)) {
      if (inside) break;
      inside = new RegExp(`^#{1,3}\\s+${heading}\\s*$`, "i").test(line);
      continue;
    }
    if (!inside) continue;
    const item = parseItemLine(line);
    if (item) items.push(item);
  }
  return items;
}

function renderLayoutSection(items: Item[]): string {
  return items
    .map((i) => `- ${i.path}${i.desc ? ` # ${i.desc}` : ""}`)
    .join("\n");
}

function nameSlug(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return s || "space";
}

// Slug truncation collides (two 60-char names share a 48-char prefix). Take the
// first free directory instead of failing on "already exists".
function freeSlug(root: string, name: string): string {
  const base = nameSlug(name);
  if (!existsSync(spaceDir(root, base))) return base;
  for (let n = 2; n <= 50; n++) {
    const cand = `${base}-${n}`;
    if (!existsSync(spaceDir(root, cand))) return cand;
  }
  return `${base}-${Date.now()}`;
}

// Local calendar day, not UTC: a log named by a foreign clock files your
// evening work under the wrong day.
function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function dateSlug(): string {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function timeSlug(): string {
  const d = new Date();
  return `${dateSlug()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function titleCase(path: string): string {
  const base = basename(path).replace(/\.(md|markdown)$/i, "");
  if (base === "index") return "Index";
  return base
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .slice(0, 60);
}

// ---------------------------------------------------------------- profiles

type Profile = {
  kind: string;
  title: string;
  when: string;
  body: string; // full markdown below frontmatter — injected verbatim
  layout: Item[]; // from "## Default layout"
  seeds: string[]; // from "## Seeds" — files to stub on creation
};

function parseProfile(file: string): Profile | undefined {
  const raw = readFileOr(file);
  if (raw === undefined) return undefined;
  const { fields, body } = parseFrontmatter(raw);
  const kind = fields.kind || basename(file).replace(/\.md$/i, "");
  if (!kind) return undefined;
  return {
    kind,
    title: fields.title || kind,
    when: fields.when || "",
    body: body.trim(),
    layout: sectionItems(body, "Default layout"),
    seeds: sectionItems(body, "Seeds").map((i) => i.path),
  };
}

function profileDir(): string {
  return PROFILE_DIR;
}

function listProfiles(): Profile[] {
  let names: string[] = [];
  try {
    names = readdirSync(PROFILE_DIR)
      .filter((n) => n.endsWith(".md"))
      .sort();
  } catch {
    return [];
  }
  const out: Profile[] = [];
  for (const n of names) {
    const p = parseProfile(join(PROFILE_DIR, n));
    if (p) out.push(p);
  }
  return out;
}

function getProfile(kind: string): Profile | undefined {
  const direct = parseProfile(join(PROFILE_DIR, `${kind}.md`));
  if (direct) return direct;
  return listProfiles().find((p) => p.kind === kind);
}

// The layout/seed lists are consumed by createSpace and re-rendered live in the
// injection, so stripping them keeps the profile out of the token budget.
function injectableBody(profile: Profile): string {
  const lines = profile.body.split("\n");
  const out: string[] = [];
  let skipping = false;
  for (const line of lines) {
    if (/^#{1,3}\s/.test(line)) {
      skipping = /^(#{1,3})\s+(default layout|seeds)\s*$/i.test(line);
    }
    if (!skipping) out.push(line);
  }
  return out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const GENERIC_PROFILE_BODY = `## Conventions
- No profile matched this space. Ask the user what structure they want, then record it in index.md's ## Layout so the next session keeps it.`;

// ---------------------------------------------------------------- spaces

type Space = {
  name: string; // folder name under root
  title: string;
  kind: string;
  status: string;
  dir: string;
  file: string; // index.md
  layout: Item[]; // existence recomputed from disk each read
  profileBody: string;
};

function spaceDir(root: string, name: string): string {
  return join(root, name);
}

function readSpace(root: string, name: string): Space | undefined {
  const dir = spaceDir(root, name);
  const file = join(dir, "index.md");
  const raw = readFileOr(file);
  if (raw === undefined) return undefined;
  const { fields, body } = parseFrontmatter(raw);
  // Only our own space records count. A real Obsidian vault has index.md files
  // everywhere; without this check every one of them looked like a space.
  if (fields.type !== "space") return undefined;
  const kind = fields.kind || "custom";
  const profile = getProfile(kind);
  const layout = sectionItems(body, "Layout").map((i) => ({
    ...i,
    done: existsSync(join(dir, i.path)),
  }));
  return {
    name,
    title: fields.title || fields.space || name,
    kind,
    status: fields.status || "active",
    dir,
    file,
    layout,
    profileBody: profile ? injectableBody(profile) : GENERIC_PROFILE_BODY,
  };
}

// Light check: folder/index.md exists and declares type: space.
function isSpaceFolder(dir: string): boolean {
  const raw = readFileOr(join(dir, "index.md"));
  if (raw === undefined) return false;
  return parseFrontmatter(raw).fields.type === "space";
}

function listSpaces(root: string): string[] {
  let names: string[] = [];
  try {
    names = readdirSync(root).sort();
  } catch {
    return [];
  }
  return names.filter(
    (n) => !n.startsWith(".") && isSpaceFolder(join(root, n)),
  );
}

type CreateResult =
  | { ok: true; dir: string; seeded: string[]; space: string }
  | { ok: false; error: string };

function createSpace(
  root: string,
  name: string,
  kind: string,
  why?: string,
): CreateResult {
  const profile = getProfile(kind);
  if (!profile) {
    const known = listProfiles().map((p) => p.kind);
    return {
      ok: false,
      error: `no profile "${kind}". Known kinds: ${known.length ? known.join(", ") : `(none — add markdown to ${PROFILE_DIR})`}`,
    };
  }
  const space = freeSlug(root, name);
  const dir = spaceDir(root, space);
  const seeded: string[] = [];
  mkdirSync(dir, { recursive: true });

  for (const item of profile.layout) {
    if (item.path.endsWith("/")) {
      mkdirSync(join(dir, item.path), { recursive: true });
      continue;
    }
    if (item.path === "index.md") continue;
    if (!profile.seeds.includes(item.path)) continue;
    const target = join(dir, item.path);
    if (existsSync(target)) continue;
    atomicWrite(target, stubNote(space, item));
    seeded.push(item.path);
  }

  const index = [
    "---",
    "type: space",
    `space: ${JSON.stringify(space)}`,
    `title: ${JSON.stringify(name.trim() || space)}`,
    `kind: ${JSON.stringify(profile.kind)}`,
    "status: active",
    `created: ${JSON.stringify(new Date().toISOString())}`,
    "---",
    "",
    `# ${name.trim() || space}`,
    "",
    "## Layout",
    "Approved structure for this space. Add a path here only after the user approves it — the agent checks this list against disk each turn.",
    "",
    renderLayoutSection(
      profile.layout.some((i) => i.path === "index.md")
        ? profile.layout
        : [
            { path: "index.md", desc: "this space record", done: true },
            ...profile.layout,
          ],
    ),
    "",
    "## Why this layout",
    why && why.trim()
      ? why.trim()
      : `_Not written yet. Explain what this space is and why these folders exist — the next session reads this first._`,
    "",
    "## Now",
    `_Not written yet. One line: current phase + next step._`,
    "",
  ].join("\n");
  atomicWrite(join(dir, "index.md"), index);
  seeded.unshift("index.md");

  return { ok: true, dir, seeded, space };
}

// Folder drives the note type, so Dataview/Bases can roll up a space for free.
const TYPE_BY_FOLDER: Array<[string, string]> = [
  ["decisions/", "decision"],
  ["logs/", "log"],
  ["specs/", "spec"],
  ["reference/", "reference"],
  ["concepts/", "concept"],
  ["derivations/", "derivation"],
  ["exercises/", "exercise"],
  ["solutions/", "solution"],
];

function inferType(path: string): string {
  for (const [folder, type] of TYPE_BY_FOLDER) {
    if (path.startsWith(folder)) return type;
  }
  if (/^\d+-/.test(basename(path))) return "decision";
  return "note";
}

function stubNote(space: string, item: Item): string {
  const lines = [
    "---",
    `type: ${inferType(item.path)}`,
    `space: ${JSON.stringify(space)}`,
    "status: draft",
    `created: ${JSON.stringify(new Date().toISOString().slice(0, 10))}`,
    "---",
    "",
    `# ${titleCase(item.path)}`,
    "",
  ];
  if (item.desc) lines.push(`_${item.desc}_`, "");
  return lines.join("\n");
}

// ---------------------------------------------------------------- writes

type AppendResult = { ok: true; file: string } | { ok: false; error: string };

function appendBlock(
  root: string,
  spaceName: string,
  target: string,
  text: string,
): AppendResult {
  try {
    const file = resolveVaultPath(root, spaceName, target);
    const space = readSpace(root, spaceName);
    if (!space) return { ok: false, error: `no space "${spaceName}"` };
    const rel = relative(space.dir, file);
    if (rel.startsWith("..") || isAbsolute(rel)) {
      return {
        ok: false,
        error: `"${relative(root, file).split(sep).join("/")}" is outside space "${spaceName}" (${space.dir}). Cross-space writes are refused — use that space's cwd or name.`,
      };
    }
    const body = text.trim();
    if (body === "") return { ok: false, error: "append needs non-empty text" };
    const prior = readFileOr(file);
    if (prior === undefined) {
      const relPosix = rel.split(sep).join("/");
      // A brand-new note hits the same approved-layout gate that write/edit hit
      // in tool_call — otherwise this tool is the bypass around it.
      if (!newNoteAllowed(space, relPosix)) {
        return {
          ok: false,
          error: `"${relPosix}" is not in the approved layout of space "${spaceName}". Ask the user to approve it, record it with the vault tool's add-path action, then retry. Approved folders: ${approvedFolders(space)}.`,
        };
      }
      const head = relPosix.endsWith(".md")
        ? `---\ntype: ${inferType(relPosix)}\nspace: ${JSON.stringify(spaceName)}\nstatus: draft\ncreated: "${dateSlug()}"\n---\n\n# ${titleCase(relPosix)}\n\n`
        : "";
      atomicWrite(file, `${head}${body}\n`);
      return { ok: true, file };
    }
    // Append only. Never rewrite what is already there.
    atomicWrite(file, `${prior.replace(/\s+$/, "")}\n\n${body}\n`);
    return { ok: true, file };
  } catch (error) {
    return { ok: false, error: String(error) };
  }
}

// Add a path to a space's approved ## Layout (post-approval bookkeeping).
function addLayoutPath(
  root: string,
  spaceName: string,
  path: string,
  desc?: string,
): AppendResult {
  const space = readSpace(root, spaceName);
  if (!space) return { ok: false, error: `no space "${spaceName}"` };
  if (space.layout.some((i) => i.path === path)) {
    return { ok: true, file: space.file };
  }
  const raw = readFileOr(space.file) ?? "";
  const lines = raw.split("\n");
  const heading = lines.findIndex((l) => /^#{1,3}\s+Layout\s*$/i.test(l));
  const entry = `- ${path}${desc ? ` # ${desc}` : ""}`;
  if (heading === -1) {
    const tail = raw.replace(/\s+$/, "");
    atomicWrite(
      space.file,
      `${tail}\n\n## Layout\nApproved structure for this space.\n\n${entry}\n`,
    );
    return { ok: true, file: space.file };
  }
  let insert = heading + 1;
  // Skip the heading's prose and any blank lines to reach the item run.
  while (insert < lines.length && !/^\s*-\s/.test(lines[insert])) {
    if (/^#{1,3}\s/.test(lines[insert])) break;
    insert++;
  }
  while (insert < lines.length && /^\s*-\s/.test(lines[insert])) insert++;
  lines.splice(insert, 0, entry);
  atomicWrite(space.file, lines.join("\n"));
  return { ok: true, file: space.file };
}

// ---------------------------------------------------------------- injected text

function vaultRules(space: Space): string {
  return [
    "### Vault rules",
    "- These notes belong to the user and are edited in Obsidian. Append, or make a targeted edit to text you have read this session. Never rebuild a note from your own state, and never overwrite a file you have not read.",
    `- ${space.file} is the space record: its ## Layout is the approved structure. Keep it current as phases change (status frontmatter, ## Now).`,
    "- Existing notes may be appended to or edited. New notes are enforced: writing a path that is not in the approved layout is blocked by the extension, so ask the user first, then record the path with the vault tool's add-path action and retry.",
    "- Inside an approved folder you may create any note freely; new top-level notes and new folders need that approval step.",
    "- Logs are appended dated blocks; they never restate the roadmap or plan.",
    "- Prefer linking `[[like this]]` over duplicating content. One note, one responsibility.",
    "- While this space declares `.learn/`, the session is mirrored by the vault itself to `.learn/sessions/<today>-<session name>.live.md` — the vault owns the mirror and the lesson state; never write lesson artifacts to a repo-local `.learn/`. Lesson-skill paths starting with `.learn/` resolve to `<space>/.learn/`.",
  ].join("\n");
}

// The stable half of the injection: only changes when the user edits the space
// record or profile. Kept separate from live file existence so the system prompt
// stays byte-identical across turns and provider prefix-caching survives.
function stableBlock(root: string, space: Space): string {
  const layout = space.layout.length
    ? space.layout.map((i) => `- ${i.path}${i.desc ? ` # ${i.desc}` : ""}`)
    : ["- (none recorded — add a ## Layout section to index.md)"];
  return [
    "## Vault working set",
    `Linked vault: ${root}`,
    `Active space: ${space.title} (${space.dir}) — kind ${space.kind}, status ${space.status}`,
    "Layout paths are relative to the space folder.",
    "",
    "### Approved layout",
    ...layout,
    "",
    space.profileBody,
    "",
    vaultRules(space),
  ]
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// The volatile half: which approved paths actually exist, plus stray files the
// layout never approved, plus the live mirror path. Sent as a session message
// only when it changes, instead of churning the system prompt each turn.
function strayFiles(space: Space): string[] {
  let entries: string[] = [];
  try {
    entries = readdirSync(space.dir);
  } catch {
    return [];
  }
  const known = new Set(space.layout.map((i) => i.path));
  const out: string[] = [];
  for (const e of entries) {
    if (e === "index.md" || e.startsWith(".")) continue;
    if (known.has(e) || known.has(`${e}/`)) continue;
    out.push(e);
  }
  return out.sort();
}

function liveStatus(space: Space, mirrorPath?: string): string {
  const missing = space.layout.filter((i) => !i.done).map((i) => i.path);
  const present = space.layout.length - missing.length;
  const stray = strayFiles(space);
  return [
    `Vault "${space.name}": ${present}/${space.layout.length} approved paths exist.`,
    missing.length
      ? `Not created yet: ${missing.join(", ")}`
      : "Every approved path exists.",
    stray.length
      ? `Stray (in the space but not in the layout): ${stray.join(", ")} — ask the user whether to add them via add-path or remove them.`
      : "",
    mirrorPath ? `Session mirror: ${mirrorPath}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function liveSignature(space: Space, mirrorPath?: string): string {
  return [
    space.dir,
    space.layout.map((i) => `${i.done ? "x" : "-"}:${i.path}`).join("|"),
    space.status,
    mirrorPath ?? "",
    strayFiles(space).join(","),
  ].join("#");
}

function formatStatus(root: string, cwd: string): string {
  const spaces = listSpaces(root);
  const bound = boundSpace(cwd);
  const kinds = listProfiles().map((p) => p.kind);
  const lines = [
    `Vault: ${root}`,
    `Profiles: ${kinds.length ? kinds.join(", ") : "(none)"}`,
    `Spaces: ${spaces.length ? spaces.join(", ") : "(none)"}`,
  ];
  if (!bound) {
    lines.push(
      `This cwd (${cwd}) is not bound to a space. /vault use <space> or /vault new <name> --kind <kind>.`,
    );
    return lines.join("\n");
  }
  const space = readSpace(root, bound);
  if (!space) {
    lines.push(
      `Bound space "${bound}" is not a space record (no index.md with "type: space") — /vault use another.`,
    );
    return lines.join("\n");
  }
  const missing = space.layout.filter((i) => !i.done);
  const stray = strayFiles(space);
  lines.push(
    `Bound here: ${bound} (kind ${space.kind}, status ${space.status})`,
    `Layout: ${space.layout.length - missing.length}/${space.layout.length} present${missing.length ? ` — missing: ${missing.map((i) => i.path).join(", ")}` : ""}`,
    ...(stray.length ? [`Stray (not in layout): ${stray.join(", ")}`] : []),
    `Record: ${space.file}`,
  );
  return lines.join("\n");
}

// ---------------------------------------------------------------- mirror
// A mini mirror: mdlive's stable machinery under vault's contract. When the
// bound space declares .learn/ in its layout, every session is mirrored to
// <space>/.learn/sessions/<date>-<name>.live.md — triggered by the binding,
// never by mdlive, and with its own state file. mdlive stays untouched for
// its own users; using one never bothers the other.

type SessionLike = {
  getBranch: () => unknown;
  getSessionName: () => string | undefined;
  getSessionId: () => string;
  getCwd: () => string;
};

type MirrorDoc = {
  title: string;
  model: string;
  order: string[];
  bodies: Record<string, string>;
};

type MirrorState = {
  docs: Record<string, MirrorDoc>;
};

function loadMirrorState(): MirrorState {
  try {
    const parsed = JSON.parse(readFileSync(MIRROR_STATE_FILE, "utf8")) as {
      docs?: unknown;
    };
    const docs: Record<string, MirrorDoc> = {};
    if (typeof parsed.docs === "object" && parsed.docs !== null) {
      for (const [file, raw] of Object.entries(
        parsed.docs as Record<string, unknown>,
      )) {
        if (typeof raw !== "object" || raw === null) continue;
        const d = raw as Partial<MirrorDoc>;
        if (
          !Array.isArray(d.order) ||
          typeof d.bodies !== "object" ||
          d.bodies === null
        )
          continue;
        docs[file] = {
          title: typeof d.title === "string" ? d.title : "pi session",
          model: typeof d.model === "string" ? d.model : "",
          order: d.order.filter((x): x is string => typeof x === "string"),
          bodies: d.bodies as Record<string, string>,
        };
      }
    }
    return { docs };
  } catch {
    return { docs: {} };
  }
}

function saveMirrorState(state: MirrorState): void {
  mkdirSync(dirname(MIRROR_STATE_FILE), { recursive: true });
  writeFileSync(MIRROR_STATE_FILE, JSON.stringify(state, null, 2), "utf8");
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
// Degrades to a quoted block when the harness wording changes — answers are
// never silently dropped.
function quizBlock(text: string): string | undefined {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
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

// ---------------------------------------------------------------- mirror files

// Own frontmatter parser: strips our guard and title heading, unlike the
// generic one used for space records.
function parseMirrorFile(
  content: string,
): { fields: Fields; body: string } | undefined {
  const m = /^---\n([\s\S]*?)\n---\n+/.exec(content);
  if (!m) return undefined;
  const fields: Fields = {};
  for (const line of m[1].split("\n")) {
    const f = /^([\w-]+):\s*(.*)$/.exec(line);
    if (!f) continue;
    fields[f[1]] = f[2].replace(/^"(.*)"$/, "$1");
  }
  let body = content.slice(m[0].length);
  if (body.startsWith(MIRROR_GUARD))
    body = body.slice(MIRROR_GUARD.length).replace(/^\n+/, "");
  const h = /^# [^\n]*\n+/.exec(body);
  if (h) body = body.slice(h[0].length);
  return { fields, body: body.trim() };
}

// The mirror path is a property of the space + session, not a user link.
function mirrorTarget(
  root: string,
  spaceName: string,
  sessionName: string,
): string | undefined {
  const space = readSpace(root, spaceName);
  if (!space?.layout.some((i) => i.path === ".learn/")) return undefined;
  return join(
    space.dir,
    ".learn",
    "sessions",
    `${dateSlug()}-${nameSlug(sessionName)}.live.md`,
  );
}

function freshMirrorDoc(title: string): MirrorDoc {
  return { title, model: "", order: [], bodies: {} };
}

// Adopt prior sessions' content from the file itself when this session first
// touches it, so consecutive sessions append instead of clobbering.
function seedMirrorDoc(
  state: MirrorState,
  file: string,
  title: string,
  currentSid: string,
): MirrorDoc {
  const existing = state.docs[file];
  if (existing) return existing;
  const doc = freshMirrorDoc(title);
  if (existsSync(file)) {
    try {
      const parsed = parseMirrorFile(readFileSync(file, "utf8"));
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

function assembleMirror(
  doc: MirrorDoc,
  sessionId: string,
  spaceName: string,
  title: string,
): string {
  const body = doc.order
    .map((id) => doc.bodies[id])
    .filter(Boolean)
    .join("\n\n---\n\n");
  const fm = [
    "---",
    `title: ${JSON.stringify(doc.title || title)}`,
    `session: ${JSON.stringify(sessionId)}`,
    `space: ${JSON.stringify(spaceName)}`,
    `updated: ${new Date().toISOString()}`,
    `model: ${JSON.stringify(doc.model)}`,
    "---",
  ].join("\n");
  return `${fm}\n\n${MIRROR_GUARD}\n\n# ${doc.title || title}\n\n${body}\n`;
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

let mirrorLastFile = "";
let mirrorLastHash = "";
let mirrorLastAt = 0;
let mirrorTimer: ReturnType<typeof setTimeout> | undefined;
let mirrorCtx: { sessionManager: SessionLike } | undefined;

function renderMirror(ctx: { sessionManager: SessionLike }): void {
  mirrorCtx = ctx;
  if (mirrorTimer) return; // scheduled run picks up latestCtx
  const wait = Math.max(0, MIRROR_DEBOUNCE_MS - (Date.now() - mirrorLastAt));
  if (wait === 0) {
    doMirrorRender();
    return;
  }
  mirrorTimer = setTimeout(() => {
    mirrorTimer = undefined;
    doMirrorRender();
  }, wait);
}

function doMirrorRender(): void {
  const ctx = mirrorCtx;
  mirrorCtx = undefined;
  if (!ctx) return;
  try {
    const root = linkedRoot();
    if (!root) return;
    const sm = ctx.sessionManager;
    const spaceName = boundSpace(sm.getCwd());
    if (!spaceName) return;
    const title = sm.getSessionName() ?? "pi session";
    const file = mirrorTarget(root, spaceName, title);
    if (!file) return;
    // A mdlive-owned mirror is not ours to write.
    if (mirrorOwnedElsewhere(file)) return;
    const raw = sm.getBranch();
    // SAFETY: session entries are plain JSONL-derived objects; BranchEntry keeps
    // every field optional/unknown, so any entry shape narrows safely at use sites.
    const all: BranchEntry[] = Array.isArray(raw) ? (raw as BranchEntry[]) : [];
    const { body, model } = renderBody(all);
    const state = loadMirrorState();
    const sid = sm.getSessionId();
    const doc = seedMirrorDoc(state, file, title, sid);
    if (!doc.order.includes(sid)) doc.order.push(sid);
    doc.bodies[sid] = body;
    if (model) doc.model = model;
    saveMirrorState(state);
    writeMirrorOut(file, assembleMirror(doc, sid, spaceName, title));
  } catch {
    // Never break the session over mirroring.
  }
}

function writeMirrorOut(file: string, markdown: string): void {
  if (file === mirrorLastFile && markdown === mirrorLastHash) return;
  mirrorLastFile = file;
  mirrorLastHash = markdown;
  mirrorLastAt = Date.now();
  ensureBackup(file);
  atomicWrite(file, markdown);
}

function flushMirrorRender(): void {
  if (mirrorTimer) {
    clearTimeout(mirrorTimer);
    mirrorTimer = undefined;
  }
  doMirrorRender();
}

function mirrorOwnedElsewhere(file: string): boolean {
  const raw = readFileOr(file);
  // The guard sits after the frontmatter, so scan the file head, not the start.
  return raw !== undefined && raw.slice(0, 600).includes(MDLIVE_GUARD_PREFIX);
}

// ---------------------------------------------------------------- extension

const SUBCOMMANDS = [
  "status",
  "link",
  "unlink",
  "use",
  "unuse",
  "new",
  "list",
  "append",
  "log",
  "profile",
];

// Per-session record of the last volatile state we injected, so the message is
// re-sent only when the vault actually changes.
const injectedLiveState = new Map<string, string>();

// New-note gate for the approved layout. Approved folders accept any note
// beneath them; a listed file admits only itself; new top-level notes and
// unapproved folders need add-path first.
function newNoteAllowed(space: Space, relPath: string): boolean {
  if (space.layout.length === 0) return true;
  const norm = relPath.split(sep).join("/");
  const items = space.layout.map((i) => i.path);
  if (items.includes(norm)) return true;
  if (!norm.includes("/")) return false;
  return items.some((p) => p.endsWith("/") && norm.startsWith(p));
}

function approvedFolders(space: Space): string {
  const folders = space.layout
    .filter((i) => i.path.endsWith("/"))
    .map((i) => i.path);
  return folders.length ? folders.join(", ") : "(none)";
}

function needsUI(ctx: ExtensionCommandContext | ExtensionContext): boolean {
  return ctx.hasUI;
}

export default function vault(pi: ExtensionAPI) {
  pi.on("session_start", async (_event, ctx) => {
    updateStatus(ctx);
    renderMirror(ctx);
  });

  // Flush the outgoing session's mirror before switching.
  pi.on("session_before_switch", async () => {
    flushMirrorRender();
  });

  // Rebuild the mirror on every finalized user/assistant message, so the file
  // always reflects the active branch.
  pi.on("message_end", async (event, ctx) => {
    const role = (event.message as { role?: unknown } | undefined)?.role;
    if (role !== "user" && role !== "assistant") return;
    renderMirror(ctx);
  });

  // Rebuild at turn end too, so quiz-only turns still land promptly.
  pi.on("turn_end", async (_event, ctx) => {
    renderMirror(ctx);
  });

  // Stable schema in the system prompt (byte-identical across turns, so provider
  // prefix-caching holds); live file existence as a message only on change.
  pi.on("before_agent_start", async (event, ctx) => {
    const root = linkedRoot();
    if (!root) return undefined;
    const cwd = ctx.sessionManager.getCwd();
    const spaceName = boundSpace(cwd);
    if (!spaceName) return undefined;
    const space = readSpace(root, spaceName);
    if (!space) return undefined;
    const systemPrompt = `${event.systemPrompt}\n\n${stableBlock(root, space)}`;
    const sessionKey = ctx.sessionManager.getSessionId();
    const sessionName = ctx.sessionManager.getSessionName?.() ?? "pi session";
    const mirrorPath = mirrorTarget(root, spaceName, sessionName);
    const sig = liveSignature(space, mirrorPath);
    if (injectedLiveState.get(sessionKey) === sig) return { systemPrompt };
    injectedLiveState.set(sessionKey, sig);
    return {
      systemPrompt,
      message: {
        customType: "vault-state",
        content: liveStatus(space, mirrorPath),
        display: false,
      },
    };
  });

  // Makes the propose rule enforceable instead of advisory. bash mkdir is not
  // parsed, but an unapproved folder achieves nothing: every write into it is
  // blocked here, so the only usable path is ask-then-add-path.
  pi.on("tool_call", async (event, ctx) => {
    let target: string | undefined;
    if (isToolCallEventType("write", event)) target = event.input.path;
    else if (isToolCallEventType("edit", event)) target = event.input.path;
    if (!target) return undefined;
    const root = linkedRoot();
    if (!root) return undefined;
    const spaceName = boundSpace(ctx.sessionManager.getCwd());
    if (!spaceName) return undefined;
    const file = resolvePath(ctx.sessionManager.getCwd(), target);
    if (!inVault(root, file)) {
      // Lesson-skill redirect: teach/probe/learn-* write `.learn/…` relative to
      // the session cwd. Inside a bound space that declares `.learn/`, that
      // content belongs in the vault — block and hand back the real path.
      const space = readSpace(root, spaceName);
      const cwd = ctx.sessionManager.getCwd();
      if (space?.layout.some((i) => i.path === ".learn/")) {
        const learnDir = join(cwd, ".learn");
        const rel = relative(learnDir, file);
        if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)) {
          const vaultRel = relative(space.dir, join(space.dir, ".learn", rel));
          return {
            block: true,
            reason: `vault: lesson state belongs in the space, not the repo. Write to ${join(space.dir, ".learn", rel)} instead (vault path ${vaultRel.split(sep).join("/")}).`,
          };
        }
      }
      return undefined;
    }
    const space = readSpace(root, spaceName);
    if (!space) return undefined;
    const rel = relative(space.dir, file);
    if (rel.startsWith("..")) {
      return {
        block: true,
        reason: `vault: ${file} is inside the linked vault but outside the bound space "${spaceName}" (${space.dir}). Ask the user before writing elsewhere in the vault.`,
      };
    }
    if (existsSync(file)) return undefined;
    if (newNoteAllowed(space, rel)) return undefined;
    return {
      block: true,
      reason: `vault: "${rel}" is not in the approved layout of space "${spaceName}". Ask the user to approve it (ask_user_question), record it with the vault tool's add-path action, then retry. Approved folders: ${approvedFolders(space)}.`,
    };
  });

  // Agent-facing surface: safe, path-confined vault operations + the contract.
  pi.registerTool({
    name: "vault",
    label: "vault",
    description:
      "Working set inside a linked Obsidian-style knowledge vault. Space folder holds user-owned notes — append or edit text you read this session, never rebuild a note. Actions: status = vault + bound space + layout coverage; list = spaces; new = create a space from a profile (name, kind, why); use = bind this cwd to a space; unuse = release this cwd's binding; append = add a block to a path inside the vault (auto-creates with frontmatter); log = append a dated entry to <space>/logs/<today>.md; add-path = record a NEW layout entry the user has approved; profile = show a profile's rules. Paths inside an approved folder are free to create. A NEW note at the space root, or any path inside a folder that is not in the approved layout, is BLOCKED by this extension: ask the user first, then add-path, then retry.",
    parameters: Type.Object({
      action: Type.Union(
        [
          Type.Literal("status"),
          Type.Literal("list"),
          Type.Literal("new"),
          Type.Literal("use"),
          Type.Literal("unuse"),
          Type.Literal("append"),
          Type.Literal("log"),
          Type.Literal("add-path"),
          Type.Literal("profile"),
        ],
        { description: "What to do" },
      ),
      name: Type.Optional(
        Type.String({ description: "Space name for new (human title)" }),
      ),
      kind: Type.Optional(
        Type.String({
          description: "Profile kind for new, e.g. project | study",
        }),
      ),
      why: Type.Optional(
        Type.String({
          description:
            "Why this structure, for new (goes in index.md ## Why this layout)",
        }),
      ),
      space: Type.Optional(
        Type.String({
          description: "Space folder name for use/add-path (default: bound)",
        }),
      ),
      path: Type.Optional(
        Type.String({
          description:
            "Path for append/add-path (vault-relative or absolute inside vault)",
        }),
      ),
      text: Type.Optional(
        Type.String({ description: "Block content for append/log" }),
      ),
      desc: Type.Optional(
        Type.String({ description: "Purpose comment for add-path" }),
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
      const cwd = ctx.sessionManager.getCwd();
      const root = linkedRoot();
      if (!root) {
        return done(
          "vault: no vault linked. Ask the user to run /vault link <path-to-vault>.",
        );
      }
      const bound = (): string | undefined => params.space ?? boundSpace(cwd);

      switch (params.action) {
        case "list": {
          const spaces = listSpaces(root);
          return done(
            spaces.length
              ? `Spaces in ${root}:\n${spaces.map((s) => `  ${s}`).join("\n")}`
              : `No spaces in ${root} yet. Create one with action new.`,
          );
        }
        case "profile": {
          const kinds = listProfiles();
          if (!params.kind) {
            return done(
              `Known profiles:\n${
                kinds.map((p) => `  ${p.kind} — ${p.when}`).join("\n") ||
                "  (none)"
              }`,
            );
          }
          const p = getProfile(params.kind);
          return done(
            p
              ? `# ${p.kind}\n\n${p.body}`
              : `vault: no profile "${params.kind}".`,
          );
        }
        case "new": {
          if (!params.name || !params.kind) {
            return done("vault new needs name and kind.");
          }
          const res = createSpace(root, params.name, params.kind, params.why);
          if (!res.ok) return done(`vault: ${res.error}`);
          bindCwd(cwd, res.space);
          updateStatus(ctx);
          return done(
            `Space created: ${res.dir}\nSeeded: ${res.seeded.join(", ")}\nBound ${cwd} → ${res.space}`,
          );
        }
        case "use": {
          const name = params.space;
          if (!name) return done("vault use needs space.");
          const space =
            readSpace(root, name) ?? readSpace(root, nameSlug(name));
          if (!space) {
            return done(
              `vault: no space "${name}". Existing: ${listSpaces(root).join(", ") || "(none)"}`,
            );
          }
          setBinding(cwd, space.name);
          updateStatus(ctx);
          return done(`vault: bound ${cwd} → ${space.name} (${space.kind})`);
        }
        case "unuse": {
          if (!unbindCwd(cwd)) {
            const still = boundSpace(cwd);
            return done(
              still
                ? `vault: nothing bound directly to ${cwd}; still bound to "${still}" by inheritance.`
                : `vault: this cwd is not bound to any space.`,
            );
          }
          const still = boundSpace(cwd);
          updateStatus(ctx);
          return done(
            still
              ? `vault: unbound ${cwd}, but "${still}" still applies via a parent directory.`
              : `vault: unbound ${cwd}.`,
          );
        }
        case "add-path": {
          const name = bound();
          if (!name)
            return done(
              "vault: no space bound to this cwd. Use space:<name> or vault use.",
            );
          if (!params.path) return done("vault add-path needs path.");
          const res = addLayoutPath(root, name, params.path, params.desc);
          return done(
            res.ok
              ? `Recorded ${params.path} in layout of ${name}. Create it now if the user approved it.`
              : `vault: ${res.error}`,
          );
        }
        case "append": {
          if (!params.path || !params.text)
            return done("vault append needs path and text.");
          const name = bound();
          if (!name)
            return done(
              "vault append: no space bound to this cwd and none given. Bind with vault use or pass space:<name>.",
            );
          const res = appendBlock(root, name, params.path, params.text);
          return done(
            res.ok ? `Appended to ${res.file}` : `vault: ${res.error}`,
          );
        }
        case "log": {
          const name = bound();
          if (!name)
            return done(
              "vault: no space bound to this cwd. Use space:<name> or vault use.",
            );
          if (!params.text) return done("vault log needs text.");
          const res = appendBlock(
            root,
            name,
            join("logs", `${dateSlug()}.md`),
            `## ${timeSlug()}\n\n${params.text}`,
          );
          return done(
            res.ok
              ? `Logged to ${relative(root, res.file)}`
              : `vault: ${res.error}`,
          );
        }
        default: {
          return done(formatStatus(root, cwd));
        }
      }
    },
  });

  pi.registerCommand("vault", {
    description:
      "Knowledge vault: status | link <path> | unlink | use <space> | unuse | new <name> --kind project|study [--why text] | list | append <path> <text> | log <text> | profile <kind>",
    getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
      const words = prefix.trim().split(/\s+/).filter(Boolean);
      if (words.length <= 1) {
        return SUBCOMMANDS.filter((s) => s.startsWith(prefix)).map((s) => ({
          value: s,
          label: s,
        }));
      }
      if (
        words[0] === "use" ||
        (words[0] === "new" && words.includes("--kind"))
      ) {
        const root = linkedRoot();
        if (!root) return null;
        if (words[0] === "use") {
          const rest = words.slice(1).join(" ");
          return listSpaces(root)
            .filter((s) => s.startsWith(rest))
            .map((s) => ({ value: `use ${s}`, label: s }));
        }
        return listProfiles()
          .map((p) => ({
            value: `${words.slice(0, -1).join(" ")}${p.kind}`,
            label: p.kind,
          }))
          .filter((i) => i.value.endsWith(words[words.length - 1]));
      }
      return null;
    },
    handler: async (args, ctx) => {
      const notify = (
        message: string,
        level: "info" | "warning" | "error" = "info",
      ) => {
        if (ctx.hasUI) ctx.ui.notify(message, level);
      };
      const tokens = (args ?? "").trim().split(/\s+/).filter(Boolean);
      const [sub, ...rest] = tokens;
      const cwd = ctx.sessionManager.getCwd();

      try {
        switch (sub) {
          case "link": {
            if (rest.length === 0) {
              const root = linkedRoot();
              notify(
                root
                  ? `Vault linked: ${root}`
                  : "Usage: /vault link <path-to-vault>",
                root ? "info" : "error",
              );
              return;
            }
            const path = resolvePath(cwd, rest.join(" "));
            if (!existsSync(path)) {
              const ok = needsUI(ctx)
                ? await ctx.ui.confirm(
                    "Create vault?",
                    `${path} does not exist. Create it?`,
                  )
                : false;
              if (!ok) {
                notify(`vault: ${path} does not exist.`, "error");
                return;
              }
            }
            mkdirSync(path, { recursive: true });
            // Store the canonical path so symlinked roots compare cleanly.
            const canonical = realExisting(path);
            const state = loadState();
            state.root = canonical;
            saveState(state);
            updateStatus(ctx);
            notify(
              `Vault linked: ${canonical}${
                canonical === path ? "" : ` (resolved from ${path})`
              }${existsSync(join(canonical, ".obsidian")) ? "" : "  (no .obsidian/ — treated as a plain markdown folder)"}`,
              "info",
            );
            return;
          }

          case "unlink": {
            const state = loadState();
            delete state.root;
            // Bindings stay: they are space-name-keyed and still valid if the
            // vault is relinked elsewhere. /vault unuse releases them per-cwd.
            saveState(state);
            updateStatus(ctx);
            notify(
              `Vault unlinked. ${Object.keys(state.spaces ?? {}).length} cwd→space bindings kept for the next link.`,
              "info",
            );
            return;
          }

          case "use": {
            const root = requireRoot(notify);
            if (!root) return;
            if (rest.length === 0) {
              notify(
                `Usage: /vault use <space>. Available: ${listSpaces(root).join(", ") || "(none)"}`,
                "error",
              );
              return;
            }
            const name = rest.join(" ");
            const space =
              readSpace(root, name) ?? readSpace(root, nameSlug(name));
            if (!space) {
              notify(
                `vault: no space "${name}" in ${root}. Create with /vault new ${name} --kind <kind>.`,
                "error",
              );
              return;
            }
            setBinding(cwd, space.name);
            updateStatus(ctx);
            notify(`Bound ${cwd} → ${space.name} (${space.kind})`, "info");
            return;
          }

          case "unuse": {
            const released = unbindCwd(cwd);
            const still = boundSpace(cwd);
            updateStatus(ctx);
            let message: string;
            if (released) {
              message = still
                ? `Unbound ${cwd}, but "${still}" still applies via a parent directory.`
                : `Unbound ${cwd}.`;
            } else {
              message = still
                ? `Nothing bound directly to ${cwd}; inherited from "${still}" — unbind that directory instead.`
                : `Nothing was bound to ${cwd}.`;
            }
            notify(message, "info");
            return;
          }

          case "new": {
            const root = requireRoot(notify);
            if (!root) return;
            let kind = "";
            let why = "";
            const words: string[] = [];
            for (let i = 0; i < rest.length; i++) {
              if (rest[i] === "--kind" && i + 1 < rest.length) kind = rest[++i];
              else if (rest[i] === "--why") {
                const tail: string[] = [];
                while (++i < rest.length && !rest[i].startsWith("--"))
                  tail.push(rest[i]);
                why = tail.join(" ");
                i--;
              } else words.push(rest[i]);
            }
            const name = words.join(" ");
            if (!name) {
              notify(
                `Usage: /vault new <name> --kind <${listProfiles()
                  .map((p) => p.kind)
                  .join("|")}>`,
                "error",
              );
              return;
            }
            if (!kind) {
              if (!needsUI(ctx)) {
                notify("Pass --kind in non-interactive mode.", "error");
                return;
              }
              const kinds = listProfiles();
              const choice = await ctx.ui.select(
                `What kind of space is "${name}"?`,
                kinds.map((p) => `${p.kind} — ${p.when}`),
              );
              if (!choice) {
                notify("/vault new cancelled.", "warning");
                return;
              }
              kind = choice.split(" — ")[0];
            }
            const res = createSpace(root, name, kind, why);
            if (!res.ok) {
              notify(`vault: ${res.error}`, "error");
              return;
            }
            bindCwd(cwd, res.space);
            updateStatus(ctx);
            notify(
              `Space created: ${res.dir}\nSeeded: ${res.seeded.join(", ")}\nNext: fill in ## Why this layout and ## Now in index.md`,
              "info",
            );
            return;
          }

          case "list": {
            const root = requireRoot(notify);
            if (!root) return;
            const spaces = listSpaces(root);
            notify(
              spaces.length
                ? `Spaces in ${root}:\n${spaces.map((s) => `  ${s}`).join("\n")}`
                : `No spaces in ${root} yet.`,
              "info",
            );
            return;
          }

          case "append": {
            const root = requireRoot(notify);
            if (!root) return;
            if (rest.length < 2) {
              notify("Usage: /vault append <path.md> <text>", "error");
              return;
            }
            const name = boundSpace(cwd);
            if (!name) {
              notify(
                "This directory is not bound to a space. /vault use <space> first.",
                "error",
              );
              return;
            }
            const res = appendBlock(
              root,
              name,
              rest[0],
              rest.slice(1).join(" "),
            );
            notify(
              res.ok ? `Appended to ${res.file}` : `vault: ${res.error}`,
              res.ok ? "info" : "error",
            );
            return;
          }

          case "log": {
            const root = requireRoot(notify);
            if (!root) return;
            let text = rest.join(" ");
            if (!text) {
              // No text: summarize the session's own tool calls so the user
              // doesn't have to author the entry. Mechanical, not prose — the
              // extension has no LLM — but it "does its shit" from the branch.
              const summary = summarizeBranch(ctx.sessionManager);
              if (!summary) {
                notify("Nothing to log: no tool calls this session.", "info");
                return;
              }
              text = summary;
            }
            const name = boundSpace(cwd);
            if (!name) {
              notify(
                "This directory is not bound to a space. /vault use <space> first.",
                "error",
              );
              return;
            }
            const res = appendBlock(
              root,
              name,
              join("logs", `${dateSlug()}.md`),
              `## ${timeSlug()}\n\n${text}`,
            );
            notify(
              res.ok
                ? `Logged to ${relative(root, res.file)}`
                : `vault: ${res.error}`,
              res.ok ? "info" : "error",
            );
            return;
          }

          case "profile": {
            if (rest.length === 0) {
              const kinds = listProfiles();
              notify(
                kinds.length
                  ? `Profiles:\n${kinds.map((p) => `  ${p.kind} — ${p.when}`).join("\n")}`
                  : `No profiles in ${profileDir()}.`,
                "info",
              );
              return;
            }
            const p = getProfile(rest.join(" "));
            notify(
              p ? p.body : `vault: no profile "${rest.join(" ")}".`,
              p ? "info" : "error",
            );
            return;
          }

          default: {
            const root = linkedRoot();
            if (!root) {
              notify(
                "No vault linked. /vault link <path-to-vault>, then /vault new <name> --kind <kind>.",
                "info",
              );
              return;
            }
            notify(formatStatus(root, cwd), "info");
          }
        }
      } catch (error) {
        notify(`vault error: ${error}`, "error");
      }
    },
  });
}

function requireRoot(
  notify: (m: string, l?: "info" | "warning" | "error") => void,
): string | undefined {
  const root = linkedRoot();
  if (!root)
    notify("/vault: no vault linked. /vault link <path> first.", "error");
  return root;
}

// Summarize a session's own tool calls into a short log line, so `/vault log`
// with no text can fill itself in from the branch instead of the user authoring
// it. Pure JS (no LLM), so this is a mechanical trace, not natural prose — but
// it names the real files and actions that happened this session.
const SUMMARIZE_SKIP_TOOLS = new Set(["read", "effective_config", "project_scan"]);

function summarizeBranch(sm: { getBranch: () => unknown[] }): string {
  const branch = (sm?.getBranch?.() ?? []) as Array<Record<string, unknown>>;
  const items: string[] = [];

  for (const entry of branch) {
    if (!entry || typeof entry !== "object") continue;
    const msg = entry.message as { role?: unknown; content?: unknown } | undefined;
    if (msg?.role !== "assistant") continue;
    const content = msg.content as Array<Record<string, unknown>> | undefined;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      // Branch entries store tool calls as { type: "toolCall", name, arguments }.
      if (part.type !== "toolCall" || typeof part.name !== "string") continue;
      const name = part.name;
      if (SUMMARIZE_SKIP_TOOLS.has(name)) continue;
      const rawArgs = part.arguments;
      const args =
        typeof rawArgs === "string"
          ? (() => {
              try {
                return JSON.parse(rawArgs) as Record<string, unknown>;
              } catch {
                return {};
              }
            })()
          : (rawArgs as Record<string, unknown> ?? {});

      const phrase = phraseForTool(name, args);
      if (phrase) items.push(phrase);
    }
  }

  // Collapse consecutive duplicates, then render as a scannable bullet list.
  const deduped: string[] = [];
  for (const it of items) {
    if (deduped.length && deduped[deduped.length - 1] === it) continue;
    deduped.push(it);
  }
  if (deduped.length === 0) return "";
  return deduped.map((d) => `- ${d}`).join("\n");
}

function phraseForTool(name: string, args: Record<string, unknown>): string {
  const path = typeof args.path === "string" ? args.path : undefined;
  switch (name) {
    case "write":
      return path ? `Created ${relToVault(path)}` : "Ran write";
    case "edit":
      return path ? `Edited ${relToVault(path)}` : "Ran edit";
    case "rm":
    case "bash": {
      const cmd = typeof args.command === "string" ? args.command : undefined;
      if (!cmd) return name === "bash" ? "Ran bash" : "";
      const m = cmd.trim().match(/^(\w+)\s*(.*)$/);
      const bin = m?.[1];
      const rest = (m?.[2] ?? "").trim();
      // Only surface bash that materially changes the workspace.
      if (!/^mkdir|rm|mv|cp|ln|git|npm|pnpm|yarn|node|sed|cat|grep/.test(bin)) return "";
      const target = rest.replace(/^-[a-zA-Z]+( \S+)?/g, "").trim();
      const where = target ? ` ${relToVault(target)}` : "";
      return bin === "mkdir"
        ? `Created directory${where}`
        : bin === "rm"
          ? `Removed ${where}`
          : `${bin}${where}`;
    }
    case "vault": {
      const action = typeof args.action === "string" ? args.action : "";
      const space = typeof args.space === "string" ? args.space : undefined;
      const name2 = typeof args.name === "string" ? args.name : undefined;
      if (action === "new" && name2) return `Created ${name2} space`;
      if (action === "use" && space) return `Bound to ${space}`;
      if (action === "log") return "Logged session";
      if (action) return `vault:${action}`;
      return "";
    }
    case "subagent":
      return "Ran subagent";
    default:
      return `ran ${name}`;
  }
}

// Prefer vault-relative paths so the log reads like the vault, not the cwd.
// Files outside the vault (config, extensions) fall back to agent-dir-relative
// so they read as `settings.json` instead of a 20-char absolute path.
function relToVault(p: string): string {
  const pathMod = require("node:path");
  const abs = pathMod.resolve(p);
  for (const root of [linkedRoot(), agentDir()]) {
    if (!root) continue;
    let base = root;
    try {
      base = pathMod.realpathSync(root);
    } catch {
      /* fall through with unresolved root */
    }
    const rel = pathMod.relative(base, abs);
    if (rel && !rel.startsWith("..") && !pathMod.isAbsolute(rel)) return rel;
  }
  return p;
}

function updateStatus(ctx: ExtensionCommandContext | ExtensionContext): void {
  if (!ctx.hasUI) return;
  const root = linkedRoot();
  if (!root) {
    ctx.ui.setStatus(STATUS_KEY, undefined);
    return;
  }
  const space = boundSpace(ctx.sessionManager.getCwd());
  const label = basename(root);
  ctx.ui.setStatus(
    STATUS_KEY,
    space ? `vault:${label}/${space}` : `vault:${label}`,
  );
}
