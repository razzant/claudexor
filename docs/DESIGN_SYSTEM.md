# Claudexor for macOS — Design System

Status: living document. SSOT for the native macOS app's visual + interaction design.
Target platform: macOS 26 (Tahoe), SwiftUI/AppKit, Liquid Glass. Apple Silicon.

This document is normative. The app implements these tokens and rules; deviations
must be justified here. It pairs with [`../CLAUDEXOR_BIBLE.md`](../CLAUDEXOR_BIBLE.md)
(product constitution), [`ARCHITECTURE.md`](ARCHITECTURE.md) (how the app talks
to the engine-service), [`DEVELOPMENT.md`](DEVELOPMENT.md) (contributor
workflow), and [`CHECKLISTS.md`](CHECKLISTS.md) (visual QA gates).

---

## 1. North star

Claudexor is a native **chat-first cockpit** over multiple coding harnesses (Codex,
Claude Code, Cursor, OpenCode): ONE screen — a thread list, the conversation, and a
persistent composer. You just type; the first message starts a thread; turns run
in-place so the next turn sees the work; the trailing panel is the THREAD
WORKSPACE (D42) — the current thread's Changes / Artifacts / Evidence (plus a
remote-only Terminal on remote threads), filtered
to a run when you select its chat receipt. Its
single real differentiator from a bare harness is multi-vendor
**race + review** when Best-of is selected, with the winner adopted into the tree.
It must feel instantly familiar to users of Claude Code / Cursor / Codex, with honest run outcomes and a
calm, native, matte-glass surface (the desktop shows faintly through the window;
nothing animates when idle).

Three design commitments:

1. **Content-first; Liquid Glass on the navigation layer; frosted materials on
   content cards (user-locked).** `glassEffect` Liquid Glass lives on the
   chrome (sidebar, toolbars, inspector, floating composer/action controls,
   sheets, menus). Ordinary content cards use **frosted system materials with a
   tuned surface tint** so the ambient glow shows through in BOTH themes — one
   visual language with the floating composer, the "floating card" feel that
   previously existed only in Light Mode. Code, diffs, transcripts, settings
   groups, and any dense small text still sit on SOLID, high-contrast surfaces
   (`surface/code`): never put glass OR translucency behind code text. Reduce
   Transparency falls back to solid raised fills everywhere.
2. **Honesty is visible.** Evidence, route-diversity proof, estimated-vs-exact cost,
   and gate status are surfaced as quiet always-on badges with deep evidence one click
   away. The UI never implies more certainty (or more multi-model rigor) than the data
   supports.
3. **Legible at a glance, even after days away.** A long autonomous run must be
   understandable in 3 seconds: phase, health, budget, "what changed since you last
   looked," and "does it need me."

### 1.1 Presentation doctrine (INV-134)

Four owner-locked rules every surface obeys:

1. **One presentational owner per fact.** A displayed fact (apply state, auth
   route, cash spend, readiness, outcome) is formatted by exactly ONE mapper
   (`RunFacts`, `OutcomePresentation`, `TurnPresentation`,
   `HarnessReadinessPresentation`, `CashSpend`, `AuthSheetPresentation`);
   surfaces compose LAYOUT from those values. Two surfaces may lay a fact out
   differently — they may never fork its vocabulary.
2. **A disabled control explains why.** Every `.disabled(...)` carries a
   `.help(...)` (or adjacent text) naming the reason; a dead-looking button
   with no explanation is a defect, not a style.
3. **New chips/badges/pills only through this document.** A status capsule,
   badge, or chip enters the UI only when its section here names its states,
   tones, and owner mapper. Ad-hoc capsules are how the 16-chip header
   happened.
4. **Fixed grids — nothing drifts with text length.** Icon and name columns
   have fixed widths, capsules have fixed minimum widths, rows keep anchored
   left/right clusters; a longer label truncates or wraps inside its cell and
   never moves its neighbors.
5. **Chip text is unbreakable; containers wrap chips, not text.** Every chip
   label carries `.lineLimit(1)` + `.fixedSize(horizontal: true, vertical: false)`
   so it keeps its intrinsic width and NEVER wraps mid-word (the owner saw a
   harness chip render `Code\nx`). Width pressure is handled ONE level up: the
   surrounding `FlowLayout` wraps WHOLE chips to the next row. Menu-dropdown
   chips inherit this centrally from `ChipMenu` (whose label has both modifiers
   plus a whole-chip `.fixedSize()`); chips that render their own label
   (`HarnessChip`, `FilterChip`, `HarnessAccountChip`'s harness segment, the
   receipt identity capsule and attention chip) apply the two modifiers on the
   label `Text` directly. Two documented exceptions: `HarnessAccountChip`'s
   account segment, where a credential display name (often a long email) is
   intentionally capped (`maxWidth` + `.truncationMode(.tail)`) and still never
   wraps — it truncates; and the option and header chips of the live
   `InteractionCard`, whose text is harness-authored and of any length: the
   option row is a `FlowLayout(wrapsWideSubviews: true)`, so a label wider than
   the card wraps, and the header chip wraps inside the width it is given; both
   use a chip-radius rectangle instead of a capsule and are never cut.

---

## 2. Foundations

### 2.1 Appearance

- Support **Light, Dark, and system** following the app's effective system
  appearance.
- **Signature default is a deep-graphite Dark** ("command center"), never pure black.
  Pure black + saturated text is the exact readability trap competitors fell into;
  we use layered graphite surfaces and desaturated accents. Dark cards use the
  **frosted floating** recipe (see 2.4): system material + graphite tint, a
  top-lit gradient hairline, and a VISIBLE separation shadow — never a flat
  charcoal slab with a uniform white outline (the "cheap dark card" trap,
  a removed defect class).
- A user-facing **Appearance** control (Light / Dark / System) is required from day one.
  Do not ship a single forced theme with no toggle.

### 2.2 Color tokens (semantic, not raw)

Define colors as semantic tokens in an asset catalog with Light/Dark + Increased
Contrast variants. Never hardcode hex in views.

Surfaces (Dark default shown; Light mirrors with inverted luminance):

- `surface/base` — window background, deep graphite (e.g. ~ `#1A1B1E`), not `#000`.
- `surface/raised` — cards, lists; in dark mode this must be visibly lifted from
  base, closer to crisp graphite than flat charcoal.
- `surface/overlay` — popovers/sheets content backing (above glass).
- `surface/code` — editor/diff/transcript background, solid, max legibility (~ `#16171A`).
- `separator` — hairline dividers; respects Increase Contrast.

Text:

- `text/primary`, `text/secondary`, `text/tertiary`, `text/onAccent`.
- Body/code text on `surface/code` must hit **WCAG AA 4.5:1** (verify every theme).

Brand + accent:

- `brand/accent` — single Claudexor identity accent (a cool, slightly desaturated
  **steel-blue** — neutral chrome so the harness identity hues pop). Used for primary
  actions, **selection/list tint** (the app tints controls with the brand, never the system
  blue), section-header icons, and inline links (`link` == `brand/accent`).
- Accent/tint conveys **meaning**, never decoration (Apple's Tahoe guidance).

Harness-family palette (functional color-coding of candidates/findings/routes):

- `harness/codex` (teal), `harness/claude` (warm orange), `harness/cursor` (violet),
  `harness/opencode` (lime), `harness/agy` (cyan), `harness/raw-api` (magenta),
  `harness/fake` (neutral) — each a
  distinct, AA-legible hue tuned to differ from each other AND from the status palette.
  `harness/agy` and `harness/codex` are the palette's closest pair; agy is pushed toward
  blue and clears AA against `surface/raised` in both themes (6.4:1 dark, 5.1:1 light),
  and no surface ever conveys harness identity by hue alone.
  A harness without its own hue (OpenRouter, GitHub Copilot, any future id) has separate
  text and fill colours. Its chip tints, strokes and dots (`Theme.harnessFill`) use
  `accentSolid`, which reads only 2.6:1 as Dark text. Its text, `harness/fallback`, is the
  brand steel-blue, lifted in Dark Mode and deepened in Light Mode: 6.3:1 dark and 7.4:1
  light against `surface/raised`, and at least 5.3:1 dark and 5.7:1 light inside its 13–18%
  chips on that surface (#545). Those are solid-surface figures. A capsule on a translucent
  card or on the composer glass sits over whatever the wallpaper puts behind the glass, so its
  contrast moves with the wallpaper; the ink keeps headroom above 4.5:1 for that reason.
  Used for candidate chips, race lanes, route-proof, per-harness budget, and harness dots.
  These are the ONLY place we use multiple strong hues.

Status semantics (shared across badges, pipeline, lists):

- `status/running` (azure), `status/success` (green), `status/needs-review` (periwinkle),
  `status/blocked` (amber), `status/failed` (red), `status/cancelled` (neutral/gray),
  `status/interrupted` (muted amber), `status/queued` (tertiary),
  `status/exhausted` (red/blocked blend), `status/not-converged` (amber),
  `status/unknown` (neutral warning).
- Always pair color with a glyph + label (never color alone — accessibility).
- A status colour (`Theme.status`) is the tone's foreground: label text, glyphs and the
  tinted chips that carry that text. Solid status dots and severity bars use
  `Theme.statusFill`, which is the same colour except for `status/blocked` in Light
  Mode: its dots and bars keep the vivid amber, which reads 2.8:1 as text on white,
  while its text uses a deeper amber ink that clears 4.5:1 on every light surface token
  and inside its own 10–14% chip tint (#545). Dark Mode uses one amber for both.

**Color discipline (the one rule that keeps it from looking "mixed").** Strong hues are
*budgeted*: harness hues appear only in harness UI, status hues only on state, and
everything that is "the app itself" (chrome, selection, links, icons) uses the
single brand steel-blue + neutral graphite. The window backdrop is the neutral
behind-window material (§3.1) — it must never pull in harness or status hues, or the
whole window reads as a rainbow. Severity maps onto
the status scale (blocker→failed, major→blocked, minor→running, nit→neutral), not new hues.

### 2.3 Typography

- UI: **SF Pro** (system) via SwiftUI semantic styles (`.largeTitle … .caption2`).
  Respect **Dynamic Type**; do not hardcode point sizes for body UI.
- Code / diffs / transcript / IDs / budgets: **SF Mono**.
- Numerals in meters/budgets: monospaced digits (`.monospacedDigit()`).
- Section headers use title-style capitalization (Tahoe convention), not ALL CAPS.

### 2.4 Spacing, shape, elevation

- Spacing scale (pt): `2, 4, 8, 12, 16, 24, 32` (`Theme.Spacing.xxs…xxl`). Default gutter
  16; compact 12. Screen gutter is `xxl` (32). Use tokens — never off-scale literals
  (`1,3,5,6` etc.).
- One **radius ladder** (`Theme.Radius`): `control 8` (chips/segments/small code wells),
  `card 12` (softened from 8 per owner visual QA, 2.1.0), `hero 22` (floating
  composer). Cards stay compact; controls inherit system
  metrics — do not hardcode control heights. (Concentric radii via Apple's
  ConcentricRectangle are a tracked deferred refinement.)
- Elevation — the ONE card recipe (centralized in `cardSurface`):
  - **Fill:** system `.regularMaterial` + a tuned `surface/raised` tint veil
    (dark ≈ 40%, light ≈ 55%) so the ambient glow shows through without
    hurting text contrast. Reduce Transparency → solid `surface/raised`.
  - **Edge:** a **top-lit gradient hairline** (light falls from above: dark
    white 22%→5%, light black 10%→4%) instead of a uniform outline; emphasis
    strokes (winner candidate, pending question) override it in their color.
  - **Depth:** one scheme-aware separation shadow cast by the card SHAPE —
    visible in Dark Mode too (dark: black 40%, radius 13, y 5; light: black
    13%, radius 8, y 3). The old dark shadow (black 14%) was mathematically
    invisible on graphite — that bug class is what this recipe replaces.
  - **Hover:** clickable rows opt into a lift (deeper shadow + brighter veil);
    static panels never twitch.
  - Settings groups are flat and use no shadow. No heavy, stacked, or black
    cutout shadows. Row lists are **individual floating row-cards with gaps**,
    not one slab with hairline dividers, except the floating glass thread
    sidebar: it uses a native `.sidebar` `List` with hidden scroll background so
    the `sidebarGlass` panel carries the chrome treatment.

### 2.5 Density

- **Compact by default** (pro density) with a comfortable option in Settings.
  Density adjusts gutters/row heights/inset via a single environment value; never
  hardcode per-view.

### 2.6 Motion

- **Static glass; idle means ZERO animation.** Glass surfaces use static
  `.regular` — never `.interactive()` pointer lensing (a measured scroll/idle
  FPS regression; see §3.1) — and there is no always-animating backdrop and no
  perpetual pulsing anywhere. A window left open for hours must cost nothing
  while nothing is happening.
- Motion is reserved for **state changes and user interactions**: short, calm
  transitions (tab indicator, popover expand, hover lift) and low-frequency
  progress indication on the live surfaces (turn transcript, run-inspector
  telemetry, the active phase node) — never continuous decoration.
- **Non-negotiable guardrails:** honor **Reduce Motion** (state-toggle
  animations degrade to instant/cross-fade) and **Reduce Transparency** (fall
  back to solid surfaces).

### 2.7 Iconography

- **SF Symbols** first (monochrome in toolbars per Tahoe; tint only for meaning).
  Animated symbols for run state. Provide an accessibility label for every icon.
- **AX-label doctrine (QA-003 / issue-003, INV-141).** An icon control's primary
  accessibility NAME is a stable, product-owned ENGLISH string set at the control
  boundary — it must NOT be left to SwiftUI's `Image(systemName:)` inference,
  which on a non-`en` host exports the OS's localized SF Symbol description (a
  `ru_RU` build read `paperclip` as `Вложенные Файлы`, `slider.horizontal.3` as
  `Изменить`). The rules:
  1. **Every icon-only interactive control carries an explicit
     `.accessibilityLabel("…")`** (composer: More options / Attach files /
     Capture screen region / Remove attachment; the receipt workspace affordance;
     the status-banner Copy control; workspace filter chip). Verbatim product
     strings, so host localization cannot rewrite them.
  2. **`.help(...)` is the separate HINT, never the name.** Help states the
     consequence/reason (and a disabled control's reason); it does not discharge
     the label requirement.
  3. **Dynamic state is VALUE, not identity.** The Appearance menu keeps the name
     "Appearance" and exposes System/Light/Dark as its `.accessibilityValue` — a
     glyph swap never renames the action.
  4. **Decorative glyphs are `.accessibilityHidden(true)`.** `SectionLabel`'s
     leading icon is hidden centrally (one fix for all 18 call sites, INV-121),
     so a header glyph never leaks a phantom localized stop (`plusminus.circle` →
     `Экспозиция`); the section title text carries the name.
  5. **Custom `Image + Text` buttons name themselves.** `SegmentedTabs` exports
     each tab's label + selected trait explicitly — a `.plain` button's visible
     text is not a reliable AX name on macOS 26.
- A small set of custom marks: the Claudexor app icon (Icon Composer, layered,
  Light/Dark/Clear/Tinted) and the vendor harness marks. The app icon is a pixel
  eclipse, the same picture as on the site: a lit crescent on the left that dissolves
  into a checkered halo, a ring at least two cells thick, one warm cell block at about
  eleven o'clock. Its only source is `apps/macos/packaging/AppIcon.icon`, on a grid of
  32 x 32 cells; every layer is one solid outline and lies one cell under the layer
  above it, because separate cells show hairline seams at the sizes the system draws.
  The flat copies are renders of it, never drawn by hand; after a change
  to the source, render them again from the repository root:

  ```bash
  ictool="$(xcode-select -p)/../Applications/Icon Composer.app/Contents/Executables/ictool"
  render() { "$ictool" apps/macos/packaging/AppIcon.icon --export-image --platform macOS \
    --rendition Default --width "$1" --height "$1" --scale 1 --output-file "$2"; }
  render 824 /tmp/claudexor-icon.png
  magick /tmp/claudexor-icon.png -background none -gravity center -extent 1024x1024 -strip \
    apps/macos/ClaudexorApp/Sources/ClaudexorApp/Resources/AppIcon.png
  cp apps/macos/ClaudexorApp/Sources/ClaudexorApp/Resources/AppIcon.png site/assets/claudexor-app.png
  render 64 site/assets/favicon.png
  # The phone cuts its own corners, so this one is a full square without the system's rim.
  layers=apps/macos/packaging/AppIcon.icon/Assets
  magick -background none "$layers/moon.svg" "$layers/light.svg" "$layers/accent.svg" \
    -layers merge -resize 180x180 /tmp/claudexor-touch.png
  magick -size 180x180 gradient:'#1a2537-#0b1019' /tmp/claudexor-touch.png \
    -composite -depth 8 -strip site/assets/apple-touch-icon.png
  ```
- **Vendor iconography has ONE owner: `HarnessIcon`.** Every surface that shows a
  harness's identity (the harness picker, accounts, composer chips, run/turn
  identity, readiness) renders through `HarnessIcon` — never a scattered
  per-vendor SF-Symbol/emoji literal. Vendors we ship a real brand mark for
  (Codex/Claude/Cursor/OpenCode) render it; **every** unknown/future harness —
  the raw-api/openrouter meta-hosts included — falls back to ONE shared generic
  glyph. Never substitute a random lookalike for a missing vendor mark.
- **All vendor marks render MONOCHROME in the current foreground color.** The
  brand mark and the generic glyph share ONE color language (primary label color
  in menus/chips, `dimmed` where the design dims) — no per-brand tint. This is
  deliberate: the marks are drawn in a `Canvas`/`ImageRenderer`, which does NOT
  resolve a dynamic `Color(dark:light:)` `NSColor` against the view's appearance,
  so a brand-color fill collapsed to its default-appearance value and read
  black-on-dark. `HarnessIcon.foreground(scheme:dimmed:)` resolves the live
  `colorScheme` into a CONCRETE (non-dynamic) color the Canvas fills correctly;
  the menu template (`HarnessIconImage`, `isTemplate`) inherits the menu
  foreground the same way. Never reintroduce a brand-colored mark fill.

### 2.8 Row alignment — `AlignedListRow` is the rule

A multi-control list row (a repeated row that carries a toggle, a button, a
status marker, …) has ONE owning component: **`AlignedListRow`**, hosted by
**`AlignedList`** (`apps/macos/.../AlignedListRow.swift`). Hand-rolled row
layouts for control rows are **forbidden** — the component exists precisely
because hand-rolled coordinates drifted and hand-rolled identity cells wrapped
(the owner-round-3 accounts bug: a quota/status detail wrapped into fragments
that flowed around the trailing columns). The component folds in the two
disciplines call sites kept getting wrong, so they cannot get them wrong again:

- **The identity cell is disciplined, not hand-rolled.** `AlignedRowIdentity`
  owns the leading status dot (or status glyph) + title line (+ optional muted
  inline badges) + zero or more detail lines. Every detail is rendered
  **single-line** (`AlignedRowText.singleLine` collapses all whitespace/newline
  runs) with `.truncationMode(.tail)`, and the full text is always reachable via
  `.help`. The one exception is a call site that bounds a wrap for a fact a single
  truncated line would hide (`lineLimit`, today only the Accounts refusal details and
  account-order line); it wraps inside its own Grid cell. A detail can therefore never wrap into
  fragments that interleave the trailing controls. The identity cell absorbs the row's slack
  (`.frame(maxWidth: .infinity, alignment: .leading)` +
  `.gridColumnAlignment(.leading)`).
- **Trailing controls share a column edge via ONE Grid, owned by the container.**
  `AlignedList` is the single shared `Grid`; each `AlignedListRow` is a `GridRow`
  whose trailing controls are real Grid columns, so a control (the Enabled
  toggle) is collinear across every sibling row no matter which other controls a
  given row carries. A per-row fixed-width `HStack` can still drift if a cell
  overflows its `.frame(width:)`; the Grid cannot. Mark each trailing cell with
  `.alignedControlColumn(minWidth:alignment:)` (a per-cell width FLOOR + shared
  column alignment; the Grid pins the true edge). An absent control renders an
  `AlignedColumnSpacer` of its column width so the columns to its left never
  shift between rows. The trailing **column SET must be stable across row kinds**
  — model it as data and unit-test the stability (see
  `AccountsPresentation.columns`), never eyeball it.
- **Rule of thumb, not `Spacer()`.** Never push a variable-width control cluster
  to the right with a `Spacer()` (its leading edge then moves per row) — that is
  the anti-pattern the component replaces.
- **Ports:** accounts rows (`AccountRowView`), per-harness defaults header
  (`HarnessDefaultsRow`, via the `leading:` escape hatch for its chip), and the
  doctor/readiness check rows (`HarnessReadinessCard`) are all built on
  `AlignedListRow`. `OptionRow` (a fixed-width label column + one trailing
  control) remains the shared component for simple label/value rows.

---

### 2.9 Text is selectable by default (root-level selection)

All content text in the app is selectable — the user pastes messages, answers,
errors, paths, and receipts into bug reports and chats. Selection is enabled
ONCE at the ROOT content view of every window/popover/sheet
(`.textSelection(.enabled)` on `RootView`, `AccountsPopover`, `AuthSheet`, the
composer options popover, the thread-workspace panel), where it propagates to
every descendant `Text`. This is THE mechanism — do NOT sprinkle per-`Text`
`.textSelection(.enabled)`; a genuinely non-text control opts OUT locally, and
nothing opts in. The ONE documented exception is the CONVERSATION FEED (D-13 B,
a performance scope): the scrolled column overrides the root global to
`.textSelection(.disabled)` so the receipts / chips / status containers carry no
selectable NSText backing. Message, answer and transcript prose uses `ProseText`,
a read-only TextKit 1 `NSTextView` per contiguous prose run. Table cells are not selectable and offer one “Copy table” action for the complete
Markdown source; tool/error captions retain their existing selectable fields. Native prose hosts stay out of the Tab loop. Persistent banners (thread status line and equivalents)
additionally carry an explicit copy button (`doc.on.doc`, `.plain` style, "Copy
message" help). An unselectable content surface is a defect, not a style choice.

## 3. Liquid Glass & materials rules

- **Where Liquid Glass (`glassEffect`) goes:** sidebar, toolbars, the
  inspector/review panel, the floating composer, action controls, sheets,
  popovers, and menus.
- **The threads sidebar is a FLOATING Liquid Glass panel** (`sidebarGlass`
  modifier): the list is INSET from the window edges so it floats over the
  behind-window backdrop, rendered with `.glassEffect(.regular, in:)` inside a
  `GlassEffectContainer` — not a flush split pane with a hard divider (that read
  flat/dated, especially in light mode). The `List` hides its scroll background
  (`.scrollContentBackground(.hidden)`) so the glass shows through; there is no
  visible divider (the gap floats the panel and an INVISIBLE trailing hot-zone
  keeps drag-resize). Reduce Transparency → solid `surface/raised` panel +
  hairline + a soft shadow so it still reads as floating. The conversation is
  content and stays off glass.
- **Where frosted materials go:** content cards and row-cards — the
  `cardSurface` recipe (`.regularMaterial` + tint veil, top-lit hairline,
  scheme-aware shadow). Materials are NOT `glassEffect`; cards never lens or
  morph.
- **Where neither goes:** behind code, diffs, terminal/transcript output,
  tables, or any dense small text. Those use `surface/code` solids.
- Use standard structure (`NavigationSplitView` + `.inspector`, `Toolbar`, `Sheet`) to
  get the material for free; avoid custom backgrounds behind bars/sheets. EXCEPTION:
  the chat cockpit uses a custom `HStack` (floating `sidebarGlass` panel +
  conversation) rather than `NavigationSplitView` — the window is custom-clear with a
  behind-window backdrop, the composer belongs to the detail (not the sidebar), and
  drag-resize is custom. This is intentional; do not "fix" it by reintroducing
  `NavigationSplitView` (it would re-plumb the window/backdrop/toolbar and relocate
  the composer for no visual gain).
- When a view intentionally uses custom morphing glass, group those elements in a
  `GlassEffectContainer` and share a namespace for morphs. Do not require every
  normal screen/card to opt into custom glass.
- Do not put window-edge material or background-extension effects on full-window
  glow layers or repeated per-screen backgrounds. Custom background effects must
  be local, clipped to their owning surface, and visually QAed in dark/light,
  Reduce Transparency, and compact widths.
- Do not stack glass on glass; do not "glass everything" — it fights legibility and battery.
- Test every screen with Reduce Transparency, Reduce Motion, Increase Contrast, and the
  system Liquid Glass tint settings.

### 3.1 macOS 26 Liquid Glass APIs (first-class, not availability-gated)

The app targets macOS 26 (Tahoe), so these are used directly (no `if #available`):

- **`glassEffect(.regular[.tint(...)], in: shape)`** — the floating chrome surface
  (composer panel, floating actions). Use **static `.regular`** — NOT `.interactive()`:
  pointer lensing re-composites the glass on every mouse move AND every re-render,
  which was a measured scroll/idle FPS regression even on fast Apple Silicon. Apple reserves
  `.interactive()` for elements that physically move under the cursor, not a static
  composer. Reserve `.tint(...)` for one or two primary accents per surface.
- **`GlassEffectContainer { ... }`** — wrap a cluster of glass elements so they share
  one sampling region (constrains the sample zone — it *helps* perf). Group; don't
  scatter bare `glassEffect`s.
- **Chrome controls inside glass** — the chat composer controls use custom solid
  capsule/menu labels (`IntentMenu`, `ProjectChip`, `HarnessAccountChip`, and the
  options icon button) inside `GlassEffectContainer`, not system `.glass` buttons.
  That keeps repeated controls legible on the floating glass panel and avoids a
  glass-on-glass read. Native `.buttonStyle(.glass)` remains available for sparse
  chrome actions where it stays legible. The one prominent action (Send) does NOT
  use `.glassProminent` — system glass-prominent can render near-white on the
  light-mode glass (invisible). Send uses `AccentButtonStyle`: a SOLID
  `accentSolid` capsule with white text, legible in BOTH themes (WCAG). See §5.1.
- **Behind-window transparency (the desktop shows faintly through the window)** —
  three pieces, all required: (1) `GlassBackground` → `NSVisualEffectView`
  with `.behindWindow` blending and appearance-aware material (`.hudWindow` in
  dark mode, `.fullScreenUI` in light mode) as the window backdrop, at FULL
  alpha; (2) the window made non-opaque in `AppDelegate` (`isOpaque=false`,
  `backgroundColor=.clear`, set
  reliably once the window exists — a per-frame SwiftUI guard never fired); (3)
  `.containerBackground(.clear, for: .window)` + `.toolbarBackgroundVisibility(.hidden,
  for: .windowToolbar)` on the root so the SwiftUI container and toolbar don't paint an
  opaque panel over it. Miss any one and the window reads as solid gray. The frost
  comes from the MATERIAL, not a reduced `alphaValue`: lowering the vibrancy view's
  alpha fades the frost and reveals the un-blurred desktop (a flat, too-transparent
  wash), so the backdrop stays full-alpha and uses the appearance-aware material
  pair above instead of the most-transparent `.underWindowBackground`. Reduce
  Transparency → solid `surfaceBase`.
- **Glass vs `Material`** — Liquid Glass is the FLOATING chrome layer; `Material`
  (`.regularMaterial`, the `cardSurface` recipe) is the CONTENT
  layer. Dense/input content (the composer text field, the "⋯" option rows, code,
  diffs) sits on a **SOLID inset** (`surfaceRaised`/`surfaceCode`) INSIDE the glass —
  never a second `glassEffect` and never a frosted card inside glass.
- **Reduce Transparency** — every custom glass surface needs a SOLID fallback
  (`surfaceRaised` + hairline). `composerGlass` and `GlassBackground` branch on
  `accessibilityReduceTransparency` already; new glass must do the same.
- **Reduce Motion** — gate state-toggle animations (e.g. the "⋯" expand) on
  `accessibilityReduceMotion`; glass lensing/morph degrade to instant.
- References: developer.apple.com — Adopting Liquid Glass, `glassEffect(_:in:)`,
  `GlassEffectContainer`, the glass button styles, Materials (HIG); WWDC25
  #219/#323/#356.

### 3.2 Live-stream render granularity (performance contract)

Glass/transparency are NOT the streaming-performance lever — recomposition
frequency and volume are. The contracts:

- **Per-run live box.** A streaming run's HIGH-FREQUENCY state (activity feed,
  transcript, spend ticks) lives in a per-run `@Observable` `RunLiveBox`; SSE
  batches mutate only that box, so one live run repaints ONE card/tab — never
  every list that projects the tasks array. `TaskRun` (the tasks array) keeps
  low-frequency truths (status flips, findings, interactions, caps) and is
  written only when one of those actually changes. At terminal the box folds
  back into the task snapshot and is retired.
- **Adaptive coalescing.** SSE events flush in batches: a 64 ms window when
  calm, stretching to ~250 ms under sustained bursts (racing multi-harness
  runs) — four honest repaints per second, not fifteen.
- **Per-run detail single-flight.** Gate/reviewer/finding/output/terminal event
  bursts share one in-flight detail GET and request at most one trailing
  refresh. Run-list refresh never N+1-fetches details merely because a row has
  zero findings; the live head and an explicit workspace inspection own detail loading.
- **Bounded feeds with honest truncation.** The live activity feed is a ring
  of the newest 1000 events with a visible "N older events collapsed" note
  (mirroring the server's capped timeline); transcripts cap at 200 blocks with
  the same disclosure. Full logs stay in `events.jsonl` — the UI never
  pretends the capped view is complete.
- **Bounded chat presentation.** The chat card is a progress SUMMARY: it eagerly
  renders only the newest 80 folded rows and at most 4,000 characters from one
  narration block, with an honest omitted count/link to raw evidence. The
  reducer's larger 200-block / text budgets protect evidence retention; they
  are not permission to lay all retained text out on the main thread.
- **Diagnostics are metadata-first.** Thread/run hydration never fetches raw
  `events.jsonl`, rollout, or log bodies. Diagnostics renders typed failure/web
  facts, a bounded primary diagnostic preview, and path+byte metadata; complete
  evidence opens from the run folder on demand. A multi-megabyte monospaced
  `Text` is forbidden.
- **Tab-demand payloads.** Multi-megabyte `final/patch.diff` is fetched and
  parsed only when Diff opens, with an explicit loading state — never during
  generic thread/run hydration. Control API primary-output text is a bounded
  256 KiB inline preview with `truncated=true` + full artifact path/byte size;
  complete output opens on demand. Patch availability comes from result/artifact
  metadata, not the loaded `[DiffFile]`; a pre-metadata tab open retriggers when
  metadata lands, while 413/network/non-text failures show the reason, artifact
  path, and Retry instead of a perpetual spinner.
- **Bounded eager history; no lazy nesting (D-13 A).** Reopening long selectable
  chat text can still trigger a SwiftUI lazy-geometry layout/allocation loop on
  macOS 26 even without expanding a receipt. `ConversationHistoryStack` uses a
  plain `VStack`, and `ThreadHistoryStore` mounts at most 20 turn IDs.
  In-feed “Show earlier turns” and “Show later turns” move the window. One
  “Jump to latest” sits beside the later control at its bottom edge, otherwise
  in a solid raised capsule above the composer while reading. Its 64pt count
  slot reports the header ordinal difference, or unnumbered “new” when ordinal
  evidence is unavailable; it never shifts the label. A click or selection at the
  real tail bottom shows no floating Jump; clearing text focus/selection there
  resumes following. Prose clears the old selection/focus keys before replacing a document and when
  dismantled, including on eviction. Explicit earlier/later travel may end a
  selection in an evicted turn; drafts remain in the presentation store. The whole-thread tail hides “Beginning of saved history”.
  Show later pins to the bottom and follows when it reaches the newest turn;
  within older history it keeps the former last turn at the bottom edge. Opens use
  the bottom initial anchor; explicit moves use `ScrollPosition` by ID.
  A reading window stays fixed when new turns arrive. Local and remote feeds
  use the addressed engine history read; a selected thread retains at most two
  pages of DTOs (40 rows / 4 MiB). An engine older than that read (kept while
  its work runs) gets a Retry with an update explanation, never an empty feed. The inline transcript
  remains a plain `VStack` with its existing reducer/presentation caps. No
  cumulative unbounded "load more", reversed copies, or thousand-row eager stacks.
- **History observation and recovery.** Open and Jump request the newest page.
  Earlier/later address the first/last mounted turn, including after partial
  eviction. Refresh replays the mounted ranges with each cursor’s original request limit
  through every continuation, coalescing one in-flight read and at most one trailing read. Only newer row
  revisions replace painted facts. Stale cursors or a new serving incarnation
  re-snapshot around the visible reading turn, then refill below it; followers
  recover from the newest page and clear their reading anchor. Recovery rechecks
  focus and the reading position after its read; a newly focused turn gets an
  anchored recovery before the painted island changes. Gestures cancel
  explicit navigation while background facts still land. A tail refresh must
  recheck following after the read and cannot replace membership established by
  a later completed navigation or newer installed read. A Jump overtaken by a newer revision retries
  its newest read once. One
  scroll-level target-visibility callback identifies the first visible card in
  mounted order, including partially visible and taller-than-viewport cards.
  Navigation markers have separate typed IDs; there are no row geometry observers.
  A prior programmatic scroll target is not treated as the reader's current place.
  Painted content remains during loading and errors; a background replay never evicts rows.
  The live head retains its per-run stream and terminal read. A terminal answer
  published during the trailing replay wins without a third chained history GET.
- **History evidence and actions.** Collapsed prompt and answer sources end at a word boundary and retain enough
  text to fill the 260pt whole-line fold at the 680pt measure; the existing
  character/line content rule still decides whether to fold. Prompt previews disclose `promptInfo`; full
  prompts load in UTF-8 parts only on Copy full prompt / Show full prompt. Answers
  use the page's bounded primary output and its existing artifact address.
  Pruned runs retain their prompt and a quiet retention explanation, without a
  fabricated receipt. Unretained answers say so. Unavailable apply evidence
  disables Apply with a reason; an unverified recorded decision never waives
  required actions. Truncated failure messages link their full recorded detail.
  Composer and Stop read the compact header, independent of the mounted range.
  If Stop cannot save a next-message hold, Retry Stop addresses the original run.
  Plan-answer relations come from the engine even when the answer is off page.
- **Presentation and workspace ownership.** Drafts, expansions and transcript
  pins outlive rows in the selected located thread's presentation store. Interaction
  choices and free text are keyed by run/interaction/question and clear only on
  acknowledged resolution, including withdrawal/timeout. They do not pin DTOs.
  The workspace's legacy full-detail roster is fetched only while the panel is
  shown, with independent coalesced invalidation on accepted turns and header
  membership changes. Routine feed replay does not re-fetch it; a freshly selected
  receipt remains addressable before its roster catches up. A mounted parent with
  projected missing Delegate children gets one bounded addressed parent read;
  child lookup stays in that parent’s execution location.
  Stream updates publish live card fields; older detail reads preserve pending
  questions only when their request event is newer than the snapshot's sequence.
  Resolutions covered by a detail snapshot clear the question and draft even
  when the event fence suppresses replay. Resolution/request bookkeeping is
  pruned to mounted runs plus the head. A travel that leaves following counts
  the ordinal delta it observes, including arrivals first seen by that travel.
  PATCH metadata wins over older
  in-flight reads; a replacement remote store retires the old history pin. Initial loading, loaded
  empty history, and a failed read remain distinct from the new-thread illustration.
- **Per-card equatable containment (D-13 E).** `AppModel` is one coarse
  `@Observable`, so a low-frequency write to the `liveTasks` array (a status flip
  on one run, a list refresh) re-runs EVERY mounted `TurnCard.body`. The dominant
  cost of that re-run — re-laying-out the up-to-200-row transcript — is contained
  by making `TranscriptView: Equatable` and guarding it with `.equatable()`: when
  the card's body re-runs but the transcript blocks are unchanged, the transcript
  body is SKIPPED. High-frequency per-run state still routes through `RunLiveBox`
  (above); the equatable guard covers the residual whole-array invalidations. A
  debug-only `RenderProbe` (env `CLAUDEXOR_RENDER_PROBE`) counts transcript body
  evaluations so the containment is measurable in Instruments / manual QA.
- **Selection backing is scoped in the feed (D-13 B).** `.textSelection` creates
  selectable NSText backing for every enabled descendant `Text`. The conversation
  feed OVERRIDES the window-root global (§2.9) to `.textSelection(.disabled)` and
  hosts prose in `ProseText`, with cached heights keyed by document ID, font
  generation and EXACT width. Measuring writes no SwiftUI state. Unchanged
  document IDs retain native storage and selection. Wrapped code shares the
  prose selection host, with a small language/Copy header in the rounded code
  well; header labels never enter plain-text or rich-text copies. Copy code goes through the
  native link delegate and gives brief “Copied” / “Copy failed” feedback. The
  native context menu adds “Copy message” for the authored Markdown source while
  retaining selection Copy. Printable typing in focused message text moves to
  the registered, enabled conversation composer, restoring its saved caret or
  selection (the draft end if it has never been focused). The original key event
  goes to its field editor, preserving the unsent draft and native dead-key/input
  method composition. Tab and Shift-Tab leave clicked prose through the native
  key-view loop; prose remains outside ordinary Tab entry. Command shortcuts,
  selection keys and scrolling keys keep their native routing. Without an
  available composer, typing does nothing.
  Table cells offer whole-table Markdown copying; existing selectable tool/error
  captions remain disclosed residuals.
- **Reading passages survive width changes.** While reading, the feed captures
  the first visible card, its prose character at the viewport top and the line's
  offset after scrolling settles or text focus/selection pauses following. A settled width change restores that
  character through the same programmatic scroll path, outside layout. Hosts
  register weakly; there are no per-row geometry observers or per-frame text
  measurements. A new gesture or explicit navigation cancels a pending restore.
  Following continues to pin the bottom and ends only on the reader's own upward scroll
  (wheel, trackpad, scroller or keys) or on focus, selection and navigation, never on
  placement, anchoring or growth. Prose never scrolls because its size changed:
  AppKit's own reveal from inside a text view's frame change, which on macOS 26.6
  moves a followed feed to a growing answer's first line, is dropped everywhere,
  including the one a window's live resize triggers when it ends.
  Outside the feed (Run details, file previews) a non-empty selection the reader
  can see keeps its height in the viewport instead. It is captured as scrolling and
  selection change and restored once a width change settles, outside layout. An
  insertion point or a selection scrolled out of view repositions nothing (a column
  that gets shorter is still clamped as usual), and the reader's own scrolling or a
  new selection cancels a pending restore. A selection, caret or scroll key in another
  host of a split answer also ends the earlier host's keeping; focus moving on does not.
  Full-prompt and file-preview sheets own independent prose:
  they inherit neither the feed registry nor a turn’s selection/focus identity, so
  Copy message in a preview copies the previewed Markdown.
- **Per-row readable measure (D-13 C).** The 680pt conversation measure
  (`conversationMeasure()`) is applied PER ROW (each `TurnCard`), not as a
  double-frame around the whole history page; a sidebar drag / width change
  then no longer relayouts the entire scrolled column as one framed unit. The
  composer keeps its own measure.
- **Off-screen eviction.** Terminal runs outside the open thread / inspected
  run release their heavy feed and transcript arrays on route/thread change;
  the history page restores settled receipts and answers; explicit workspace
  inspection can read the run timeline (`loadRunDetail`).
  Live/streaming runs are never evicted. A remote run's transcript store holds
  only its bounded preparation receipts and is released with its location, not
  per run, so it grows with the remote runs visited until that teardown.

---

## 4. App shell & information architecture

- Mental model (chat-first): **Thread → Turns → (run) Outcome**. A thread is
  the conversation; each turn is a run; the honest outcome (answer / plan / patch)
  lives on the turn.
- **ONE screen.** The app is chat-first: the main window is the thread list, the
  conversation, and the always-live composer, with the selected run's detail in
  the trailing region. There is no Home, no Tasks list, and no separate
  Review-Queue screen — review verdicts and diagnostics live on the turn and in
  the run inspector.
- Single window, **three regions**:
  - **Thread list (glass sidebar):** the conversations, with a needs-you marker;
    "New" enters the draft state (the first message materializes the thread).
    ONE list in three parts derived from the server's thread state: the
    active threads, then a collapsed **Archived** section (`closed` — Archive
    hides a thread there, Reopen brings it back) and a collapsed **Trash**
    section (`trashed`). Folders group the active part only. Folder names are
    derived from their member threads, so empty folders do not persist and one
    name used on several engines is ONE section. With no folder among the
    active threads that part is the plain list, with no section header; once
    an active thread has a folder, it shows one section per folder (sorted;
    header menu Rename… / Remove Folder…), then "Ungrouped" for active threads
    without one. An archived or trashed thread keeps its folder but is listed
    only in its own section. Each active or archived row carries a context
    menu — Rename… (title sheet), Move to Folder (Ungrouped, the existing
    folders, New Folder…), Archive/Reopen, and **Delete** — where rename,
    filing and archive ride the server-owned `PATCH /threads/:id`
    (`title`/`folder`/`state`) and Delete is one click with no dialog that
    moves the thread to Trash (`POST /threads/:id/trash`; deleting the open
    thread returns the conversation pane to a draft). Filing a thread does not
    reorder the list (a folder-only PATCH keeps `updatedAt`). Folder
    Rename/Remove re-file each member — a thread in the trash keeps its folder
    — and report a partial result as "Updated N of M threads; K failed."; the
    folder sheet disables Create for a name outside 1–120 characters and says
    why on a reserved line; an engine older than folders is reported as "The
    engine is too old for folders. Update Claudexor." A Trash row is not
    selectable; it names the thread, where it lived and until when it can be
    restored, and offers **Restore** (`POST /threads/:id/restore`; disabled
    once the restore period has ended, which the caption already says, since
    the engine would answer `410`) and **Delete Now…**: a confirmation that
    states, for the thread's workspace mode, what purge deletes and what it
    keeps as listed once in ARCHITECTURE (thread lifecycle routes), then
    `POST /threads/:id/purge`. The copy has one owner (`ThreadLifecycleCopy`)
    and never promises to erase the conversation. While a turn of the thread
    runs, Delete and Delete Now… are disabled and say why in visible text, not
    only in hover help: the Delete menu item's title names the running turn,
    and a Trash row states the reason under its buttons (the engine refuses
    that purge for every client). A refused purge (`409`) leaves the thread in
    Trash with Restore. The engine journals a purge before it deletes the
    thread's directories, so after any other failure or a lost answer the app
    re-reads the list and says only what it shows: still in Trash (Restore
    works); deleted after all (no Restore), which only a complete list can
    confirm by leaving the thread out; or that the outcome is unconfirmed,
    when the list cannot be read (check Trash once the engine responds) or has
    a gap and does not show the thread — the engine skipped a project (its
    `problems`) or this app could not read a row — which the message names
    (check Trash once the list is complete). A later list that makes the
    message wrong retires it: a complete list without the thread, or, for a
    message that points to Trash, a list that shows the thread outside Trash
    (restored, also by another client). A successful Restore or Delete Now
    clears it. A failed read of the thread list says "Could not refresh
    threads: …"; the next successful read retires that line, and a Delete Now
    message it had replaced comes back. No local-only thread state.
    The sidebar's BOTTOM-LEFT
    carries ONE compact accounts control (Claude-Code style, INV-135): a quiet
    single-line trigger — worst-readiness dot + the account name (or "N
    accounts") + worst account-wide quota % + chevron — that opens a popover to manage
    accounts in-app — no commands to copy. The engine's setupLogin capability
    selects the supported transport: an in-app setup job or an attached external
    terminal. Codex device auth remains in-app; a harness that declares external
    terminal login runs its official vendor CLI in that attached terminal (the
    setup-job handoff below). Each popover row is one account — a registered
    credential row; there is no separate "CLI login" pseudo-row (unified account model:
    a legacy default-store login appears as the ordinary `<harness>-default`
    row): a readiness dot (ready means that exact source is
    `available + passed`, never aggregate harness health), its name, ONE compact
    quota line (worst account-wide text window % + reset, or the scoped fallback
    below), one "Log in" / "Manage" action (a row whose status pairs the reason
    `unsupported_location` with `available + failed` from `vendor`, the only
    pairing read as that refusal, shows the vendor's sentence in full, with its
    check time once aged, as a caution detail of up to seven lines and offers
    "Manage"; its status summary names the place by connection, "in this
    location" or "through" the remote host, never a region; after a failed Accounts refresh
    its readiness reads unknown and the sentence stays as "Last known: …", still
    without a login; a quota absence repeating that sentence points to it
    instead; its sheet never calls it verified or starts a login itself, and a
    remote login starts only from a confirmation naming the account and host), an
    **Enabled** toggle that includes/excludes the account from the harness's
    routing pool (a disabled account is never routable; there is NO user-settable
    "active" account — an unpinned run routes through the quota-aware pool of
    enabled ready accounts, an unpinned thread stays sticky on its own
    account, and `next-up` is the server-computed INFORMATIONAL first candidate in
    ordinary pool order for the configured default model from `accountPools`
    (a run's own pin, thread, model, mode, paid budget or auth preference can
    pick another account; see
    [Credential profiles](ARCHITECTURE.md#credential-profiles-inv-135-unified-account-model)),
    badged
    "Next up · default model", not an auto-default the user can set), and a
    confirmed Remove (trash) on EVERY row that deletes the binding plus any
    Claudexor-owned state or managed secret
    (`DELETE /v2/credential-profiles/:harness/:id`; success is provable —
    a partial cleanup is a typed retryable error, never a half-deleted row; a
    vendor credential for the OS user may be left unchanged); delete also
    clears matching thread pins,
    native-session caches, and quota rows. When the pick was made by an **Account
    order** (Settings → Harnesses) other than `Default`, the next-up row also names
    it under its quota line, `Account order: Soonest weekly reset first`, in the
    picker's words and with no control; a narrow host wraps it to a second line.
    One Accounts response supplies the pick and its order. A conflicting
    Settings read withdraws both until Refresh. The line requires the badge
    and a reported, non-default order.

    **Account selection** follows `profilePolicySupport`. In `Selection`,
    changing the role (`Automatic`, `Reserve`, `Manual only`) saves only that
    field. The weekly reserve waits for Apply or Return, including after a
    stepper click. Cancel discards the draft. A blank is invalid, 0 explicitly
    clears this account's reserve. Claude setup tokens offer only the role.
    Field drafts and retries belong to the displayed registration and connection.
    They survive rename and Enabled changes. Replacement retires them.

    The pool supplies the effective rule, shared limit, paid extra usage and
    the default model's weekly renewal beside bonus expiry. Shared rows show
    `This account` and `In effect`. Disabled sharers contribute only their reserve.
    Settings and resource changes withdraw outdated details until the next
    pool read. Only affected rows label saved rules. Skip reasons and pick
    order require a current next-up verdict. The popover adds accounts inline
    (harness + optional name → `POST /v2/credential-profiles`, then that
    account's native login in ONE action — "Add & log in" and every account-row
    login open the AuthSheet already starting the login, no second click) and
    toggles "Auto-switch accounts at quota limit"
    (`profileLimitAction`) for harnesses with two ready, eligible subscriptions.
    Confirmed sharers count once for switching. Every row retains its own
    management controls, permissions and quota detail. The account list + add + remove
    block is ONE shared component (`AccountsSurface`, SSOT): the Settings
    Harness Doctor's "Manage" sheet hosts the same surface scoped to its
    family — account control is never forked per surface. "Add another
    account" is the only add flow. There is no
    parallel "Native setup" card competing with "Additional accounts"; an
    account drill-in never exposes the default/global API-key fallback panel. The
    per-thread account PIN lives in the composer's account chip, not this popover;
    its "automatic account routing" option clears the pin back to automatic routing,
    and the choice persists through the thread DTO, never local-only UI state.
    The API-key fallback is a ROUTE, never a synthetic account:
    it adds no row and does not increase "N accounts". The shared AccountsSurface
    discloses "API key" when that route is next (`next_up.kind =
    api_key_route`); an unpinned composer chip stays
    "Automatic" because next-up may rotate. Auth remains the key management surface.

    The compact quota line's percent comes from the worst account-wide text
    window, the only kind the trigger's percent reads. An account that reports
    no account-wide text window shows its worst measured model-scoped text
    window instead, with that scope after the percent. If that window's own
    snapshot is not fresh, the line starts with "Last known: ". Existing
    resource-status overrides, scoped-limit warnings, exhausted/cooling-down
    lines, readiness and routing are unchanged. A narrow row can truncate the
    line; hover help and the Resources window list keep the full scope.

    A current credential-wide refusal uses that same compact readiness status and
    its detail, retaining the account name, email and last-known quota. A refusal
    scoped to one model does not mark the whole row failed; the engine applies it
    when computing `next_up` for the configured model. No second auth indicator
    or additional client-side readiness calculation is introduced.

    When the operation catalog advertises `get:accounts.routing-evidence`, a
    row adds at most two quiet detail lines from that separate read:
    "Recent refusal · <model>, …" (caution) for its live pre-progress refusal
    marks and "Last served · <model> · <age>; …" for its latest service per
    requested model, the harness default labelled "default model". A live typed
    refusal of one model on the row (`credentialUnusable`, asked for with
    `includeCredentialUnusable=true`; an engine that answers 400 is read once
    more without it, and no other failure is retried) leads the same refusal
    line as a dated observation, "<model> (<vendor reason or typed code>, <age>)",
    most recent first, and absorbs a pre-progress mark of that same model. So the
    ordinary row states the model, reason and age, this line alone wraps within
    the identity cell, to at most three lines; beyond that it truncates and hover
    help keeps the full text. It never reads as "unavailable", and a
    credential-wide refusal stays in the readiness status instead. A pre-progress
    mark and last service only order the pool; a typed refusal makes routing
    refuse that account for exactly that model until it clears. None of them is
    readiness: they never change the status dot, the Enabled control or the row
    order. The evidence is held apart from the
    profile rows, so an Enabled PATCH keeps it; an engine without the read shows
    nothing new; a failed read shows one caption notice and never hides or fails
    the rows. Only the newest read of a location publishes (an older one
    answering later, with evidence or a failure, changes nothing), and a
    credential mutation fences the reads begun before it and reads again. Ages
    are English and locale-independent. The API-key route
    disclosure names the scope: "no enabled account is ready, so ordinary
    default-model routing uses the API-key route".

    Do not globally rename generic `Automatic`: the unpinned route may use the
    policy API-key fallback, which is not an account row.

    The popover header is fixed. One screen-aware host-level vertical scroller,
    with a visible indicator, contains the shared AccountsSurface, add flow, and
    auto-switch control so the first row, last row, and all actions remain
    reachable with 20–30 accounts. AccountsSurface itself never adds a nested
    scroller because AuthSheet already supplies its own scrolling host.

    Opening Accounts consumes the cacheable registry projection and performs an
    initial display-only quota read; it never launches the expensive provider
    snapshot. Explicit Refresh/Retry and exact login verification consume the
    location-scoped atomic snapshot containing profiles, readiness, Workspace
    Git, quota, `next_up`, and the exact quota-event cursor. Only the observer
    replaying from that cursor expires the snapshot on quota events. General
    events and display reads can also retire cached selection details.
    A live marker labels the last-known quota **Stale** with its observation
    time, and coalesces a display-only quota read into one in-flight request plus
    at most one trailing request. There is no app timer and no automatic vendor
    resnapshot loop. Registry loading, quota-display loading, and foreground
    refresh have separate states: refreshing never blanks existing rows or
    figures; a failed foreground refresh replaces stale Ready truth with
    unavailable/unknown presentation, keeps identity/Enabled and last-known
    quota visible, and shows the same inline reason plus Retry across Accounts,
    Quota detail, and Harness Doctor. Only a genuine initial load with no prior
    data may use an empty/loading/error presentation.

    Every registered row also has a compact **Resources** disclosure in its
    leading identity cell. `AccountResourcePresentation` owns its vocabulary;
    `AccountResourceDetails` shows included windows, balance, spending, reset
    offers and provider/routing diagnostics. The panel spans the existing Grid
    columns, inside the host's one scroller; Enabled, Manage and Remove keep
    their shared column alignment. The 400-point popover retains its 16-point
    content gutter and fixed header, with no automatic scroll-to-first-row.
    Disabled accounts retain these management actions.

    Resource facets retain independent observation times, source and read
    failures. Normal content uses short human freshness labels such as
    **Last check failed**; one optional native **Source details** disclosure
    contains full timestamps, technical sources and error codes without
    truncation. An unknown balance/count has no zero value or progress bar.
    Decimal amounts keep the provider's unit and explicit scale; missing
    monetary scale is disclosed. Spending is separate from prepaid balance.
    Reset count comes from the reported inventory, never the number of visible
    grants. Usability is independent: a usable refill without a count says
    **Available now**. Offer/grant descriptions supply readable effects; native scope ids
    are not product copy. Resource display never computes routing eligibility.

    **Refresh** inside Resources refreshes that exact account. **Use reset…**
    and **Refill session…** open one native confirmation naming the account,
    selected offer/grant and reported effects. Session refill says that weekly
    quota still applies when the engine reports that condition. Pending,
    applied, unconfirmed and unavailable reset outcomes stay separate from
    resource readback. An applied reset whose readback failed says **Reset
    applied**, labels retained windows/inventory as last known, and offers
    **Retry refresh**, which does not repeat consumption. No count is
    decremented locally. **Check result** recovers the original request even
    if its HTTP response was lost. Client preferences retain unresolved request
    identities and confirmed outcomes awaiting readback, without resource
    snapshots; relaunch does not turn a known success into uncertainty. The
    engine remains the receipt authority.
    A separate deliberate reset remains available after an unknown outcome,
    with that prior uncertainty in its one confirmation. Resources and reset
    support come from the selected execution location's operation catalog;
    older engines retain the existing quota view with an explanation.
    A late command response cannot replace newer observations for its account:
    facet observation/attempt times and the existing display generation own
    ordering. Accepting resource data is independent of the command outcome.

    On engines advertising account-credit controls, keep **After included
    usage** in that same Resources panel. Show permission, payer and current
    availability separately: credits for Codex, Extra usage for Claude, whose
    status names Claudexor's permission apart from Claude's own setting.
    **Allow …** confirms the account, payer, CLI/background scope and who
    controls auto-reload; Claude's adds the requested model's order (automatic
    accounts and reserves first, a pin never switches or pays ahead) and that
    Anthropic may charge, refuse or bill running work anyway. Explain how [run
    limits interact with unreported charges](ARCHITECTURE.md#native-credit-admission).
    **Revoke** can act on a saved grant for an unverified payer; it does not
    stop started work. One success line for this account's permission follows
    the engine's readback. The current send's permission read also refreshes
    the panel, so a CLI change shows without a second refresh; replaced
    connections and overtaken replies never update it. A read failure labels
    the setting last known and disables changes until a current read succeeds.
    Every Claude row links to usage settings; unsupported rows or engines,
    `provider_managed` included, offer no credit control. Run detail
    separates admission from spend.
  - **Conversation (a message feed; code solid):** each turn is a right-aligned
    accent USER BUBBLE over the assistant's frosted card (Chat-V2, F2.5). The
    user bubble and the assistant's answer bubble MUST differ by HUE, not just
    by alignment (D-12, owner dogfood — the earlier near-neutral pair read
    "almost identical"). The user bubble is the accent-TINTED steel-blue
    `Theme.bubbleUser` fill (`dark (0.22, 0.28, 0.42)` / `light (0.80, 0.86,
    0.98)`) with the PRIMARY label color, continuous `Radius.bubble` corners and
    NO stroke — identity comes from right alignment + the blue tint (the
    iMessage/Claude-desktop sender-vs-receiver convention). Never a saturated
    accent block with white text: that outshouted the answer AND broke
    light-theme contrast. The assistant's final-answer bubble stays the NEUTRAL
    graphite `surfaceRaisedHi` — the visible hue gap between the two is the
    differentiator (`BubbleTokenTests` pins their sRGB separation and the user
    bubble's blue-lead in both themes). **Frosted-material translucency + AA
    guarantee (D-12 round 2, owner dogfood):** the bubbles read as genuinely
    translucent because their fill is a real `.ultraThinMaterial` FROST with the
    tint washed over it (`Theme.bubbleTintVeil` = `0.5`), never a flat-alpha
    color. The earlier `0.82` flat fill was invisible for a composition-chain
    reason: a material only frosts where there is RICH content behind it, and an
    18%-bleed flat fill showed nothing over the app's actual backdrops. The USER
    bubble sits over the behind-window desktop frost (rich content) → the material
    frosts for real, the visible win. The ANSWER bubble sits over the near-opaque
    assistant `cardSurface` (nothing translucent behind the card) → the material
    can only lightly tint it, so it stays the loudest, most solid-reading anchor —
    the honest ceiling of this layer stack, not a regression. The frost is on the
    FILL/BACKGROUND only; the text stays fully opaque. **AA:** the effective
    background is `veil·tint + (1 − veil)·M` over the ACTUAL toned backdrop `M`
    (the behind-window frost is a DARK HUD material in dark mode and a LIGHT
    material in light mode; the answer bubble's card is toned the same way), so
    the pure-white / pure-black desktop corner is NOT reachable through it and the
    tint veil only reinforces the primary label's contrast. Conservative reachable
    numbers (primary label, ≥4.5:1 required): dark user ≈ 9.2, dark answer ≈ 10.5,
    light user ≈ 11.5, light answer ≈ 18 — all comfortably AA (`BubbleTokenTests`
    pins the model). The fill lives ONLY at the two bubble call sites via
    `.bubbleFill(tint:radius:)`, whose `Theme.bubbleFill(reduceTransparency:)` is
    the ONE owner of the fallback: under `accessibilityReduceTransparency` it
    restores a fully SOLID tint fill (no material) — exactly like
    `CardSurfaceModifier`'s fallback; the tint tokens stay solid everywhere else.
    The final answer bubble stays the loudest element in the feed. The assistant
    stays a neutral
    frosted `cardSurface` with one subtle accent hairline (`accent.opacity(0.22)`)
    so it belongs to the same family. Then the assistant reads top-down: the
    FINAL ANSWER bubble (loudest element — solid `surfaceRaisedHi` inset, 2 pt
    accent leading edge, W22 Show-more clamp), the persistent RECEIPT row, and
    the inline activity transcript. The always-live composer closes the feed.
  - **Conversation prose:** code fences wrap at word boundaries in a rounded,
    filled and stroked code well, with a two-character continuation indent.
    The small header names the fence language (or “text”) and offers “Copy” with
    “Copy code” help and accessible name. Selection continues through prose and
    code; the header is excluded from plain text and code copies preserve source
    lines. Tables have non-selectable cells and one “Copy table” action with help;
    each side fades only while it hides horizontally scrolled columns. Words stay
    whole and overlong tokens can wrap. Long prompts and answers use the content
    rule of about 1,200 characters or 14 lines, with Show more / Show less and a
    soft fade on the last whole visible line. The newest turn starts expanded.
    The fade never decides whether content folds. Past 32 KiB the prompt preview
    remains explicit, with user-initiated Show full / Copy full prompt reads.
    Images and tables split prose runs. `ProseLinkGate` owns external/scoped-file
    links; code-copy links are consumed by the same native delegate first.
    Loading and failed selected-thread states use “Loading saved history…” and
    “Retry loading messages”, separately from the draft illustration.
  - **Thread workspace (trailing `.inspector`, glass chrome):** the panel's
    IDENTITY is the CURRENT THREAD's workspace (D42), not a per-run inspector.
    Three always-present tabs — **Changes / Artifacts / Evidence** — aggregate
    across the whole thread's runs; a remote thread adds a fourth, **Terminal**
    (a shell on the remote workspace; never shown for local threads). Selecting a chat receipt FILTERS the panel to that run (a
    "run: <id> ×" chip clears back to whole-thread) and renders that run's
    Outcome facts at the top; run detail is DEMOTED, not deleted — it is the
    run-filtered state of this panel. Changes = the thread-cumulative diff
    (isolated-thread apply-thread action + per-run diffs beneath); Artifacts = a
    gallery across the thread's runs (images grid + compact file rows) with
    bounded in-app previews; HTML/SVG render as literal source and every preview
    offers Reveal in Finder. Evidence = per-run
    diagnostics/receipts. Empty thread / no output → an honest "No project output
    in this thread." The Canvas mode is retired (artifacts fold into this panel).
    The workspace is the sanctioned extension of the one-screen doctrine — never
    a third top-level screen.
- **Local engine build selection (Settings → General).** Reconnect reloads the
  connection without requesting an alternate build of the same version. When
  reconciliation observes a different build of the selected version, General
  shows the running and selected version/SHA and a separate **Switch Engine
  Build** button. The existing reconciliation notice points here. The button
  requests one idle-only switch bound to those identities; busy or unknown work
  refuses it, and a changed identity requires a new observation and action.
  While that request runs, the notice says the build is switching if work is
  idle. A refusal keeps the same connection without a reconnect. If another
  lifecycle action holds the shared lock, nothing is checked or changed: the
  same pair is offered again with that reason, and the app never retries on its
  own. The notice sits above the sidebar update chip's offer or install
  outcome, never instead of them, and the Connecting/Offline placeholder shows
  it when the sidebar is hidden.
  A queued button action retains its displayed pair and cannot adopt a later
  poll's offer. If replacement proof fails, canonical offline cleanup retires
  stale projections and discovery keeps waiting for a late engine without a
  second fallback launch. When the selected runtime did not come up and the
  previous build was restarted from its saved copy (see ARCHITECTURE), the
  notice names both builds, says the previous engine was restarted (never
  restored) and when the selected one is tried again: at that engine's exit,
  after a reopen for a newer version, or through this button for a build of the
  same version. Passive polls and Reconnect keep it, and this button stays
  limited to builds of one version. When no engine serves after such a failure,
  including an engine this app started that stopped answering before it was
  used, the Offline placeholder shows the reason, says that Claudexor keeps
  checking but will not start an engine on its own, and offers **Retry**, the
  same action as Reconnect; an ordinary outage keeps the automatic-reconnect
  wording. One `LocalEngineRetry` owner decides that offer for both surfaces:
  when remote connections or cached remote threads keep the thread screen, the
  sidebar notice is shown whole with the same explanation and a mini Retry. A
  restarted copy that answers only in recovery mode shows Connecting with the
  reason and the exact operator stop for the app's own engine root, selectable
  for Terminal; Retry appears once that engine is gone.
  Installation disables it with an explanatory tooltip. It never grants a
  downgrade or makes passive polling switch builds. Newer or unorderable serving
  versions retain the compatible connection with an explanatory notice.
- Budget, Harness Doctor, and preferences live in the Settings scene (⌘,), not in
  the main window. Detachable pop-out windows remain out of scope.

---

## 5. Signature surfaces & components

Each component lists purpose + key tokens. Components are reusable SwiftUI
views in the shared design-system files; screens compose them.

- **Turn card — the receipt layout (D42).** The card reads top-down as a
  conversation and grows strictly downward; live and terminal are ONE shape:
  1. the user's right-aligned bubble (item e contrast);
  2. Claude turn replies in journal order, labelled by attempt, session and active run state. “Earlier” relates replies from the same known attempt and session. A clipped preview opens its event and copies the full reply on demand. For omitted replies the card locates `events.jsonl` in Finder or opens its folder in SSH. The terminal FINAL ANSWER bubble (loudest element, W22 markdown Show-more clamp) keeps its own reading position even when its words match a reply.
  3. ONE persistent RECEIPT row — status glyph · harness identity · quiet state
     word · outcome/attention chip when present · live elapsed · cash-$ · the
     tool/file counter «9 tools · 3 files» · an expand chevron. Attention states
     raise ONE loud chip only when they exist ("Needs your answer" for a blocking
     question > "Needs input"/"Incomplete" for a succeeded run whose attested `work_state` is
     unfinished, whatever its reason > "Needs you" for a review decision > the
     red terminal label); success carries no chip. The status dot follows: caution
     for unfinished work, a blocked review or failed checks, decided or not,
     neutral beside a reason this build has no words for, which the state word
     spells from its code. The WHOLE receipt row is the
     click target → it toggles the inline activity transcript (auto-expanded
     while the run is active, collapsed after unless the user pins it: progress
     never disappears, it becomes the log). A trailing "workspace" affordance
     (replacing the old ⧉ inspector button) opens the thread workspace filtered
     to this run. Owner mapper: `TurnPresentation` (`TurnReceiptRow`).
  4. the inline activity transcript (reasoning segments, DIMMED mid-run
     narration, humane tool rows) when expanded;
  5. plan question cards (interactive) and the "Implement plan" affordance stay
     inline;
  6. decision + apply render ONCE (never duplicated with the workspace): the
     receipt carries the DecisionBar + apply ONLY when the run needs a decision;
     a clean run applies from the workspace Changes tab. Then the silent-failure
     card when honest. Detailed changes/artifacts/evidence live in the thread
     workspace, not on the card.
  The workspace opens via the "workspace" affordance / the toolbar toggle /
  clicking a receipt with no activity to expand — a manual close stays closed
  (one `inspectorPresented` binding).
- **Run-filtered workspace (demoted run detail).** Selecting a receipt filters
  the thread workspace to that run: its Outcome facts render at the top
  (server-owned banner verbatim, answer, plan readiness, review verdict +
  findings — read-only; decisions live on the receipt), then the Changes /
  Artifacts / Evidence tabs scope to that one run. Apply follows the server
  eligibility ONLY (batch-6 item f): the Apply / Apply-as-branch buttons are
  HIDDEN, not disabled, unless the gate says the run is eligible.
  - **Phase pipeline**: contract → context → risk → budget → envelope → gates → review →
    synthesis → arbitration → final, each a node with `status/*` color+glyph; the active
    node animates (calm). It rides the active turn's transcript, not a top-level pane.
  - **Candidate cards contract**: one card per race
    candidate, colored by `harness/*`, showing that candidate's deterministic
    gates, cost (with the estimated-vs-exact badge), and review state, with the
    winner emphasized (`CandidateCard(strokeColor:)`). They live on a race turn
    and in the run-filtered workspace's Outcome facts, projected LIVE from the run
    detail's `candidates` DTO (per-attempt gates/cost/diffstat/review
    evidence; candidate glyphs inherit the run terminal so a clean loser card
    in a failed run never renders green).
  - **Budget meter**: spend vs cap, circuit-breaker tier, per-harness split; honest quota.
    Money values are typed currency fields when editable; never use a slider for dollar input.
    The live meter rides the receipt row; the editable budget cockpit is a Settings tab.
  - **Timeline feed**: the streamed `HarnessEvent` transcript now lives INLINE in
    the chat receipt (D42): the receipt row toggles it, and it stays expanded
    while the run is live. It is a FLAT log (F4 V9a,
    `TranscriptPresentation`): one line per tool (status glyph + typed-kind
    icon + humane title — a command shows its binary's basename, the full
    command line is the subtitle); a FAILED tool stands alone and carries its
    error summary (or "exit N") as a second dimmed line; an UNCONFIRMED command
    (handed to a background shell, timed out, a completion reported without an
    exit code, or an unknown outcome) never shows the success check: it stands
    alone with the amber warning triangle
    (`exclamationmark.triangle.fill`, caution tone) and its typed
    state as a second secondary line («Handed off to background after its 30s
    timeout; completion not observed · shell 3 · pid 4242»), worded by the
    engine's command-outcome label. A result lands on its own try's call of its
    tool-use id; one whose call never arrived gets its own row and never closes
    another open call, and an id-less result closes only the one open id-less call
    of its exact name in its try when the name fits the existing tool-field limit.
    Longer names are shown bounded but left unpaired, never matched by a clipped prefix.
    A later `command_outcome_refined` status updates that same row in place,
    found by its try and exact tool-use id and never by name
    («Completion reported; exit code unknown · handed off to background
    after its 30s timeout · shell 3 · pid 4242», or «Completion reported
    (error); …» for a negative report); it adds no row, keeps the caution tone,
    can never turn the row green and leaves other rows untouched; runs of MORE THAN
    THREE consecutive same-name OK tools collapse into one quiet group row
    («Read · 6 calls»); thinking is a single timer row («◐ Thinking · 12s» —
    the reasoning text and full tool output live only in the inspector); zero
    inline chevrons. Honest degradation: a stream without an event kind has
    no such rows, an empty stream renders nothing. Mid-run narration renders
    dimmed markdown (a TYPED final never enters the transcript — it is the
    answer bubble); typed `status` events (e.g. claude api_retry) fold into
    the status line's state word, never the reasoning disclosure; with
    `stream_deltas` the current message grows live and the complete text
    replaces it. Each physical try (attempt, harness and session) is its own
    stream: its typed final seals only that stream, and concurrent candidates'
    text never joins; a typed `native_turn_started` status (Claude's next turn
    in the same session) reopens only that stream. Text of a speech the harness
    states abandoned (Claude's text before an API retry) stays as streamed, and
    a keyed complete text replaces only a block holding just its own speech.
    Agent images render inline ONLY inside the thread's
    repoRoot / run dir (canonical-path scope, bounded decode, disclosed
    refusal outside the scope). Local file links use the same gate: safe formats
    open from a staged snapshot in Markdown/source/Quick Look, unsupported in-scope files
    reveal in Finder, and executable or out-of-scope targets never launch.
  - **"What changed since this turn"** marker + an **attention state** (working /
    blocked / needs-permission / done) on the turn card and its thread row.
- **Chat composer.** ONE floating Liquid-Glass panel
  (`composerGlass` — **static `.regular`**, solid fallback under Reduce Transparency).
  Two stacked zones, all with SOLID contents (no glass-on-glass):
  - a controls row — the intent `Menu` (exactly **Ask / Plan / Agent**; Best-of,
    until-clean, create and delegate are Agent STRATEGY knobs and Council is a
    Plan knob — all in the "⋯" popover, never intents; Spec and deep-scan are
    not intents),
    the `ProjectChip` (the project — MRU recent + Browse…; sets the new
    thread's project, an open thread's repo is bound; the ONLY place project
    selection lives in the app), the `HarnessAccountChip` (which
    harness answers in chat + the thread's account, sticky on the thread), the composite **`AccessChip`**
    (the per-turn write scope — Read-only / Workspace write / Full access — as a
    first-class chip; it appends " · Browser" while the agent browser is armed
    but remains editable because Browser never widens the selected access;
    unsupported native harness/access combinations refuse before launch;
    choosing Full access for an ungranted repo surfaces
    an inline "Full access requires a one-time grant" row with the grant action —
    the grant stays a separate explicit act, never implied by the chip),
    the attachment controls
    (paperclip picker + the **Capture** button, below), and the borderless options
    icon button with an active accent capsule that opens the advanced options as a
    native dismissible **`.popover`** — NOT an inline panel (the inline version read
    as glass-on-glass and was cramped);
  - the input — `GlassField`: a `TextField(axis:.vertical)` on a SOLID `surfaceRaised`
    inset with a real focus ring (scheme-aware — heavier in light mode where a faint
    ring vanishes on white) and 1→6-line growth, with `Send` (`AccentButtonStyle` —
    solid `accentSolid` + white text, visible in BOTH themes, ⌘↩, dims when empty).
    While the thread's head turn is running, **Send swaps to a Stop button** — a
    server-owned cancel of the running turn (a new turn cannot start over the live
    native session); ⌘↩ mirrors the swapped button.
  The "⋯" popover holds the per-turn engine knobs as clean SOLID
  `OptionSection`/`OptionRow` rows — every one a projection of a typed run/DTO
  field, never UI-invented state:
  - the **Agent strategy** picker. `Single` means one candidate lane carried
    through up to three real repair attempts by default (`maxAttempts: 3` on
    the wire), not one provider invocation. Ordinary Single also sends `review: false`: its
    repair cap preserves mechanical checks and work completion without starting model
    reviewers. Best-of, Until clean, and Create
    use their own controls; the canonical strategy normalizer drops hidden
    Single attempt values whenever they do not apply. Under Read-only, Until
    clean and Max attempts disappear, Single sends neither convergence field,
    and a stale Until-clean selection reconciles to Single before Send;
  - the **harness pool** multiselect chips (the eligible pool Best-of runs — one
    candidate per harness; the primary answers in chat);
  - the **per-harness model rows** (`Models — per harness for THIS turn`): one
    row per pooled harness, `[harness label][model dropdown]`, each dropdown
    fed by THAT harness's model truth source (`/harnesses/:id/models` — live
    `api` inventory or `manifest` known-good hints, with the freshness note in
    hover help). The enumeration is **route-scoped**: the effective per-turn
    credential route rides `?route=` and route-annotated models foreign to it
    are hidden (with a hidden-count note in help — the strict preflight would
    refuse them anyway); an already-chosen id the route hides stays visible so
    it can be seen and cleared. There is NO free-text model entry: a harness
    without a truth source shows "Harness default only" (strict model
    governance — an arbitrary id would be refused at run preflight). Selections
    build the harness-scoped `models` map on the turn; model choice is
    harness-scoped — there is no cross-harness model value, and a race pool is
    never poisoned by one vendor's id;
  - the **budget** field (typed per-turn USD cap; validated currency text, never
    a slider) and the **web** policy picker (the access profile lives on the
    controls-row `AccessChip`, not here);
  - the **Auth route** row (Auto / Subscription / API key — the per-turn
    `authPreference` request over the thread preference), with a caption
    stating the REQUESTED route in honest language: auto may switch routes
    (typed, policy-governed fallback), and the route actually taken is
    disclosed as a badge on the finished run — the composer never claims what
    "will be charged";
  - for **Agent only**, a **Review changes** switch, off for ordinary Single and
    Create. Enabling it requests an automatically selected internal model-review
    panel. Best-of and Until clean show review enabled by their strategy. Adding
    an explicit reviewer panel enables review without another switch; remove the
    panel to turn it off. Completed review-off changes show **Not reviewed** and
    remain normally applicable without an accept-risk interaction. The
    **reviewer panel editor** (ordered explicit
    `harness[=model[:effort]]` entries; invalid entries block Send with an
    inline reason) remains available alongside typed **protected-path approvals**
    for auto-protected gate/test paths. Ask and Plan omit these controls, and
    Council is Plan's multi-harness critique path. Protected-path approvals remain
    independent of the review switch.
  - the **browser** toggle (see below);
  - the **Workspace** section with the **isolated-workspace toggle** (a draft
    thread can choose `isolated` — turns accumulate in a persistent thread
    worktree — instead of the default in-place execution). On a non-Git project,
    that explicit choice authorizes the server's one-time Git initialization for
    Ask, Plan, or Agent; the composer's enabled state and reason come from the
    exact-root run-applicability matrix, while supported in-place non-Git shapes
    remain selectable. A git-boundary root refusal (user home / filesystem
    root, INV-075) renders as the turn's typed inline refusal — the
    refused-turn card on isolated threads, the failed-run card in-place —
    carrying the error's own required actions; no new UI element;
  - **repair strategies** (until-clean / max-attempts) for agent turns.
  - **Delegate** remains visible for every Agent turn. It is enabled only from
    the selected route's engine-owned Delegate capability projection (Auto may
    use any capable route in its pool) and only under a compatible access
    profile. A known-incapable runtime/harness leaves the switch visible but
    disabled and OFF, with the server remediation rendered underneath and in
    hover/accessibility help. Changing route or access after enabling Delegate
    turns it off before Send; the request can never outlive its capability.
    Enabling it grants permission, not a promise that a child will be created.
  Routing goal, quality tiers, and deterministic gate commands are engine/Settings
  concerns, not per-turn composer controls. The paid-fallback/auth-route CHOICE is a
  per-turn composer control (the Auth route row above); its outcome is a post-run
  route receipt, never a composer promise.
  Default intent is `Agent`; project intents need a project; a **no-project thread is
  `Ask`-only** — the `ProjectChip` remains visible as the choose-project CTA, the
  primary harness chip and project-scoped controls are hidden or disabled, the
  "⋯" options popover remains available for no-project Ask, and an inline
  "Pick a project to use Agent · Plan · Best-of" hint prevents sending into the void.
  Project-only controls inside the options popover are hidden or disabled rather
  than faking project scope. The draft-state first message materializes the
  thread. The composer's intent menu surfaces the THREE canonical modes —
  `ask` / `plan` / `agent` (the v3.0.0 collapse) — and nothing else. **Best-of**
  is `agent` + the best-of-N strategy flag, not a mode; **Council** is a Plan
  knob. Its existing member picker ranges from two to the selected execution
  location's effective `maxCouncilMembers` setting, using four only when an
  older engine omits the projection. Pending configured values do not expand
  that range until daemon replacement. `ask --deep-scan`, `agent --delegate`,
  `--create`, race width, until-clean and attempts are engine strategy flags
  (in the "⋯" popover or CLI-only power-user flows), not modes. The retired `orchestrate` / `spec` /
  `explore` / `audit` modes are gone — delegation is `agent --delegate` and Plan
  absorbed Spec.
- **Composer attachments + Capture.** The paperclip picker attaches files to a
  turn; attached files render as removable chips above the input. Generic file
  attachments ride Agent, Ask, and Plan as read-only context; IMAGE attachments
  and the **Capture**
  button (system `screencapture` region select, off the main thread; a
  denied/cancelled grab yields no attachment — never a blank fake image) are
  gated by the pool's finite `capability_profile.attachment_inputs` declarations.
  The picker and capture path open and `fstat` one regular-file descriptor before
  admission, then use a bounded read from that same descriptor and reject any
  identity, size, modification/status-change timestamp, or current-path change
  before publication.
  Async results belong to the exact composer selection generation; explicitly
  switching conversations retires in-flight loads and clears already staged
  file context, while draft-to-thread materialization retains it.
  Upload progress/cancel happens before Send; if any selected lane lacks the
  MIME/size/count transport, Send is blocked with the engine's typed reason — an
  attachment the model never saw must never look delivered. Plan keeps its
  read-only access contract while receiving those finalized resource bytes. A
  composer preview names candidate transport forms, not final routing or receipt.
  Recorded file labels in reopened turns say “Attached to this turn”; their
  presence does not prove dispatch, a tool read, or model ingestion.
- **Agent-driven browser toggle.** A per-turn `Browser` toggle in the "⋯"
  popover, offered ONLY when a pooled harness reports the `browser_tool`
  capability (hidden otherwise — never a dead switch). It is live egress and is
  disclosed as such, but arming it never rewrites access or web policy. A
  selected `web: off` remains `off` on the wire with `browser: true`, and the
  engine's existing typed preflight owns the incompatible-request refusal.
  Disarming Browser leaves both selections unchanged, and only those selected
  values may PATCH a sticky thread preference. Switching to Ask/Plan or losing
  the last capable lane disarms Browser before Send. The hover help explains that the
  agent drives a real HEADED browser window (navigate / screenshot / read) and
  that the screenshots, PDFs and downloads it saves stay with the run. The run
  inspector projects engine receipts for mixed pools: each lane says whether
  Browser was effective and why not; the app never infers that from the toggle.
- **One minimal toolbar, no second header.** The thread title/subtitle live in the
  system window toolbar (`.navigationTitle`/`.navigationSubtitle`) — there is NO custom
  header strip below it. The subtitle ends with where the thread's turns work
  (INV-073): `in-place`, `isolated`, or `caller-owned workspace` for a delegated
  thread, whose Delete Now… copy also says that workspace is not touched. The toolbar holds ONLY the standard trailing icon cluster:
  appearance · thread-workspace · settings · new (each with a `.help()` tooltip). There is
  **no engine-status capsule and no Refresh button** in the toolbar (custom capsules
  overlapped the window edge and read out-of-app; the engine auto-reconnects on launch
  and over SSE). Project/primary chips live in the composer, not the toolbar.
- **Markdown output surfaces.** Outcome, reports, plans, summaries, and diagnostics
  render native markdown with BLOCK structure: headings get heading type
  styles, paragraphs stay separated (never collapsed into one run-on line),
  list items render as bulleted rows, and fenced code renders on solid
  `surface/code`. Text is selectable. GFM pipe tables (`| a | b |` + a valid
  `| --- |` delimiter row) render as a typed `.table` block — a NON-LAZY `Grid`
  (never a nested `LazyVStack`, the #23 lesson) inside a horizontal `ScrollView`
  on a solid `surface/code` (dense two-dimensional content, §3), with a semibold
  header, delimiter-driven column alignment (`:--`/`:-:`/`--:`), and inline
  markdown in cells through the shared AttributedString path (links still pass
  the file-link scope gate). The table is bounded like `renderCharCap`: caps of
  100 body rows, 12 columns, and 500 characters per cell, with any overflow
  disclosed ("N more rows · M more columns not shown"), never silently dropped;
  a table is not recognized mid-stream until its complete delimiter row exists
  (a half-typed table stays readable paragraph text). Patch/diff work products
  are never markdown-rendered as Outcome; they belong to the workspace Changes
  tab, parsed from `final/patch.diff`. Dense output uses solid `surface/raised`;
  never put Liquid Glass behind dense output.
  File previews for `.md`/`.markdown` use this native renderer by default and
  expose **Show source** to inspect the same loaded snapshot as literal text.
  Their formatted view retains the 200,000-character and table bounds; omitted
  content is disclosed and points at **Show source**. File reads remain capped
  at 4 MiB with a visible notice when truncated. Images are never loaded, so a
  preview fetches nothing on its own: a whole-line image reference stays literal
  text and an inline one shows only its alt text. Manual links use the same
  policy as answers: web/system links open through their normal handler, while
  absolute local-file links use the originating run's project/run scope and the existing
  document preview or Finder action. Staged snapshots retain that scope;
  their temporary storage directory does not grant additional file access.
  Gallery text previews retain the server's MIME/category decision and open
  immediately into their loading, content, or typed error state with the file
  path and Retry. Malformed UTF-8 is disclosed; a valid character crossing the
  read cap stays a readable truncated preview, with the raw loaded bytes retained.
  HTML/SVG previews stay literal source; the separately
  launched interactive web preview is unchanged. Literal source starts at the
  top-left corner in a plain, read-only text view that draws the visible part
  first and lays out the rest while idle, so opening a snapshot at the read cap
  does not wait on the whole file. The formatted view keeps the shared
  renderer's per-block cost.
- **Evidence badges.** Header/timeline badges show output readiness
  (`pending/finalizing/ready/diagnostic`), requested/effective access, web policy,
  web evidence (`none/attempted/satisfied/failed/unverified`), tool errors,
  budget source, artifact path, and route fallback. Badges are projections of
  Control API fields, not UI-invented state. Raw wire strings are humanized;
  `satisfied` reads "Web verified" (success tone) only for a verified page
  (`webEvidence.verification` `verified` with `verifiedContent` `page`, or an older
  record that does not say which), "Web searched" (success tone) for verified search
  results, which are not a fetched page, "Web reached" (neutral) for a web call
  without a typed result, and "Web tools used" (neutral) when completed web tools
  retrieved nothing (a Browser close or click) or the engine sent no strength. `unverified` web evidence gets a distinct warning treatment
  from a benign `attempted`; telemetry-unavailable runs say so instead of
  guessing, and so does Diagnostics (and Copy Diagnostics, which carries the same
  text): it keeps the requested mode and requirement and prints
  `observed: unavailable` instead of the placeholder observation values. A Web Off
  run without web evidence shows "Web tools off" (`network.slash`)
  only when a route reported a native session under the off switch; otherwise
  "Web Off requested", because a request alone proves no tool was switched off.
  Every web badge's help separates what was requested, what was observed (or that
  telemetry is missing), each route's own web switch from `routeControls` ("prepared
  only" when no native start was reported), whether the engine Browser was handed to
  it, and, when the engine states it, that evidence counts tool calls and network
  traffic is not measured. The access badge reads the access label plus one qualifier
  from the routes that reported a native session ("vendor sandbox", "no OS file
  boundary declared", "harness settings" for `inherit_native`, or "OS boundary varies
  by route") and no qualifier when none did. Its help names each route's native
  setting, mechanism and, only where recorded, its HOME ("Claudexor-owned" or "not
  scoped by Claudexor", never "your own"), and never says "enforced". The Browser
  badge (`globe`, neutral tone) keeps an admission refusal as resolved ("browser
  unavailable (<reason>)"); otherwise it states what the harness's routes reported
  about the Browser's startup (#215): "browser prepared" when nothing was reported
  or the engine sends no such fact, "browser ready", "browser startup failed",
  "browser startup cancelled" or "browser startup unconfirmed" (still starting
  when the hold ended, or no status), the least confirmed one when routes differ.
  "ready" is Codex's own startup state, never a claim that the Browser worked, and
  no state reads as a failed run. Its help adds each route's report ("ready before
  the first model request", "failed to start: <reason>", "still starting after N
  s") or "startup not reported".
  `RouteControlsPresentation` is their one presenter. Engine-typed event
  severity (info/warning/error) tints timeline rows.
- **Read-only report surfaces.** Ask (the answer, or the `--deep-scan` research
  sweep) primary output appears in
  Outcome as markdown. Technical artifacts (`context/task.yaml`, `events.jsonl`)
  stay in Diagnostics/artifact lists and must not be transformed into Plan rows.
  A retained `report` primary with terminal presentation state `diagnostic`
  renders as readable Markdown directly below the actual failure/cancel banner
  and cause, in chat and Outcome. It is labelled "Unverified retained output";
  its artifact action, captured-file actions and preview-limit notice stay outside
  the Markdown body. Full files use the existing preview sheet and Reveal in Finder;
  preview bounds never limit the downloaded retained document.
  Other diagnostic primaries remain in Diagnostics. A successful summary is
  evidence that output settled, never an answer fallback.
- **Setup job lifecycle.** Auth/setup sheets show compatible coarse state plus
  the login-only typed phase (`preparing`, `launching`, `awaiting_user`,
  `verifying`, `cancelling`, `completed`), native source
  availability/verification, deadline/countdown, outcome/exit/signal, command
  preview, and official guide. Actions are contextual: Extend 15 min, Cancel
  Login, Retry, Reconnect, and Guide. SSE reconnect begins with GET resnapshot and has five bounded
  retries. The client validates the exact predecessor cursor while allowing
  sparse global journal sequence numbers; malformed, duplicate, regressive,
  dropped, unknown, or prematurely ended streams visibly resnapshot. Exhausted
  transport keeps the honest active job and exposes
  Reconnect instead of inventing failure. Every terminal result triggers a
  fresh harness refresh. A job stuck active after process exit/cancel/timeout/
  restart is a defect, not a state. A filtered active lookup (`harness`,
  `active=true`, `limit=1`) runs when the sheet/app reopens before new actions are enabled,
  so a background login cannot create a duplicate Terminal. Cancel remains in
  progress until the server proves termination; `interrupted_unknown` is a
  terminal unknown outcome rather than success, and `termination_unconfirmed`
  blocks Login/Retry and exposes recovery instead of opening a replacement
  process. API-key storage is an independent secret-store operation and is not
  blocked by a native-login replacement fence. Launch/manual-command failures
  keep the selectable command, official guide, and actionable Retry/Reconnect state.
- **Best-of / candidates.** Per-family candidate lanes; the best-of-N
  "attempts/re-roll" primitive. (See the Candidate cards contract above — the
  run-filtered workspace's Outcome facts render live server-projected evidence.)
- **Cross-family review (inline, per turn).** Review/findings are NOT a separate
  Review-Queue screen — they live on the turn that produced them and in the
  run-filtered workspace's Outcome facts: severity, finding, reviewer, evidence, and state, on solid
  `surface/code`-backed rows. Local accept/rebut toggles are forbidden unless backed by a
  server endpoint (`POST /runs/:id/decision`).
- **Convergence.** Round timeline; accepted findings fed back; convergence predicate state.
- **Diff + Apply (inline, per turn).** Git-scoped diff from server artifacts, shown in the
  workspace Changes tab. Apply/check actions use `POST /runs/:id/apply/check` and
  `POST /runs/:id/apply` (an isolated thread delivers its accumulated diff via
  `POST /threads/:id/apply`). Do not present per-file or per-hunk apply controls until the
  backend exposes selected scope.
- **Decision bar (blocked turns).** A turn whose run is `blocked`/needs-review
  and has NO persisted operator decision renders a decision bar on the turn
  card — typed server decisions via `POST /runs/:id/decision`:
  - "Accept risk & unblock…" → `accept_risk`, with an EDITABLE risks note
    sheet (the operator's own words become the audit record — never a canned
    string);
  - "Rerun with feedback…" → `rerun_with_feedback`, with a real feedback text
    sheet (the ellipsis promises an input, so an input exists);
  - "Override needs-human" → `override_needs_human`, destructive-styled with
    an explicit confirmation dialog (it unblocks apply past a needs-human
    escalation; a mutated patch invalidates the override).
  On unfinished work (an attested `needs_input` or `incomplete` `work_state`) the
  engine refuses both risk decisions before it looks at review or checks, so the
  bar offers only Rerun. Apply is offered through the server-gated apply bar once unblocked. The
  unblocked state is server-derived (a persisted decision from ANY surface
  collapses the bar) — never a local accept/unblock flag. The turn's
  apply-state is shown honestly: `applied` is green and includes **not reviewed**
  when model review did not run; `applied_review_blocked`
  is amber (never a green "succeeded"), `reverted` is neutral; while a mutation
  is still safely revertable the turn offers Revert (server-owned `revert_run`;
  it refuses when the tree diverged, and the refusal is surfaced verbatim).
  Apply pre-flight runs when the apply bar appears, so a refusal reason shows
  UP FRONT, not only on press.
- **Thread apply bar (isolated threads).** An isolated thread with runs shows a
  persistent apply affordance for delivering its accumulated worktree diff to
  the project (`POST /threads/:id/apply`). In-place threads write the project
  directly and never show it.
- **Inline failure card.** A terminal turn that FAILED with no answer/transcript
  renders an inline failure card with the engine's honest failure reason,
  instead of reading as idle next to a red status pill. The card also carries
  the run's TYPED failure category as a small chip; diagnostics preserve any
  machine-readable failure sub-code, including Delegate child-drain timeout.
  The auth route the turn actually ran under comes from the route receipt —
  never inferred from prose. A request the engine refused before sending
  (`RunFailure.code` `raw_context_exceeds_window`,
  `raw_context_mandatory_unavailable`, `model_catalog_unavailable`, now meaning a
  missing or rejected API key, or `model_selection_required`, no model chosen for
  the harness) shows the card even when a
  transcript exists, headed by `RunFacts.refusal` with a raised-hand glyph. The
  labels describe the refused request only: "Not sent: …", or "Retry not sent: …"
  when the record's typed `poolAttempts` lists earlier tries that failed after
  dispatch. A row does not say whether its request reached the provider (a
  connection that never opened is a row too), so no label calls an earlier try
  sent, and none says nothing in the run was. The same code adds one
  failure-toned run fact, and the receipt's attention chip reads "Not sent" or
  "Retry not sent" instead of the generic failed reason. An over-window refusal
  whose record carries `rawContextShortfall` (#147) replaces the paragraph with
  one summary line built from those typed sizes (the model's window, the
  request's total, and its parts: mandatory files, the rest of the request, the
  room kept for the answer, so they add up; then "This request was not sent." or
  "This retry was not sent; N earlier tries failed."), a two-column table of the
  five largest mandatory files (paths in the code face, ≈ estimates on the right
  edge, a closing "N more files" row with the remainder) and the record's typed
  `nextActions` as arrow lines; the engine's complete message is the summary's
  hover help. Without those sizes the body stays the engine's message verbatim.
  A refused raw-API patch (`RunFailure.code` `raw_patch_*`) is no such refusal:
  the same code can follow an answer the provider was paid for, so its card keeps
  the failure triangle and is headed "Patch refused: …" naming what was wrong
  (`RunFacts.patchRefusalTitle`), never "Not sent" and never a claim that it was
  paid; the attempt's usage evidence says what was sent.
  The raw-API request the final attempt last prepared adds two compact run facts
  from the run summary's typed `rawContext`, which is receipted just before the
  POST, so its help says "prepared", never "sent": "Context ≈159k of 200k tokens
  · estimated" against a window the
  catalog gave for that model ("… · window unknown, assumed 200k" in the
  warning tone when none was known), and "N optional files left out" when the
  budget omitted any; their hover help says the figures are characters ÷ 4
  estimates. Nothing is read from the adapter's status sentence.
- **Delegate outcome + child rows.** A requested Delegate run that the engine
  continued before injection renders a persistent amber “Done with warnings ·
  continued without Delegate” receipt with the typed cause and remedy; it is
  run-summary state, never a toast. A mixed pool keeps `effective:true` for its
  capable lane but renders “one lane continued without Delegate” from the typed
  `partially_degraded` receipt. Failure after belt injection remains a normal
  terminal failure. The run-filtered workspace always exposes the exact
  engine-owned `requested`, `effective`, `used`, and `reason` fields as compact
  wrapping facts, including the healthy and injected-but-unused paths; amber is
  reserved for the same unavailable/partial cases as the persistent warning.
  Real Claudexor children render as ordinary flat run
  rows directly after their parent, with one quiet `Delegated` badge and a
  clickable `Parent · <short id>` link. Admission uses only the server's narrow
  `delegatedFromRunId`; `parentRunId` alone, model text, and vendor-native
  subagents never produce the badge. Child rows also join the parent thread's
  Changes / Artifacts / Evidence aggregation without introducing a tree UI.
  Each compact turn card carries at most eight server-owned direct-child IDs so
  the whole-thread workspace is complete without eagerly fetching every old
  run. A visible Delegate parent's bounded Run Detail snapshot carries the
  corresponding child summaries, so reopening an older thread restores flat
  rows even after they leave the bounded global runs page; Changes and Evidence
  hydrate a missing projected child only when that tab or disclosure needs it.
  A child carrying the `waitingOnUser` overlay force-refreshes its own detail
  even if an earlier snapshot is cached, then renders the ordinary inline
  `InteractionCard` under the flat row and submits through the interaction's
  canonical child run id. A failed detail load replaces the spinner with the
  concrete error and Retry; it never leaves an unanswerable question or a
  permanent loading state.
- **Run route disclosure (run-filtered workspace header).** The finished run's header shows
  the auth route ACTUALLY taken (Subscription / API key, from the engine's
  route receipt; hover reveals requested preference, source, and the typed
  reason) next to the route-proof badge, plus an orange `observed ≠ requested`
  model-mismatch badge when the vendor served a different model than requested.
  A route or model downgrade is visible evidence, never quiet.
- **Refused turns and one-click trust.** The inline "Not started" card shows
  the saved `enqueueError` message and up to three required actions. Structured
  context stays in the receipt. Retry appears only for a saved job that can
  replay this turn. For missing required files, correct them in the named
  workspace first. If the turn cannot be retried, the composer keeps the draft
  for a new message. For a trust refusal, "Allow full access & Retry" grants
  persistent user-level access and retries the same turn. The label and hover
  help explain the grant without a confirmation sheet (`POST /trust`, then
  `POST /threads/:id/turns/:turnId/retry`). Other replayable jobs show Retry.
  A second refusal updates the reason. A successful retry replaces the card
  with the live run.
- **Trust section (Settings → Secrets tab).** Lists the projects with
  full access (user-level trust files) with per-row Revoke; legacy
  pre-provenance grants (no recorded repo root) are disclosed as revocable only
  via `claudexor trust` in that repo.
- **Plan question cards (M5).** The retired Spec-interview cards are replaced by
  plan question cards driven by the plan lifecycle: a `plan` run's typed open
  questions (`final/questions.json`) render as structured multiple-choice cards
  in the conversation, readiness is the server-derived projection
  (`ready`/`needs_answers`/`unverified`), and Implement freezes the plan and
  runs as a normal agent turn carrying `planRunId` — no separate spec surface or
  session identity. The header and action footer stay fixed while the
  potentially long question/options middle is a max-height `ScrollView` with a
  `LazyVStack`, so answering never grows beyond the window or re-lays out the
  whole card on chip selection. Every question accepts either its offered chips
  or the operator's own words; the all-required submit gate names each missing
  question and shows a visible remaining count. Reopening the thread after
  restart restores open questions from the plan run artifact and restores an
  already-submitted answer as a read-only receipt from the durable answer-turn
  relation. Implement is a separate Agent action: its row names the effective
  write scope before the click and the request is bound to that disclosed scope.
- **Live question card (`InteractionCard`).** A harness's mid-run questions
  render in their own card (an async question's header says the agent keeps
  working and its expiry sends nothing), which keeps its header row and Send action fixed
  around the same max-height middle as plan question cards. Questions, header
  chips and option labels appear in full, exactly as asked: a long option label
  wraps inside its chip, a long header chip wraps too, a header that does not fit
  beside its question sits above it, long content scrolls, and a short question
  keeps a compact card. Option descriptions show on hover. Each question takes
  its chips or one line of the operator's own words, and Send is enabled once any
  question has an answer: unlike the plan card there is no all-required gate, so
  questions left empty are sent as a partial answer. A run that has ended shows no
  card and no question state, even while its last snapshot still lists a question;
  a late answer the engine refuses says plainly that it was not sent.
- **Budget cockpit (Settings tab).** Spend, circuit breaker, portfolio weights,
  pre-exhaustion warnings — a Settings tab, not a top-level screen; the live per-run meter
  rides the receipt row. A composer-only spending override applies to a composer
  send. Separate Plan and review card actions use the engine's applicable default
  for a new request, not an override in the composer.
- **Harness Doctor — ONE readiness card, three surfaces (F4 V20a/V22a).**
  Settings, Onboarding step 0, and the AuthSheet all render the same
  `HarnessReadinessCard` from one `HarnessReadinessPresentation`: identity
  chip, the SERVER routability truth, a fixed-width health capsule, the
  daemon-normalized TYPED check rows (`readiness` on the DTO: icon by
  pass/fail/skip in a fixed glyph column, name in a fixed name column,
  detail), the strict configured-model verdict, and "Copy raw" for the
  un-normalized evidence. Each surface passes its OWN actions as a
  @ViewBuilder slot — workflows never centralize into one conditional.
  Manifest auth modes are source availability only; nothing renders as ready
  unless doctor/smoke checks pass. Swift renders the typed rows verbatim and
  never parses id substrings or joined prose.
  Settings and Onboarding additionally show a separate **Workspace Git** row for
  the location: Available, Missing, Apple developer-tools stub, Failed, or
  stale/unknown, with the server's recovery action. Exact-root run admission
  uses the corresponding run-applicability matrix. Git readiness is never
  folded into a harness or account row.
- **AuthSheet (state-driven, F4 V21a).** ONE primary CTA derived from the
  cause in a severity ladder (Reconnect > observe-the-active-job/Done >
  Log in > Store key > Retry check), rendered prominent in the footer with
  Done demoted beside it; secondary actions stay bordered in their panels.
  A setup job speaks with ONE merged status line (state+phase+outcome —
  "Waiting for you to finish the login", "Login verified", "Failed (exit
  1)", "Process termination is unconfirmed"), stated once: its message lives
  in the job panel, not again in the sheet's status. `auth_not_ready` reads
  "Setup ended — account not ready" there and on a remote login's result, since
  a vendor may refuse a signed-in account no login cures (#793); a remote
  login's result keeps its own outcome and message and adds, once, the refusal
  of that job's exact account as refreshed after it ended, in the Accounts
  row's words with the vendor's sentence unless the message already has it,
  and beside that refusal labels the job with this same merged line ("Failed
  (exit 1)" for a failed command), not "Login failed";
  for such an account the readiness panel uses the Accounts row's words, Manage
  Login is a plain bordered button, a job of that account offers no Retry on any sheet
  (another account's job keeps it), and on its own sheet, while the refusal is
  current, the job message names the exact sentence shown above instead of
  quoting it again (its help keeps the message whole). "Extend login wait (15 min)"
  is offered only for a live login. For account-capable harnesses, the ONE
  `AccountsSurface` owns each row's Log in/Manage action — no duplicate login
  CTA. A healthy sheet closes with the always-visible header Done; the footer
  appears only for a live status or a real primary action. Profile drill-in uses an explicit
  leading **Accounts** back button; every sheet has a labeled trailing
  **Done** button (not an unlabeled x). Back is disabled while the selected
  account owns an active login requiring keep-running/cancel confirmation. If a
  sheet recovers another account's active job, Back only navigates within the
  sheet and the recovered job remains visible. Owner mapper:
  `AuthSheetPresentation`. The mismatch is named, every job-derived
  continuation follows the job's server-owned account, and a fresh
  Login/Recheck remains scoped to the account the user opened.
- **AuthSheet codex device-code card (D-17).** While a codex device-code login
  awaits the user, a dedicated card (`AuthSheetDeviceCodeCard`) shows the
  large one-time code in a monospaced style with an explicit **Copy** button
  (the code is NEVER auto-copied), an **Open private sign-in** primary that
  starts an ephemeral `ASWebAuthenticationSession`
  (`prefersEphemeralWebBrowserSession`), a **Cancel**, and a "Waiting for
  OpenAI…" state. The privacy copy is honest and NON-GUARANTEED — "Claudexor
  requested a private browser session" (Safari honors the request; another
  default browser may not) — because the app cannot force a private session and
  must never claim to prevent vendor-side session invalidation. A device-auth
  disabled org gets an EXPLICIT "Use browser sign-in instead" opt-in (the
  app-server `browser_callback` flow), never a silent fallback. The one-time
  code is transient — read from the snapshot/SSE overlay only, never persisted
  by the app.
- **The same card's paste half (`oauth_url_input`).** A vendor that prints a
  sign-in link and then waits for the user to paste a code back (Claude, and
  Antigravity whose window is a hard sixty seconds) uses the SAME card: the
  link with **Open private sign-in** / **Open in browser** / **Copy link**, a
  single-line code field, and a countdown against the DAEMON-published
  deadline — never an interval the app invents. Three states are explicit and
  each disables what it must: in-flight while the code is being delivered;
  delivered ("Waiting for … to finish the sign-in"), which retires the
  countdown and permanently disarms the auto-reissue so a successful sign-in
  can never be cancelled by a clock — the daemon raises a bounded exchange
  floor for the same reason; and lapsed, which strikes the dead link and
  disables all three link controls. The lapsed copy tells the truth per branch:
  a replacement is promised only when one is actually being issued. The
  automatic replacement is BOUNDED (one), so a user who walked away returns to
  one spare sign-in rather than a fresh detached login every minute, and the
  explicit "Get a new link" re-arms it. A window the VENDOR owns cannot be extended, so the job carries
  that fact and the Extend control does not render — the app never offers what
  the daemon will refuse.
- **Remote login.** The remote sheet uses the same flow-driven link/code
  presentation and setup lifecycle controller for its exact remote job. Titles
  and readiness name that job's harness and profile. Pasted input is sent once
  through the selected connection; a reply from an obsolete connection or
  detached observation cannot reopen it. Close keeps the server login active,
  while Cancel requests cancellation. Only implemented actions are offered;
  a localhost browser callback on the remote host is not a local-browser action.
- **Thread workspace (trailing `.inspector`).** ONE panel whose identity is the
  CURRENT THREAD's workspace (D42), with three always-present tabs
  (`WorkspaceTab`: `changes`, `artifacts`, `evidence`, via the shared
  `SegmentedTabs`) aggregated across the thread's runs, plus a remote-only
  `terminal` tab (available only when the thread executes on a remote
  location; never shown for local threads). Selecting a chat receipt FILTERS the panel to that
  run (`.task(runId)` route; a "run: <id> ×" chip clears back to whole-thread)
  and renders the run's Outcome facts at the top (server banner verbatim, answer,
  plan readiness, review verdict + findings, material facts via
  `RunFacts.headerPrimary`, best-of candidate cards). Default tab: `changes`;
  a filtered run that failed with no output opens on `evidence` (`WorkspaceTabPolicy`,
  no-auto-jump-after-manual-selection guard).
  - **Changes** — the thread-cumulative diff: the isolated-thread apply-thread
    action (`ApplyThreadBar`) plus per-run diff sections beneath. Apply / Apply-
    as-branch are HIDDEN unless the server eligibility says the run is eligible
    (never disabled); a decision-flow run applies from its chat receipt instead.
  - **Artifacts** — a gallery across the thread's runs (`ArtifactGalleryView`
    over a run list, `GET /runs/:id/produced`): images grid + compact file rows,
    plus an "Open preview" affordance (`WKWebView`, `loadFileURL` for the
    project's `index.html`) on SOLID surfaces — web content is never glass-backed.
  - **Evidence** — per-run diagnostics/receipts (`RunEvidenceView`): a single
    filtered run inline, the whole thread as lazy disclosure sections. Bounded
    typed error/context summaries + raw-evidence paths; full `events.jsonl` and
    logs stay one click away in the run folder, never eagerly laid out.
  An empty / no-output thread reads an honest "No project output in this thread."
- **Honesty badges.** route-proof (verified / unverified / same-model-fallback), estimated $,
  gate status — quiet, always-on, expandable to evidence.
- **Outcome receipts — council / valuation / plan-hash (packet V truth items).**
  Three server-projected facts render as quiet Outcome receipts, each a
  projection of a typed run/DTO field (never UI-invented):
  - **Council** — a Plan run drafted by a council (D31) shows its membership
    receipt (`CouncilInfo`): how many draft inputs passed the report contract and
    which member merged them into the one plan + one question set. Failed members
    retain their error detail, including a producer-supplied reference when an
    unverified draft was preserved for the merger. A degraded receipt covers
    missing accepted drafts or unverified input; it never promotes a failed
    planner to successful merely because that lane later merged.
  - **Subscription valuation** — the token-valued cost of native-subscription
    work (`valuationUsd`), shown beside billed cash in the turn receipt as a
    quiet `≈ $Y sub` element (separate from the cash element beside it, below).
    It renders ONLY when the valuation is known
    (`valuationKnowledge` is `exact`/`estimated`, so `knownValuationUsd` is
    non-nil); an UNKNOWN valuation is simply ABSENT — never rendered as `$0`, and
    never a literal "unknown". Cash stays the only value the cap governs. Its
    element reads `$X` once a settle discloses a known total (a fresh stream never
    seeds an exact `$0.00`; the newest disclosure wins, an unknown total included,
    so an earlier exact value never answers for it) and
    `Cash unknown · $c of $cap cap` when an included
    subscription reports no actual debit: the cap-governed part
    (`controllableSpendUsd`) stays known beside the unknown total and is labelled
    apart from it, with the remaining cap in its hover. With nothing known it
    renders nothing.
  - **Plan hash** — an implemented plan carries the frozen plan's identity
    (`planRunId` / plan hash) so the agent turn's outcome names exactly which
    plan it froze and ran; a plan-readiness override is recorded on the turn for
    provenance, never inferred.
- **Settings.** Native macOS `Settings` scene (`Cmd+,`) with grouped tabs: General,
  Routing, Harnesses (per-harness defaults + doctor), Connections (SSH execution
  locations), Budget, Secrets, and Appearance. The editable budget cockpit and the Harness Doctor are Settings
  tabs, not top-level screens. (Review is inline per turn, not a Settings
  section; delivery is server-owned via the run decision/apply endpoints.)
  Settings groups are flat, solid, and shadowless. Settings does NOT own
  project selection — there is no Current Project field; the project
  is picked only in the chat composer's `ProjectChip`. Global and per-harness
  Settings **auto-save** exact partial `/settings` patches by logical field lane;
  there is no Save button. Discrete controls save immediately. Text and numeric
  drafts wait for 600 ms of stability and flush on Return, blur, or Settings
  disappearance; invalid drafts never reach the wire. Each edit captures its
  execution location and settings epoch before debounce, so a stale local,
  remote, or superseded response cannot settle another lane or clobber newer
  typing. Initial and explicit loads have one location-scoped state: until a
  snapshot is loaded, engine-backed editors render Loading or the exact failure
  with Retry, never editable `.defaults`; app-local Connections and Appearance
  remain usable. A failure stays field-local with Retry and no hot retry loop. An empty
  per-harness override explicitly clears it. Quick-launch and Retry honor saved
  engine defaults instead of hardcoded portfolio/cap values. The harness row's
  **Account order** picker offers exactly the
  [orders the engine lists for that harness](ARCHITECTURE.md#account-order-weekly-reset-first)
  (`Default`, `Soonest weekly reset first`). It is absent when the engine lists none.
  Accounts offers no second control: it only names a non-default order on its
  next-up row (§4). Below it, where the engine supports them, two checkboxes
  set the harness switches: `Prioritize accounts with an expiring bonus reset`
  (ordering only, a reset is never applied) and
  `Skip accounts with paid extra usage on`.

  The interaction-wait setting is one explicit choice: **15 minutes by default**
  (or another positive finite number of minutes), or **No automatic expiry**.
  The latter persists the existing `interaction_timeout_ms` as `null`; it has no
  blank/reset or magic-duration representation. A pending `InteractionCard`
  shows its finite countdown (updated when its words change) or the literal
  "No automatic expiry". Answer,
  Stop/cancel, an outer run deadline, terminal cleanup, or daemon restart can
  still end an unbounded wait.
- **Connections (remote execution locations).** The Connections tab lists the
  SSH hosts a thread can execute on, read from the user's own `~/.ssh/config`;
  Claudexor never stores a credential, a key or a password for them. Adding a
  connection has two visible paths with one mental model: a "From config"
  `OptionRow` (alias picker + Add + Rescan) for aliases that already exist,
  and a "New host" `OptionRow` whose `New SSH Host…` button opens a SHEET —
  a short transactional five-field task (sheet per HIG; the earlier
  disclosure hid this primary action behind a chevron-only toggle). The sheet
  validates field-locally and LIVE (required errors only after the field is
  touched, a stale error clears on edit, typed writer refusals map to their
  owning field via `SSHConfigWriter.owningField`; only I/O failures render at
  form level; errors use `status/failed`, never raw orange). Port stays
  string-backed with monospaced digits; Identity file is free text plus
  `Choose…` (hidden files visible). The sheet shows an ALWAYS-VISIBLE
  preview — "Will append to ~/.ssh/config" plus the exact block — rendered by
  the writer's own `SSHConfigWriter.render` (the same bytes the append
  writes; block formatting is never re-implemented in SwiftUI). The footer is
  `Cancel / Create & Add`; Return submits when valid, Escape cancels, and
  `Create & Add` performs the WHOLE outcome in one step: write the block
  (append-only, timestamped backup when the file exists), rescan, and create
  the connection. Success closes the sheet and leaves a dismissible RECEIPT in
  Connections naming the config path, the backup path (or "Created a new
  config; there was no previous file to back up" — never a claimed backup
  that did not happen), a `Copy Block` control fed by the receipt's carried
  block, and — explicitly — a written-but-not-added partial outcome. The
  `~/.ssh/config` scan is TYPED (`SSHHostScanState`): config missing, no
  concrete aliases, all aliases already added, and scan failed are four
  distinct states with their own picker copy and help text (a failed scan is
  also inline-visible), never a silent empty picker. The empty state names
  the action with the same `New SSH Host…` CTA — plus the manual path (edit
  `~/.ssh/config` yourself and press Rescan). Each row
  carries ONE server-derived status from a fixed ladder — Offline, Connecting,
  Needs authentication, Installing, Connected, Failed — rendered as a status
  dot plus its label, never as a bare color: `role/muted` for Offline,
  `role/accent` while Connecting or Installing, `role/warning` for Needs
  authentication, `role/success` for Connected, `role/danger` for Failed. The
  saved-connection row header (identity + status + Connect/Disconnect) is an
  `AlignedListRow` (§2.8), and the section shell is the shared
  `SettingsGroup`, not a hand-copied recipe. The
  ladder is a projection of the daemon's connection state; the app never
  invents a state, and an unknown state renders as Offline with its reason in
  hover help. Installing and removing a remote runtime are destructive-adjacent
  actions and go through an explicit confirmation dialog naming the host.
  Interactive authentication happens in the embedded terminal (the same PTY
  surface the remote Terminal tab uses) so the user sees exactly what `ssh`
  asks; Claudexor neither reads nor echoes what is typed there.
- **Help and tooltips.** Every compact/non-obvious control gets `.help(...)` hover help.
  Mode menus and harness chips expose descriptions on hover directly; do not add a
  separate adjacent info button just to explain a normal mode. Use a richer click popover
  only for risky controls where explanation affects cost, access, auth, routing, or data
  deletion. Future controls must document their consequence at the control, not only in docs.
- **Modal exit and navigation.** Every sheet/popup that can outlive a single click has an
  obvious close or Done affordance in a predictable corner/footer. Wizard-like sheets also
  show Back/Continue where there is a sequence. A user must always know whether they are in
  setup, a blocking task intervention, or a settings subflow, and how to leave without
  guessing.
- **Harness chips.** Chips reflect Gateway status for the active mode intent. A
  harness that is not installed, not authenticated, degraded without the required
  intent, or unable to apply read-only is visible but disabled, with a hover
  reason and a path to Harness Doctor/Auth setup. An explicit chip reads the
  status's `enabledIntents` (the app's `HarnessInfo` keeps it as `intents`), so
  a degraded harness that still enables the intent stays selectable and shows
  its degradation reason; `routableIntents` answers only whether the Auto pool
  may choose the harness.
- **Onboarding.** First run is native-first: explain native auth for Codex,
  Claude, Cursor, and Antigravity
  and expose daemon-owned native-login jobs, then offer API-key fallback
  that writes only to the local secret store. Claudexor does not broker SaaS OAuth itself: Codex native login runs the
  official app-server device-code flow fully in-app (D-17); every other
  official vendor CLI follows the engine-projected `setupLogin` capability,
  either surfacing the sign-in exchange in the card or using an attached
  external terminal. Either way Claudexor verifies the native session without
  receiving, copying, or storing vendor session tokens or credential files.
  Native
  readiness is distinct from overall/API-key readiness: absent means unavailable/not-run,
  an indeterminate probe remains unknown/not-run, and present-but-unusable is available/failed.
  Login/Manage Login is driven by that native source, never aggregate harness health. The
  sheet never closes/cancels an active login ambiguously: closing offers Keep Running, Cancel
  Login, or Stay, and a background login is recovered when the sheet/app reopens. Terminal is
  not auto-closed; it remains available with the vendor result until the user presses Return.
  The wizard may store secret refs, mark
  setup complete, or skip, but it must not invent app-only auth state. Offline or unimplemented
  surfaces show honest empty states — there is no sample/demo data mode; every surface
  reflects live engine truth.
- **Key allowance.** When the engine negotiates API-key rows and publishes one for the
  family, the Auth sheet shows a **Key allowance** panel after the API-key field.
  Key entry comes first so a growing allowance list cannot push keyboard focus out
  of view. Each key a request can send has one block (default first); each block
  names its key except a lone default key, so a lone registered key stays distinct. A block
  shows the cadence title ("Monthly key limit"), "$37.66 left of $50.00" with a native
  progress bar of the spent share, then spend for the window, the reset and the read age
  ("read 2m ago"). No cap reads "No limit set" with no bar; a key never read reads "Not
  read yet"; older or failed data keeps "Last known:" figures and one caution-glyph line
  with the read age and plain cause. Dollars keep the provider's digits (whole cents
  padded, never rounded to zero). One scope sentence says the limit is not the account
  balance and never affects routing. **Refresh** reads exactly the shown keys;
  `KeyAllowancePresentation` owns the vocabulary and `KeyAllowancePanel` is the leaf.
  The API-key field stores on Return like **Store Key**.

### 5.1 Component contracts (SSOT for the smallest details)

These are exact, non-negotiable recipes. Screens MUST compose these shared views rather than
re-implement them, so every screen is pixel-consistent. (Swift: Components.swift,
DesignSystemComponents.swift, DesignTokens.swift.)

- **`GlassField`** — the composer input. `TextField(axis:.vertical)` on `surfaceRaised`
  (solid), `Radius.control`, a focus ring (`@FocusState` → `accent` stroke on focus,
  `separator` otherwise) that is **scheme-aware** (alpha 0.85 / width 1.75 in light;
  0.6 / 1.5 in dark — a faint ring is invisible on a white field), animation scoped to
  the stroke overlay only. `.lineLimit(1...maxLines)`. NEVER the glass or code surface.
- **`AccentButtonStyle`** — the Send button (and any "must be visible in both themes"
  prominent action). SOLID `accentSolid` capsule + white text (NOT system
  `.glassProminent`, which can vanish on light-mode glass); dims to
  `accentSolid.opacity(0.35)` when disabled.
- **System prominent buttons** (`.borderedProminent`) always carry
  `.tint(Theme.accentSolid)`. Their label is white, so the fill must be the solid fill
  token: in a key window white reads 6.4:1 on it in Light and 4.6:1 in Dark, against
  5.5:1 and 3.1:1 on the window's root tint `Theme.accent`, which stays the
  tint/link colour (#545).
- **`ComposerInputCopy` — composer copy truth (QA-012).** The composer's
  placeholder + accessibility strings key ONLY on whether a thread is selected,
  and tell the truth about what Send does: a DRAFT reads "…the first message
  starts a thread" (AX hint "Sending starts a new thread."); an OPEN thread reads
  "Continue this conversation…" (hint "Sending adds a turn to this
  conversation.") and never mentions "native session" (a lane detail, not the
  user's mental model). The accessible NAME is the short, stable
  "Conversation message" — never the punctuation-heavy placeholder. One owner
  (`ComposerInputCopy`); surfaces read it, never re-phrase it.
- **`ProjectChip`** — the composer's project picker. Capsule (logo + folder
  name + chevron) opening a `Menu` of MRU recents (`model.recentProjects`, persisted) +
  "Browse…" (`NSOpenPanel`). In the draft state it sets the new thread's project; an
  open thread's repo is bound, so picking another project starts a new draft there.
  Highlighted (accent border) when no project is set. **A no-project draft keeps a
  reachable "No project" row (INV-131 / QA-006).** The chip's menu carries an
  explicit no-project choice (`onNoProject` → `clearProject`) so a draft can
  return to the no-project Ask-only state on purpose; clearing the project is a
  SCOPE choice, never a deletion (the MRU list is untouched). The chip stays
  visible as the choose-project CTA in that state — the ONLY place project
  selection lives; Settings owns no Current Project field.
  Duplicate folder names in recents and the selected chip append the shortest
  distinguishing contiguous parent suffix (`app — red` / `app — blue` for
  `/work/red/app` / `/work/blue/app`). Unique names stay short. Local recents
  and each remote connection's saved folders are compared separately; menu
  rows keep full-path help. `ProjectCheckoutPresentation` owns the chip's name,
  help and accessibility value. The glyph never encodes Git topology: a
  selected project always shows the ordinary folder in the chip's secondary
  tint, and no project or unavailable thread metadata keeps the choose-project
  folder in the existing accent treatment, in a fixed 14 × 14 point slot. Hover
  help gives one checkout line, the selected full path, then the picker action;
  the accessibility value gives the name, then the same line and path:

  | State | Checkout line |
  |---|---|
  | Loading local checkout | Checking Git checkout… |
  | Folder inside a primary Git checkout | In a primary Git checkout |
  | Folder inside a linked Git worktree | In the linked Git worktree “worktree folder name” |
  | No Git checkout from the folder up to `/` | Not in a Git checkout |
  | Missing folder, or metadata unreadable or not recognized | Git checkout status unavailable |
  | Remote | Git checkout status unavailable on remote host; the chip keeps its connection prefix |
  | Selected thread metadata unavailable | Project metadata unavailable, with no draft or previous path |
  | Initial / no project | No checkout line; only the picker action |

  The primary checkout is the one holding the repository's own metadata (a
  clone or `git init` folder, also with a separate Git directory); it never
  means the main branch. A nested folder is in its checkout, not its root. No
  line names the execution root: an isolated or delegated thread can run in
  another tree, which the window subtitle discloses (INV-073). The menu's
  accessible name is `Project`, with dynamic selection and checkout details in
  its value. Read-only local metadata observation runs off-main, validates Git
  common-directory membership and its reciprocal checkout backlink, and accepts
  HEAD by Git's own discovery rule: a `ref:` into `refs/` (an unborn branch, or
  the reftable format's placeholder) or a 40/64-hex detached id. It refreshes
  when the chip appears or is hovered, and when the selected location, thread
  or folder changes. A selection change restarts only that observation, never
  the chip, so keyboard and VoiceOver focus stay on the menu after a pick; the
  previous result is never shown for the new selection, and cancelled
  completions cannot publish into it. Changes to Git or the filesystem under
  the same selection are not watched: details may stay stale until one of those
  refresh triggers, including for keyboard and VoiceOver users. Metadata calls
  are synchronous off-main; an unavailable volume can delay a probe, and
  cancellation cannot interrupt an already blocked filesystem call.
  Remote selections never trigger local filesystem observation. Checkout
  identity does not imply a thread's execution address or change its workspace
  selection.
  A selected thread's matching detail or location-scoped summary establishes
  whether its project metadata is known. Missing metadata never becomes
  `No project`; a confirmed scopeless thread retains that label.
- **`OptionSection` / `OptionRow`** — the "⋯" popover building blocks: a caption-titled
  section, and a `labelWidth`-aligned label+control row (replaces ad-hoc `.fixedSize()` /
  magic-width pickers so every option lines up). Solid surface, token spacing.
- **`SettingsGroup`** — the ONE flat Settings section shell: `SectionLabel` over the
  content, `Spacing.lg` padding, `surfaceRaised` fill at `Radius.control` with a
  `separator` hairline, no shadow. Every Settings tab composes it; hand-copying the
  recipe is how the Connections pane drifted.
- **`DisclosureRow`** — the ONE disclosure control; raw `DisclosureGroup` is
  forbidden in app surfaces (on macOS its label is inert — only the ~12px
  chevron toggles, the dead-label defect the owner hit on the Connections
  "Add a new host…" row). It wraps `DisclosureGroup` in a custom
  `DisclosureGroupStyle` whose header is ONE full-width native `Button`.
  Contract (all points binding):
  - the entire rendered header — chevron, label, trailing whitespace — is
    clickable (`contentShape(Rectangle())` inside the button label);
  - row height ≥ ~28pt via token padding, never a brittle fixed frame;
  - the chevron points right collapsed and rotates down expanded; ONLY the
    chevron animates, and Reduce Motion snaps it;
  - hover and pressed states on the header; keyboard focus uses the native
    button ring (no extra `.focusable()`);
  - Space/Return toggle; Right Arrow expands, Left Arrow collapses; opening
    leaves focus on the header so the next Tab enters the revealed content;
  - VoiceOver gets ONE button named by a product-owned `accessibilityName`
    with value Collapsed/Expanded and a hint; the chevron is
    accessibility-hidden;
  - collapsed content is REMOVED from layout, focus, and the accessibility
    tree (never hidden with opacity);
  - the label must not contain nested buttons, links, menus, or toggles.
  Ports: AuthSheet "Advanced — run in terminal", AuthSheetJobPanel
  "Advanced — terminal command & guide", the composer review "Advanced"
  block, Workspace Evidence run rows, and the Diff file header (whole-header
  toggle with `headerBackground: surfaceRaised`).
- **`catalogModelPicker()` + `Layout.modelPickerWidth`** — the catalog-fed model picker
  contract (composer models rows, Settings model override). Vendor catalogs are free text
  with no length limit, so the CLOSED control pins to the 180pt token and truncates
  mid-string, and every menu item renders through `HarnessModelPresentation.menuTitle`
  (one capped "label (id)" derivation, middle ellipsis) — the OPEN `Picker` menu is an
  NSMenu sized by its widest item, which no closed-control frame can bound (issue #53).
- **Model catalog problems and declared input (#393, #146).** A models response
  with `problem` (code `model_catalog_unavailable`) is a failed live read, not an
  empty catalog: the composer row says "Catalog unavailable" (Retry only when the
  problem is `retryable`), the Settings model override shows its existing "model
  catalog unavailable" state (never "not in this harness's model list"), the hover
  carries the engine's message and says a run sends the stored model unverified
  unless the API key is missing or rejected (#393 decision A), and the next
  appearance reads it again.
  `HarnessModel.input_modalities` and `max_output_tokens` decode verbatim;
  absent means unknown. When an image is attached and a presented
  lane's selected (or configured default) model has a cached catalog row that
  declares input modalities without `image`, the composer adds one non-blocking
  line naming the model and its declared input. A selected routing variant
  (`m:nitro`) finds its listed row through the `routingVariants` the same models
  response declares, never by guessing at the name. Unknown metadata adds
  nothing, and nothing is fetched for the note.
- **`HarnessPoolSection` (composer "⋯" harness pool, #133).** The Auto chip and
  the harnesses whose `routableIntents` contain the intent form the first row.
  Harnesses whose `enabledIntents` (`HarnessInfo.intents`) contain it but whose
  `routableIntents` do not sit under a quiet "Manual only — Auto won't pick these"
  caption as ordinary `FilterChip`s, each with the doctor's first reason verbatim
  on its own line. Selecting one from Auto makes Auto's harnesses plus that one the
  thread's explicit pool (`HarnessPoolPresentation.toggling` keeps ids outside
  Auto's set), which the engine runs as an explicit selection. A project-scoped
  Ask or Plan on a harness whose manifest declares `read_files: false` is disabled with a
  visible line ("Can't read project files. Ask without a project, or choose a
  harness that reads files."), matching the engine's pre-dispatch refusal;
  not-installed or otherwise blocked harnesses keep their hover reason.
- **`composerGlass()`** — the floating-panel glass modifier: static `.glassEffect(.regular)`
  (NOT `.interactive()` — see §3.1) with a `surfaceRaised` solid fallback under Reduce
  Transparency. Chrome only.
- **`HarnessAccountChip`** — a single shared view (one instance in the composer controls row):
  ONE capsule with two menu segments. The harness segment (brand mark + label + chevron `Menu`)
  switches the thread's sticky primary harness (a change applies from the next turn); the
  account segment shows the thread's pinned profile or the stable label "Automatic"; the shared
  AccountsSurface owns the computed next-up disclosure. Both segment labels use the primary
  label colour, applied as each Menu's `.tint`: a borderless `Menu` draws its label in the
  tint and ignores `foregroundStyle`, so without it the labels drew the root accent. The
  harness identity rides the monochrome brand mark, the name and the family-fill capsule; a
  pin reads semibold beside its pin glyph. Picking pins the thread's credential profile
  (the per-thread override — the accounts popover owns the global Enabled set that next-up routing
  draws from). Inside an Auto pool the harness segment is a preference, not an explicit
  selection: the request carries only `primaryHarness`, and when the engine runs another harness
  the receipt's `route.primary.diverged` note says why. For `readiness_preferred` it reads
  "preferred X → ran on Y. Auto runs only ready harnesses;" followed by the engine's detail (the
  doctor's reason) verbatim, so it never implies a strict choice was overridden.

- **Titles / H1.** Headed surfaces (Settings tabs) use the shared title recipe
  (`.title2.weight(.bold)` + optional `.callout` secondary subtitle); never
  re-implement the title inline. The thread workspace panel titles itself
  ("Thread workspace — <thread>", `.headline`). The chat-first main window is
  deliberately header-less: the thread title/subtitle live in the system window toolbar
  (`.navigationTitle`/`.navigationSubtitle`) and the floating composer *is* the hero — the
  conversation does not get a redundant in-content H1.
- **Screen scaffold.** Settings tabs and other scrolling reading surfaces use a standard
  scaffold/`settingsTab` scroll container. Gutter: horizontal `Spacing.xxl` (32), vertical
  `Spacing.xl` (24). Content column is centered and capped at a width token:
  `Layout.contentMaxWidth` (1040) for wide content, `Layout.readableMaxWidth` (860) for
  forms/reading (settings). Backgrounds use the shared solid/glow surface without window-edge
  extension effects. Do **not** hardcode per-screen widths or margins. Nothing may force a
  very wide minimum window; dense content must adapt columns and/or scroll inside its own
  region instead of resizing the whole app window.
- **Segmented tabs.** In-content tab/segment rows use the shared `SegmentedTabs` (one font,
  `Radius.control` indicator via `matchedGeometryEffect`, optional per-tab count badge,
  `.isSelected` trait, Reduce-Motion-aware). Do not hand-roll a tab bar (TaskDetail wraps
  `SegmentedTabs` in a horizontal `ScrollView` so a long tab set never pins a wide minimum).
- **Filter chip.** `FilterChip` is
  the only filter pill: label `.callout` (`.semibold` when active, `.regular` otherwise),
  optional leading SF Symbol `.imageScale(.small)`, optional trailing count `.caption2`
  semibold secondary; padding horizontal `Spacing.md` / vertical `Spacing.sm`; selected fill
  via `selectedChip(active:tint:)`. `tint` defaults to `accent`; pass a status/severity color
  ONLY when the chip *is* that status/severity. A harness chip passes its text colour as
  `tint` and `fill: family.fill`, which draws the selected background and outline. The
  row that hosts the chips
  owns the gutter (token spacing, not per-chip margins). Never hand-roll a chip
  with a different font/padding.
- **Toolbar.** There is exactly ONE window toolbar, defined in `RootView`
  (`ToolbarItemGroup(.primaryAction)`): **appearance · inspector · settings · new**, all
  `.labelStyle(.iconOnly)` with a `.help()` tooltip. There is NO Refresh button (the engine
  auto-reconnects on launch + over SSE) and NO global `.searchable` / status capsule (a custom
  capsule overlapped the window edge and read out-of-app). The thread title/subtitle render in
  the system toolbar via `.navigationTitle`/`.navigationSubtitle` — never a second header strip.
  Project + primary harness chips live in the COMPOSER, not the toolbar. Monochrome SF Symbols;
  don't mix text+icon in one group.
  **Toolbar layout is STABLE across theme switches (GH #21).** A toolbar item
  whose glyph changes with state must reserve a CONSTANT width, or the whole pill
  cluster jumps when the glyph swaps. The Appearance menu is the case: its glyph
  is `sun.max` / `moon.stars` / `circle.lefthalf.filled` (different intrinsic
  widths), and it is the LEADING item, so a theme change re-sized it and shifted
  the cluster. `AppearanceMenu` stacks all mode glyphs (only the active one
  visible) to reserve the widest box — a reserved intrinsic size, never a magic
  frame width. Any future state-varying toolbar glyph does the same.
- **Sidebar selection.** The glass sidebar is the THREAD LIST. `List(selection:)` binds a
  `Hashable` route with a distinct case per selectable concept. Every row gets a UNIQUE
  `.tag(…)`; the detail is a `switch` over the route. NEVER alias two concepts to one tag
  (e.g. a thread row must use its own `.thread(id)`, not another thread's id) — shared tags
  make one click select multiple rows.
- **List rows.** A row is a full-width `Button(.plain)` whose action sets the route; row
  content uses the shared row/`FindingCard` views. Run/finding lists render
  each row as its OWN floating row-card — `cardSurface(hover: true)` with
  `Spacing.sm` gaps — not one slab with inset dividers (the floating-rows
  doctrine). The thread sidebar is the exception: it uses
  the native `.sidebar` `List` inside the floating `sidebarGlass` panel per §3.
- **Cards.** One recipe: `cardSurface()` (radius `Radius.card`, 12pt): frosted
  `.regularMaterial` + `surfaceRaised` tint veil, top-lit gradient hairline, one
  scheme-aware separation shadow cast by the shape, optional `hover` lift, and a
  Reduce Transparency solid fallback. `Panel`, `FindingCard` (`clip: true` for its leading
  severity bar), `CandidateCard` (`strokeColor` for the winner emphasis), and
  `InteractionCard` (pending-question emphasis stroke) all call it; do not duplicate
  ad-hoc background+stroke+shadow stacks.

**Known gaps:** colors are a programmatic `Color(dark:light:)` projection rather than an asset
catalog, and there is no Increased-Contrast variant yet (`§2.2`/`§6` aspiration); density is
currently fixed compact; concentric radii (§2.4) are not adopted; a few
tiny count/label pills still carry per-call padding pending a shared CountBadge
component.

---

## 6. Accessibility (required, not optional)

- WCAG AA contrast for all text, especially code/diff on `surface/code`, in every theme.
- Honor Reduce Motion, Reduce Transparency, Increase Contrast, Dynamic Type.
- Full VoiceOver labels (every icon/badge), keyboard navigation, focus order.
- Never encode state with color alone — always glyph + text.
- **Keyboard focus reaches every cohort (QA-076 / issue-076).** Under the
  applicable macOS keyboard-navigation mode, forward/back Tab must traverse each
  visible enabled control and never dead-end. The app relies on SwiftUI's
  implicit focus graph, so a CUSTOM cohort needs an explicit boundary:
  1. **Custom tab groups get `.focusSection()`.** The workspace `SegmentedTabs`
     are independent `.plain` buttons with no native tab-group behavior —
     forward Tab used to enter the selected tab and self-loop. `.focusSection()`
     groups the cohort so focus visits each tab then continues past the group.
  2. **A `TabView` window needs a focusable entry.** The Settings scene left
     `AXFocusedUIElement` on the `AXWindow` (no reachable descendant); each pane's
     content is a `.focusSection()` so Tab routes into the pane's native
     buttons/fields. Use `.focusSection()` for ordering; add `.focusable()` ONLY
     for a custom view proven absent from the native graph — never blanket it onto
     already-focusable native controls (duplicate/dead stops).
  3. Do NOT fight the platform: `Control-F5` toolbar entry and arrow-key movement
     inside a focused group are correct, not failures; never install a global Tab
     monitor or mutate the user's macOS keyboard settings.
  The live keyboard traversal has no headless test (no XCUITest target yet), so
  it is a MANUAL Visual-QA story (§8) until an AX-driven UI test lands.

---

## 7. Do / Don't

- Do: use system structure for free Liquid Glass; color = meaning; solid surfaces for code;
  frosted `cardSurface` for content cards (both themes).
- Do: keep core actions one-click; persist layout/density; ship a theme toggle.
- Don't: pure-black dark mode; saturated text on dark; glass behind code; flat opaque
  card slabs with uniform white outlines; invisible dark-mode shadows; color-only status;
  per-command permission nags (use pre-authorized scopes); silent quota lockouts.

---

## 8. Design Review Gate

UI diffs require screenshot evidence for the affected surface in Light and Dark
unless the change is non-visual. Dark screenshots must be checked against the
crisp graphite token direction: lifted cards, clear strokes, strong text
contrast, restrained glow, and no muddy gray fills.

Block a UI change on clipped or overlapping text, hidden terminal/output-ready
state, glass behind dense output, hardcoded colors outside tokens, weak contrast,
fixed-width overflow, technical artifacts shown as user plans/outcomes, or UI
semantics that disagree with CLI/Control API projections for output, web
evidence, tool errors, budget, access, fallback, setup jobs, or artifacts.

**Manual Visual-QA stories (live scroll cannot be unit-tested).** SwiftUI layout
and scroll behavior have no headless test, so these are checked by hand on a real
thread (the Counter Lab long thread) and stand in for the deterministic gates:

- **Long-transcript toggle — no runaway layout/memory (GH #23, D-13 A).** Open a
  thread with a long, tool-heavy turn; expand and collapse its receipt transcript
  repeatedly while scrolling. Memory must stay flat and the frame rate steady —
  no unbounded growth (the nested `LazyVStack`-in-`LazyVStack` loop). The
  deterministic backstop is `expandedTranscriptReadPathIsAlwaysReducerCapped`
  (the rendered array is reducer-capped at 200 blocks).
- **A selected passage survives a narrower inspector or preview (#520).** In Run
  details select a sentence low in the answer, then drag the inspector divider to
  its narrowest width and back: once each drag settles the selection is at the same
  height again. Repeat without a selection (no selection-driven repositioning; a
  shorter answer may still clamp the offset as before), with a selection scrolled
  out of view (no pull back), and in a Markdown file preview with legacy scroll bars
  at its minimum width.
- **Sidebar drag / width change stays smooth (D-13 C/E).** Drag the sidebar
  resize handle across a long thread: the scroll position stays anchored and the
  whole column does not visibly reflow as one unit (per-row measure), and a
  background list/quota refresh mid-scroll does not stutter every card (equatable
  transcript containment; set `CLAUDEXOR_RENDER_PROBE=1` to watch the counts).
- **Bubble translucency + Reduce Transparency (D-12).** In Light and Dark, the
  user and final-answer bubbles read faintly frosted (glow through) with text
  fully legible; toggling System Settings → Reduce Transparency snaps both back
  to solid fills with no contrast change.
- **Keyboard traversal + AX names (QA-076 / QA-003).** With macOS Keyboard
  navigation enabled, Tab/Shift-Tab must reach every visible enabled control in
  the composer, the workspace tabs, and each Settings pane without dead-ending or
  falling back to the window; the full manual keyboard + VoiceOver-name story is
  the `docs/CHECKLISTS.md` "macOS Visual QA" steps (no XCUITest target exists
  yet, so this is a hand story, not a gate).

---

## 9. References

- Apple: Adopting Liquid Glass; "Build a SwiftUI app with the new design" (WWDC25);
  macOS Tahoe HIG. APIs: `glassEffect(_:in:)`, `GlassEffectContainer`,
  glassEffectID, `.interactive`, `NavigationSplitView`, `.inspector`,
  ConcentricRectangle, `.backgroundExtensionEffect()`, ToolbarSpacer, glass
  button styles.
- Data shapes the UI renders: `@claudexor/schema` (generated JSON Schema → Swift Codable).
