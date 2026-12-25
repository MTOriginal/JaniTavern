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
   prompt still goes to a brand-new chat with that bot and the chat's persona.
3. If you close the JanitorAI window, reopen it from **Open JanitorAI** in the
   control panel.

Optionally set an API key in the control panel and toggle whether SillyTavern's
temperature and max tokens should be applied to JanitorAI generations, then save.

In SillyTavern: **Chat Completion -> Custom (OpenAI-compatible)**, Base URL
`http://127.0.0.1:7777/v1`, model `janitorai`, API key only if one was set in
JaniTavern.

## How a request is handled

1. `POST /v1/chat/completions` takes the last `user` message from `messages`.
2. The JanitorAI client reads the Supabase session from the embedded browser's
   cookie jar, loads your profile and personas, and creates a new chat for the
   active character.
3. The prompt is saved as a main user message, then submitted to JanitorAI's
   `/generateAlpha` stream with the same request shape the web app uses.
4. Reply text is forwarded as it streams in and returned as a normal or streamed
   completion, then saved to the fresh chat on a best-effort basis. Requests are
   serialized, so concurrent prompts queue.

## Layout

- `src/main.js`, `src/preload.cjs`, `src/ui/` - Electron shell, JanitorAI browser window, status and settings panel
- `src/server/openai.js` - local OpenAI-compatible server (`/v1/models`, `/v1/chat/completions`, `/health`)
- `src/janitor/` - JanitorAI endpoint constants, auth-aware REST/SSE client, request body builder
- `src/bridge.js` - one-prompt-to-one-fresh-chat orchestration
- `test/` - unit tests (`npm test`)

## Status

The core bridge is implemented, unit-tested, and validated against a signed-in
JanitorAI account: chat detection, fresh-chat creation, persona selection, prompt
saving, live streaming from `/generateAlpha`, and saving the bot reply all work
end to end.

Design direction for the control panel lives in `DESIGN.md`.
