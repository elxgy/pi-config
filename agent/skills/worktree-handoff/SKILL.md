---
name: worktree-handoff
description: Run parallel coding edits safely using isolated git worktrees, store bulky plans/logs in structured on-disk handoff directories, and verify changes end-to-end before reporting completion. Use when coordinating parallel workers or handing off plans, diffs, and test evidence.
example-prompt: Set up an isolated git worktree for a parallel coding slice and write the structured handoff and E2E verification evidence on disk.
---

# Parallel Worktree & E2E Handoff

Prevent working-tree collisions during parallel coding and keep agent chats compact by putting durable artifacts on disk.

## 1. Single-Writer Safety & Worktrees

- Never let two writers modify the same repository working directory concurrently. "Disjoint files" is not a concurrency boundary: `.git/index` and HEAD are shared, so same-tree work must be serialized end-to-end, including `git add` and `git commit`.
- Check `git status` before starting edits and after finishing.
- When another worker is active on the main checkout, create a dedicated worktree outside the main repo tree:
  `git worktree add -b <branch-name> /home/pengusz/OpenBot/Shared/worktrees/<project>/<task-slug> <base-ref>`
  Use the persistent shared path, never `/tmp` (which may be tmpfs or cleaned on reboot). Record the branch, base ref, and worktree path in `brief.md`.
- Work exclusively inside the assigned worktree path.
- Commit each verified logical feature or coherent batch locally as it completes (staging only that batch's files and following `gpg-push-guard`) rather than accumulating multiple batches into one bloated commit; keep `git push` explicit-user-only.
- The slice owner owns committing, merging, and conflict resolution; if an unowned commit, merge, or worktree cleanup is needed, the lead delegates it to a light worker (`apollyon` or `asmodeus`) and audits the result afterward rather than running git write operations itself. Merge the branch into the integration base before cleanup.
- Before removing a worktree after integration:
  1. `git status --porcelain` in the worktree must be empty.
  2. `git log <base>..<branch> --oneline` must be empty (the branch is merged into the integration base); confirm with `git branch --merged <base>`.
  3. `git worktree remove <worktree-path>` (no `--force`), then verify with `git worktree list`.
  If either check fails, stop: preserve the worktree and branch, report the unmerged commits or uncommitted files, and wait for the user's decision. Never discard uncommitted or unmerged work, never force-remove, and never delete the branch just to tidy up.

## 2. Structured On-Disk Handoffs

Store plans, research notes, review findings, and verbose build/test logs in a per-task folder under the shared handoffs directory, `/home/pengusz/OpenBot/Shared/handoffs/<project>/<task-slug>/`:
- `brief.md` — scope, repo/worktree path, branch and base ref, constraints, acceptance criteria
- `plan.md` — phased plan, `file:line` targets, tradeoffs, E2E criteria
- `research.md` — external doc citations (URLs + dates) and scouting tables
- `review.md` — severity-ordered findings (`Blocker`, `Should fix`, `Note`) + what is correct
- `verification.md` — exact commands run, outputs, and pass/fail evidence

## 3. End-to-End (E2E) Verification First

- Verify behavior after the final edit through real user entry points (CLI, HTTP API, UI, or integration test runner).
- Do not add unit tests by default; write unit tests only when an E2E test cannot reasonably cover the behavior, and document why.

## 4. Compact Handoff Reply

Return a short summary containing:
- Exact changed files and `file:line` references
- Commands run and pass/fail outcomes
- Open risks or unresolved questions
- Absolute paths to the on-disk handoff artifacts (never dump full raw logs into chat)

## Verification

Success means no two writers shared one working tree, every created worktree is clean and merged before removal or preserved and reported, `git status` is clean of unintended edits, verification commands passed after the last edit, and the handoff directory contains the written evidence.
