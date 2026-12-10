---
name: clean-code-testing
description: Enforce lean self-documenting code without bloat or unnecessary/stale comments, clear responsibility and domain separation, traceable state without hidden mutation, single-source-of-truth logic without duplication or redundant duplicate checks, loud error handling without silent fallbacks, Linux-first performant engineering, E2E-first testing, and breakpoint debugging. Use when planning, implementing, debugging, or reviewing code.
---

# Clean Code, Testing & Debugging Discipline

Keep codebases easy to trace, fast, and verified through real execution paths.

## 1. Clear Responsibility & Domain Separation

- Give every module, type, and function one clear responsibility with clean boundaries between domain logic, I/O or external side effects, and UI/transport layers.
- Keep separation practical rather than ceremonial: do not invent pointless DDD boilerplate, wrapper layers, or abstract factories for one-off code. A reader should immediately see where logic lives and what owns which invariant.

## 2. Traceable State & No Hidden Mutation

- Avoid in-place mutation of shared state, implicit global singletons, hidden side effects inside getters/helpers, and untraceable event/callback chains.
- Prefer explicit inputs/outputs and pure transformations so state transitions happen in obvious, inspectable places.

## 3. Single Source of Truth (No Duplication & No Redundant Checks)

- **Avoid logic duplication:** Do not copy-paste business rules, constants, or mapping logic across files; centralize shared rules once where they belong.
- **Avoid redundant duplication checking:** Do not repeat the same defensive null/type/range/uniqueness checks across every internal layer. Validate and normalize untrusted input **once** at the system boundary (CLI, HTTP/IPC, file, UI) into narrow types or enforced invariants, and trust those contracts internally.

## 4. No Silent Fallbacks or Swallowed Errors

- Fail loudly and explicitly with clear, actionable error messages and context.
- Never hide defects with empty `catch` blocks, silent dummy defaults, unlogged catch-and-ignore retries, or broad fallback paths that mask why an operation failed.

## 5. Performance & Platform Defaults

- **Linux-first, native desktop preferred:** Default to Linux-first behavior, tooling, and paths. For desktop software, prefer native desktop applications over WebView/web-app wrappers whenever feasible.
- **Avoid unperformant patterns:** Eliminate unnecessary polling, N+1 I/O or queries, blocking work on UI/event loops, wasteful allocations or re-serializations on hot paths, and heavy dependencies pulled in for trivial tasks.

## 6. E2E-First Testing (Avoid Excessive Unit Tests)

- Prioritize **end-to-end (E2E) tests** that exercise the real entry points (CLI, HTTP/IPC API, native UI, or browser UI) the way a user actually interacts with the system.
- Do **not** write excessive, low-value, or mock-heavy unit tests that mirror internal implementation details and break on every clean refactor.
- Write a unit test only when an E2E test cannot reasonably cover an isolated algorithmic, parsing, or invariant edge case—and briefly explain why.

## 7. Breakpoint Debugging Over Guesswork

- For non-trivial bugs, race conditions, or unclear runtime behavior, use real breakpoint and step debugging (`gdb`/`lldb`, `debugpy`/`pdb`, Node `--inspect`, DAP debuggers, or browser DevTools/Playwright inspector) to inspect actual runtime state and call stacks rather than guessing or scattering print-spam.
- Always remove any temporary breakpoints, debug flags, or diagnostic instrumentation before finishing.

## 8. Self-Documenting Lean Code & Anti-Bloat

- **Let the code document itself:** Prefer clear names, narrow types, small focused functions, and direct control flow so the code needs minimal explanation. If a block seems to need a comment to explain *what* it does or *how* it works, simplify or rename the code first.
- **Keep implementations minimal and proportional:** Cut speculative abstractions, premature interfaces/factories for a single implementation, pass-through wrappers, unused flags or parameters, redundant intermediate types, and unnecessary indirection.
- **Delete dead code:** Remove obsolete code paths, compatibility shims with no real caller, and unused helpers cleanly instead of leaving them behind or commenting them out (git keeps history).

## 9. Minimal, Non-Stale Comments

- **Default to no comments:** Add a comment only for durable, non-obvious *why* (invariants, external protocol/platform quirks, ordering constraints, or unavoidable workarounds) that cannot be expressed clearly in names or types.
- **Ban comments that rot or add noise:**
  - No change-narration or diff-history comments (`// fixed bug X`, `// changed from A to B`, `// added for phase 2`, `// previously ...`, ticket/step labels)—git history records what changed; code states only what is true now.
  - No restating/step-by-step comments, section-banner noise (`// === Helpers ===`), or boilerplate docstrings that merely repeat the function/parameter names.
  - No volatile details that drift on the next edit (hardcoded counts, file/line references, or caller lists).
  - No commented-out code.
- **Maintain existing comments:** Whenever you change code, update or delete any comment that no longer matches it.

## 10. Verification Checklist

Before reporting work done, check that:
1. Responsibilities and state transitions are clear and traceable.
2. There is no duplicated logic, redundant defensive checking across layers, speculative bloat, or dead/commented-out code.
3. Errors propagate loudly without silent fallbacks.
4. Comments are minimal, durable, and free of obvious restatements or stale change-history narration.
5. Real E2E verification passes on the changed entry points.
