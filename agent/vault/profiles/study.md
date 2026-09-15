---
kind: study
title: Study space
when: Learning a subject or deepening understanding (math, ML theory, a protocol)
---

A study space holds a mind's changing relationship to one subject: what is
understood, where it breaks, and the path back through it. It is not a
collection of summaries — it is a map with evidence.

## Default layout

- index.md # space record: approved layout, why it looks like this, current position
- brief.md # what is being learned, why, and what it will be used for
- map.md # strand table: known | edge | unknown | blocked, each with evidence
- concepts/ # one note per idea: intuition first, formalism second
- concepts/wrong-questions/ # one note per quiz miss: the concept behind the miss, the correct answer, the reason the answer follows from the concept
- derivations/ # step-by-step why it works, no skipped algebra
- simplifications.md # plain-language restatements, kept beside the formal version
- exercises/ # problem statements; solutions named `slug-solution.md`
- references.md # sources + citations, and what each source is good for
- questions.md # open-questions inbox; resolved answers move into concepts/
- logs/ # dated session logs, append-only
- .learn/ # vault-owned session mirror + teach/probe/learn-* lesson state

## Seeds

- brief.md
- map.md
- questions.md

## Conventions

- `map.md` drives what gets taught next. Never re-teach a `known` strand; spend
  the effort on `edge` and on `blocked` ones that gate others.
- A strand's status needs evidence — a correct explanation or a solved exercise,
  not a feeling. Record the quiz answer or exercise that justified the label.
- A concept note contains, in this order: the intuition, the formal statement,
  the smallest example that exercises it, and where it breaks or stops applying.
- Simplifications are not substitutes. Keep the formal version adjacent so the
  precision is never lost.
- An exercise note records the attempt and the exact point of getting stuck —
  that stuck point is the next lesson. The answer alone teaches nothing.
- A wrong-question note (`concepts/wrong-questions/<slug>.md`) is written
  whenever a quiz answer misses: the question, what was answered, the concept
  it actually tested, the correct answer, and the reason the answer follows
  from the concept. It is evidence for an `edge`/`unknown` strand in
  `map.md` — link them. Reread it before the next lesson on that strand.
- Every external claim belongs in `references.md` with a citation, and the note
  that uses it links to the entry.
- `.learn/` is owned by the vault itself: the session mirror lives at
  `.learn/sessions/<date>-<session name>.live.md`, and lesson artifacts
  (`LEARNER.md`, `maps/`, `visuals/`, `sessions/`) are written here by the
  teach/probe/learn-* skills — never into a repo-local `.learn/`. Do not
  restructure it by hand.
