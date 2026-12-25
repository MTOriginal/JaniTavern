# JaniTavern design direction

A desktop control panel for one job: show that the bridge is alive, which bot
SillyTavern will talk to, and what the last prompts and JanitorAI generation
values actually were. It is a small piece of furniture on the desktop, not a
dashboard or a marketing page.

## Identity

- **Mood**: tavern ledger. Warm paper, dark ink, one copper accent. Quiet and
  practical, like a well-kept bar tab.
- **Palette**: paper `#f3ede2`, raised paper `#fbf7ef`, ink `#231f1a`, muted ink
  `#6b5f52`, rule `#d8cdbb`, accent copper `#a8451f` (hover `#8c3717`). Status
  colors: ok `#3d6b45`, warning `#a8451f`, error `#9b2c1f`, idle `#857a6c`.
- **Type**: Georgia / Iowan Old Style serif for the wordmark and section
  headings (signboard character); Segoe UI / system sans for controls and body
  (readability on Windows); Consolas monospace only for the endpoint URL, port,
  prompt and reply transcripts, log lines, and timestamps, where fixed width
  helps copying and scanning. Console details use the sans face so labels and
  values read as ledger fields rather than code.
- **Dials**: ENERGY 1 / RHYTHM 1 / MOTION 1. A calm utility: uniform blocks,
  clear hierarchy, hover and focus states only. No decorative animation.

## Layout

One column, top to bottom, in the order the user needs:

1. **Wordmark + one-line purpose.** No hero, no badges.
2. **Connection.** The primary action (open the JanitorAI window), sign-in
   status, and the detected bot the next prompt will go to.
3. **Generation.** JanitorAI account values read back from the live account,
   SillyTavern sync state, and the effective values from the last generation.
   Each row is a real state with a square marker, not an estimate.
4. **Endpoint.** The URL SillyTavern uses, port, optional API key, the "apply
   SillyTavern generation values" switch, and the LAN addresses when enabled.
   Real inputs with a Save button.
5. **Console.** Prompt and reply transcripts, helper requests and results,
   settings sync attempts, errors, and effective JanitorAI generation values.
   Copy all and Clear actions sit beside the heading. The empty state says what
   fills it. Long text scrolls inside its block so the page does not grow without
   bound; details use a two-column ledger grid that falls back to one column at
   narrow widths. Tags and details are normal-weight ink or muted ink, with
   status color used only where a real state exists.
6. **Activity.** A scrolling log, newest last, with an honest empty state.

## Decisions

- Warm light theme only: the ledger identity does not benefit from a dark
  variant, and shipping a second theme for a v1 control panel adds surface area
  without a user need.
- Primary button is filled ink with copper on focus; there is one accent moment
  per block at most. Elevation is reserved for the fixed status markers, not for
  every control.
- Status is shown as text plus a small square marker that reflects a real state
  (signed out, signed in, server stopped, error). No pulsing, no glow.
- Log lines are monospace because timestamps and paths line up; the rest of the
  UI stays in the serif/sans pairing.
- Console transcripts are monospace because users copy and compare them, while
  their metadata uses sans to separate the readable message from the ledger
  fields around it. Prompts and replies sit on inset paper with a rule border,
  no shadow, because they are records to read, not cards to elevate.
- No icons in the control panel. The text labels are short and specific, so
  glyphs would add decoration without meaning.
