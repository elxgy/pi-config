---
name: ui-craft
description: Design, implement, and visually audit minimal, functional, high-performance user interfaces with zero AI-looking slop or bloat. Inspired by quiet craft tools like Notion, Apple Notes, Apple Books, and Zed Editor. Enforces Linux-first native desktop preference over webviews/web apps, content-first restraint, subtraction passes, community anti-slop guardrails, performance hygiene, and rendered visual checks on non-trivial UI work. Use for any UI/UX design, layout, styling, component implementation, or visual review.
---

# UI Craft: Minimal, Functional & Zero-AI Discipline

Build interfaces that feel calm, fast, human-crafted, and purposeful—never generic AI-generated templates or feature-bloated clutter. For deep visual audits or pre-release UI critiques, read [references/ai-slop-checklist.md](references/ai-slop-checklist.md).

## 1. Platform & Performance First

- **Prefer native desktop apps over webviews and web apps:** When designing or choosing a desktop architecture, favor native toolkits and desktop ergonomics (e.g., GTK4/Libadwaita, Qt6/Kirigami, Iced/Slint/egui) over Electron/WebView wrappers or browser-tab apps unless a web delivery target is explicitly required.
- **Linux-first always:** Respect Linux desktop conventions—Wayland and X11 behavior, HiDPI and fractional scaling, crisp system/FreeType font rendering, standard keyboard shortcuts, XDG paths, native file/notification integration, and system light/dark themes.
- **Avoid unperformant UI patterns:** Never stack heavy `backdrop-filter` blurs, continuous idle animations/canvas loops, unthrottled scroll/resize listeners, unnecessary full-tree re-renders, unoptimized assets, or bloated UI/animation libraries. Keep input latency low and memory/GPU usage lean.

## 2. Minimal, Functional Aesthetic Bar (Reference Benchmark)

Take inspiration from quiet, focused software like **Notion**, **Apple Notes**, **Apple Books**, and **Zed Editor**:

- **Content owns the screen (quiet chrome):** Toolbars, sidebars, and window chrome stay slim, calm, and low-contrast so the user's document, code, reader, or workspace is the unmistakable focus.
- **Progressive disclosure over permanent clutter:** Reveal secondary controls on focus, selection, hover, or keyboard command (e.g., command palette / context menus) rather than filling the viewport with persistent button rows, banners, pills, or widgets.
- **Subtraction over addition:** Every panel, border, shadow, icon, badge, divider, and label must justify its existence. Ask *"does removing this hurt usability?"*—if not, delete it.
- **Near-monochrome calm:** Rely on 1–2 subtle neutral surface steps, crisp 1px hairlines (or pure whitespace), and high-contrast ink. Reserve **one** restrained functional accent strictly for active selection, focus, links, and primary actions—never decorative color splashes.
- **Typography & rhythm carry hierarchy:** Let font scale, weight, line-height, and alignment organize the screen (Apple Books / Apple Notes / Notion clarity for reading and writing; Zed razor-sharp density and instant keyboard ergonomics for editors, lists, and technical tools)—not nested boxes or drop shadows.

## 3. Design Intent Before Code

1. **Match existing systems first:** In an existing codebase, inspect its design tokens, theme variables, typography scale, spacing rhythm, and component primitives before styling. Extend the existing language rather than introducing a second aesthetic.
2. **Define a concise design brief for new surfaces:**
   - **Product archetype & job-to-be-done:** Name what the surface actually is (e.g., focused reader, writing canvas, keyboard-first editor, split-pane inspector, native Linux utility)—never default to generic SaaS marketing layouts.
   - **Workspace first, zero fluff:** Open straight into the real working surface. Never place a marketing hero banner, slogan, or decorative CTA wall above an app or tool.
   - **Explicit token roles:** Define background, subtle secondary surface, hairline border, primary ink, secondary ink, one restrained functional accent, and semantic status colors (`success`, `warning`, `error`) before writing component styles.

## 4. Anti-Slop & Anti-Bloat Guardrails

Explicitly ban recognizable AI-generated and bloated UI tells:

- **Color & surface tells:**
  - No purple/indigo-to-cyan/blue gradients on buttons, headings, borders, or backgrounds.
  - No glowing neon borders, unfocused dark-mode glow halos, or gratuitous glassmorphism.
  - Avoid harsh pure `#000000` / `#ffffff` extremes or muddy untinted mid-grays when subtle tinted neutrals (or native system palette tokens) create cleaner reading comfort.
  - Never place muted gray text over colored or gradient fills; meet at least WCAG AA contrast (`4.5:1` body text, `3:1` large text and UI controls).
- **Typography & copy tells:**
  - Do not lazily default every web project to `Inter`, `Roboto`, `DM Sans`, or `Space Grotesk`, and do not fall back to the counter-cliché of a thin editorial serif with one italic/colored accent word on warm beige. On native Linux desktop apps, honor the crisp system UI font (and clean monospace where appropriate).
  - Use clear scale, deliberate weight contrast, comfortable reading measure (`45–75ch` for prose), and `tabular-nums` (or monospace) for tables, counters, timestamps, and metrics.
  - Ban generic SaaS buzzword copy ("Supercharge your workflow", "AI-powered synergy"), fake KPI/uptime walls (`99.9% uptime`, `2M+ users`), and decorative eyebrow pills/badges above headings.
- **Layout, borders & structural tells ("Cardocalypse" & bloat):**
  - **No excessive borders or dividers:** Do not wrap every section, group, list row, or sub-panel in borders or horizontal rules, and never stack double/adjacent borders (e.g., bordered cards inside a bordered container). Establish hierarchy with whitespace, alignment, typography, and subtle surface tone shifts first; reserve 1px hairlines strictly for real structural splits (such as sidebar/editor panes or scrollable boundaries).
  - **No card-in-card nesting:** Avoid `rounded-2xl border shadow` boxes at every level and keep flat controls free of decorative drop shadows.
  - **No duplicated elements or controls:** Give every title, piece of metadata, input, and action **one** clear home. Never repeat the same heading in a window bar, breadcrumb, and page header, duplicate the same action in both a toolbar and inline cards, or stamp identical Edit/Delete/More buttons visibly on every row when hover/focus/selection or a context menu is cleaner.
  - **No unnecessary status indicators, badges, or pills (quiet by default):** Stay silent when state is normal/healthy. Ban ambient "Ready", "Active", "Online", "Synced", or "Live" pills, pulsing dots, and decorative count badges unless state needs user attention (error, warning, offline, unsaved, in-progress) or live-state inspection is the screen's core job.
  - **No filler chrome or decorative clutter:** Ban obvious helper subtitles ("Manage your…", "Click here to…"), decorative colored accent stripes on card edges (color bars/dots are for real semantic alerts only), icon-in-tinted-rounded-square stamps repeated above every heading/block, emoji as UI icons (use one consistent minimal vector/native set, and omit icons where plain text scans faster), default centered-hero + two pill buttons + 3-column feature-card templates, and fake macOS window chrome/traffic lights.
  - Choose layouts that fit real task density (clean documents, split panes, master-detail lists, slim toolbars, compact tables/inspectors) instead of forcing everything into bloated bento/KPI grids.
- **Motion & interaction tells:**
  - No bounce/elastic easing on standard controls, no hover-scale/lift on static cards, and no scroll-triggered fade-in theater in utility apps.
  - Keep transitions fast (`100–180ms`), subtle, and interruptible (or instant like Zed where immediacy feels better); animate only cheap properties (`opacity`/`transform` on web, native transitions on desktop) and respect `prefers-reduced-motion`.

## 5. Real States, Ergonomics & Accessibility

- Explicitly handle **empty, loading, error, offline, disabled, hover, active/pressed, `focus-visible`, selected, and long-text overflow/truncation** states—keep empty/loading states minimal and helpful, never cartoonish or noisy.
- Ensure full keyboard navigation, sensible shortcuts, logical focus order, visible focus indicators, comfortable hit targets, and proper semantic roles/ARIA or native AT-SPI accessibility labels.

## 6. Subtraction Pass, Reference Bar & Visual Verification

Before signing off on any non-trivial UI, audit against [references/ai-slop-checklist.md](references/ai-slop-checklist.md) and **never report completion from source code alone**:

1. **Render & inspect live:**
   - **Native desktop apps:** Launch the app and inspect live windows/screenshots with `computer_use`.
   - **Web UIs:** Open the running app in `openbot_browser` and inspect screenshots across desktop and mobile viewports.
2. **Mandatory Subtraction Pass:** Look at the live screenshot and ruthlessly strip every excessive border/divider, duplicated element or control, unnecessary status indicator/badge/pill, redundant label, wrapper, shadow, or decorative icon that does not directly serve the user's task.
3. **Reference Bar & Template Swap Test:**
   - *Reference Bar:* Would this screen feel calm, minimal, fast, and human-crafted next to **Notion, Apple Notes, Apple Books, or Zed**—or does it feel AI-generated or bloated?
   - *Template Swap:* Could this layout be dropped unchanged into an unrelated app?
   - If either test fails, reject and rework before signing off.
4. **Fix defects before done:** Resolve clipping, contrast, alignment, overflow, visual clutter, or sluggish rendering across key interactive, loading, empty, and error states.
