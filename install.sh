#!/usr/bin/env bash
# Install pi + this repo's configuration into ~/.pi/agent (idempotent).
# Usage: curl -fsSL https://raw.githubusercontent.com/elxgy/pi-config/main/install.sh | bash
set -euo pipefail

REPO_URL="${PI_CONFIG_REPO:-https://github.com/elxgy/pi-config}"
AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"

log() { printf '\033[1;36m[pi-config]\033[0m %s\n' "$*"; }

# pi install prunes the managed release's own node_modules (npm runs against a
# foreign manifest), so a fresh `pi` launch breaks after the first install.
# Restore from the release lockfile before every install and once more after.
restore_release() {
  local rel
  rel="$AGENT_DIR/install/releases/$(cat "$AGENT_DIR/install/current-version" 2>/dev/null)"
  if [ ! -e "$rel/node_modules/@earendil-works/pi-coding-agent" ] && [ -f "$rel/package.json" ]; then
    log "Restoring pruned release node_modules..."
    (cd "$rel" && npm install --no-audit --no-fund >/dev/null)
  fi
}

# 1. pi itself
need_node() {
  node -e 'process.exit(process.versions.node.split(".")[0] >= 22 ? 0 : 1)' 2>/dev/null
}
if ! command -v pi >/dev/null 2>&1; then
  if ! command -v npm >/dev/null 2>&1 || ! need_node; then
    log "Node.js >= 22 with npm is required (found: $(node -v 2>/dev/null || echo none))."
    exit 1
  fi
  log "Installing pi..."
  npm install -g --ignore-scripts @earendil-works/pi-coding-agent
  hash -r 2>/dev/null || true
  PATH="$(npm prefix -g)/bin:$PATH"
else
  log "pi found: $(command -v pi)"
fi

# 2. clone the config repo to a temp dir
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
log "Cloning config..."
git clone --depth 1 "$REPO_URL" "$TMP/repo"

# 3. drop files into the agent dir (never touching auth.json)
# settings.json is overwritten from the repo, but /model persists model choice
# into it — back it up so a reinstall never silently loses runtime choices.
if [ -f "$AGENT_DIR/settings.json" ]; then
  cp "$AGENT_DIR/settings.json" "$AGENT_DIR/settings.json.bak.$(date +%s)"
  log "Backed up existing settings.json"
fi
mkdir -p "$AGENT_DIR"
log "Installing settings, AGENTS.md, theme, extensions, skills, UI config..."
cp "$TMP/repo/agent/settings.json" "$AGENT_DIR/settings.json"
cp "$TMP/repo/agent/models.json" "$AGENT_DIR/models.json"
cp "$TMP/repo/agent/AGENTS.md" "$AGENT_DIR/AGENTS.md"
cp "$TMP/repo/agent/keybindings.json" "$AGENT_DIR/keybindings.json"
cp "$TMP/repo/agent/pengus-shell.json" "$AGENT_DIR/pengus-shell.json"
mkdir -p "$AGENT_DIR/themes"
cp -R "$TMP/repo/agent/themes/." "$AGENT_DIR/themes/"
mkdir -p "$AGENT_DIR/extensions"
# Retired chrome extensions: a stale copy next to the source keeps loading.
rm -f "$AGENT_DIR/extensions/dashboard.ts" "$AGENT_DIR/extensions/spike-shell.ts" "$AGENT_DIR/extensions/pengus-meter.ts"
cp "$TMP/repo/agent/extensions/builtin-tool-renderer.ts" "$AGENT_DIR/extensions/builtin-tool-renderer.ts"
cp "$TMP/repo/agent/extensions/pengus-colab.ts" "$AGENT_DIR/extensions/pengus-colab.ts"
cp "$TMP/repo/agent/extensions/pengus-context.ts" "$AGENT_DIR/extensions/pengus-context.ts"
cp "$TMP/repo/agent/extensions/pengus-jobs.ts" "$AGENT_DIR/extensions/pengus-jobs.ts"
cp "$TMP/repo/agent/extensions/pengus-shell.ts" "$AGENT_DIR/extensions/pengus-shell.ts"
cp "$TMP/repo/agent/extensions/pengus-questions.ts" "$AGENT_DIR/extensions/pengus-questions.ts"
cp "$TMP/repo/agent/extensions/pengus-todo.ts" "$AGENT_DIR/extensions/pengus-todo.ts"
# cp -R merges; clear first so a repo-side rename/delete leaves no stale file.
rm -rf "$AGENT_DIR/extensions/pengus-todo" "$AGENT_DIR/extensions/pengus-ui" "$AGENT_DIR/extensions/pi-basalt-phases"
cp -R "$TMP/repo/agent/extensions/pengus-todo" "$AGENT_DIR/extensions/"
cp -R "$TMP/repo/agent/extensions/pengus-ui" "$AGENT_DIR/extensions/"
cp "$TMP/repo/agent/extensions/pengus-subagents.ts" "$AGENT_DIR/extensions/pengus-subagents.ts"
cp -R "$TMP/repo/agent/extensions/pi-basalt-phases" "$AGENT_DIR/extensions/"
# pi loads every *.ts AND *.js in extensions/ — a stale compiled copy next to
# the source makes the loader register each tool twice ("Tool ... conflicts").
rm -f "$AGENT_DIR/extensions"/*.js
mkdir -p "$AGENT_DIR/skills"
rm -rf "$AGENT_DIR/skills"/*
cp -R "$TMP/repo/agent/skills"/. "$AGENT_DIR/skills/"

# 4. native MCP (pi builtin: context7), SoL-Pi config, subagent profiles
cp "$TMP/repo/agent/mcp.json" "$AGENT_DIR/mcp.json"
cp "$TMP/repo/agent/sol-pi.json" "$AGENT_DIR/sol-pi.json"
mkdir -p "$AGENT_DIR/agents"
cp "$TMP/repo/agent/agents"/*.md "$AGENT_DIR/agents/"
# Retired: the pi-mcp-adapter config location (one-time backup).
if [ -f "$HOME/.config/mcp/mcp.json" ]; then
  cp "$HOME/.config/mcp/mcp.json" "$HOME/.config/mcp/mcp.json.bak.retired-mcp-adapter"
fi
rm -f "$HOME/.config/mcp/mcp.json"

# Persist pi-lens defaults (LSP on, widget off, LSP footer status hidden) without
# overwriting other pi-lens settings.
lens_config="${PI_LENS_CONFIG_PATH:-$HOME/.pi-lens/config.json}"
if [ -z "${PI_LENS_CONFIG_PATH:-}" ] && [ -n "${PI_CODING_AGENT_DIR:-}" ] \
    && [ ! -e "$lens_config" ] && [ -f "$AGENT_DIR/extensions/pi-lens.json" ]; then
  lens_config="$AGENT_DIR/extensions/pi-lens.json"
fi
node --input-type=module - "$TMP/repo/config/pi-lens.json" "$lens_config" <<'JS'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const [defaultsPath, configPath] = process.argv.slice(2);
const defaults = JSON.parse(readFileSync(defaultsPath, "utf8"));
const settings = existsSync(configPath) ? JSON.parse(readFileSync(configPath, "utf8")) : {};
let dirty = false;
const ensureSection = (section, key) => {
  const value = defaults[section]?.[key];
  if (value === undefined) return;
  settings[section] ??= {};
  if (settings[section][key] !== value) { settings[section][key] = value; dirty = true; }
};
ensureSection("lsp", "enabled");
ensureSection("widget", "visible");
ensureSection("ui", "hideLspStatus");
if (dirty) {
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, JSON.stringify(settings, null, 2) + "\n");
}
JS

# 5. packages (same list the repo's settings.json expects)
log "Installing pi packages (takes a minute)..."
while IFS= read -r pkg; do
  [ -z "$pkg" ] && continue
  restore_release
  pi install "$pkg" || log "WARN: $pkg failed — install it manually later"
done < <(node -e '
  const fs=require("fs");
  const p=process.argv[1];
  const j=JSON.parse(fs.readFileSync(p,"utf8"));
  (j.packages||[]).forEach(x=>console.log(typeof x==="string"?x:x.source));
' "$AGENT_DIR/settings.json")

# 5a. The last install pruned again; leave the release whole.
restore_release

# 5b. Link the managed runtime packages for tools that resolve imports outside Pi.
RELEASE_NODE_MODULES="$(ls -d "$AGENT_DIR"/install/releases/*/node_modules 2>/dev/null | sort -V | tail -1 || true)"
mkdir -p "$AGENT_DIR/extensions/node_modules"
if [ -n "$RELEASE_NODE_MODULES" ] && [ -d "$RELEASE_NODE_MODULES/typebox" ]; then
  ln -sfn "$RELEASE_NODE_MODULES/typebox" "$AGENT_DIR/extensions/node_modules/typebox"
elif [ -d "$AGENT_DIR/npm/node_modules/typebox" ]; then
  ln -sfn "$AGENT_DIR/npm/node_modules/typebox" "$AGENT_DIR/extensions/node_modules/typebox"
elif [ ! -e "$AGENT_DIR/extensions/node_modules/typebox" ]; then
  log "Installing typebox for extensions..."
  (cd "$AGENT_DIR/extensions" && npm install --no-save typebox >/dev/null)
fi

# 5c. Keep the Pi package imports resolvable for LSP and pi-lens.
if [ -n "$RELEASE_NODE_MODULES" ] && [ -d "$RELEASE_NODE_MODULES/@earendil-works" ]; then
  for d in "$AGENT_DIR/extensions/node_modules" "$AGENT_DIR/npm/node_modules"; do
    mkdir -p "$d"
    rm -rf "$d/@earendil-works"
    ln -sfn "$RELEASE_NODE_MODULES/@earendil-works" "$d/@earendil-works"
  done
fi

# 5d. Patch the standalone TUI and the copy embedded in the Pi CLI.
PI_TUI_NODE_MODULES="$RELEASE_NODE_MODULES"
if [ -f "$AGENT_DIR/install/current-version" ]; then
  CURRENT_RELEASE="$(cat "$AGENT_DIR/install/current-version")"
  PI_TUI_NODE_MODULES="$AGENT_DIR/install/releases/$CURRENT_RELEASE/node_modules"
elif [ -z "$PI_TUI_NODE_MODULES" ]; then
  PI_TUI_NODE_MODULES="$(npm root -g)"
fi
if [ -f "$PI_TUI_NODE_MODULES/@earendil-works/pi-tui/dist/tui.js" ]; then
  node "$TMP/repo/scripts/patch-pi-tui.cjs" "$PI_TUI_NODE_MODULES"
fi

# 5e. Setup check: default model online, subagent extension entries present.
# Advisory — reported, never fails the install.
if [ -f "$TMP/repo/scripts/check-pi.mjs" ]; then
  node "$TMP/repo/scripts/check-pi.mjs" || log "check-pi reported issues (advisory)"
fi

log "Done."
echo
echo "Next steps:"
echo "  1) provider auth is NOT stored here — run:  pi   →   /login   (per provider)"
echo "  2) pick your default model:                 /model (Ctrl+S saves it)"
echo "  3) verify:                                  pi list   (packages) / /settings"
