# pi-config

My [pi](https://pi.dev) coding-agent config, reproducible: settings, global `AGENTS.md`, custom theme, extensions (mdlive, vault, tool renderer, pengus-shell), keybindings, teaching skills, and the package list — plus a one-line installer.

## Install

```bash
curl -fsSL https://raw.githubusercontent.com/elxgy/pi-config/main/install.sh | bash
```

Or clone and run:

```bash
git clone https://github.com/elxgy/pi-config && cd pi-config && ./install.sh
```

Requirements: Linux/macOS, Node.js ≥ 22 with npm, `git`.

## What it installs

| Path | What |
| --- | --- |
| `~/.pi/agent/settings.json` | theme, model defaults, thinking level, tools, package list |
| `~/.pi/agent/AGENTS.md` | global instructions (learning / researching / coding rules) |
| `~/.pi/agent/keybindings.json` | custom keybindings (session new/tree/resume, prompt history) |
| `~/.pi/agent/themes/kengus.json` | active theme — the Kengus palette (your zed theme: Tokyo Night × Kanagawa mix); `pengus.json` (gruvbox pink & mint) ships as a fallback |
| `~/.pi/agent/extensions/mdlive.ts` | live Markdown mirror of agent output (auto-links in `.learn/` folders) |
| `~/.pi/agent/extensions/vault.ts` | `/vault` knowledge-vault working set: link a vault, create typed "spaces", inject the space's schema + rules per turn |
| `~/.pi/agent/vault/profiles/*.md` | declarative space profiles (`project`, `study`) — add a domain by writing markdown, no code |
| `~/.pi/agent/extensions/builtin-tool-renderer.ts` | compact call/result rendering for the built-in tools (`read`, `grep`, `find`, `ls`, `bash`, `edit`, `write`) — same tools, same behavior, nicer output |
| `~/.pi/agent/extensions/pengus-shell.ts` | the pi chrome: kengus background paint, a live side panel (session, model + thinking, context bar, tokens, cost, git, todo, MCP servers + state, running subagents, statuses) in one color family, an opencode-like runtime-only footer strip (static interrupt dots — the pulse lives on the header spinner — run counts, context, key hints), accent-tinted user message and editor boxes on a tinted panel surface (bar | 1-col gap | fill, cards stop one column short of the panel), slim header, telemetry notify, copy buttons, compact tool view for extension/MCP tools — replaces pi-open-tui and `/dash` |
| `~/.pi/agent/pengus-shell.json` | chrome config: `panelWidth`, `minWidthForPanel` (validated against `panelWidth + 20`), ordered `panelRows` / `stripSegments` with per-row on/off (`[]` = all default rows on, in default order), `bubbleTintRatio` (accent mixed into the bubble/editor fill), `panelTintRatio` (bg mixed toward the theme surface for the panel column); loaded at session_start — mid-session edits need a session replacement; missing or bad values fall back to the defaults with a notify |
| `~/.pi/agent/skills/*` | teach / probe / learn-profile / learn-verify / learn-visual (one-to-one tutoring skills) |
| `~/.config/mcp/mcp.json` | context7 MCP server (no status icon) |
| pi packages | `pi-web-access`, `pi-subagents`, `pi-lens`, `pi-simplify`, `pi-mcp-adapter`, `rpiv-todo`, `rpiv-ask-user-question`, `SoL-Pi` |

Re-running is safe: files are overwritten from the repo, your `auth.json` and sessions are never touched. An existing `~/.config/mcp/mcp.json` is backed up first.

**Terminal requirement:** the kengus background paint travels as an OSC 11 sequence, which tmux swallows unless `~/.tmux.conf` has `set -g allow-passthrough on` (already set on this machine; outside tmux no config is needed).

## After install

1. `pi` → `/login` — provider auth (API keys/subscriptions) is deliberately **not** in this repo.
2. `/model` → Ctrl+S — save your startup default.
3. `pi list` — confirm packages; `pi update --all` later.

## Not reproducible (by design)

`auth.json` (secrets), sessions, `mdlive.json` (runtime state), `models-store.json` (cache), trust decisions.

## Repo layout

```text
agent/          # dropped into ~/.pi/agent/
  settings.json  AGENTS.md  keybindings.json
  themes/{pengus,kengus}.json
  extensions/{mdlive,vault,builtin-tool-renderer,pengus-shell}.ts
  vault/profiles/{project,study}.md
  skills/{teach,probe,learn-*}
config/mcp.json # → ~/.config/mcp/mcp.json
install.sh
```
