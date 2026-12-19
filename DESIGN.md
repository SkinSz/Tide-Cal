---
name: Tide Calendar
description: Your Appointments — Your Data. A quiet, private calendar shared only between your own devices.
colors:
  harbour-blue: "#4aa3df"
  harbour-blue-soft: "rgba(74, 163, 223, 0.18)"
  night-water: "#101418"
  slate-panel: "#171c22"
  slate-rule: "#262d36"
  sea-mist-text: "#e6e9ee"
  driftwood-grey: "#8b95a1"
  buoy-red: "#e05561"
  deep-channel-ink: "#08131c"
  harbour-blue-day: "#2a74b0"
  harbour-blue-day-soft: "rgba(42, 116, 176, 0.14)"
  pale-tide: "#f5f6f8"
  white-sail: "#ffffff"
  quay-rule: "#d7dce2"
  harbour-ink: "#1c2430"
  pebble-grey: "#66707c"
  buoy-red-day: "#c73f4b"
  delete-rust: "#b3402e"
  on-accent-day: "#ffffff"
typography:
  app-title:
    fontFamily: "system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "1.05rem"
    fontWeight: 700
    letterSpacing: "0.03em"
  title:
    fontFamily: "system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "1rem"
    fontWeight: 700
  body:
    fontFamily: "system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "0.85rem"
    fontWeight: 400
  label:
    fontFamily: "system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "0.78rem"
    fontWeight: 400
  section-label:
    fontFamily: "system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "0.72rem"
    fontWeight: 400
    letterSpacing: "0.08em"
  chip:
    fontFamily: "system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "0.72rem"
    fontWeight: 400
  micro:
    fontFamily: "system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "0.72rem"
    fontWeight: 400
    lineHeight: 1
  mono:
    fontFamily: "ui-monospace, monospace"
    fontSize: "0.72rem"
    fontWeight: 400
rounded:
  xs: "4px"
  sm: "6px"
  md: "8px"
  lg: "12px"
spacing:
  xxs: "2px"
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  xl: "24px"
components:
  button:
    backgroundColor: "transparent"
    textColor: "{colors.sea-mist-text}"
    typography: "{typography.body}"
    rounded: "{rounded.sm}"
    padding: "5px 12px"
  button-hover:
    backgroundColor: "{colors.harbour-blue-soft}"
  button-primary:
    backgroundColor: "{colors.harbour-blue}"
    textColor: "{colors.deep-channel-ink}"
    typography: "{typography.body}"
    rounded: "{rounded.sm}"
    padding: "5px 12px"
  button-danger:
    backgroundColor: "transparent"
    textColor: "{colors.buoy-red}"
    rounded: "{rounded.sm}"
    padding: "5px 12px"
  segment-active:
    backgroundColor: "{colors.harbour-blue-soft}"
    textColor: "{colors.sea-mist-text}"
    rounded: "{rounded.sm}"
  input:
    backgroundColor: "{colors.night-water}"
    textColor: "{colors.sea-mist-text}"
    typography: "{typography.body}"
    rounded: "{rounded.sm}"
    padding: "7px 9px"
  day-cell:
    backgroundColor: "{colors.slate-panel}"
    textColor: "{colors.driftwood-grey}"
    rounded: "{rounded.md}"
    padding: "4px"
  event-chip:
    backgroundColor: "{colors.harbour-blue-soft}"
    textColor: "{colors.sea-mist-text}"
    typography: "{typography.chip}"
    rounded: "{rounded.xs}"
    padding: "2px 5px"
  event-chip-allday:
    backgroundColor: "{colors.harbour-blue}"
    textColor: "{colors.deep-channel-ink}"
    typography: "{typography.chip}"
    rounded: "{rounded.xs}"
    padding: "2px 5px"
  dialog:
    backgroundColor: "{colors.slate-panel}"
    textColor: "{colors.sea-mist-text}"
    rounded: "{rounded.lg}"
    padding: "20px 24px"
  options-nav-item-active:
    backgroundColor: "{colors.harbour-blue-soft}"
    textColor: "{colors.harbour-blue}"
    typography: "{typography.body}"
    rounded: "{rounded.sm}"
    padding: "8px 10px"
---

# Design System: Tide Calendar

## Overview

**Creative North Star: "The Quiet Harbour"**

Tide is a sheltered place for the user's own appointments: calm, private, and still. The interface is a set of flat slate panels separated by thin rules, with one signal colour, Harbour Blue, marking what is today, selected, or the main action. Nothing is decorative. The Tide name is carried by restraint and naming, never by waves, anchors, or nautical ornament.

Density is that of a desktop work tool: compact type, tight 4–12px gaps, a seven-column month grid and a time-ruled week view that fill the window. The whole UI scales with the window through a single root font size, so every text size is set in rem. Dark is the default theme; Light is a plain manual alternative with the same structure. There is deliberately no "follow system" mode.

This record describes the current desktop (Windows/Linux) webview. The product is adaptive: a future Android client follows Android conventions and will need its own section, keeping only the palette roles and the North Star.

**Key Characteristics:**
- Flat tonal panels on a darker ground; thin 1px rules instead of shadows.
- One accent (Harbour Blue) for today, selection, focus and the primary action.
- Outlined controls by default; filled accent only for the one main action.
- System font, rem-sized, scaling with the window.
- Two manual themes, Dark (default) and Light, swapped via `html[data-theme]`.

## Colors

A cool, low-saturation slate palette with a single clear blue signal and a restrained red reserved for danger and conflicts.

### Primary
- **Harbour Blue** (dark `harbour-blue`, light `harbour-blue-day`): today's date border and number, selected segment and nav item, the primary button fill, all-day event fills, focus outlines, drop targets, and links such as "Show all".
- **Harbour Blue Wash** (`harbour-blue-soft` / `harbour-blue-day-soft`): hover backgrounds, timed event chip fills, active segment and nav backgrounds. The accent at low strength, never a separate hue.

### Tertiary
- **Buoy Red** (`buoy-red` / `buoy-red-day`): danger buttons, delete warnings, inline errors, and the Conflicts button when conflicts exist. Signals "needs your attention", never decoration.
- **Delete Rust** (`delete-rust`): the armed-for-delete state of an event chip, with white text.

### Neutral
- **Night Water** / **Pale Tide** (`night-water` / `pale-tide`): page ground; also the inside of text fields and conflict value boxes, so fields read as recessed.
- **Slate Panel** / **White Sail** (`slate-panel` / `white-sail`): toolbar, day cells, dialogs, drawer, options nav.
- **Slate Rule** / **Quay Rule** (`slate-rule` / `quay-rule`): every 1px border and divider.
- **Sea Mist Text** / **Harbour Ink** (`sea-mist-text` / `harbour-ink`): primary text.
- **Driftwood Grey** / **Pebble Grey** (`driftwood-grey` / `pebble-grey`): secondary text, labels, weekday heads, hour labels, disabled items.
- **Deep Channel Ink** / **White Sail** (`deep-channel-ink` / `on-accent-day`, CSS `--on-accent`): text on any filled accent surface. Dark theme uses the ink (6.8:1); Light theme uses white (5.0:1), because dark ink on the Light blue only reaches 4.4:1.

### Named Rules
**The One Signal Rule.** Harbour Blue is the only accent. Today, selection, focus and the main action all speak in it; a second accent hue is not part of this system.

**The Paired Token Rule.** Every colour is referenced through its CSS custom property (`--bg`, `--panel`, `--border`, `--text`, `--muted`, `--accent`, `--accent-soft`, `--danger`, `--on-accent`, `--delete-armed`) so both themes stay correct. Hard-coded greys or hex values break the Light theme.

## Typography

**Display Font:** none; Tide has no display type.
**Body Font:** the OS system font (`system-ui`, with `-apple-system`, `Segoe UI`, sans-serif fallbacks).
**Label/Mono Font:** `ui-monospace` for pairing codes and technical detail only.

**Character:** native and unassuming. The system font makes Tide feel at home on each OS and keeps attention on the appointments.

### Hierarchy
- **App title** (bold, 1.05rem, +0.03em tracking): the "Tide" wordmark in the toolbar and the options section headings.
- **Title** (bold, 1rem): dialog and drawer headings.
- **Body** (regular, 0.85rem): buttons, inputs, list rows, general text. The month/year label in the toolbar is body at weight 600.
- **Label** (regular, 0.78rem, muted): field labels, day numbers, secondary lines.
- **Section label** (regular, 0.72rem, uppercase, +0.08em tracking, muted): weekday heads and drawer section heads.
- **Chip** (0.72rem): event chips; all-day chips at weight 600.
- **Micro** (0.72rem, line-height 1): hour ruler labels, "Soon" badges and the all-day banner.

### Named Rules
**The Window-Scale Rule.** All text sizes are rem. The root size is `clamp(12px, 0.9vw + 7px, 20px)` in the main window and `clamp(12px, 1.2vw + 5px, 20px)` in the smaller options window. Never use px for text, or it stops scaling with the window.

## Layout

The main window is a column: a toolbar on a panel (10px × 16px padding, 12px gaps), then a scrolling main area (8px padding) holding the calendar grid.

- **Month view:** a 7-column grid with 4px gaps, rows at least 6rem tall, preceded by uppercase weekday heads.
- **Week view:** a 2.75rem hour gutter plus 7 day columns. Hour labels sit on their hour line. Timed events are absolutely positioned, with height proportional to duration. All-day events are shown as a lane chip plus a solid full-height banner.
- **Dialogs:** centred native `<dialog>`, at least 340px wide, the event dialog capped at `min(92vw, 560px)`, actions in a wrapping row with a spacer pushing secondary actions apart.
- **Drawer:** a left burger drawer, 260px wide (max 80vw), over a 45% black backdrop.
- **Options window:** a two-pane layout, a 200px left nav and a scrolling content pane (18 × 22px padding), with Save/Cancel pinned in a footer above a rule.

### Phone (Android)

Below 600px width (and on a phone held sideways) the phone layout of `docs/contracts/DC-29_phone_user_interface.md` applies; the desktop layout above is unchanged.

- **Text:** root font 100% (16px) instead of the desktop clamp, all text in rem, following the system text size up to 200%. Nothing is cut off; rows and titles wrap.
- **Touch:** every control is at least 48 × 48dp; hover styles apply only where hover exists.
- **Home:** the app bar (menu, period label, Today, previous, next), the month grid with dots and bars, then the "coming up" list; a round 56dp "+" button bottom right is the one filled accent control.
- **Sheets:** full sheets for screens and the editor; bottom sheets with rounded top corners (12px), a grab handle and drag-down close.
- **System bars:** status bar in the panel colour, navigation bar in the page ground, icons following the manual theme.

Spacing rhythm: 2 / 4 / 8 / 12 / 16 / 24px. Dense lists use 4–8px, dialog sections 10–16px.

## Elevation & Depth

Tide is flat by default and conveys depth through tone: the ground is darkest, panels sit one step lighter, and fields go back down to the ground colour to read as recessed. Shadows appear only on elements that float over other content.

### Shadow Vocabulary
- **Drawer edge** (`box-shadow: 4px 0 18px rgba(0,0,0,0.25)`): the burger drawer over the calendar.
- **Floating menu** (`box-shadow: 0 8px 24px rgba(0,0,0,0.45)`): the time dropdown in the event dialog.
- **Scrims:** a 45% black backdrop behind the drawer, 55% behind dialogs.

### Named Rules
**The Flat Harbour Rule.** Surfaces at rest have no shadow. A shadow means "this is floating above the calendar right now".

## Shapes

Gently rounded and consistent. The radius grows with the size of the element:
- 4px for chips, badges and small toggles;
- 6px for buttons, inputs and rows;
- 8px for day cells, cards, menus and fieldsets;
- 12px for dialogs.

Borders are always 1px in the rule colour. Event chips carry a 3px Harbour Blue left edge as their one distinctive mark.

## Components

### Buttons
Quiet and precise.
- **Shape:** gently rounded (6px), 1px rule border, 5 × 12px padding, body type.
- **Default:** transparent with a rule border.
- **Hover:** Harbour Blue Wash background.
- **Primary:** filled Harbour Blue, Deep Channel Ink text, weight 600. One per view or dialog.
- **Danger:** transparent, with Buoy Red text and border.
- **Segmented (view switch):** buttons 2px apart; the active one has a Harbour Blue border on the Wash background.
- **Disabled (drawer items):** muted text, no hover.

### Chips (event chips)
- **Timed:** Wash fill, 3px Harbour Blue left edge, 4px radius, single line with ellipsis. In week view they are positioned by time.
- **All-day:** solid Harbour Blue fill, Deep Channel Ink text, weight 600.
- **States:** selected and keyboard focus get a 2px Harbour Blue outline offset 1px; hover brightens the chip by 15%; while dragging it drops to 50% opacity; armed for delete it turns Delete Rust with white text.
- **Markers:** a recurrence glyph and an override marker follow the title.

### Cards / Containers
- **Day cell:** Slate Panel fill, 1px rule, 8px radius, 4px padding. Today gets a Harbour Blue border; days outside the month sit back on the page-ground colour (no opacity fade, so their dates stay readable).
- **Conflict and sync-error cards:** Night Water fill, 1px rule, 6–8px radius, 8 × 10px padding; a selected conflict row gets an accent border. Technical details collapse into a `<details>` block that never widens the dialog.

### Inputs / Fields
- **Style:** Night Water fill (recessed), 1px rule, 6px radius, 7 × 9px padding, inheriting body type. Labels sit above in the muted label style.
- **Focus:** 1px Harbour Blue outline (options window).
- **Error:** an inline Buoy Red line under the field. No pop-up alerts.

### Navigation
- **Toolbar:** a panel strip containing the menu button, the wordmark, back/forward, the month label and the view segments.
- **Options nav:** muted text items, 8 × 10px padding, 6px radius; hover shows the Wash; the active item has the Wash plus Harbour Blue text at weight 600.

### Week Time Grid (signature)
Hour lines are drawn at 60% of the rule colour. Hour bands highlight with a 10% accent tint on hover and 22% when picked. While dragging, a dashed accent ghost shows the real target time. The all-day banner is a solid, 92%-opaque accent block, so it can never be mistaken for the "today" highlight.

## Do's and Don'ts

### Do:
- **Do** reference colours only through the theme custom properties, so Dark and Light both work.
- **Do** size all text in rem, so it scales with the window.
- **Do** keep Harbour Blue as the only accent and fill it only for the main action, all-day events and the picked state.
- **Do** give every interactive element a visible keyboard focus ring (2px solid Harbour Blue, as event chips have). Full keyboard operation is a product requirement.
- **Do** show errors inline in Buoy Red, next to what failed.
- **Do** leave room for longer translated labels: wrapping action rows and no fixed-width text buttons.

### Don't:
- **Don't** add nautical ornament (waves, anchors, ship wheels). The North Star is a mood, not a motif.
- **Don't** add a shadow to a surface at rest.
- **Don't** use translucent accent washes for all-day events; they get confused with the today marking.
- **Don't** use raw greys (`rgba(128,128,128,…)`) or fallback hexes for borders; use `--border`.
- **Don't** add a "follow system" theme option; themes are a manual Dark/Light choice.
- **Don't** show internal technical terms in user-visible text.
