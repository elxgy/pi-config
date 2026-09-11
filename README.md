# pi-config

My [pi](https://pi.dev) coding-agent config, reproducible: settings, global `AGENTS.md`, custom theme, the `mdlive` extension, teaching skills, and the package list — plus a one-line installer.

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
| `~/.pi/agent/settings.json` | theme, model defaults, thinking level, tools, subagent profiles (4 enabled, pinned models), package list |
| `~/.pi/agent/AGENTS.md` | global instructions (learning / researching / coding rules) |
| `~/.pi/agent/zentui.json` | pi-zentui appearance config |
| `~/.pi/agent/themes/pengus.json` | custom theme |
| `~/.pi/agent/extensions/mdlive.ts` | live Markdown mirror of agent output (auto-links in `.learn/` folders) |
| `~/.pi/agent/extensions/vault.ts` | `/vault` knowledge-vault working set: link a vault, create typed "spaces", inject the space's schema + rules per turn |
| `~/.pi/agent/vault/profiles/*.md` | declarative space profiles (`project`, `study`) — add a domain by writing markdown, no code |
| `~/.pi/agent/extensions/pi-tool-display/config.json` | disables pi-tool-display's tool overrides, keeping `read`/`grep`/`find`/`ls`/`bash`/`edit`/`write` as builtins so subagents keep their file tools (loses the compact tables) |
| `~/.pi/agent/skills/*` | teach / probe / learn-profile / learn-verify / learn-visual (one-to-one tutoring skills) |
| `~/.config/mcp/mcp.json` | context7 MCP server (no status icon) |
| pi packages | `pi-web-access`, `pi-subagents`, `pi-lens`, `pi-simplify`, `pi-mcp-adapter`, `pi-tool-display`, `pi-zentui`, `rpiv-todo`, `rpiv-ask-user-question` |

Re-running is safe: files are overwritten from the repo, your `auth.json` and sessions are never touched. An existing `~/.config/mcp/mcp.json` is backed up first.

## After install

1. `pi` → `/login` — provider auth (API keys/subscriptions) is deliberately **not** in this repo.
2. `/model` → Ctrl+S — save your startup default.
3. `pi list` — confirm packages; `pi update --all` later.

## Not reproducible (by design)

`auth.json` (secrets), sessions, `mdlive.json` (runtime state), `models-store.json` (cache), trust decisions.

## Repo layout

```text
agent/          # dropped into ~/.pi/agent/
  settings.json  AGENTS.md  zentui.json
  themes/pengus.json
  extensions/mdlive.ts
  extensions/vault.ts
  extensions/pi-tool-display/config.json
  vault/profiles/{project,study}.md
  skills/{teach,probe,learn-*}
config/mcp.json # → ~/.config/mcp/mcp.json
install.sh
```
