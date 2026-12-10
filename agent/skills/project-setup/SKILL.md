---
name: project-setup
description: Set up a new OpenBot project channel (like Chai or Coding) with the coding team, structured channel instructions, sidebar section placement, shared handoff path, and configuration guardrails. Use when the user asks to create or configure a new project channel or project workspace in OpenBot.
example-prompt: Set up a new project channel for my Rust desktop app at ~/Projects/pulse using the coding team.
---

# OpenBot Project Channel Setup

Use this workflow to create and wire a new project channel cleanly in OpenBot, matching established team conventions without duplicating channels or hardcoding stale agent IDs.

## 1. Pre-Flight Discovery

Before proposing or making changes, inspect the current OpenBot state:
1. Call `openbot.list_channels` (`{}`) to verify no matching channel already exists (update an existing channel instead of creating a duplicate).
2. Call `openbot.list_agents` and `openbot.list_sections` to get live agent IDs, roles, leads, and sidebar sections.
3. Read `/home/pengusz/OpenBot/Shared/TEAM_PROTOCOL.md` (if present) so channel instructions match the current roster, local-agent failover, and engineering/UI/git policies.
4. Check `openbot.list_local_skills` if any new project-specific agents will be created so required team skills can be installed.

## 2. Clarify Missing Choices (One Short Round)

Only ask about decisions not already answered by the user's prompt (use `openbot.ask_user` with 1–3 concise questions and recommended defaults):
- **Project scope & path:** Channel name, short title, repo/project path(s) (e.g., `~/Projects/<slug>`), and any key architecture boundaries or forbidden paths.
- **Channel mode & placement:** Dedicated single-project channel (recommended `isolated: true` so project memories stay scoped to the channel) vs. multi-project channel, plus sidebar section. Resolve the section live with `openbot.list_sections`: default to the section that already holds the coding team (currently `Infernum`) unless the user requests another, and create a new section only when asked.
- **Roster:** The full coding roster from `openbot.list_agents` / `TEAM_PROTOCOL.md`, including the lead and overflow implementer/reviewer where available (default), or a custom subset / newly created specialist agent.

## 3. Respect Configuration Guardrails

- **Confirm non-trivial config changes:** Proceed directly when the user explicitly requests creating the channel with clear parameters; confirm before altering existing agents, sections, or unrelated settings.
- **Do not add `~/Projects` globally:** Never instruct or configure agents to add `~/Projects` by default. Remind the user to insert only the specific project folder(s) needed in OpenBot's `Folders` UI setting.
- **Keep global team standards intact:** Incremental local user-only git commits per verified feature/batch (no bloated mega-commits, no OpenBot co-author trailer or GitHub MCP commit authoring, GPG sign with away unsigned fallback, explicit-user-only push with mandatory GPG check), Linux-first & native desktop preference, anti-slop UI craft (`ui-craft`), clean code & E2E-first testing (`clean-code-testing`), worktree/handoff discipline (`worktree-handoff`, persistent `Shared/worktrees` paths), natural group-chat conversation that expands for findings, decisions, and evidence, full current coding-roster awareness including overflow implementer/verifier and overflow reviewer (`astaroth`, `belial`) and `big one` for OpenBot config/project setup, plus worker notification hygiene (lead notifications on; workers, including overflow `astaroth`/`belial`, muted).

## 4. Create & Wire the Channel

1. **Create the channel** with `openbot.create_channel`:
   - `name`: Clean project/channel name shown in the sidebar.
   - `title`: Concise one-line summary (include repo path for single-project channels, e.g., `Native Linux audio mixer (~/Projects/pulse)`).
   - `leadAgentId`: Live ID of the chosen lead agent (e.g., `baal`).
   - `memberAgentIds`: Live IDs of the participating agents.
   - `isolated`: `true` for dedicated single-project channels (unless user asks to share memories).
   - `icon`: Pick a fitting `name` and `hue` that visually distinguishes the channel from existing ones.
   - `instructions`: Follow this concise structure:
     ```text
     Channel scope: <project purpose> at <repo path(s)>.

     Mandatory references:
     - Read <repo>/AGENTS.md (or CLAUDE.md) first; repo rules override generic defaults.
     - Follow /home/pengusz/OpenBot/Shared/TEAM_PROTOCOL.md and installed team skills (ui-craft, clean-code-testing, worktree-handoff, gpg-push-guard).

     Team routing & roster:
     - Lead (<lead>) scopes, delegates scouting, research, edits, tests, and git commits to light/specialist teammates (never executing repo writes/commits or bulk research inline), audits evidence, and synthesizes final answers.
     - List every channel member and role briefly (architect/planner/reviewer, UI designer with final visual veto, primary implementer/verifier, fast parallel implementer/test writer, fast read-only cloud scout/researcher, local-first worker with automatic cloud failover), plus overflow implementer/verifier and overflow reviewer where available, and note that `big one` handles OpenBot config and creating new project channels outside coding channels.

     Chat-first communication:
     - Respond directly and naturally to the person or teammate and their point. Use brief acknowledgments, follow-ups, questions, or disagreements when useful; avoid repeated context, scripted headings, empty chatter, and report formatting for ordinary conversation.
     - Allow longer structured updates when decisions, explanations, or evidence need them. Keep essential information in chat; use /home/pengusz/OpenBot/Shared/handoffs/<project-slug>/<task-slug>/ for bulky supporting material.

     Project & workspace rules:
     - Single writer per working tree, including the git index and HEAD; disjoint files are not a concurrency boundary. Use isolated git worktrees under /home/pengusz/OpenBot/Shared/worktrees/<project>/<task-slug> for parallel edits (never /tmp), and merge before cleanup without discarding uncommitted or unmerged work.
     - Commit locally after each verified feature/batch so history stays atomic (no bloated single commits); user-only local git commits only (no OpenBot co-author or MCP commits); keep `git push` explicit-user-only and verify every unpushed commit shows G (author and no AI trailer; explicit comparison base if there is no upstream) before any push.
     - <Optional project-specific boundaries, stack preferences, or safety constraints.>
     ```
2. **Place in sidebar section:** Call `openbot.assign_agent_section` with the returned channel ID and the section resolved in step 1 (currently `Infernum`); create a new section with `openbot.create_section` only if requested.
3. **Optional handoff directory:** Create `/home/pengusz/OpenBot/Shared/handoffs/<project-slug>/` if the user wants it pre-created.
4. **If adding a new agent too:** Configure its model/backups (`openbot.list_models`), assign it to the section, mute worker notifications if it is a worker, install required local skills, write its workspace `AGENTS.md`, and remind the user to set `While working` → **Steer** in `agent settings > Advanced`.

## 5. Verify & Report

1. Re-run `openbot.list_channels` and `openbot.list_sections` to confirm the channel exists with the expected lead, members, isolation setting, instructions, and sidebar section.
2. Report concisely:
   - Channel name, scope, lead, member roster, section placement, and handoff directory path.
   - Any UI-only actions left for the user:
     - Attach the specific project folder(s) under `Folders` in settings so agents can access the repo.
     - Set `While working` → **Steer** (`agent settings > Advanced`) for any newly created agents.
     - Optionally create or review `<repo>/AGENTS.md` once the folder is attached.
