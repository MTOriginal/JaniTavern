# JaniTavern

Local desktop bridge that connects SillyTavern to JanitorAI.

JaniTavern runs an OpenAI-compatible endpoint on `http://127.0.0.1:7777/v1` that
SillyTavern uses as a Custom (OpenAI-compatible) Chat Completion source. For every
request, JaniTavern starts a fresh chat with the JanitorAI bot whose chat you have
open, sends the newest SillyTavern user message, streams the reply, and returns it
in OpenAI format.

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

Optionally set an API key in the control panel and toggle whether SillyTavern's
temperature and max tokens should be applied to JanitorAI generations, then save.
The **JaniTavern Extra** SillyTavern extension can also enable this sync and change
temperature / max tokens from its own settings through the local-only
`/jani/generation-settings` endpoint, so the desktop control panel does not need
to be edited by hand.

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

## How a request is handled

1. `POST /v1/chat/completions` takes the last `user` message from `messages`.
2. The JanitorAI client reads the Supabase session from the embedded browser's
   cookie jar, loads your profile and personas, reads the persona currently
   selected in the open JanitorAI chat, and creates a new chat for the active
   character with that persona. The persona picker in JanitorAI only changes
   page state, so it is read from the page for every request instead of trusting
   the chat's saved persona.
3. The prompt is saved as a main user message, then submitted to JanitorAI's
   `/generateAlpha` stream with the same request shape the web app uses.
4. Reply text is forwarded as it streams in and returned as a normal or streamed
   completion, then saved to the fresh chat on a best-effort basis. Requests are
   serialized, so concurrent prompts queue.

## Layout

- `src/main.js`, `src/preload.cjs`, `src/ui/` - Electron shell, JanitorAI browser window, status and settings panel
- `src/server/openai.js` - local OpenAI-compatible server (`/v1/models`, `/v1/chat/completions`, `/health`, and the local-only `/jani/generation-settings` settings endpoint)
- `src/janitor/` - JanitorAI endpoint constants, auth-aware REST/SSE client, request body builder
- `src/bridge.js` - one-prompt-to-one-fresh-chat orchestration
- `src/network.js` - local IPv4 address discovery for LAN Base URLs
- `test/` - unit tests (`npm test`)

## Status

The core bridge is implemented, unit-tested, and validated against a signed-in
JanitorAI account: chat detection, fresh-chat creation, persona selection
(including switching the persona in the open chat without touching the saved
chat), prompt saving, live streaming from `/generateAlpha`, saving the bot reply,
and requesting the endpoint through a LAN address all work end to end.

Design direction for the control panel lives in `DESIGN.md`.
