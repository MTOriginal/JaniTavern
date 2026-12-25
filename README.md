# JaniTavern

Local desktop bridge that connects SillyTavern to JanitorAI.

JaniTavern runs an OpenAI-compatible endpoint on `http://127.0.0.1:7777/v1` that
SillyTavern uses as a Custom (OpenAI-compatible) Chat Completion source. For every
normal request, JaniTavern starts a fresh chat with the JanitorAI bot whose chat
you have open, sends the newest SillyTavern user message, streams the reply, and
returns it in OpenAI format.

## Run

Requires Node.js 22.12 or newer.

```sh
npm install
npm start
```

The JanitorAI window opens with the app. In it:

1. Complete the Cloudflare check and sign in if you have not already.
2. Open any character chat. JaniTavern picks up that bot as the active target; each
   prompt still goes to a brand-new chat with that bot. The persona is read from
   the JanitorAI chat page at the moment you send a prompt, so picking a different
   persona in the JanitorAI composer applies to the next SillyTavern request.
3. If you close the JanitorAI window, reopen it from **Open JanitorAI** in the
   control panel.

In SillyTavern: **Chat Completion -> Custom (OpenAI-compatible)**, Base URL
`http://127.0.0.1:7777/v1`, model `janitorai`, API key only if one was set in
JaniTavern.

### Use from a phone or another computer

Tick **Allow connections from other devices on my local network** and save. The
server restarts on `0.0.0.0`, and the control panel lists the Base URLs to use
from your phone, for example `http://192.168.1.3:7777/v1`. If the phone cannot
connect, allow JaniTavern through the computer's firewall for private networks.

Enabling this exposes the endpoint to everyone on your network. Set an API key
in JaniTavern and enter the same key in SillyTavern before enabling it on a
network you do not fully trust, and turn it off when you are done.

## Generation settings

JaniTavern reads your live JanitorAI profile (`/hampter/profiles/mine`) before each
request and keeps the full `generation_settings` object as the base for
`/generateAlpha`, including context length, top-p, top-k, penalties, and the other
fields the JanitorAI web app sends. JaniTavern's own defaults are used only when
the profile does not provide a field.

- With **Apply temperature and max tokens from each SillyTavern request** off,
  JanitorAI profile values are used as they are.
- With it on, each SillyTavern chat completion can send `temperature` and
  `max_tokens`. JaniTavern stores them and puts them into the JanitorAI request
  for that chat. Values saved by the SillyTavern extension also act as the
  fallback when a request does not include its own values.
- The **JaniTavern Extra** extension adds **Temperature** and **Max response
  tokens** controls under **Extensions -> JaniTavern Extra**. Changes are written
  to SillyTavern's chat completion settings and pushed to the local-only
  `/jani/generation-settings` endpoint. JaniTavern applies them to the signed-in
  JanitorAI account through the open page's user store when available, with a
  `PATCH /hampter/api-settings` fallback, then reads back the effective values
  and returns them to the extension and the console.
- If the JanitorAI account update fails, `/jani/generation-settings` returns HTTP
  502 with code `JANITOR_SYNC_FAILED` and a message naming the cause. Normal chat
  requests through JaniTavern still carry the saved values because they are
  attached to each request. Page helpers use the JanitorAI account values, so
  they keep the old values until a sync succeeds. The extension shows the failure
  and keeps a **Sync now** button for retrying.

## Prompt helpers

The **JaniTavern Extra** extension adds two buttons under SillyTavern's message
box: **Enhance my draft** and **Write something for me**. They do not call
SillyTavern's prompt generator, do not create a normal fresh chat, and do not
change SillyTavern's prompt settings or chat messages.

Instead, the extension sends the message box text to the local-only
`POST /jani/helper` endpoint with `{ "action": "enhance" | "write", "draft": "..." }`.
JaniTavern drives the open JanitorAI character chat page:

1. Put the draft text into the JanitorAI composer through the native textarea
   setter and an `InputEvent`.
2. Open the real JanitorAI **Commands** menu and click **Enhance my draft** or
   **Write something for me**.
3. Wait for the helper review state, click the real **Keep** button, and read the
   kept text from the JanitorAI composer.
4. Return the kept text to the extension, which puts it into SillyTavern's message
   box only if the message box did not change while the helper was running.

If the helper times out, is cancelled, or fails before review, JaniTavern stops
the helper when possible, clicks **Discard** if it is available, and restores the
original JanitorAI composer text. Helpers require the JaniTavern window to be
open with a signed-in JanitorAI character chat ready. They are serialized with
normal chat requests so only one JanitorAI page action runs at a time.

## Console

The control panel includes a console for the current session:

- Prompts sent to JanitorAI and replies received, including reasoning when
  JanitorAI returns it.
- Helper requests and the kept helper result.
- Generation settings sync attempts and errors.
- Effective JanitorAI temperature, max tokens, and context length for each reply
  or helper result, plus where each value came from: JanitorAI profile,
  SillyTavern sync, SillyTavern request override, JanitorAI page, or defaults.
- **Copy all** copies a readable transcript. **Clear** empties the in-memory list.

Entries are kept in memory only, capped at 80, and redacted before storage.
Bearer and Basic credentials, JWT-shaped tokens, API-key-shaped strings, and named
secrets such as `authorization`, `cookie`, `apiKey`, `openAIKey`, and
`reverseProxyKey` are replaced with `[redacted]`. Prompts and replies themselves
are shown as text, so avoid pasting unrelated secrets into SillyTavern.

## How a normal request is handled

1. `POST /v1/chat/completions` takes the last `user` message from `messages`.
2. The JanitorAI client reads the Supabase session from the embedded browser's
   cookie jar or page storage, loads your profile and personas, reads the persona
   currently selected in the open JanitorAI chat, and creates a new chat for the
   active character with that persona. The persona picker in JanitorAI only
   changes page state, so it is read from the page for every request instead of
   trusting the chat's saved persona.
3. The prompt is saved as a main user message, then submitted to JanitorAI's
   `/generateAlpha` stream with the effective generation settings and the same
   request shape the web app uses.
4. Reply text is forwarded as it streams in and returned as a normal or streamed
   completion, then saved to the fresh chat on a best-effort basis. Requests and
   prompt helpers are serialized through one queue.

## Layout

- `src/main.js`, `src/preload.cjs`, `src/ui/` - Electron shell, JanitorAI window
  tracking, page helpers, settings sync, console store, and control panel
- `src/server/openai.js` - local server: `/v1/models`, `/v1/chat/completions`,
  `/health`, local-only `/jani/generation-settings`, and local-only `/jani/helper`
- `src/console.js`, `src/lib/redact.js` - in-memory console entries, text clipping,
  and secret redaction
- `src/janitor/` - JanitorAI endpoint constants, auth-aware REST/SSE client,
  request body builder
- `src/bridge.js` - one-prompt-to-one-fresh-chat orchestration and effective
  generation metadata
- `src/network.js` - local IPv4 address discovery for LAN Base URLs
- `test/` - unit tests (`npm test`)
- The SillyTavern extension lives in its own repository:
  `https://github.com/MTOriginal/JaniTavern-Extra`

## Status

The core bridge is implemented, unit-tested, and validated against a signed-in
JanitorAI account: chat detection, fresh-chat creation, persona selection
(including switching the persona in the open chat without touching the saved
chat), prompt saving, live streaming from `/generateAlpha`, saving the bot reply,
generation settings sync and readback, real-page prompt helpers with Keep, console
capture and redaction, and requesting the endpoint through a LAN address all work
end to end.

Design direction for the control panel lives in `DESIGN.md`.
