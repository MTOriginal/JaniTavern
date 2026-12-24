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

In the JaniTavern window:

1. Choose **Open JanitorAI**, complete the Cloudflare check, and sign in.
2. Open any character chat. JaniTavern picks up that bot as the active target; each
   prompt still goes to a brand-new chat with that bot and the chat's persona.
3. Optionally set an API key and toggle whether SillyTavern's temperature and max
   tokens should be applied to JanitorAI generations, then save.

In SillyTavern: **Chat Completion -> Custom (OpenAI-compatible)**, Base URL
`http://127.0.0.1:7777/v1`, model `janitorai`, API key only if one was set in
JaniTavern.

## How a request is handled

1. `POST /v1/chat/completions` takes the last `user` message from `messages`.
2. The JanitorAI client reads the Supabase session from the embedded browser,
   loads your profile and personas, and creates a new chat for the active character.
3. The prompt is saved as a main user message, then submitted to JanitorAI's
   `/generateAlpha` stream with the same request shape the web app uses.
4. The reply is returned as a normal or streamed completion and saved to the fresh
   chat on a best-effort basis. Requests are serialized, so concurrent prompts queue.

## Layout

- `src/main.js`, `src/preload.cjs`, `src/ui/` - Electron shell, JanitorAI browser window, status and settings panel
- `src/server/openai.js` - local OpenAI-compatible server (`/v1/models`, `/v1/chat/completions`, `/health`)
- `src/janitor/` - JanitorAI endpoint constants, auth-aware REST/SSE client, request body builder
- `src/bridge.js` - one-prompt-to-one-fresh-chat orchestration
- `test/` - unit tests (`npm test`)

## Status

Core bridge is implemented and covered by unit tests. Live validation against an
authenticated JanitorAI session (Cloudflare check, login, chat detection, and a real
generation) is the next step.

Design direction for the control panel lives in `DESIGN.md`.
