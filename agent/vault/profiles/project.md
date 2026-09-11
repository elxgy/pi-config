---
kind: project
title: Project space
when: Building or shipping a piece of software (CLI, library, service, firmware)
---

A project space holds the *thinking* around a codebase: intent, requirements,
decisions, status, and history. The code itself lives in a repo, not here.

## Default layout

- index.md # space record: approved layout, why it looks like this, current phase
- brief.md # what this project is and why it exists; two paragraphs max
- specs/requirements.md # numbered R-xx requirements; IDs stable once assigned
- roadmap.md # phases and tasks with checkboxes; the ONLY status authority
- decisions/ # one ADR per real trade-off: 001-title.md
- logs/ # dated session logs, append-only
- reference/ # external docs, API notes, pasted specs
- bugs.md # known issues, repro steps, workarounds

## Seeds

- brief.md
- specs/requirements.md
- roadmap.md

## Conventions

- `roadmap.md` is the only place phase status lives. A log reports what moved;
  it never restates the plan.
- Requirement IDs (`R-01`, `R-02`…) are permanent. Deprecate by marking
  `[deprecated]` with the reason — never renumber, never reuse.
- Write an ADR only when a real alternative was rejected. Structure: context,
  options considered, decision, consequences (including what it makes harder).
- One log file per day: `logs/YYYY-MM-DD.md`, appended as `## HH:MM` blocks —
  what was done, what was verified, what is next.
- When a requirement changes, edit `specs/requirements.md` and add a log entry
  saying why. The log is the audit trail, the spec is the truth.
- Link notes with `[[wikilinks]]`. Do not copy content between notes.
- Verification claims need evidence: name the command you ran and what it
  printed. "Should work" is not a log entry.
