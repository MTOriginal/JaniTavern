# JaniTavern design direction

A desktop control panel for one job: show that the bridge is alive and which bot
SillyTavern will talk to. It is a small piece of furniture on the desktop, not a
dashboard or a marketing page.

## Identity

- **Mood**: tavern ledger. Warm paper, dark ink, one copper accent. Quiet and
  practical, like a well-kept bar tab.
- **Palette**: paper `#f3ede2`, raised paper `#fbf7ef`, ink `#231f1a`, muted ink
  `#6b5f52`, rule `#d8cdbb`, accent copper `#a8451f` (hover `#8c3717`).
- **Type**: Georgia / Iowan Old Style serif for the wordmark and section
  headings (signboard character); Segoe UI / system sans for controls and body
  (readability on Windows); Consolas monospace only for the endpoint URL, port
  and log lines, where fixed width helps copying and scanning.
- **Dials**: ENERGY 1 / RHYTHM 1 / MOTION 1. A calm utility: uniform blocks,
  clear hierarchy, hover and focus states only. No decorative animation.

## Layout

One column, top to bottom, in the order the user needs:

1. **Wordmark + one-line purpose.** No hero, no badges.
2. **Connection.** The primary action (open the JanitorAI window), sign-in
   status, and the detected bot the next prompt will go to.
3. **Endpoint.** The URL SillyTavern uses, port, optional API key, and the
   "apply SillyTavern generation values" switch. Real inputs with a Save button.
4. **Activity.** A scrolling log, newest last, with an honest empty state.

## Decisions

- Warm light theme only: the ledger identity does not benefit from a dark
  variant, and shipping a second theme for a v1 control panel adds surface area
  without a user need.
- Primary button is filled ink with copper on focus; there is one accent moment
  per block at most. Elevation is reserved for the sticky status line, not for
  every control.
- Status is shown as text plus a small square marker that reflects a real state
  (signed out, signed in, server stopped, error). No pulsing, no glow.
- Log lines are monospace because timestamps and paths line up; the rest of the
  UI stays in the serif/sans pairing.
