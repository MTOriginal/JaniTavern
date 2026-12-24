# JaniTavern

Local desktop bridge that connects SillyTavern to JanitorAI.

JaniTavern runs an OpenAI-compatible endpoint on `http://127.0.0.1:7777/v1` that
SillyTavern can use as a Custom (OpenAI-compatible) Chat Completion source. When
SillyTavern sends a prompt, JaniTavern opens a fresh chat with the selected
JanitorAI character/persona, submits the prompt, waits for the reply, and returns
it in OpenAI format.

## Status

Early research / design stage. Nothing is implemented yet.

## Planned layout

- `app/` – Electron desktop shell (login window, status, settings, packaging)
- `server/` – local OpenAI-compatible HTTP server (`/v1/models`, `/v1/chat/completions`)
- `janitor/` – JanitorAI API client (auth token, chats, generateAlpha SSE)

## SillyTavern connection

1. Open JaniTavern.
2. Log in to JanitorAI in the embedded browser and open a character chat.
3. In SillyTavern: Chat Completion → Custom (OpenAI-compatible).
4. Base URL: `http://127.0.0.1:7777/v1` (API key only if enabled in JaniTavern).
