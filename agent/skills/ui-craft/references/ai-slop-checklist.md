# Anti-Slop & Minimal Craft UI Audit Checklist

Read this checklist when designing a new UI surface, auditing an existing interface, or gating non-trivial frontend/desktop changes before sign-off.

## 1. Minimalism, Restraint & Reference Bar
- [ ] **Reference Bar Check:** Feels calm, minimal, fast, and obviously human-crafted—at home next to **Notion, Apple Notes, Apple Books, or Zed Editor**—with zero generic AI template vibes or feature bloat.
- [ ] **Mandatory Subtraction Pass:** Audited the rendered screen to remove every unnecessary wrapper, border, shadow, badge, pill, divider, decorative icon, and redundant control. Every remaining element earns its space.
- [ ] **Quiet Chrome & Content First:** Chrome stays slim and low-contrast so the content/workspace owns the viewport; secondary actions use progressive disclosure (focus/hover/selection/command palette) instead of permanent toolbar clutter.
- [ ] **Native-First Check (Desktop):** Desktop software uses a native Linux-first toolkit rather than an unnecessary Electron/WebView wrapper (or explicitly justifies web delivery).
- [ ] **Template Swap Test:** Layout and hierarchy match this product's real workflow and data density; it could not be pasted unchanged into an unrelated app.
- [ ] **No Fake Hero on Apps:** Tools, readers, editors, and utilities open straight into the working surface (zero marketing hero banners or decorative CTA walls).
- [ ] **Existing System Match:** In an existing repo, reuses established tokens, theme variables, spacing rhythm, and component primitives.

## 2. Layout, Borders & Clutter Hygiene
- [ ] **No Excessive Borders or Dividers:** Does not box every section, group, or row in borders/rules, and has zero double/adjacent borders; uses whitespace, alignment, and subtle tonal shifts before adding 1px hairlines.
- [ ] **No Cardocalypse:** Avoids card-in-card-in-card nesting, unnecessary drop shadows, and uniform `rounded-2xl border shadow` boxes around every block.
- [ ] **No Duplicated Elements or Controls:** Each title, piece of metadata, input, and action has one clear home—no repeated headings across chrome and content, no duplicate action buttons, and no visible per-row button spam where hover/selection/context menus fit better.
- [ ] **Quiet-by-Default Status (No Status Noise):** Zero ambient "Ready / Active / Online / Synced / Live" pills, gratuitous status dots, pulsing indicators, or decorative count chips; status shows only when actionable (error, warning, offline, unsaved, in-progress) or central to the task.
- [ ] **No Decorative Left Stripes:** No arbitrary thick colored bars along card edges; color indicators reflect real semantic alerts only.
- [ ] **No Icon-Tile Stamps or Filler Copy:** Avoids repeating tinted rounded-square icon boxes above every heading/block, omits icons where plain text scans faster, and cuts obvious helper subtitles explaining self-evident controls.
- [ ] **No Emoji Icons / Fake Chrome:** Uses one consistent minimal vector or native icon set; zero emoji as UI controls and zero fake macOS window dots.
- [ ] **Appropriate Density:** Uses clean documents, split panes, lists, slim toolbars, or compact tables/inspectors instead of bloated KPI/bento cards.

## 3. Color, Contrast & Surfaces
- [ ] **Near-Monochrome Discipline:** Built on 1–2 calm neutral surface steps and high-legibility ink with one restrained functional accent for active selection, focus, links, and primary action—no decorative color splashes.
- [ ] **No AI Gradient Crutch:** Zero purple/indigo-to-cyan gradients on buttons, text fills, borders, or backgrounds.
- [ ] **No Neon Glow / Gratuitous Glass:** Zero unfocused dark-mode neon halos and zero stacked `backdrop-filter` blur panes.
- [ ] **Contrast Floor:** Meets at least WCAG AA (`4.5:1` normal text, `3:1` large text and interactive controls); no muted gray text on colored fills.

## 4. Typography & Copy
- [ ] **Intentional Type:** Avoids lazy default `Inter`/`Roboto`/`DM Sans`/`Space Grotesk` on bespoke web UIs and avoids the cliché thin-serif-with-italic-accent-word-on-beige template. Native Linux apps honor crisp system UI typography.
- [ ] **Numeric & Reading Discipline:** Uses `tabular-nums` (or monospace) for metrics, tables, and timestamps; keeps reading prose to comfortable measure (`45–75ch`).
- [ ] **Real, Minimal Copy Only:** Zero SaaS buzzword slogans, zero fake metrics (`99.9%`, `2M+ users`), no repetitive eyebrow badges above headings, and no verbose helper paragraphs where concise labels suffice.

## 5. Motion, Performance & Linux Ergonomics
- [ ] **Restrained or Instant Motion:** Transitions are fast (`100–180ms`), subtle, and interruptible—or crisp/instant where speed feels better (Zed-style). Respects `prefers-reduced-motion`. Zero bounce/elastic easing, hover-zoom on static cards, or idle background loops.
- [ ] **Lean Runtime:** No heavy blur stacks, unthrottled scroll/resize listeners, unnecessary full-tree re-renders, or oversized dependencies for simple UI pieces.
- [ ] **Linux-First Details:** Clean Wayland/X11 windowing, sharp fractional/HiDPI scaling, crisp font rendering, standard keyboard shortcuts, and system light/dark theme support.

## 6. Real States, Accessibility & Visual Proof
- [ ] **All UI States Handled Cleanly:** Empty, loading, error, offline, disabled, hover, active, `focus-visible`, selected, and long-string truncation/wrapping are explicitly styled—minimal and clear, never noisy or cartoonish.
- [ ] **Keyboard & Semantics:** Full keyboard navigation, practical shortcuts, visible focus rings, logical tab order, comfortable hit targets, and proper ARIA / native AT-SPI labels.
- [ ] **Rendered Screenshot Check:** Verified live via `computer_use` (native desktop) or `openbot_browser` (desktop + mobile web viewports) with clutter, clipping, overflow, and contrast defects fixed before sign-off.
