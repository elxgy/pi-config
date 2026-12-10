# pi-config

My [pi](https://pi.dev) coding-agent config, reproducible: settings, global `AGENTS.md`, custom theme, local shell, question picker, task tracker, subagents, and other extensions, keybindings, teaching skills, and the package list — plus a one-line installer.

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
| `~/.pi/agent/extensions/pengus-shell.ts` | Pi shell with a context and activity sidebar, matching composer and transcript cards, copy buttons, compact tool output, a runtime footer, and a **Lens** panel row fed by pi-lens `pi-lens/analysis-complete` bus events (the pi-lens widget is off, so the panel is the view of code health) |
| `~/.pi/agent/extensions/pengus-questions.ts` | Shell-styled `ask_user_question` picker with options, Markdown previews, and custom answers |
| `~/.pi/agent/extensions/pengus-todo.ts` | Local `todo` tool with task state saved in the session and surfaced in the shell |
| `~/.pi/agent/extensions/pengus-subagents.ts` | Local subagent runner with live activity in the shell sidebar |
| `~/.pi/agent/extensions/pi-basalt-phases/` | Project SWARM's Pi side (skeleton): phase-triggered Basalt hot-swap orchestration — provider/virtual-model routing, phase store, telemetry. Developed with `~/Projects/SWARM`; loaded via the `pi.extensions` manifest |
| `~/.pi/agent/pengus-shell.json` | chrome config: `panelWidth`, `minWidthForPanel` (keeps at least 20 transcript columns plus the gutter), ordered `panelRows` / `stripSegments` with per-row on/off (`[]` = all default rows on, in default order), `bubbleTintRatio` (accent mixed into the bubble/editor fill), `panelTintRatio` (bg mixed toward the theme surface for the panel column); loaded at session_start — mid-session edits need a session replacement; missing or bad values fall back to the defaults with a notify |
| `~/.pi/agent/skills/*` | teach / probe / learn-profile / learn-verify / learn-visual (one-to-one tutoring skills) + ported OpenBot skills: ui-craft, gpg-push-guard, worktree-handoff, project-setup, clean-code-testing |
| `~/.pi/agent/mcp.json` | context7 MCP server — pi's **builtin** MCP (no adapter extension); `/mcp` and `pi mcp list` manage it |
| `~/.pi/agent/sol-pi.json` | SoL-Pi config: all four efficiency mechanisms on, Evidence-Preserving Reducer on `basalt-qwen4/Qwen4-35B-A3B`, `cacheWriteReadRatio: 0` (local server: cache writes cost nothing extra) |
| `~/.pi/agent/models.json` | provider catalog — qwen4 only (inkling removed); the repo copy is the source of truth |
| `scripts/patch-pi-tui.cjs` | re-applies the pi-tui dist patches on every install (image-compositor gate in the standalone TUI and the CLI bundle) |
| `scripts/check-pi.mjs` | advisory setup check: default model local + online, subagent extension entries present |
| `~/.pi/agent/agents/*.md` | subagent profiles (scout, researcher, reviewer, planner, worker) overriding the `pengus-subagents` builtins; all pinned to `basalt-qwen4/Qwen4-35B-A3B` |
| `~/.pi-lens/config.json` | Enables LSP by default; diagnostics widget off and LSP footer status hidden (the shell's Lens panel row replaces both). This checkout also warms TypeScript through `.pi-lens.json`. |
| pi packages | `pi-web-access`, `pi-lens`, `pi-simplify`, `SoL-Pi` |

Re-running is safe: files are overwritten from the repo, your `auth.json` and sessions are never touched. A stale `~/.config/mcp/mcp.json` (retired pi-mcp-adapter location) is backed up once and removed.

Install side effects worth knowing: `pi install` runs npm against a foreign manifest and prunes the managed release's own `node_modules`, so the script restores the release from its lockfile before every package install and once more after; `typebox` and `@earendil-works` are symlinked into `extensions/node_modules` so tool imports and LSP resolve; the pi-tui dist patches are re-applied; and `scripts/check-pi.mjs` runs last as an advisory (reported, never fails the install).

**Terminal requirement:** the kengus background paint travels as an OSC 11 sequence, which tmux swallows unless `~/.tmux.conf` has `set -g allow-passthrough on` (already set on this machine; outside tmux no config is needed).

## After install

1. `pi` → `/login` — provider auth (API keys/subscriptions) is deliberately **not** in this repo.
2. `/model` → Ctrl+S — save your startup default.
3. `pi list` — confirm packages; `pi update --all` later.
4. Restart pi — extensions and skills load at session start, not on config reload.

## Local tools

- `ask_user_question` opens the shell-styled picker in Pi. The RPC picker also supports option selection and custom answers. Notes and rendered Markdown previews are available in the terminal.
- `todo` shows the current branch's progress in the sidebar. Use `/todos` for the full list on small terminals. Existing task entries are read from session history.
- `subagent` accepts a single task or a bounded parallel task group. Use `/subagents`, `/subagents-stop`, and `/subagents-result` to manage runs in the current session. Saved workflows and cross-session resume from the retired package require a separate migration.

## Not reproducible (by design)

`auth.json` (secrets), sessions, `mdlive.json` (runtime state), `models-store.json` (cache), trust decisions.

## Repo layout

```text
agent/          # dropped into ~/.pi/agent/
  settings.json  AGENTS.md  keybindings.json  models.json
  mcp.json  sol-pi.json  pengus-shell.json
  agents/{scout,researcher,reviewer,planner,worker}.md
  themes/{pengus,kengus}.json
  extensions/{mdlive,vault,builtin-tool-renderer,pengus-shell}.ts
  extensions/{pengus-questions,pengus-todo,pengus-subagents}.ts
  extensions/pengus-todo/  extensions/pengus-ui/  extensions/pi-basalt-phases/
  vault/profiles/{project,study}.md
  skills/{teach,probe,learn-*}
  skills/{ui-craft,gpg-push-guard,worktree-handoff,
          project-setup,clean-code-testing}   # ported from OpenBot
scripts/{check-pi.mjs,patch-pi-tui.cjs}
config/pi-lens.json
install.sh
```
