# TIDE DESIGN CONTRACT DC-29
# Phone User Interface (Android, version 1)
Status: APPROVED by project owner (2026-12-19)
Changes in v4 (2026-12-21): implementation note, owner-approved behaviour
  unchanged. The system back reaches the page as a call: the Android
  shell runs window.__tideBack() in the page; the answer true means
  handled, false (or no answer) means the shell leaves the app. No
  tide://android-back event exists (4.19, OI-10). The 320 dp month cell
  keeps a narrower minimum than 48 dp (7 cells must fit); TR-18 lists
  it as an exemption.
Changes in v3 (2026-12-19): design review for overview and ease of use.
  Owner chose Q6 A, Q7 A, Q8 A (D29-D31): a "coming up" list under the
  month (4.7), the Month/Week choice moved into the drawer (4.4g), pull
  down to sync (4.15g). Draft calls D32-D36: year shown only outside
  the current year (4.4b), "Today"/"Tomorrow" in day headings (4.7g),
  swipe only on the grid and the week strip (4.8b), bottom sheets with
  a grab handle and drag-down close (3, 4.9), Edit as the one large
  button in the details sheet (4.9). Sketches SK-1, -2, -3, -6, -15
  and TR-3, -5, -7, -9 updated; TR-26, TR-27 added.
Changes in v2 (2026-12-19): the owner chose the recommended option for
  all five questions (D9-D13 moved to DECIDED, OWNER DECISION block in
  11); cross-references in 4.4h, 4.4i and 4.6 corrected to the D and Q
  numbers of section 11; the not-chosen options stay as a record only.
Depends on: TD-149 (4.3, WP 6, WP 7, WP 9, WP 13); DESIGN.md; DC-05 §5;
            DC-12; DC-14 (+A); DC-18; DC-19; DC-20; DC-22; DC-23;
            DC-26 §3.3; DC-27 §4; DC-28 §4
Unblocks:   TD-149 WP 6 (Phone user interface); the UI halves of WP 7,
            WP 9 and WP 13
Resolves:   TD-149 §4.3 rows "Small screens", "Hover and tooltips",
            "Double-click to open", "Drag and drop to move", "Back
            button", "Accessibility"

All file:line references are to the current frontend (commit 8388c48)
unless another file is named. "Verify at implementation" marks Android or
WebView behaviour that was not tested; it is never asserted as fact.

==================================================================
1. PURPOSE
==================================================================

The desktop UI has fixed desktop widths and no responsive rules: the file
style.css contains no @media rule, and dialogs have minimum widths of
340, 640 and 620 px (style.css:267, :308, :579). A phone is 360 dp wide,
has no mouse, no hover, no keyboard, a system back button, a software
keyboard that covers the lower half of the screen, and a user who may
have set the system text size to 200 %.

This contract defines the PHONE FORM of every existing screen:

  - layout, navigation and the one place each control lives;
  - what replaces hover tooltips, double-click and drag-and-drop;
  - the Android back button, notification taps, system bars, the
    software keyboard, touch target size, text scaling and TalkBack;
  - testable requirements for each.

It changes no data, sync, pairing or reminder rule. Every operation a
phone screen calls is an operation the desktop screen already calls
(exception: the in-app "Sync now", §4.15, and the Android share and
open-with entry points of WP 9, which have no screen of their own).
The desktop layout above the breakpoint is unchanged (D5).

==================================================================
2. CURRENT STATE (OBSERVED, commit 8388c48)
==================================================================

  S1  No @media rule exists in style.css; the root font size is
      clamp(12px, 0.9vw + 7px, 20px) (style.css:54). At 360 px width
      that formula gives 10.2 px, so it floors at 12 px: the whole UI
      would be smaller than a phone's normal text, and the formula
      ignores the system text-size setting.
  S2  The toolbar is one row: menu, previous, Today, next, month label
      (min-width 170 px, style.css:78), sync status, Conflicts, Sync
      errors, editing-off note, "+ New event", Month/Week segments
      (index.html:25-48). It does not fit 360 px.
  S3  Month view is a 7-column grid, day cells at least 6 rem high
      (style.css:876), each holding full chips (calendar.ts:285-340).
      Week view is a 7-column time grid with absolutely positioned
      chips and 22 px-style minimum chip height (style.css:367,
      :400-404).
  S4  A single click on a chip SELECTS it; a double-click OPENS the edit
      dialog (calendar.ts:340-349; dialog.ts:809-811). The chip tooltip
      says "Double-click to open" (calendar.ts:334). An empty month day
      or week hour band is also created by double-click
      (calendar.ts:722-731, :1060-1071); a single click on a month day
      selects it and redraws (calendar.ts:710-720).
  S5  Information lives in title= attributes: toolbar buttons
      (index.html:26-40), chip text and the repeat description
      (calendar.ts:301-311, :330, :334), the armed-delete hint
      (calendar.ts:405), whole-day banners (calendar.ts:970), hour
      bands (calendar.ts:1029), sync-status detail (sync_status.ts:123).
  S6  Appointments move by HTML5 drag (calendar.ts:503-528, moveChip at
      :571); a repeating one asks "Move only this appointment, or the
      whole series?" (scope_question.ts:12). Delete on a chip is a
      keyboard Delete, armed for 8 s (calendar.ts:395-415).
  S7  The event dialog has Title, Description, Day, Whole day, Repeat,
      Remind me (+ minutes list, or a time of day for whole-day
      events), Start, End with a custom time list (index.html:76-175;
      dialog.ts:896-913), the rule builder with 28 px weekday toggles
      (style.css:794-796), Delete (two-step, dialog.ts:75-92, :1141-
      1176) and Cancel/Save. There is NO calendar selector: the app has
      one calendar (export.ts:5-7).
  S8  Saving a change to one date of a repeating appointment asks
      "Change only this appointment, or the whole series?"
      (scope_question.ts:11; dialog.ts:968-979).
  S9  The drawer is 260 px wide, max 80 vw (style.css:150-151) and holds
      Import, Export, Devices & sync, Conflicts, Sync errors, Options
      (index.html:51-74). The Conflicts and Sync errors buttons in the
      toolbar are hidden at count zero (index.html:33-38; menu.ts:64-
      74).
  S10 Conflicts: a list pane plus a detail pane in one dialog, minimum
      640 px (index.html:189-201; style.css:308). Candidates are shown
      side by side (style.css:342), each with its own "Keep ..." button
      (conflicts.ts:1057-1063), "Decide later" (conflicts.ts:1066),
      "Show all details" (conflicts.ts:1043) and a collapsed "Technical
      details" (conflicts.ts:1075).
  S11 Devices & sync: own name + Rename, a two-column pairing grid
      ("Create code" with a code text box and Copy; "enter a code" with
      a paste box and "Pair device"; this is the original layout,
      replaced on every platform by the 2026-12-25/26 amendment, see
      4.14), the paired list, "Manage paired
      devices...", Recovery, minimum 620 px (index.html:203-259;
      style.css:579). The safety number after pairing appears only in a
      log line (devices.ts:331).
  S12 Paired devices rows offer Rename, Unpair (DC-27, two-step inline
      panel), "Accept its changes again", Unblock (paired_devices.ts:
      76-160, :313-345). Sync errors cards offer Retry and "Skip this
      change on this device" (two-step) (sync_errors.ts:616-699).
  S13 Import uses an OS open dialog then a native message box with the
      report (import_dialog.ts:94-106); export uses an OS save dialog
      then a native message box (export.ts:17-27). The report lines are
      "New:", "Updated:", "Unchanged:", ... (import_dialog.ts:58-86).
  S14 Options is a separate window with three categories General, Sync,
      About, Save and Cancel in a footer (options.html:13-17, :153-158;
      DC-20 §2.1, §4.2), opened from the drawer by an "open_options"
      command (menu.ts:9-17, :76-79). The Sync category holds four
      numeric tuning fields (options.html:20-46).
  S15 Escape closes the drawer (menu.ts:46-48) and any open <dialog>
      closes by its own Cancel handling (scope_question.ts:41-42;
      dialog.ts:1181-1185). Single-key shortcuts exist (main.ts:122-139).
  S16 The default theme is Dark; Light is a manual choice, cached in
      localStorage (theme.ts:15-40; options.html:52-63).
  S17 A redraw after sync never closes an open editor (DC-26 §3.3;
      data_refresh.ts:1-30).

==================================================================
3. DEFINITIONS
==================================================================

  phone mode    the layout this contract defines. Active when the
                window matches PHONE_MQ (§4.1).
  dp            Android density-independent pixel. In the WebView one
                CSS px is expected to equal one dp (verify at
                implementation, V1); this contract writes dp.
  sheet         a <dialog> shown modally. A FULL sheet fills the screen;
                a BOTTOM sheet is anchored to the bottom edge, at most
                85 % of the height, with a scrim above it, rounded top
                corners (DESIGN.md radius lg, 12 dp) and a grab handle:
                a 32 x 4 dp bar in --border, centred in a 48 dp-high
                strip at its top. Dragging a bottom sheet down by more
                than a quarter of its height, or flicking it down,
                closes it exactly as its Close/Cancel does (D35). Full
                sheets have no handle and no drag close (the editor
                must not lose text to a stray drag).
  screen        a full sheet that is a destination (Conflicts, Devices
                & sync, Paired devices, Sync errors, Options). The
                calendar is the root; it is not a sheet.
  app bar       the top strip of the calendar screen and of every full
                sheet: navigation control, title, actions.
  attention row a row under the app bar that exists only while there is
                something to act on (§4.4).
  day list      the list of one day's appointments; the building block
                of the coming-up list and of the week view (§4.7).
  coming up     the list under the month grid: the selected day, then
                the following days that have appointments (§4.7f).
  system bars   the Android status bar (top) and navigation bar
                (bottom).
  inset         the space the system bars or the keyboard take (§4.2).
  period        one month in Month view, one week in Week view.

==================================================================
4. RULES
==================================================================

4.1  PHONE MODE AND BREAKPOINT                       (decided in draft)

     One breakpoint. TD-149 WP 6 names two (600 px and 840 px); there
     are no tablets in version 1 (D1), so the 840 px step has nothing to
     do and is dropped (conflict note C1).

         PHONE_MQ = "(max-width: 599px),
                     (pointer: coarse) and (max-height: 499px)"

     - The second clause keeps a phone held sideways (about 800 x 360)
       in phone mode instead of switching to the desktop layout with a
       360 px-high window. Landscape is supported, not designed for:
       the same layout, scrolling more (verify at implementation, V2).
     - At 600 px and wider (and not matching the second clause) the
       current desktop layout applies unchanged (D5). A tablet will
       therefore get the desktop layout; it is not tested (§7).
     - All phone rules are written inside PHONE_MQ. No desktop rule is
       edited except to move hover styles into @media (hover: hover)
       (§4.9) and to replace fixed minimums by phone overrides.
     - Phone-only behaviour in script is switched on by the same query
       (matchMedia), never by user-agent sniffing.

4.2  FRAME, SYSTEM BARS, KEYBOARD                       (TD-149 4.3)

     a) The app draws edge to edge. Android enforces this for apps that
        target API 35 and newer (TD-149 4.3: INFERRED); the contract
        does not depend on it: the page works with and without it.
     b) The viewport meta gets viewport-fit=cover. The shell forwards
        the insets to the page as CSS variables --inset-top,
        --inset-bottom, --inset-left, --inset-right, --inset-ime, all
        0 px when unknown. env(safe-area-inset-*) is a fallback only
        (whether WebView fills it is verify V3). Interface for WP 3:
        event tide://android-insets {top,bottom,left,right,ime} in dp.
     c) Every screen pads its fixed bars by the insets: the app bar by
        --inset-top, bottom controls by --inset-bottom, scrolling
        content by both.
     d) Status bar colour = the app-bar colour (--panel). Navigation
        bar colour = the page ground (--bg). Icon contrast follows the
        manual theme: Light theme uses dark icons, Dark theme uses
        light icons. The shell applies this at start and on every
        theme change. Interface for WP 3: command set_system_bars
        (theme: "light" | "dark").
     e) The software keyboard: --inset-ime is the keyboard height. A
        sheet's scrolling area has padding-bottom: --inset-ime. When a
        field gets focus and the keyboard is up, the field is scrolled
        to the middle of the visible area. The primary action of every
        form is in the app bar (§4.10), so the keyboard can never cover
        it. Whether the keyboard resizes the page or only covers it is
        verify V4.
     f) While a sheet is open, the page behind it carries the inert
        attribute so TalkBack and keyboards cannot reach it.

4.3  TYPE, SIZE, TOUCH TARGETS                (TD-149 4.3; DESIGN.md)

     a) Root font size in phone mode is 100 % of the WebView default
        (16 px), NOT the desktop clamp (S1). All text stays in rem
        (DESIGN.md Window-Scale Rule). The shell makes the WebView text
        follow the system font size: if the WebView does not do it by
        itself, the Kotlin side sets text zoom to the system font scale
        (verify V5). Text is never capped: the design must work at the
        largest system setting (200 %).
     b) Every tappable control is at least 48 dp high AND 48 dp wide
        (min-height: 48px; min-width: 48px), with no two targets
        overlapping. Where a control looks smaller (icon, weekday
        toggle, time arrow), its tappable box is still 48 dp. This
        replaces the 28 px weekday toggles (style.css:794-796).
     c) No fixed heights on text containers; use min-height and let
        content wrap. Rows grow with text; titles wrap (no ellipsis in
        lists, details or sheets). The app bar title may wrap to two
        lines; it never gets an ellipsis at any text size.
     d) Controls that sit in a row wrap to the next line instead of
        shrinking below 48 dp (flex-wrap: wrap).
     e) No text is communicated by colour alone: today, selected,
        all-day, conflict and error each also have a shape, a word or
        an icon (§4.5, §4.7, §4.13).
     f) Contrast uses the DESIGN.md pairs unchanged (they are already
        stated there with ratios). Phone mode adds no new colour.
     g) Controls use touch-action: manipulation (no double-tap zoom, no
        delayed tap). Pinch zoom of the page stays allowed
        (accessibility). Text in lists and the grid is not selectable
        (user-select: none) so a long press never opens a selection
        handle there; fields and read-only detail text stay selectable.
     h) Pressed state: a tap shows the "Harbour Blue Wash" background
        for the control (DESIGN.md button-hover) via :active. All
        existing :hover rules move inside @media (hover: hover) so a
        touch never leaves a sticky hover. There are no animations that
        carry information; sheet slide-in/out is 200 ms or none, and
        none when the system "remove animations" setting is on (verify
        V6).

4.4  CALENDAR SCREEN: APP BAR, VIEW SWITCH, NEW CONTROL     (S2, S9)

     Layout, top to bottom (sketch SK-1):

       [service / restore banners, if any]       (§4.18)
       APP BAR:  [menu]  period label   [Today] [<] [>]
       ATTENTION ROW (only when something needs action)
       BODY (one scrolling column): month grid and coming-up list,
            or week strip and week sections
       NEW CONTROL (floating, bottom right)

     a) Menu button: 48 dp, opens the drawer (§4.4f). Accessible name
        "Open menu" (index.html:26).
     b) Period label: the existing label() text (calendar.ts:98-108),
        heading level 1, WITHOUT the year while the period lies in the
        current year: "December", "14 - 20 Dec"; with it otherwise:
        "January 2027", "28 Dec 2026 - 3 Jan 2027" (D32). The
        accessible name always carries the year. One line at normal
        text size; at a large text size it may wrap and the bar grows.
     c) Today: a text button, 48 dp high, always enabled; it does what
        navigate(0) does (calendar.ts:83-86): shows the period holding
        today and selects today.
     d) Previous and next: two 48 dp icon buttons (names "Previous
        month" / "Next month", "Previous week" / "Next week" according
        to the view). They are the button equivalent of swipe (§4.8).
     e) The app bar is a flex row with flex-wrap: wrap; at 200 % text
        the Today and arrow buttons move to a second line under the
        label. Nothing is hidden at any text size.
     f) Drawer: opens from the left, width min(320 dp, 85 vw), scrim
        45 % (DESIGN.md Drawer edge and Scrims), entries at least
        48 dp high, in the existing order (S9), except that import and
        export stand below "Sync & settings" (owner 2026-12-27). It is opened ONLY by
        the menu button. There is no edge swipe, because the left edge
        belongs to the system back gesture (verify V7).
        Entries and the phone wording: "Import calendar file...",
        "Share calendar file..." (was "Export calendar file...",
        index.html:60-64; the verb matches what Android does, WP 9),
        "Devices & sync...", "Conflicts...", "Sync errors...",
        "Options...". The drawer is the permanent home of Conflicts
        and Sync errors (menu.ts:64-65). Tooltips (title=) of drawer
        entries become a muted second line under the entry where the
        text adds meaning (e.g. "Changes that could not be applied").
     g) VIEW CHOICE (D30, owner question Q7): not on the calendar
        screen. The drawer holds a "View" group directly under its
        status block: two 48 dp radio rows "Month" and "Week", the
        active one marked by the DESIGN.md picked state (Wash fill,
        accent text) and aria-checked. Choosing one switches the view
        and closes the drawer. The choice is kept for the next start
        (getViewMode already persists the mode; verify in TR-4).
        Reason: the row of space goes to the month and the list.
     h) NEW CONTROL (D11, owner question Q3). Default: a round
        floating button, 56 dp, accent fill, "+" glyph, accessible name
        "New event", bottom right, 16 dp from the edges, above
        --inset-bottom. It is the only filled accent control on the
        calendar screen (DESIGN.md: filled accent only for the one
        main action). Alternative: a "+ New event" text button in the
        app bar, as on desktop (index.html:40). The new control opens
        the editor (§4.10) for the SELECTED day (getSelectedDate,
        dialog.ts:802-806), the time defaulting as the desktop does.
        While editing is off (restore warning) the control is disabled
        and the editing-off line is shown (index.html:39; today's
        behaviour kept). The body ends with free space of 88 dp
        (56 + 2 x 16) so the last row can always scroll clear of the
        round button.
     i) SYNC STATUS (D12, owner question Q4). Default: no
        sync line on the calendar screen. The same text the desktop
        shows (sync_status.ts:122) is the first block of the drawer,
        and Devices & sync repeats it. When the status tone is
        "attention" (sync_status.ts:85-95) or any count in the
        attention row is above zero, the menu button gets a small
        filled dot (8 dp, --danger, with the word "needs attention"
        added to the menu button's accessible name). Alternative: one
        line of status text under the app bar, always visible.
     j) ATTENTION ROW: a wrapping row of 48 dp buttons, present only
        while at least one count is above zero: "Conflicts (N)" in
        --danger text and border (DESIGN.md Buoy Red), "Sync errors
        (N)" likewise, each opening its screen (§4.13, §4.15). The
        counts update exactly when the desktop badge does (after each
        render, tide:rendered; sync_status.ts:155-164). The word is
        always present; the colour is not the only signal (4.3e).

4.5  MONTH VIEW                                          (S3, S4)

     a) Weekday head row: one line of seven letters (Mon first, as
        startOfWeek, calendar.ts:24-28), DESIGN.md section-label
        style. Each letter has an accessible full name.
     b) Seven columns, six rows, no gaps larger than 2 dp; each cell is
        a button at least 48 dp high; its width is a seventh of the
        width (about 49 dp at 360). A cell shows: the day number (label
        type); below it up to three marks; and nothing else. NO
        appointment text is drawn in the cell.
     c) Marks: a timed appointment is a 6 dp round dot in the accent
        colour; a whole-day appointment is a 12 x 4 dp bar in the
        accent colour (a different SHAPE, 4.3e). More than three
        appointments: three marks and a "+" glyph. Marks are
        aria-hidden; the cell's accessible name carries the count.
     d) Today: accent border and accent bold number (DESIGN.md Day
        cell). Selected day: Wash fill and a 2 px accent outline
        inside the cell. Days outside the month sit on the page ground
        with a readable (not faded) number (DESIGN.md Cards).
        A cell that is today AND selected shows both.
     e) Accessible name of a cell: "Thursday 17 December 2026, 2
        appointments" plus ", today" and ", selected" when true (same
        data as dayLabelFor, calendar.ts:1140; the exact text is
        implemented by reusing it).
     f) A tap on a cell selects that day: the coming-up list below restarts
        and the selection outline moves; no dialog opens. Selecting a
        day in the neighbouring month shows that month (the label and
        grid change, the day stays selected).
        (Replaces S4 for month days.)
        DOUBLE TAP (owner 2026-12-27): a second tap within 350 ms and
        24 dp of a tap on a day (month grid or week strip) opens the new
        appointment form for the day of the FIRST tap, also when that tap
        has switched the grid to the neighbouring month.
     g) Below the grid: the day list for the selected day (§4.7).

4.6  WEEK VIEW                             (D13, owner question Q5)

     The desktop time grid (S3) has seven columns of hour-positioned
     chips. At 360 dp each column would be about 45 dp wide and a
     30-minute appointment 30 dp high, which is below the touch size
     (4.3b) and unreadable at a large text size. Phone Week is
     therefore:

     Default (Option B, "list"): a week strip, then seven day sections.
       - Strip: seven 48 dp cells (weekday letter, day number, marks as
         in 4.5c). Tapping a cell scrolls to that day's section and
         selects it. Today and selected are drawn as in 4.5d.
       - Below: seven sections in order, each = a section header "Mon
         14 December" (heading level 2, 48 dp) and that day's day list
         (4.7), headings as 4.7g. An empty day shows the muted text
         "Nothing planned."
       - The whole list scrolls; the strip stays at the top
         (position: sticky below the app bar).
     Alternative (Option A, "timeline"): the strip, then ONE day's
       hourly timeline (24 h, 64 dp per hour, gutter 44 dp), whole-day
       appointments in a lane at the top, timed appointments as blocks
       at least 48 dp high; overlapping appointments share the width,
       at most three side by side, further ones listed as "N more at
       this time" (a 48 dp row opening the day list). Tapping an empty
       hour opens the editor seeded with that day and hour (replaces
       the double-click of calendar.ts:1060-1071). At a large text
       size block titles wrap and blocks grow, so overlapping blocks
       cannot be guaranteed to stay readable (the reason Option B is
       recommended).
     Both options: Previous/Next and swipe move by one week (4.8).

4.7  DAY LIST AND AGENDA                     (D9, owner question Q1)

     Day list = the appointments of one day, one ROW each, ordered as
     today: whole-day first, then by start time, then end time
     (calendar.ts:693-697).

     a) A row is a button, at least 48 dp high, full width. Layout:
        a 3 dp accent left edge (DESIGN.md Chips), a time column (56 dp:
        "09:30", or "All day"), the title (wraps), and a muted second
        line when the appointment repeats or has changed dates:
        the existing repeat description (recurrence.ts; never the raw
        rule: "Repeats in a custom pattern" when it has no words, e.g.
        "Recurring - weekly on Monday - 1 occurrence changed") together
        with the existing repeat and changed glyphs (calendar.ts:298-
        311). This visible line replaces the tooltip of S5.
     b) Whole-day rows use the solid accent fill with --on-accent text,
        weight 600 (DESIGN.md Chips: all-day), so they cannot be
        mistaken for the today marking (DESIGN.md Don'ts).
     c) Times use the chosen 12 h / 24 h format (theme.ts TimeFormat).
     d) The selected appointment highlight of the desktop (single click
        selects, calendar.ts:340-345) does not exist on the phone: a
        tap opens (4.9). DC-26 §3.3's "selection survives a redraw" is
        therefore moot on the phone for the grid; the open details
        sheet or editor stays untouched by redraws (S17).
     e) Empty day: the muted text "Nothing planned for Thursday 17
        December." and, in month view only, a 48 dp text button "New
        event" (the floating control, 4.4h, does the same).
     f) COMING UP (D9, D29; owner questions Q1 and Q6). Home screen =
        Month view with, below the grid, the coming-up list: the
        selected day's section first (always shown, with 4.7e when it
        is empty), then the section of every following day that has
        appointments, empty days skipped, covering 30 days from the
        selected day. At its end: the muted line "Nothing else planned
        until <date>." when the 30 days hold nothing more, and a 48 dp
        text button "Show the next 30 days" that appends the next 30.
        Selecting another day (4.5f) restarts the list at that day and
        scrolls the page so the selected day's section is visible. At
        start the selected day is today. Options "Upcoming appointments"
        (owner 2026-12-27, default On): Off shows the selected day only,
        without the following days, the "Nothing else planned" line and
        the "Show the next 30 days" button. The list reuses the occurrence
        expansion the views already use; it adds no data operation.
        Not chosen (record only, Option B of Q1): an AGENDA view as the first
        screen: a continuous list of day sections from today forward
        (day header + day list, empty days skipped, 60 days loaded,
        more loaded when the end is reached), the app bar label
        showing the month of the top section; a 48 dp "Month" button
        in the app bar opens the Month view.
     g) DAY HEADINGS (D33) in the coming-up list and the week sections:
        "Today - Friday 18 December", "Tomorrow - Saturday 19
        December", other days "Monday 21 December" (the dash is the
        DESIGN.md separator glyph). Heading level 2, 48 dp, the "Today"
        heading in accent text. The words follow the device date and
        change at midnight with the existing day-change redraw.

4.8  NAVIGATION BETWEEN PERIODS                     (TD-149 4.3 row 5)

     a) Buttons: Previous and Next (4.4d), the Today button (4.4c).
        navigate() is reused (calendar.ts:83-96).
     b) Swipe: a horizontal swipe on the MONTH GRID (with its weekday
        letters) or the WEEK STRIP
        moves one period: left = next, right = previous (same as the
        arrow buttons). The lists below them never change the period,
        so a crooked scroll cannot jump a month (D34); they change the
        view (e). Rule:

            on touch gesture over the month grid or the week strip:
              if start x < 24 dp from either screen edge: ignore
              if |dx| >= 64 dp and |dx| >= 1.5 * |dy|: navigate(dx<0?+1:-1)
              else: do nothing (the gesture is a vertical scroll)

        The 24 dp / 64 dp / 1.5 values are starting values, tuned at
        implementation (V8). The edge guard keeps the system back
        gesture working. The swipe never triggers inside a field, a
        horizontally scrolling element, or while a sheet is open.
     c) After a period change the selected day follows the period:
        Month: same day number, clamped to the month length (31 Dec ->
        31 Jan -> 28 Feb); Week: same weekday. "Today" selects today.
        (calendar.ts:83-96 keeps the old selection; the phone needs
        the clamped rule so the day list never shows a day outside the
        visible period.)
     d) The period label updates at once; TalkBack announces it
        (aria-live="polite" on the label).
     e) VIEW SWIPE (owner 2026-12-27): the same rule as in b, on the
        area below the month grid or the week strip. Month and Week lie
        side by side: a swipe towards Week opens it from Month, the
        opposite swipe goes back to Month; at either end nothing
        happens. Options "Swipe to Week view": Week on the right
        (default, so a left swipe opens it) or on the left. The other
        view starts at its top.
     f) MONTH LIST (owner 2026-12-27; phone AND desktop): a tap or click
        on the period label opens a plain list of the twelve months of
        the year shown (in a week over New Year: the year it ends in);
        the shown month is marked. Choosing one shows the month view of
        that month (from Week view it switches to Month); on the phone
        the selected day follows as in c. Escape, Back, a tap elsewhere
        or a second tap on the label closes it.
     g) Keyboard shortcuts (main.ts) are left as they are, and are
        ignored while the month list is open; on the phone they matter
        only with a hardware keyboard.

4.9  APPOINTMENT DETAILS; TOOLTIP REPLACEMENT   (D10, Q2; S4,S5)

     Default (Option A): a tap on a day-list row (or on a week/agenda
     row) opens a BOTTOM sheet "details", read-only:

        title (heading 2, wraps; full text, never cut)
        date and time line ("Thu 17 December, 09:30 - 10:15",
          or "Thu 17 December, all day")
        repeat description line, when it repeats (4.7a)
        reminder line ("Reminder: 15 minutes before"), when set
        description text, when set
        [            Edit            ]   (primary, full width)
        [ Delete ] (danger text)            [ Close ] (plain)

     - Edit opens the editor (4.10) on the same appointment and
       occurrence and closes this sheet.
     - Delete: a single appointment uses the existing two-step inline
       confirmation "Confirm delete?" with the line "This event will be
       permanently deleted on this device." (dialog.ts:75-92); a
       repeating one asks the scope question (4.11) as dialog.ts:1167-
       1171 does. The 8 s revert of the armed state (dialog.ts:101) is
       kept unchanged.
     - Tap on the scrim, the Close button, dragging the sheet down (3)
       and the back button close it.
     - Edit is the one large button; Delete is a text button at the
       other end of the row below, so it is never the thumb's default
       target (D36). The two-step confirmation stays.
     Not chosen (record only, Option B): a tap opens the editor
     directly, as the desktop double-click does (dialog.ts:809-811).
     The details sheet then does not exist and the editor shows the
     repeat description line (4.7a) at its top.

     Hover and tooltip replacement (all options):
       - title= is not relied on for anything. Every control has a
         visible label or an aria-label (index.html:26 already has
         one for the menu button); titles that only repeat the label
         are dropped, titles that carry information (S5) become visible
         text as follows: chip text, repeat description -> 4.7a;
         whole-day banner "(whole day)" -> the time column "All day";
         armed-delete hint -> the confirm sheet text (4.9, 4.12);
         sync-status detail -> a second line in the drawer block and in
         Devices & sync (4.15a); hour-band hint -> not needed (no
         double-click).
       - There is NO long-press behaviour anywhere in version 1; every
         action is a tap on a visible control. (Long-press has no
         TalkBack equivalent without extra work.)
       - All :hover rules sit in @media (hover: hover) (4.3h).

4.10 APPOINTMENT EDITOR (FULL SHEET)                    (S7; DC-12, DC-22)

     App bar: [Close] (X, 48 dp)  title "New event" / "Edit event"
     [Save] (text button, accent, 48 dp). Save is the single primary
     action and is always visible above the keyboard (4.2e). Back =
     Close (4.19).

     Fields, top to bottom, one column, each label above its field
     (DESIGN.md Inputs), each row at least 48 dp:
       Title (text, maxlength 200; focused at open ONLY for a new event),
       Description
       (multi-line, 3 rows), Day (type=date), Whole day (switch row),
       Start and End (time boxes), Repeat (switch row; opens the rule
       builder below it), Remind me (switch row; with the minutes list,
       or the time of day for whole-day events), then, for an existing
       appointment only, Delete (danger, full width, at the end).
     a) Switch rows: the whole row is the 48 dp target (label text and
        checkbox styled as a switch); semantics stay checkbox
        (index.html:84-86 are labels with checkboxes).
     b) Time boxes keep the app-owned 12 h / 24 h format: text inputs
        with inputmode="numeric" and the existing normalisation
        (dialog.ts, index.html:117-135), because the format setting is
        the app's, not the system's. The time list (a floating menu on
        desktop, style.css:574) opens as a bottom list inside the
        sheet, items 48 dp, current value highlighted. Native
        <input type="time"> is not used (cannot honour D6; V9).
     c) Day uses the system date picker through <input type="date">
        (verify V9: that the WebView offers one and shows the chosen
        date format).
     d) Rule builder (DC-12): "Repeats" list (Does not repeat, Daily,
        Weekly, Monthly, Yearly), "Every" number, weekday toggles
        (seven 48 dp round toggles, letters M T W T F S S with the full
        day names as accessible names, as index.html:156-162), "Until"
        date, and the existing preview/hint lines. All of that logic
        is unchanged. Lists (<select>) are native Android pickers
        (verify V9). For a series occurrence the existing note
        "Applies to every date of this series." stays (index.html:98).
     e) Reminders (DC-22): unchanged choices (5 / 10 / 15 / 30 minutes,
        1 hour, 1 day; whole-day: "Remind me the day before at HH:MM",
        dialog.ts:413). The notes of dialog.ts:370-387 (several
        reminders, loading, failed) are shown as the same muted lines.
        Android permission rule (TD-149 WP 7 step 6): the notification
        permission is requested at the FIRST Save with Remind me on,
        not at start. If it is refused, or notifications for Tide are
        off, the editor still saves and then shows, on the Remind me
        row, the line "Notifications are off for Tide, so this
        reminder will not show." with a 48 dp button "Open settings".
        If the system lets only inexact alarms be set (TD-149 WP 7
        step 7), the line "Reminders may arrive a few minutes late."
        and a button "Open alarm settings" appear instead. The text is
        in Options too (4.17).
     f) CALENDAR CHOICE: not present. The app has one calendar (S7);
        this contract adds no selector (conflict note C2).
     g) Save and errors: validation errors are inline lines in --danger
        directly under the field (DESIGN.md Inputs); no pop-ups and no
        toast for errors (dialog.ts showInlineError, index.html:
        dialog-error). On the first error the sheet scrolls to it and
        gives focus to the field.
     h) Unsaved changes: Back or Close with a changed form asks inside
        the sheet "Discard changes?" [Keep editing] [Discard]. An
        unchanged form closes at once. The desktop Cancel discards
        without asking (dialog.ts:1181-1185); on a phone one stray back
        press would lose typed text (decided in draft).
     i) Redraws underneath: unchanged (DC-26 §3.3; S17).
     j) At 200 % text the form scrolls; nothing is clipped; weekday
        toggles wrap to a second line if needed (4.3d).

4.11 SCOPE QUESTION (BOTTOM SHEET)                   (S8; DC-12)

     The existing question and wording are kept (scope_question.ts:10-
     15): "Change only this appointment, or the whole series?" (also
     the delete, move and end variants). Buttons are stacked, full
     width, 48 dp: [Only this appointment] (primary, default focus),
     [Whole series] (danger styling for the delete and end variants,
     as scope_question.ts:54), [Cancel]. Back and a tap on the scrim =
     Cancel (nothing saved). For the "end" question the single real
     choice and Cancel are shown (scope_question.ts:50-53).

4.12 DELETE AND MOVE                                  (S6; TD-149 4.3)

     a) Delete is reached from the details sheet (4.9) or the editor
        (4.10), never from a gesture. The keyboard-Delete armed-chip
        path (calendar.ts:395-415) stays for hardware keyboards and is
        not reachable by touch.
     b) Moving an appointment = editing its day and time in the editor;
        a repeating appointment gets the scope question (4.11). HTML5
        drag does not exist in phone mode: draggable is not set and no
        drag handlers are attached. Whether the WebView fires HTML5
        drag from touch is not relied on (V10). Touch dragging is a
        deferred item (§9, DI-2).

4.13 CONFLICTS (DC-14, DC-14 Appendix A)              (S10)

     The semantics of DC-14 are untouched: explicit human choice only,
     both candidates equal, no ranking, no pre-selection (DC-14 §4.2),
     sequential resolution, "Decide later" (DC-14 §5.2, owner
     amendment), friendly device names (DC-28).

     a) Two full-sheet panes inside the existing dialog, switched by
        a data attribute (no second dialog):
          LIST  - app bar [Back] "Conflicts"; one 48+ dp row per
                  conflict (title, muted description from
                  describeConflict, conflicts.ts:932); empty text "No
                  unresolved conflicts." as today.
          DETAIL - app bar [Back] "Conflict" ; header line
                  (conflicts.ts:1010); the candidates STACKED, one
                  under the other (not side by side, S10), each with
                  its side name ("This device" / the device label,
                  DC-28), its value box and its changed-time line;
                  then the actions.
     b) Actions are stacked, full width, 48 dp: [Keep this device's]
        and [Keep <Device>'s] (both primary, same weight, no
        pre-selection: DC-14 §4.2 and conflicts.ts:1059-1060), then
        [Decide later] (plain), then "Show all details" / "Show only
        differences" (conflicts.ts:1043-1047) and the collapsed
        "Technical details" (conflicts.ts:1075), which wraps text and
        never widens the page (DESIGN.md Cards).
     c) After Keep or Decide later the next unresolved conflict opens
        in DETAIL (sequential resolution, DC-14 owner amendment); when
        none is left the LIST pane shows the empty text.
     d) Back in DETAIL returns to LIST; back in LIST returns to the
        calendar (4.19). Nothing is resolved by leaving.
     e) A conflict is marked by the word "Conflict" and a warning glyph
        as well as --danger colour (4.3e).

4.14 DEVICES & SYNC, PAIRING, PAIRED DEVICES   (DC-05 §5; DC-27; DC-28)

     Devices & sync is a full screen (one dialog, as index.html:203).
     Top to bottom (sketch SK-9):
       a) Status block: the sync status text (4.15a) and a 48 dp
          button "Sync now" (4.15b).
       b) "This device: <name>" with [Rename] (the DC-28 editor in
          place; input and Save/Cancel wrap under each other, name_
          editor.ts). The suggestion for an unnamed phone is "Android
          phone" (DC-28 §4.2 already names it).
       c) "Pair another device": two stacked cards (not a two-column
          grid, S11): [Show a code] and [Scan or enter a code]
          (replaced by the 2026-12-25/26 amendment, see 4.14: one area,
          QR first, one switch).
       d) "Paired devices": rows (name, sync line) and a 48 dp button
          "Manage paired devices..." (S11, index.html:254).
       e) "Recovery" block (Start fresh) as today, same text; the
          restore-warning relocation (devices.ts, "start-fresh-slot-
          top") unchanged.
       f) The messages log (devices-log) becomes a list of muted lines
          under the cards, newest first, wrapping.

     SHOW A CODE (card 1, QR with a code text, WP 13; replaced by the
     2026-12-25/26 amendment below, see 4.14):
       - [Create code] (primary). The offer is the existing
         pairing_offer (devices.ts:304). Shown: the QR code, then the
         code text in a read-only box with [Copy code] and [Cancel
         offer] (48 dp). Copy puts the text on the clipboard as on
         desktop and clears it as devices.ts:119-126 does.
       - QR drawing (WP 13 step 2): black modules on a white square with
         a quiet zone of at least 4 modules, in BOTH themes (scanners
         need contrast). It is as wide as the screen allows, at most
         min(100 vw - 48 dp, 320 dp), square, centred.
       - Under it the sentence "Scan this on your other device." and
         the offer lifetime behaviour of the desktop (poll, CODE_
         INVALID_TEXT, devices.ts:152-225): when the offer ends the QR
         and the text are removed and the invalid-code sentence shows.
       - Whether the screen stays awake and whether screenshots and
         the recent-apps thumbnail are blocked while a code is shown
         is open item OI-3 (verify V11).
     SCAN OR ENTER A CODE (card 2; replaced by the 2026-12-25/26
     amendment below; the camera scan as built is described there
     under CAMERA SCAN):
       - [Scan QR code] (primary) is present only where the scanner
         exists (Android; hidden on desktop, WP 13 step 3). First tap:
         the sentence "Tide uses the camera only to read the pairing
         code." then the system camera permission request.
       - SCAN SCREEN: a full-screen camera view (the scanner plugin's
         windowed mode puts the camera behind a transparent WebView,
         V12) with, over it, in the app bar [Back] "Scan code" and, at
         the bottom, the sentence "Point the camera at the code on your
         other device." and a 48 dp button "Enter code instead". Back
         cancels the scan and returns to Devices & sync.
       - A scanned text goes into the existing input and the existing
         acceptPairing() runs unchanged (WP 13 step 4): same refusal
         texts (REVOKED_REPAIR_TEXT, CODE_INVALID_TEXT, devices.ts:
         152, :368). Camera denied or no camera: the line "Camera
         access is off. Type or paste the code instead, or allow the
         camera in Android settings." and the typed box stays.
       - TYPED CODE: a multi-line box (5 rows), keyboard with
         autocapitalize off, autocorrect off, spellcheck off, so the
         code is not altered; a 48 dp [Pair device] button below it.
         The box is wide enough that no horizontal scroll is needed.
       - RESULT: on success the screen shows a card "Paired with
         <name>" and "Safety number: <digits>. Check that <name> shows
         the same number." (the text the desktop writes into its log,
         devices.ts:331, now shown as a card and kept in the log too)
         and a 48 dp [Done]. This shows an existing fact on a phone
         screen; no pairing or crypto step changes (conflict note C6).
     PAIRED DEVICES (full screen, index.html:280-298): one card per
       device (name, short id, state words, last sync line); actions as
       wrapping 48 dp buttons: [Rename], [Unpair], and where the row
       state requires, "Accept its changes again" and [Unblock]
       (S12). Rename = in-place editor (DC-28 §4.4). Unpair = the
       DC-27 inline panel, expanded inside the card: heading "Unpair
       <label>?", the four DC-27 §4.1 lines, [Cancel] and [Unpair
       <label>] (danger), stacked, 48 dp; text unchanged
       (paired_devices.ts:80-92). Unblock keeps its two-step
       confirmation. "Removed devices" section as today.
     Back: Paired devices -> Devices & sync -> calendar (4.19).

     AMENDMENT 2026-12-25/26 (owner) - PAIRING: ONE AREA, QR FIRST, ONE SWITCH
     (replaces the SHOW A CODE and SCAN OR ENTER A CODE rules above where
     they differ; applies on every platform, Linux, Windows and Android, in
     the same change (built in TD-149 WP 6c); DC-05 Appendix B.D P1 is
     unchanged)
       - One "Pair another device" area with two modes and one switch.
         There is no [Create code] and no [Cancel offer] button.
       - Opening the screen creates this device's offer at once. QR MODE
         (default): one line "Show this code to your other device, or
         load a picture of its code.", this device's QR code (size and
         colours as above), then [Load QR image] (reads the OTHER
         device's QR code from a picture file) and [Use a pairing code
         instead].
       - TEXT MODE (after [Use a pairing code instead]): the QR code and
         [Load QR image] go away; this device's code shows as text with
         [Copy code], and the box to paste the other device's code shows
         with [Pair device] (and [Paste from clipboard] on the phone). The
         switch then reads [Use a QR code instead]. The QR code and the
         code text are never shown at the same time.
       - Offer life: leaving the screen ends the offer; opening it again
         starts a fresh one. The code is not treated as a secret beyond
         that (owner 2026-12-26: pairing only happens when the user wants
         it, so no extra guarding). An offer that
         ends while the screen is open is replaced silently. If creating
         it fails, the plain error text and [Try again] stand where the
         QR code would be. Accepting the other device's code (text or
         picture) first ends this device's own offer; on failure a fresh
         offer starts, on success none until the screen is opened again.
       - The text read from a picture goes through the same [Pair device]
         path and the same refusal texts. A picture with no Tide pairing
         QR code gives "No pairing QR code was found in that picture. Try
         another picture, or use the pairing code instead." and sends
         nothing. Pairing messages show inside the pairing area.
       - CAMERA SCAN (Android only, TD-149 WP 13, built 2026-12-27):
         [Scan QR code] (primary) stands above [Load QR image] in QR
         mode, and the line reads "Show this code to your other device,
         or scan its code." The scan screen is an ordinary full screen
         with the app bar [Back] "Scan code", a square camera picture,
         "Point the camera at the code on your other device.", "Tide
         uses the camera only to read the pairing code." and [Enter code
         instead]. The system permission question appears over it at the
         first tap. The picture comes from the WebView's own camera
         access and goes through the reader of [Load QR image]; no
         scanner plugin and no transparent WebView (replaces V12). Only
         a text with the shape of a Tide pairing code is taken; any
         other QR code shows "That is not a Tide pairing code." and
         scanning goes on. The camera stops on a result, on Back and
         when Tide leaves the screen. A scanned code runs the same
         [Pair device] path. Camera denied or missing: text mode opens
         with "Camera access is off. Paste the code instead, or allow
         the camera in Android settings."
       - The QR display and "Load QR image" are built on
         Linux, Windows and Android (TD-149 WP 6c). Typing the code by hand is not offered: the box exists
         for pasting.
       - OI-11 is closed by this: "typed" means pasted.

4.15 SYNC STATUS, SYNC NOW, SYNC ERRORS, QUARANTINE   (S12; DC-13; DC-16)

     a) The status text and its detail (sync_status.ts:122-123) are
        shown as two visible lines: the text, and the former tooltip as
        a muted second line. Tones: ok, neutral, attention keep their
        texts; attention also shows a warning glyph.
     b) SYNC NOW (TD-149 WP 8 "Manual Sync now stays"): the desktop
        offers it only in the tray (DC-19; sync_status.ts header). There
        is no tray on Android, so a 48 dp button "Sync now" sits in
        Devices & sync (4.14a) and as the second line of the drawer's
        status block. It calls the existing sync_now operation. While it
        runs the button reads "Syncing..." and is disabled; the end
        result is shown by the status text. DC-19 gets an amendment
        (§8). The calendar also offers pull down to sync (4.15g).
     c) SYNC ERRORS is a full screen with the same cards as S12: a
        card per held change: title, time, "From: <device>", a
        collapsed "Technical details" block, and stacked 48 dp buttons
        [Retry] and [Skip this change on this device] (two-step:
        "Confirm skip?" then [Cancel]); resolved ones in a collapsed
        "Resolved (N)" list. "Devices sending unusable changes"
        cards with [Open Paired Devices] (sync_errors.ts:379-399) are
        kept. The intro text ("Nothing has been lost or overwritten")
        stays fully visible (decided in draft: no hidden safety text).
     d) The Retry outcome text and "Retrying..." (sync_errors.ts:
        616-640) are unchanged.
     e) The notice "Tide's background service stopped and was
        restarted." and the exhausted notice (main.ts:73-102) are shown
        as banners (4.18); their wording "Please restart Tide" is an
        open item for DC-13 (the phone has no restart command; §8).
     f) While a sync that changed data finishes, the visible view
        redraws as DC-26 §3.3 says; the phone adds only the
        tide://android-resume trigger of TD-149 WP 3: coming back to
        the app causes the same coalesced refresh.
     g) PULL DOWN TO SYNC (D31, owner question Q8). On the calendar
        screen only, when the body is scrolled to its very top, a
        downward pull of at least 64 dp (and |dy| >= 1.5 * |dx|, so a
        sideways swipe never counts) and release starts the same
        sync_now as the Sync now button. While pulling, a small round
        indicator follows the finger under the app bar; after release
        it spins until the sync ends. Then a 4 s snackbar shows the
        status text of 4.15a as it is now (e.g. "Synced with Laptop -
        18:02", or the attention text), never a borrowed success. A
        pull while a sync already runs shows the spinning indicator
        and starts nothing new. Not active while a sheet or the drawer
        is open, or in a field. TalkBack users use Sync now (4.15b);
        the pull adds no information of its own.

4.16 IMPORT AND EXPORT (.ics)                  (S13; DC-18; DC-23; WP 9)

     a) Import from the drawer: "Import calendar file..." opens the
        Android file picker (content URI). A chosen file is imported
        at once, exactly as desktop does after its open dialog.
     b) OPEN WITH / SHARE TO TIDE (intent from a mail or files app):
        the app comes to the front on a bottom sheet "Add appointments
        from <file name>?" with [Import] (primary) and [Cancel]. Reason
        (decided in draft): the user did not start the import from
        inside Tide, so one explicit tap is required. If the app was
        not running, the calendar opens first, then the sheet.
     c) RESULT: the native message box is replaced by a bottom sheet
        "Import complete" ("Import failed" in --danger) showing the
        existing importSummary text (import_dialog.ts:58-86), wrapped,
        in a scrolling area, with a 48 dp [OK]. The lines keep their
        wording ("New:", "Updated:", "Unchanged:", ...); TD-149 WP 9
        uses other words in its test (conflict note C3).
        Back = OK.
     d) Export: "Share calendar file..." builds the same file as DC-18
        and hands it to the Android share sheet. No "saved to <path>"
        message exists (there is no path). Success: nothing more than
        the system share sheet closing; the in-app text "Calendar file
        ready." is shown as a 3 s snackbar only when the share sheet
        reports it was used. Failure: a bottom sheet "Export failed"
        with the reason text and [OK] (export.ts:29-31).
     e) Only one import or export runs at a time (inFlight, import_
        dialog.ts:88; export.ts:11); a second tap is ignored.

4.17 OPTIONS (FULL SCREEN)                    (S14; DC-20; TD-149 4.4)

     a) Options is a screen inside the app (menu.ts:9-17 is replaced by
        showing the screen), not a window. One scrolling page with
        headed sections; no left navigation pane:
          Look: Dark / Light (radio rows, 48 dp)           (DC-20 D1)
          Time format: 24-hour / 12-hour
          Date & number format: System default / the three examples
          Notifications: On / Off for "conflicts and sync problems"
            (the desktop "Desktop notifications" toggle,
            options.html:96-107, shown as "Notifications" on Android,
            using the "Needs attention" channel of WP 7)
          Upcoming appointments: On / Off (4.7f) and Swipe to Week view:
            right / left (4.8e); both are kept on this phone only
          Reminders: a status line (notifications allowed? exact alarms
            allowed?) and, only when something is off, the 48 dp
            button of 4.10e
          About: Version, Build, App build (options.html:132-152)
     b) NOT shown on the phone: the Sync tuning fields (the phone's
        schedule is fixed by the product: on open, on change, and about
        hourly, D4), "Minimize to tray", "Start Tide with the computer"
        (no tray, no autostart; DC-19 not applicable).
     c) The phone Date & number note "Takes effect the next time Tide
        starts" (options.html:94) stays true; its wording on a phone
        reads "...the next time you open Tide after closing it".
     d) SAVE MODEL (decided in draft): each radio choice applies and is
        stored at once (one set_settings call with the one key); there
        is no Save or Cancel footer. Reason: every phone setting is a
        pick from a short fixed list, so there is nothing to validate
        and no mixed state; back must never lose a choice; DC-20 §4.2
        "Save-all" exists to protect numeric validation, which does not
        occur here. An amendment of DC-20 §4.2 for phone is needed (§8).
        The theme change repaints at once and the system bars follow
        (4.2d).
     e) THEME (D6): only Dark / Light, default Dark, no "follow system"
        entry, no automatic switching, exactly the text of
        options.html:62 "Tide keeps your choice - it never changes on
        its own."
     f) Back returns to the calendar.

4.18 FIRST START, EMPTY STATES, BANNERS

     a) First start, no appointments, no paired device: the calendar
        opens on Month, today selected, with the day list text of
        4.7e. Below it a card (shown only while no device is paired):
        "Your appointments stay on this phone until you pair another
        device." with [Pair a device] (opens Devices & sync) and [Not
        now] (hides the card; the choice is kept on the phone). No
        permission prompt appears at start: notifications are asked at
        the first reminder (4.10e), the camera at the first scan tap
        (4.14).
     b) The three banners above the app bar (index.html:17-23) keep
        their roles and text: service notice (Dismiss), restore
        warning, same-device questions. On a phone each is a full-
        width block under the status bar inset, text wrapping, buttons
        48 dp, never more than 40 % of the screen height (taller text
        scrolls inside the banner). While a banner is shown, content
        below it is still reachable by scrolling the page.
     c) "Editing is off" (restore warning; index.html:39): the line is
        shown in the attention row; New event, Edit and Delete are
        disabled with the same reason text the desktop gives.
     d) New phone (after reinstall): same as a), plus nothing else:
        TD-149 8.2(6) says a new phone starts empty and pairs again.

4.19 ANDROID BACK BUTTON AND GESTURE             (TD-149 4.3 row "Back")

     The Kotlin activity forwards the system back by calling
     window.__tideBack() in the page; the page decides and answers
     true (handled) or false (not handled; a missing answer counts as
     false):

         on back:
           if a bottom sheet or a nested sheet is open:
               close the topmost one            # scope, details, import
           elif a full sheet is open:
               if it is the editor and the form is changed:
                   show "Discard changes?"      # 4.10h
               elif it is Conflicts DETAIL: show Conflicts LIST
               elif it is Paired devices: show Devices & sync
               elif it is the Scan screen: stop scanning, show Devices
               else: close it                   # back to calendar
           elif the drawer is open: close the drawer
           else: report "not handled"           # the shell leaves the app

     Table (screen -> back goes to):
       Calendar (nothing open) .... leaves the app (the app stays in
                                    recent apps; no "press again")
       Drawer ..................... closes the drawer
       Details sheet .............. closes it (calendar)
       Editor ..................... discard question if changed, then
                                    the sheet it was opened from, else
                                    the calendar
       Scope question ............. Cancel (nothing saved)
       Conflicts DETAIL ........... Conflicts LIST
       Conflicts LIST ............. calendar
       Devices & sync ............. calendar
       Scan screen ................ Devices & sync
       Paired devices ............. Devices & sync
       Sync errors ................ calendar
       Options .................... calendar
       Import confirm / result .... Cancel / OK
     - Escape equals back for these same targets (TD-149 4.3), through
       the same function.
     - Opening a screen from the drawer first closes the drawer, so
       back from the screen returns to the calendar, not the drawer.
     - Whether predictive back (Android 13 and newer) is switched on and
       how its animation interacts with the sheets is verify V13.
     - A screen opened from a notification (4.20) is entered with the
       calendar below it, so back always lands on the calendar.

4.20 NOTIFICATIONS: TAP TARGETS                  (WP 7; DC-22; DC-14)

     a) Reminder notification tap: the app opens on the calendar with
        the DETAILS sheet (4.9) of that appointment and occurrence on
        top. If the
        appointment no longer exists, the calendar shows the day of the
        reminder and the muted line "That appointment is no longer
        there." (shown as a snackbar). The tap data must carry the
        event id and the occurrence start time (interface for WP 3 and
        WP 7: tide://open?event=<id>&start=<ms>; verify V14).
     b) "Needs attention" notification (conflicts or sync errors;
        channel low importance, WP 7 step 6) tap: opens the Conflicts
        screen (when it is about conflicts) or the Sync errors screen.
     c) Notification texts are those of DC-22 and the existing
        attention notifier; this contract adds none. No internal ids
        and no technical terms appear (DESIGN.md Don'ts).
     d) The "Reminders" and "Needs attention" channel names are the
        user-visible names in Android settings and must read in plain
        words (WP 7 step 6 uses these two).

4.21 ACCESSIBILITY: TALKBACK ORDER, SEMANTICS

     a) DOM order equals reading order. Calendar screen: banners, menu
        button, period label (a button that opens the month list), Today, Previous, Next,
        attention row, body (week strip or weekday head, the grid or
        the lists), then the New control last (it is placed
        visually at the bottom right by CSS, not by DOM order).
     b) Month grid: role="grid" semantics are NOT required; the cells
        are buttons in DOM order row by row with the names of 4.5e.
        Weekday head letters are aria-hidden; each cell's name already
        carries the weekday.
     c) Sheets: role="dialog" aria-modal="true" with aria-labelledby
        pointing at the sheet title; on open focus moves to the title
        (or the first field of the editor for a NEW appointment only);
        on close focus returns to the control that opened it (as
        scope_question.ts:30-32 does), or to the calendar title when
        that control no longer exists after a redraw
        (returnFocusToGridIfLost, calendar.ts:1215).
     d) Icon-only buttons have aria-label; glyph spans are aria-hidden
        (calendar.ts badge glyph, index.html:35 does this).
     e) State changes are announced: period label (aria-live polite),
        attention counts, Sync now result, import result sheet (role
        "status" for the snackbar).
     f) Targets: 4.3b. Text: 4.3a. Colour not alone: 4.3e.
     g) A TalkBack pass on an emulator with font scale 2.0 is part of
        the definition of done (TD-149 WP 6; TR-18).

4.22 THEME                                       (S16; DC-20 D1; D6)

     Light and Dark as today (html[data-theme], theme.ts). Manual only.
     The phone adds: system bars follow (4.2d); the window background
     before the page loads is the Dark ground (the default), so a Light
     user sees a dark flash at most for the first frame (verify V15;
     the shell reads the cached theme before showing the window if it
     can).

==================================================================
5. SCREEN SKETCHES (40 columns ~ 360 dp)
==================================================================

SK-1  Calendar, Month with coming up (home)                [4.4-4.7]
+--------------------------------------+
| (status bar)                         |
| [=] December         [Today] [<] [>] |
| [Conflicts (2)] [Sync errors (1)]    |
| M   T   W   T   F   S   S            |
| 30  1   2   3   4   5   6            |
|     .       . .                      |
| 7   8   9   10  11  12  13           |
| 14  15  16  17 [18] 19  20           |
|     . .      ..    =                 |
| 21  22  23  24  25  26  27           |
| 28  29  30  31  1   2   3            |
|--------------------------------------|
| Today - Friday 18 December           |
| |09:30 Dentist                  |    |
| |12:00 Team lunch               |    |
| | All day  Library books        |    |
| Tomorrow - Saturday 19 December      |
| |10:00 Market                   |    |
| Wednesday 23 December                |
| |18:30 Dinner with Sam          |    |
|                               ( + )  |
| (navigation bar)                     |
+--------------------------------------+
  [18] today+selected; . timed dot; = whole-day bar. The year is not
  shown in the current year. Swipe changes the month on the grid only.
  Pulling the page down at its top starts a sync.

SK-2  Calendar, Week (list)                                 [4.6]
+--------------------------------------+
| [=] 14 - 20 Dec      [Today] [<] [>] |
| M   T   W   T   F   S   S            |
| 14  15  16  17 [18] 19  20           |
|--------------------------------------|
| Monday 14 December                   |
|   Nothing planned.                   |
| Today - Friday 18 December           |
| |09:30 Dentist                  |    |
| |12:00 Team lunch               |    |
| Tomorrow - Saturday 19 December      |
| |10:00 Market (repeats weekly)  |    |
|                               ( + )  |
+--------------------------------------+

SK-3  Appointment details (bottom sheet)                    [4.9]
+--------------------------------------+
| (calendar dimmed by scrim)           |
|/------------------------------------\|
|                ====                  |
| Dentist                              |
| Fri 18 December, 09:30 - 10:15       |
| Repeats every 6 months               |
| Reminder: 1 hour before              |
| Check-up and cleaning.               |
| [              Edit              ]   |
|  Delete                      Close   |
+--------------------------------------+
  ==== grab handle; drag down to close.

SK-4  Editor (full sheet, keyboard up)                      [4.10]
+--------------------------------------+
| [X]  Edit event               [Save] |
| Title                                |
| [Dentist_____________________]       |
| Description                          |
| [___________________________]       |
| Day  [18/12/2026]                    |
| Whole day                  (o--)     |
| Start [09:30 v]   End [10:15 v]      |
| Repeat                     (--o)     |
|  Repeats [Weekly v]  Every [1]       |
|  (M)(T)(W)(T)(F)(S)(S)               |
|  Until [31/12/2027]                  |
| Remind me   [1 hour before v]  (--o) |
| ------------ keyboard -------------- |
| [Delete]                             |
+--------------------------------------+

SK-5  Scope question (bottom sheet)                         [4.11]
+--------------------------------------+
| Change only this appointment,        |
| or the whole series?                 |
| [ Only this appointment ]            |
| [ Whole series          ]            |
| [ Cancel                ]            |
+--------------------------------------+

SK-6  Drawer                                    [4.4f, 4.4g, 4.15a]
+----------------------------+---------+
| Tide                   [X] |  scrim  |
| Synced with Laptop - 18:02 |         |
| [ Sync now ]               |         |
| VIEW                       |         |
| (o) Month                  |         |
| ( ) Week                   |         |
| CALENDAR DATA              |         |
|  Import calendar file...   |         |
|  Share calendar file...    |         |
| SYNC & SETTINGS            |         |
|  Devices & sync...         |         |
|  Conflicts...              |         |
|  Sync errors...            |         |
|  Options...                |         |
+----------------------------+---------+

SK-7  Conflicts, list then detail                           [4.13]
+--------------------------------------+
| [<] Conflicts                        |
| > Dentist - start time               |
|   Changed on Laptop and this device  |
| > Team lunch - title                 |
+--------------------------------------+
+--------------------------------------+
| [<] Conflict                         |
| Dentist: start time changed twice    |
| This device                          |
| [ Fri 18 Dec, 09:30 ]  changed 17:40 |
| Laptop                               |
| [ Fri 18 Dec, 10:00 ]  changed 17:52 |
| [ Keep this device's ]               |
| [ Keep Laptop's      ]               |
| [ Decide later       ]               |
| Show all details                     |
| > Technical details                  |
+--------------------------------------+

SK-8  Pairing: one area, QR first (and text mode)           [4.14]
+--------------------------------------+
| PAIR ANOTHER DEVICE                  |
| Show this code to your other device, |
| or load a picture of its code.       |
|        +--------------+              |
|        |  [ QR code ] |              |
|        +--------------+              |
| [ Load QR image ]                    |
| [ Use a pairing code instead ]       |
+--------------------------------------+
After [Use a pairing code instead] (text mode):
+--------------------------------------+
| PAIR ANOTHER DEVICE                  |
| [ code text of this device ......]   |
| [ Copy code ]                        |
| [ paste box for the other code ..]   |
| [ Paste from clipboard ]             |
| [ Pair device ]                      |
| [ Use a QR code instead ]            |
+--------------------------------------+

SK-9  Devices & sync                                        [4.14]
+--------------------------------------+
| [<] Devices & sync                   |
| Synced with Laptop - 18:02           |
| [ Sync now ]                         |
| This device: Phone        [Rename]   |
| PAIR ANOTHER DEVICE                  |
|  (one area: QR code, [Load QR image],|
|   [Use a pairing code instead], SK-8)|
| PAIRED DEVICES                       |
|  Laptop    synced 18:02              |
| [ Manage paired devices... ]         |
| RECOVERY                             |
|  Start fresh ...                     |
+--------------------------------------+

SK-10 Scan screen (WP 13) / pairing result       [4.14]
+--------------------------------------+
| [<] Scan code                        |
|  (square camera picture)             |
|        +---------+                   |
|        |         |                   |
|        +---------+                   |
| Point the camera at the code on your |
| other device.                        |
| [ Enter code instead ]               |
+--------------------------------------+
| Paired with Laptop                   |
| Safety number: 12345 67890 ...       |
| Check that Laptop shows the same.    |
| [ Done ]                             |
+--------------------------------------+

SK-11 Paired devices with Unpair open                       [4.14]
+--------------------------------------+
| [<] Paired devices                   |
| Laptop  (id 2ee25c62)                |
| Last sync 18:02                      |
| [Rename] [Unpair]                    |
| Unpair Laptop?                       |
|  Laptop will stop syncing with ...   |
|  You cannot undo this. ...           |
| [ Cancel ]                           |
| [ Unpair Laptop ]                    |
+--------------------------------------+

SK-12 Sync errors                                           [4.15]
+--------------------------------------+
| [<] Sync errors                      |
| Occasionally, an update ... Nothing  |
| has been lost or overwritten.        |
| Active (1)                           |
| Change could not be applied   2 min  |
| From: Laptop - "Team lunch"          |
| > Technical details                  |
| [ Retry ]                            |
| [ Skip this change on this device ]  |
+--------------------------------------+

SK-13 Import: confirm and result                            [4.16]
+--------------------------------------+
| Add appointments from                |
| invite.ics?                          |
| [ Import ]  [ Cancel ]               |
+--------------------------------------+
| Import complete                      |
| New: 3                               |
| Updated: 0                           |
| Unchanged: 1                         |
| [ OK ]                               |
+--------------------------------------+

SK-14 Options                                               [4.17]
+--------------------------------------+
| [<] Options                          |
| LOOK                                 |
|  (o) Dark     ( ) Light              |
| TIME FORMAT                          |
|  (o) 24-hour (13:45)                 |
|  ( ) 12-hour (1:45 PM)               |
| DATE & NUMBER FORMAT                 |
|  (o) System default ...              |
| NOTIFICATIONS                        |
|  (o) On       ( ) Off                |
| REMINDERS                            |
|  Notifications allowed.              |
| ABOUT   Version 0.2.0   Build ...    |
+--------------------------------------+

SK-15 First start (nothing planned, no device paired)       [4.18]
+--------------------------------------+
| [=] December         [Today] [<] [>] |
|  (month grid, no marks)              |
|--------------------------------------|
| Today - Friday 18 December           |
| Nothing planned for Friday 18        |
| December.      [ New event ]         |
| +----------------------------------+ |
| | Your appointments stay on this   | |
| | phone until you pair another     | |
| | device.                          | |
| | [ Pair a device ]  [ Not now ]   | |
| +----------------------------------+ |
|                               ( + )  |
+--------------------------------------+

SK-16 Agenda (Option B, not chosen)                          [4.7f]
+--------------------------------------+
| [=] December 2026 [Month] [Today]    |
| Fri 18 December                      |
| |09:30 Dentist                  |    |
| |12:00 Team lunch               |    |
| Sat 19 December                      |
| |10:00 Market (repeats weekly)  |    |
| Mon 21 December                      |
| | All day  Library books        |    |
|                               ( + )  |
+--------------------------------------+

SK-17 Week timeline (Option A, not chosen)                   [4.6]
+--------------------------------------+
| [=] 14 - 20 Dec, 2026 [Today] [<] [>]|
| M   T   W   T   F   S   S            |
| 14  15  16  17 [18] 19  20           |
| All day: Library books               |
| 09 |                                 |
| 10 | |Dentist 09:30        |         |
| 11 | |                     |         |
| 12 | |Team lunch           |         |
|                               ( + )  |
+--------------------------------------+

==================================================================
6. TESTABLE REQUIREMENTS
==================================================================

Two kinds of test are named. "vitest" = a DOM test with the viewport
set to 360 x 800 (the repo already has DOM tests, e.g. tests/dc14_
conflict_dialog_dom.test.ts). A DOM test has no layout engine: it can
check structure, attributes, text, event wiring and the CSS text; it
cannot measure pixels. Pixel and device behaviour is checked by a named
"emulator" check on an Android 12 and a current emulator (WP 12), with
adb: `adb shell wm size 1080x2400`, `adb shell settings put system
font_scale 2.0`, `adb exec-out screencap -p`, `uiautomator dump` for
bounds and content descriptions.

  TR-1  vitest. PHONE_MQ: the css text contains the one query of 4.1 and
        no other width breakpoint; no desktop rule outside a phone
        query changed except hover wrapping (a snapshot of the desktop
        rules matches the commit before DC-29).
  TR-2  vitest. At 800 x 600 the DOM and the css rules active are those
        of the desktop (toolbar present, no floating control, no
        sheets as full screen): desktop unchanged (D5).
  TR-3  vitest. At 360 x 800 the calendar DOM order is exactly the
        order of 4.21a, the period label is an h1 with aria-live, the
        New control is last in DOM order and has the name "New event".
  TR-4  vitest. Month view: 42 cell buttons; each has the name format of
        4.5e; marks are aria-hidden; a day with 5 appointments shows 3
        marks and "+"; a whole-day mark has a different class (shape)
        than a timed mark; today and selected classes are independent.
        The saved view mode is restored at start.
  TR-5  vitest. Tapping a month cell selects it, restarts the coming-up
        list at that day and opens no dialog (no dblclick path exists
        in phone mode). Coming up: with appointments on days 0, 3 and
        40 from the selected day, the list shows sections 0 and 3 only,
        then "Show the next 30 days"; an empty selected day still has
        its section with "Nothing planned"; headings read "Today - ..."
        and "Tomorrow - ..." for those days. Period label: no year for
        a period in the current year, the year otherwise; the
        accessible name always has the year.
  TR-6  vitest. Day-list row: order whole-day first, then start, then
        end; the repeat description text is present in the row (no
        title= attribute carries information that is not also visible
        text); whole-day row has the solid-accent class.
  TR-7  vitest. Swipe: synthetic touch sequences: dx -80, dy 10 from
        x=100 -> next period; dx +80 -> previous; dx 80, dy 80 -> none;
        start x=10 (inside the 24 dp edge guard) -> none; swipe over
        an input -> none; swipe over the coming-up list or the week
        sections -> the other view, on the chosen side only (4.8e); with a sheet open -> none. After a month
        change from 31 Dec the selected day is 31 Jan; after the next
        change 28 Feb.
  TR-8  vitest. Today button: from another month it shows the current
        month and selects today.
  TR-9  vitest. Details sheet (Option A): tap on a row opens a dialog
        with title, time line, repeat line, reminder line, description
        and the three buttons, Edit first and the only primary; the
        sheet has the grab handle, and a drag down past a quarter of
        its height closes it; Edit opens the editor on the same
        occurrence; Delete on a single event needs two taps and shows
        the existing warning text; Delete on a series asks the scope
        question; Close restores focus to the row.
  TR-10 vitest. Editor at 360 x 800: all fields of 4.10 exist in the
        order given; Save is inside the app bar (not in a footer); the
        weekday toggles have the full day names as accessible names;
        the time boxes have inputmode=numeric; there is no calendar
        selector; with a changed form, the close control shows
        "Discard changes?" and with an unchanged form closes at once.
  TR-11 vitest. Scope sheet: the three buttons are in the order of
        4.11, default focus on "Only this appointment" (or Cancel for
        "end"); the question texts equal scope_question.ts:10-15.
  TR-12 vitest. Back dispatcher: for each row of the table in 4.19,
        calling the dispatcher with that state produces the listed
        outcome (sheet closed, pane changed, "not handled" for the
        bare calendar); Escape calls the same function.
  TR-13 vitest. Conflicts: LIST then DETAIL panes switch by attribute;
        the two Keep buttons have the same class and neither has
        autofocus (DC-14 §4.2); after Keep the next conflict opens;
        the empty text appears when none is left.
  TR-14 vitest. Devices & sync (as amended 2026-12-25/26, see 4.14):
        the scan button (WP 13) exists only when the scanner
        is reported present; the QR block exists only in QR mode while
        an offer is open and has a white background in both themes;
        there is no "Create code" and no "Cancel offer" button; an
        offer that ends while the screen is open is replaced silently;
        a successful pairing renders the result card with the safety
        number.
  TR-15 vitest. Unpair: the panel text equals unpairPanelText (DC-27
        §4.1) and the two buttons are 48 dp class members.
  TR-16 vitest. Options: only Look, Time format, Date & number format,
        Notifications, Reminders, About exist in phone mode; no "follow
        system" control; choosing Light sets data-theme and stores it
        without a Save button; no Sync tuning, tray or autostart field.
  TR-17 vitest. Touch size by css text: every css rule for button,
        [role=button], select, input (non-text), .chip, .day cell and
        row classes in phone mode sets min-height >= 48px and
        min-width >= 48px or is exempt in a listed table; no phone rule
        sets a px font-size; root font-size is 100 %.
  TR-18 emulator. Font scale 2.0, display size default and largest, at
        360 x 800 and 320 x 640: for every screen in sections 4.4-4.17
        a screenshot is taken and `uiautomator dump` shows no node
        wider than the screen, no clipped text node, and all clickable
        bounds at least 48 x 48 dp (exemption: a month-grid day cell at
        320 dp may be narrower than 48 dp, 7 cells must fit; it is at
        least 44 dp wide and stays at least 48 dp high). TalkBack on:
        swipe-through of the
        calendar visits nodes in the order of 4.21a; every sheet takes
        focus on open and returns it on close.
  TR-19 emulator. Back: from each state in the table of 4.19, `adb
        shell input keyevent KEYCODE_BACK` gives the listed outcome;
        from the bare calendar the activity finishes. With the gesture
        navigation setting, an edge swipe at x<24 dp triggers back, not
        a period change (V7, V8).
  TR-20 emulator. System bars: in each theme a screenshot shows the
        status bar equal to the app-bar colour and icons readable; the
        navigation bar equal to the page ground; after switching the
        theme in Options both follow without restart.
  TR-21 emulator. Keyboard: in the editor, focusing Description with
        the keyboard up leaves the field fully visible and the Save
        button visible (uiautomator bounds inside the visible frame).
  TR-22 emulator. Notification tap: with the app closed, a reminder
        notification opens the details sheet of the right occurrence;
        back then shows the calendar; a "Needs attention" tap opens
        Conflicts (or Sync errors); back shows the calendar.
  TR-23 emulator. Open with: an .ics attachment opened from a mail app
        shows the confirm sheet, then the result sheet; Cancel imports
        nothing (event count unchanged); sharing the export reaches
        the share sheet.
  TR-24 emulator (WP 13). Pairing: camera permission
        prompt appears only at the first scan tap, never at start;
        scanning a QR that is not a Tide code shows "That is not a
        Tide pairing code." and goes on; denying the permission shows the paste-code hint (the
        code is pasted, never typed, see 4.14 amendment and DC-05 F.2);
        WP 13 device tests otherwise unchanged.
  TR-25 emulator. Swipe and scroll: a vertical fling in the day list
        never changes the period; a horizontal swipe on the grid does.
  TR-26 vitest. Pull to sync: synthetic touch at scrollTop 0 with dy
        +80, dx 10 calls sync_now once; dy +40 -> none; dy +80 at
        scrollTop 100 -> none; dy +80, dx 80 -> none; a second pull
        while the first sync runs does not call sync_now again; at the
        end the snackbar (role status) shows the current status text.
        The drawer has the View group with Month and Week radio rows;
        choosing Week switches the view, closes the drawer and is
        restored at the next start; no view switch exists on the
        calendar screen.
  TR-27 emulator. Pull to sync on a real device pair: pulling down on
        the phone after a change on the desktop shows the change and a
        snackbar "Synced with <desktop name> - <time>".

==================================================================
7. OUT OF SCOPE
==================================================================

  - Tablets, foldables, widgets, Wear OS, Android Auto (D1; TD-149
    1.3). At 600 dp and wider the desktop layout applies untested.
  - Any change to calendar data, sync, pairing, crypto, reminder
    logic, recurrence rules or conflict semantics.
  - A second calendar or a calendar selector (none exists, S7).
  - Touch drag-and-drop move, long-press menus, home-screen widgets.
  - A "follow system" theme (D6); dynamic (Material You) colours.
  - Translations (the app is English; strings are kept in one place by
    the existing code).
  - Visual design of the app icon and notification icons.
  - Google Play listing, store screenshots.

==================================================================
8. OPEN ITEMS OWNED ELSEWHERE
==================================================================

  OI-1  DC-20: amend §2 (Options as an in-app screen), §3.2 (phone
        categories), §4.2 (immediate apply on phone), D3 (Sync tuning
        hidden on phone). Owner: WP 11.
  OI-2  DC-19: amend: no tray on Android; "Sync now" is an in-app
        control (4.15b).
  OI-3  DC-05 / the Devices contract: whether a displayed pairing code
        sets FLAG_SECURE and keeps the screen awake (V11). The 2026-12-26
        amendment of 4.14 says the code is not treated as a secret
        beyond the offer's life, so no extra guarding is built. The
        camera scan needs no scanner dependency (TD-149 WP 13).
  OI-4  DC-13: wording "Please restart Tide" (main.ts:95) for a phone;
        process model and core_exit event (WP 3).
  OI-5  DC-18 / DC-23: content URIs, share, "Share calendar file"
        wording, the import confirm sheet for intents (4.16b).
  OI-6  DC-22: deep link payload of a reminder (4.20a) and the
        permission texts of 4.10e.
  OI-7  DC-26: refresh on android-resume (4.15f).
  OI-8  DC-28: the "Android phone" suggestion (already in §4.2).
  OI-9  DESIGN.md: add a phone section (root size, 48 dp rule, sheets,
        floating control, system bar colours). DESIGN.md says itself
        that Android "will need its own section".
  OI-10 TD-149 WP 3 interfaces named here: tide://android-insets,
        set_system_bars, window.__tideBack(), tide://android-resume,
        tide://open?event&start, scanner presence flag, text zoom.
  OI-11 The typed code: the code is the text of the QR payload (DC-05
        §5.1). WP 13 step 1 measures its length. If it is too long to
        type by hand, "typed" means pasted (clipboard or shared text);
        this contract's box supports paste and typing equally.

==================================================================
9. DEFERRED ITEMS, WITH TRIGGER CONDITIONS
==================================================================

  DI-1  Tablet layout (two-pane Conflicts, multi-day grid).
        TRIGGER: tablets are put into scope of a later version.
  DI-2  Touch drag to move an appointment.
        TRIGGER: a user report that editing the day and time is too
        slow AND a WebView test shows touch drag works (V10).
  DI-3  Week timeline as a second week mode.
        TRIGGER: users ask for an hourly picture of the week and the
        200 % text readability can be met.
  DI-4  Edge swipe to open the drawer.
        TRIGGER: V7 shows the system back gesture does not collide.
  DI-5  Options split into categories.
        TRIGGER: Options gets more than about ten settings.
  DI-6  Calendar selector in the editor.
        TRIGGER: a multi-calendar contract exists.

==================================================================
10. IMPLEMENTATION-TIME VERIFICATION ITEMS (NOT ASSERTED)
==================================================================

  V1  1 CSS px = 1 dp in the Tauri Android WebView.
  V2  Landscape layout through the (pointer: coarse) clause.
  V3  Whether env(safe-area-inset-*) is filled; else the insets event.
  V4  Keyboard resize versus cover under edge-to-edge.
  V5  Whether WebView text follows the system font scale.
  V6  Whether "remove animations" reaches prefers-reduced-motion.
  V7  Back gesture versus a left-edge drawer swipe (not built).
  V8  Swipe thresholds and the 24 dp edge guard against the gestures.
  V9  <input type="date"> and <select> pickers in the WebView, and
      their date format.
  V10 Whether HTML5 drag events fire from touch (TD-149 4.3: INFERRED
      no). Not relied on.
  V11 FLAG_SECURE and screen-awake while a pairing code is shown.
  V12 (Dropped 2026-12-27: the scan uses no scanner plugin and no
      transparent WebView, see 4.14 CAMERA SCAN.)
  V13 Predictive back (Android 13+) with sheets and the dispatcher.
  V14 Notification tap payload reaches the page before first render.
  V15 First-frame colour for a Light-theme user.

==================================================================
11. DECISIONS
==================================================================

DECIDED (project owner, binding):

  D1  Version 1 is phone only (no tablet, no widgets); portrait-first.
  D2  Minimum Android version is 12 (API 31).
  D3  Pairing works by QR code AND by pasted code (original wording:
      "typed code"; the code is never typed, see the 2026-12-25/26
      amendment of 4.14 and OI-11).
  D4  Background sync about hourly on Wi-Fi, plus on open and on
      change; no permanent notification.
  D5  The desktop layout above the breakpoint stays unchanged.
  D6  Theme is a manual Light / Dark choice; no "follow system"
      default.
  D7  No Google backup; a new phone starts empty and pairs again.
  D8  Settings are set-and-forget, plain manual choices.

OWNER DECISION (project owner, 2026-12-19), verbatim: "as recommended".
Reason: the recommended options were accepted as given; for each, the
reason stated with the question applies. Binding:

  D9  Q1 Home screen. CHOSEN A: the month with a dot per
      appointment, and the chosen day's list underneath. B: a list of
      the coming days first, the month one tap away.      [4.7f]
  D10 Q2 Tapping an appointment. CHOSEN A: a read-only card first
      with Edit and Delete. B: straight into the editor.   [4.9]
  D11 Q3 Where the "New event" button is. CHOSEN A: a round "+"
      at the bottom right. B: a "+ New event" button in the top bar.
                                                          [4.4h]
  D12 Q4 Sync status. A: a line under the title, always. CHOSEN B: in the
      menu, with a dot on the menu button only when
      something needs attention.                          [4.4i]
  D13 Q5 The week. A: one day's hourly timeline with a week strip.
      CHOSEN B: the seven days as a list, each with its
      appointments.                                       [4.6]

OWNER DECISION (project owner, 2026-12-19), verbatim: "as recommended",
after a design review for overview and ease of use. Reason: the owner
values overview on phone apps and wants an intuitive, cosy app.
Binding:

  D29 Q6 Under the month. CHOSEN A: "coming up", the selected day and
      the following days with appointments. B: the selected day only.
                                                          [4.7f]
  D30 Q7 Month/Week choice. CHOSEN A: in the drawer, so the month and
      the list get the room. B: its own row under the app bar. [4.4g]
  D31 Q8 Pull down to sync. CHOSEN A: yes, on the calendar screen.
      B: only Sync now in the drawer.                     [4.15g]

DECIDED IN THIS DRAFT (technical or minor; no owner input needed unless
there is an objection):

  D14 One breakpoint, plus phone-landscape clause (4.1).
  D15 Edge-to-edge page, inset variables from the shell, status bar =
      app bar colour, navigation bar = page ground (4.2).
  D16 Root font 100 %, all text rem, system text size followed, 48 dp
      targets everywhere (4.3).
  D17 Month cells show dots and bars only; the day list shows the text
      (4.5, 4.7).
  D18 Swipe = previous/next period with an edge guard; no edge swipe
      for the drawer; the selected day follows the period (4.8).
  D19 No long press, no hover dependence, no drag; moving = editing
      (4.9, 4.12).
  D20 Editor is a full sheet with Save in the app bar; discard question
      on back with changes (4.10).
  D21 Conflicts: list and detail panes, stacked candidates, equal Keep
      buttons (4.13).
  D22 Devices: stacked cards; QR black on white in both themes; result
      card shows the safety number (4.14).
  D23 In-app "Sync now" button (4.15b).
  D24 Import from an intent asks first; results in a sheet, not a
      native box (4.16).
  D25 Options on the phone apply at once, without Save; sync tuning,
      tray and autostart are not shown (4.17).
  D26 Back dispatcher and table (4.19); notification taps open the
      details sheet, Conflicts or Sync errors with the calendar below
      (4.20).
  D27 First start card "Pair a device" while no device is paired
      (4.18).
  D28 No calendar selector (S7, 4.10f).
  D32 Period label without the year inside the current year (4.4b).
  D33 Day headings "Today - ..." and "Tomorrow - ..." (4.7g).
  D34 Swipe changes the period only on the grid and the week strip
      (4.8b); supersedes D18 where they differ.
  D35 Bottom sheets: grab handle, rounded top, drag-down close (3).
  D36 Details sheet: Edit full width, Delete as a text button (4.9).
