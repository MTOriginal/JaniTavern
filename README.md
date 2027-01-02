<p align="center">
  <img src="src/ui/icon.png" width="120" alt="JaniTavern logo" />
</p>

# JaniTavern

A Windows desktop bridge that connects [SillyTavern](https://github.com/SillyTavern/SillyTavern) to [JanitorAI](https://janitorai.com).

JaniTavern runs an OpenAI-compatible endpoint on `http://127.0.0.1:7777/v1`. SillyTavern uses it as a **Custom (OpenAI-compatible)** chat completion source. By default, for every request, JaniTavern takes the newest user message, starts a fresh chat with the JanitorAI bot whose chat you have open, returns the reply to SillyTavern in OpenAI format, and saves the reply in the new chat. In **Settings**, you can instead send each prompt in the JanitorAI chat that is already open, keep new chats without moving the JanitorAI window to them, turn on **Send SillyTavern Whole Prompt** to send the full prompt and messages from SillyTavern instead of only the newest user message, or set **Response length** to **Standard** or **Shorter** to match JanitorAI's Provider setting.

It also embeds a JanitorAI window so sign-in, cookies, and the active character chat are handled on your own machine. Links and buttons in that window that would open a new tab or browser window navigate the same JanitorAI window instead, so the active chat target and **Open New Chat** tracking stay in sync. No JanitorAI credentials are stored in the repository or sent anywhere except JanitorAI.

Made by [MTOriginal](https://github.com/MTOriginal).

## Requirements

- Windows 10 or 11 (x64)
- A JanitorAI account
- [SillyTavern](https://github.com/SillyTavern/SillyTavern) with chat completion configured
- Optional, for running from source: Node.js 22 or newer

## Install and run

### Prebuilt Windows builds

Build outputs are produced by `npm run dist:win` (see [Building](#building)):

| File | Use |
| --- | --- |
| `dist/JaniTavern-Setup-<version>.exe` | Installer. Installs JaniTavern per user with Start Menu and desktop shortcuts. |
| `dist/JaniTavern-Portable-<version>.exe` | Portable executable. Run it from anywhere; settings still live under `%APPDATA%\JaniTavern`. |
| `dist/JaniTavern-<version>-win-x64.zip` | Zipped unpacked app. Extract and run `JaniTavern.exe`. |

### From source

```sh
npm install
npm start
```

## First run

1. The JanitorAI window opens together with the JaniTavern control panel.
2. In the JanitorAI window, complete the Cloudflare check and sign in to your account if needed.
3. Open any character chat. JaniTavern uses that chat's bot as the active target. By default, each SillyTavern prompt starts a **brand-new** chat with that bot, and the JanitorAI window switches to that new chat after the reply is saved.
4. Leave the JanitorAI window open. If you close it, click **Open JanitorAI** in the control panel to reopen it.
5. Click **Settings** to change chat behavior: turn off **Start a new JanitorAI chat for every prompt** to send prompts through the open chat instead, turn off **Switch the JanitorAI window to each new chat** to save replies to new chats while leaving the JanitorAI window where it is, turn on **Send SillyTavern Whole Prompt** to send all messages SillyTavern builds (main prompt, world info, persona, character fields, scenario, examples, history, and instructions) instead of only the latest user message, or choose **Response length** (**Standard** or **Shorter**).

In SillyTavern:

1. Open **Chat Completion** and choose **Custom (OpenAI-compatible)**.
2. Set **Base URL** to `http://127.0.0.1:7777/v1` (or the LAN URL from JaniTavern if you enabled LAN mode).
3. Set the model name to `janitorai`.
4. Enter an API key only if you configured one in JaniTavern. If JaniTavern's key field is empty, any placeholder works.
5. If you use the companion extension from another device, also enter the optional JaniTavern API key under **Extensions -> JaniTavern Extra** and make sure LAN mode is on in JaniTavern.

## How JaniTavern talks to JanitorAI

### Normal chat completions

1. `POST /v1/chat/completions` extracts the last `user` message from `messages`. With **Send SillyTavern Whole Prompt** on, it instead serializes every non-empty message in `messages` with its role (`[System]`, `[User]`, `[Assistant]`, and any name) into one prompt so the main prompt, world info, persona, character fields, scenario, examples, chat history, and instructions all reach JanitorAI together.
2. JaniTavern reads the Supabase session from its embedded JanitorAI window's cookie jar or page storage, loads your profile and personas, and reads the persona selected in the open JanitorAI chat page. When JaniTavern Extra's **Persona Management** tab has synced personas, its selected persona is authoritative for new chats: the extension pushes the current SillyTavern chat's linked JanitorAI persona through `POST /jani/personas/select`, with a matching JanitorAI chat ID when the chat is linked and `null` for a default new-chat persona.
3. It creates a new chat for the active character with the selected persona, saves the prompt as a user message, and submits JanitorAI's `/generateAlpha` request using the same body shape as the JanitorAI web app.
4. Streamed reply text (and reasoning, when present) is forwarded as it arrives and returned as a standard OpenAI streamed or non-streamed completion. The bot reply is saved to the fresh chat on a best-effort basis.
5. By default, once the new chat has been created, the JanitorAI window navigates to it so the latest exchange is on screen and available to the **Write** helper. This still happens when a reply is cancelled mid-stream or fails before it can be saved. With **Switch the JanitorAI window to each new chat** off, the reply is still saved to the new chat, but the JanitorAI window stays on the chat that was open and only logs the new chat ID.
6. Requests are serialized: one prompt or page helper runs at a time.

The persona picker in JanitorAI changes page state, so JaniTavern reads it again whenever no Extra persona selection is active, and adopts live composer changes on a chat where Extra applied its selection. To use a different persona for new chats while Persona Management is syncing, switch persona in SillyTavern or import and link the persona in Persona Management; otherwise switch it in the open JanitorAI window.

### Open-chat mode

When **Start a new JanitorAI chat for every prompt** is off, JaniTavern does not create a new chat or call the REST generation endpoints. Instead, it drives the real JanitorAI page that is open:

1. For a new prompt, it writes the selected prompt (the newest user message by default, or the whole serialized SillyTavern prompt when **Send SillyTavern Whole Prompt** is on) into the JanitorAI composer and clicks the page's **Send** button.
2. To regenerate or swipe, open the **JTavern** menu next to the SillyTavern message box and choose **Swipe**. The extension first arms one swipe through `POST /jani/regenerate`, then asks SillyTavern to generate a new swipe. On the next open-chat completion JaniTavern does not resend the user message; it clicks JanitorAI's **Regenerate last answer** button when the reply is waiting on the last user message, or advances to the end of the reply alternatives and clicks the next-reply swipe button when a bot reply is already present. The **<** and **>** arrows at the bottom-left of the latest SillyTavern reply move between existing swipes: they call `POST /jani/swipe` with `previous` or `next` while SillyTavern switches to the matching existing swipe. JaniTavern clicks the matching arrow in the open chat only when the target reply alternative already exists; **>** on the last SillyTavern swipe runs the same flow as the menu **Swipe** action and generates a new swipe. On the initial greeting before any user message, the same arrows move between JanitorAI's alternate greetings (its first-message carousel) and SillyTavern's first-message swipes together.
3. To extend the last reply, choose **Continue** in the **JTavern** menu. The extension arms one continuation through `POST /jani/continue` and asks SillyTavern to continue the last reply. On the next open-chat completion JaniTavern clicks JanitorAI's **Continue** control on the latest bot message and streams only the newly appended text back to SillyTavern.
4. Synced messages after the initial greeting show per-message **Live Edit**, **Live Delete**, and **Live Fork** buttons (Live Delete only on user messages). **Live Edit** opens SillyTavern's own message editor for that exact message. When you confirm the edit with SillyTavern's check mark, the extension sends the edited text, original text, active swipe index, role, chat ID, and synced JanitorAI message ID to `POST /jani/edit`; JaniTavern finds the matching message and alternative in the open chat, switches to that alternative if needed, opens its editor, replaces the text, and confirms with the green tick. **Live Delete** asks one simple confirmation question, then sends the synced user message target to `POST /jani/delete`, which scrolls the matching message into view, hovers it, clicks its **Delete** button, and confirms the **Delete Message** dialog; JanitorAI deletes that message and everything after it, and the extension removes the matching SillyTavern messages and sync records too. **Live Fork** runs without confirmation and sends the target to `POST /jani/fork`, which scrolls the message into view, hovers it, opens its **More actions** menu, and clicks **Fork into new chat**; the extension also creates and opens a SillyTavern branch with the selected swipe preserved. Unsynced messages cannot use these actions, and the initial greeting has no action bar because JanitorAI cannot match it safely. A trailing user message with no character reply after it (for example after a failed or empty generation) shows **Regenerate**, which uses a one-shot `POST /jani/regenerate` arm so JaniTavern clicks JanitorAI's **Regenerate last answer** control under that user message; the extension also removes blank or `...` placeholder messages left when a JaniTavern generation fails, stops, or returns no text, without deleting existing reply text or earlier swipes.
5. Repeated SillyTavern requests without the explicit **Swipe** action are treated as normal open-chat prompts, never as automatic swipes.
6. It watches the page while JanitorAI generates, following either the new bot reply, the newly generated alternative, or the appended continuation as its text streams in and checking for the stop button, errors, and navigation to another chat.
7. As the reply streams, JaniTavern forwards the visible text to SillyTavern in real time in OpenAI format, holding back reasoning blocks and partial thinking tags. When JanitorAI finishes, it returns any remaining visible text and the finish event. The reply is already saved in the open chat by the JanitorAI page itself.

Open-chat mode uses the live JanitorAI page settings for generation. Temperature and max tokens sent by SillyTavern are shown in the Console but are not applied to the page request; use **Apply temperature and max tokens from each SillyTavern request** with the companion extension's generation sync to change the account/page values. **Response length** is set by JaniTavern's own setting (synced to the JanitorAI account and page), not by SillyTavern's request. Long replies are allowed to run for up to 30 minutes before JaniTavern gives up. The **Switch the JanitorAI window to each new chat** option does not apply in this mode, and the JanitorAI window must be open on a signed-in character chat.

### Context limit

JaniTavern shows the real JanitorAI context window derived from your account plan:

- **Free**: `9001` tokens
- **janitor+**: `45005` tokens (5× Free)

Plan detection checks the profile's `entitlements` for `premium_chat` and also honors an active or grace-period `subscription`. The value is shown in the **Generation** section and in details sent to the Console. The `context_length` field inside JanitorAI's profile generation settings is the proxy-side setting used by the request body; it is not the JanitorAI context limit shown on the website.

### Generation settings sync

JaniTavern reads your live JanitorAI profile (`/hampter/profiles/mine`) before each request and merges its `generation_settings` with JaniTavern's defaults. Temperature and max tokens can be controlled in two ways:

- **Apply temperature and max tokens from each SillyTavern request** off: JanitorAI profile values are used as they are.
- **Apply temperature and max tokens from each SillyTavern request** on: `temperature` and `max_tokens` sent by SillyTavern for a request override the profile for that request. Saved values from the extension act as fallback when a request does not carry its own.

The companion extension, [JaniTavern Extra](https://github.com/MTOriginal/JaniTavern-Extra), adds **Temperature** and **Max response tokens** controls under **Extensions -> JaniTavern Extra**. It writes them to SillyTavern's chat completion settings and pushes them to JaniTavern's `POST /jani/generation-settings` endpoint. JaniTavern applies the change to the signed-in account through the open page's user store when available, with a `PATCH /hampter/api-settings` fallback, then reads back the effective values and returns them to the extension and the Console.

If the account update fails, the endpoint returns HTTP 502 with code `JANITOR_SYNC_FAILED`. Normal chat requests through JaniTavern still carry the saved values directly; page helpers keep using the account values until a sync succeeds. Use **Sync now** in the extension to retry.

**Response length** is a JaniTavern boolean setting (`shortResponses`, default `false`) rather than a per-request SillyTavern override. **Standard** (`false`) uses normal replies and **Shorter** (`true`) asks JanitorAI for shorter replies. It mirrors JanitorAI's `generation_settings.enable_short_responses` and is sent on new-chat requests even when request-based temperature/max-token overrides are off. Choose it in JaniTavern's **Settings** or in JaniTavern Extra's **JaniTavern settings** group. Changing it in Settings triggers a background sync to the signed-in JanitorAI account, and `POST /jani/app-settings` syncs `shortResponses` changes as well, logging a failure without undoing the saved local value. `GET` and `POST /jani/generation-settings` also expose and accept an optional boolean `shortResponses`, and `GET` includes `shortResponses` and effective response length.

### Settings from JaniTavern Extra

The companion extension's **JaniTavern settings** group reads and updates the running app's **Chat behavior** and **Response length** settings through `GET` and `POST /jani/app-settings`:

- **Start a new JanitorAI chat for every prompt** (`sendNewChat`)
- **Send SillyTavern Whole Prompt** (`sendWholePrompt`)
- **Switch the JanitorAI window to each new chat** (`redirectToNewChat`)
- **Response length** (`shortResponses`: **Standard** or **Shorter**)

Changes are validated, saved to `settings.json` immediately, logged in the Console, and broadcast to JaniTavern's Settings dialog and status summary. A changed `shortResponses` value is also synced to the JanitorAI account; if that sync fails, the local setting still saves and is returned successfully, with a warning in the Console. Connection settings (`port`, `apiKey`, `allowLan`) and the request temperature/max-token override toggle (`syncGenerationSettings`) stay in JaniTavern's own Settings and are rejected by the endpoint with HTTP 400 and code `PROTECTED_SETTING`. The endpoint uses the same access checks as the other `/jani/*` endpoints: requests from another device need LAN mode on (HTTP 403 `LOCAL_ONLY` otherwise) and the API key when set (HTTP 401 `invalid_api_key`).

### JTavern menu and prompt helpers

JaniTavern Extra adds a **JTavern** button next to SillyTavern's message box with a **Chat Management** button beside it. **JTavern** opens a compact vertical menu with **Open New Chat**, **Open Chat Page**, and **Import Current Chat** above a divider, then **Enhance**, **Write**, **Swipe**, and **Continue**, plus a trailing-user **Regenerate** button, per-message **Live Edit**, **Live Delete**, and **Live Fork** buttons on synced messages after the initial greeting, and synced **<** / **>** swipe arrows with a position counter below the latest reply:

- **Open New Chat** calls `POST /jani/new-chat`, which creates a new JanitorAI chat for the current character and persona, updates the active target, and switches the JanitorAI window to it regardless of the **Switch the JanitorAI window to each new chat** setting. SillyTavern also starts a new chat for the selected character.
- **Open Chat Page** calls `POST /jani/open-chat` with the synced JanitorAI character ID. JaniTavern lists that character's chats and picks the latest by `updatedAt`/`createdAt`; if the character has no JanitorAI chats yet, it creates a new chat for the character with the current persona and returns `created: true` (otherwise `created: false`). It then updates the active target, focuses or reopens the JanitorAI window, and navigates it to `/chats/<id>`. It works regardless of open-chat mode and requires a single synced SillyTavern character.
- **Import Current Chat** calls `POST /jani/import-current-chat`, which reads the open JanitorAI chat, exports an HTML transcript, and converts it into SillyTavern's JSON chat format with reply and greeting alternatives preserved as swipes. The extension builds a native SillyTavern JSONL chat with `swipes` and `swipe_id` fields, imports it through SillyTavern's `/api/chats/import` endpoint (`file_type=jsonl`) for the selected character, and opens the resulting chat on the active swipe.
- **Enhance** sends the message box text to JaniTavern's `POST /jani/helper` endpoint, which uses JanitorAI's **Enhance my draft** action in the open JanitorAI character chat.
- **Write** does the same with JanitorAI's **Write something for me** action, using the message box text as the note.
- **Swipe** arms `POST /jani/regenerate` and starts a new SillyTavern swipe, so JaniTavern clicks JanitorAI's regenerate/next-alternative control and streams the new reply back into SillyTavern.
- **<** / **>** swipe arrows at the bottom-left of the latest character reply show a counter such as `1/2` and move SillyTavern and the open JanitorAI chat between existing reply alternatives together through `POST /jani/swipe` (`{ "direction": "previous" }` or `{ "direction": "next" }`). On the initial greeting, the arrows move between JanitorAI's alternate greetings and SillyTavern's first-message swipes together. Clicking **>** at the last SillyTavern swipe runs the same flow as **Swipe** instead of navigating. `POST /jani/swipe` rejects `previous` on the first alternative and `next` on the last, requires open-chat mode (HTTP 409 `OPEN_CHAT_DISABLED` otherwise), and returns the new `index` and `total`.
- **Continue** arms `POST /jani/continue` and asks SillyTavern to continue the last reply, so JaniTavern clicks JanitorAI's **Continue** control and streams only the appended text into the same SillyTavern message.
- **Live Edit** opens SillyTavern's editor for that exact message. Confirming with SillyTavern's check mark sends the edited text, original text, active swipe index, chat ID, message ID, and role to `POST /jani/edit`, so JaniTavern finds the matching JanitorAI message and alternative, switches to it if needed, edits it, and confirms with the green check mark. The action bar is hidden and blocked on the initial greeting because JanitorAI cannot edit first messages; it works on later synced user and character messages.
- **Regenerate** appears on the last user message when no character reply follows it and calls `POST /jani/regenerate` before running SillyTavern's regenerate flow. It lets JaniTavern click JanitorAI's **Regenerate last answer** control under that trailing user message and return the new reply as a character message; it works even when the message is not synced and is intended for retrying failed, stopped, or empty replies.
- **Live Delete** appears only on synced user messages, asks "Are you sure you want to delete this message?" with **Delete** and **Cancel**, and calls `POST /jani/delete`. JaniTavern scrolls the matching JanitorAI message into view, hovers it, clicks its **Delete** button, and confirms the **Delete Message** dialog; JanitorAI deletes that message and everything after it. The extension also removes the target and later SillyTavern messages, deletes the affected sync records, and reports how many messages each app removed. If SillyTavern cannot remove them after JanitorAI succeeded, the remaining sync entries are marked failed with reason `Deleted from JanitorAI by Live Delete.` and the error is shown.
- **Live Fork** appears on synced user and character messages, runs without confirmation, and calls `POST /jani/fork`. JaniTavern scrolls the matching message into view, hovers it, opens its **More actions** menu, and clicks **Fork into new chat**. The extension then creates and opens a SillyTavern branch containing the target and earlier history with the selected swipe preserved. The original sync records are left unchanged, and the extension reminds you to run **Sync Messages** in the new chats before further live actions.
- **Live Edit**, **Live Delete**, and **Live Fork** require a synced message. When the clicked message is not synced, the extension shows a warning with the sync failure reason and sends no request to JaniTavern. The initial greeting never gets live action bars.

#### Chat Management

**Chat Management** opens a centered window in SillyTavern with tabs at the top, a separator, and the selected tab's content below. The **Character Management** tab has **Full scan** and **Quick scan** actions, a synced-cache summary, a realtime **Search...** field between **Select all** and the selection summary, and toggle filters for character type (SFW/NSFW, Public/Private, Owned/Not owned, Favorites/Non-favorites). Filters combine across groups, selecting all characters applies only to the visible filtered rows, and the selection summary shows how many shown rows are selected alongside the total. The **Chat Management** tab has **Sync Messages** and **Sync Chats** actions for comparing SillyTavern chats with JanitorAI chats. The **Persona Management** tab has **Sync Personas** and **Import selected** actions for listing your JanitorAI personas (image, name, and description), importing them into SillyTavern, and linking SillyTavern chats to their JanitorAI personas.

**Persona Management** calls `GET /jani/personas` to list your JanitorAI personas and `POST /jani/personas/select` to select the persona for new chats or a matching open chat. The extension links personas by matching name or imported SillyTavern avatar, remembers the persona for each SillyTavern chat, and pushes the current selection on startup, chat switches, persona changes, and before opening a new chat or chat page. Returning to a linked SillyTavern chat restores its persona, and JaniTavern uses the linked persona for new JanitorAI chats and for chats opened from SillyTavern. Imported personas upload their portrait through SillyTavern's `/api/avatars/upload` and are created with the JanitorAI name and description. The endpoints return HTTP 503 `PERSONA_SYNC_UNAVAILABLE` when persona support is not wired, reject invalid bodies with HTTP 400 `INVALID_PERSONA_REQUEST`, `INVALID_PERSONA_ID`, or `INVALID_CHAT_ID`, and use the same LAN and API-key access checks as the other `/jani/*` endpoints.

**Full scan** calls `POST /jani/characters/scan` with `{ "mode": "full" }` and **Quick scan** calls it with `{ "mode": "quick" }`; either starts or reuses one background scan job in JaniTavern and returns its snapshot immediately. The extension polls `GET /jani/characters/scan/{jobId}` about every 400 ms while JaniTavern scans JanitorAI:

1. JaniTavern reads your owned characters from `GET /characters/v2/mine` (no public filter, so both public and private owned characters are included), your favorites from `GET /favorites/myfavorites` (the favorite character IDs list), and all characters you have chatted with from `GET /chats/character-chats?page=...&pageSize=30&sortBy=latest&includePublishedCount=true` until the full list is read. Characters found in more than one source are kept once with all of their sources.
2. A **Quick scan** skips every character already present in the persistent synced-character cache (`character-cache.json` in JaniTavern's user data folder) and returns only new characters; a **Full scan** rescans every discovered character, including previously synced ones, and updates the cache. The cache is readable through `GET /jani/characters/cache`.
3. It reads each remaining character's details one at a time from `GET /characters/{id}`, including favorite-only and chat-only characters. A character is importable when JaniTavern has its name, image, and description; if the detail request fails but the list data already has those fields, the character is still returned with a warning and list data only.
4. Progress reports how many characters were found, which character is being read, and how many were read, could not be read, or were skipped as previously synced. The finished result includes the readable characters, the scan mode, discovered/skipped/cache counts, and a separate list of failures and source errors, which the extension displays in the window. Characters not owned by the user can have hidden prompt fields (personality, scenario, first message, example dialogs); when JanitorAI hides the whole definition (`showdefinition` and its override both false), the result marks the character `definitionHidden` so the extension labels it **Definition Hidden** and warns that prompt fields and the initial message will be empty in the import, which is also noted on the imported card.
5. The extension shows the readable characters with portrait, name, source and public/private badges, and description preview, selects them by default, and offers one **Import selected** button. For each selected character it renders the JanitorAI portrait into a 512x768 PNG, embeds a V2 character card (`chara` chunk) with the readable fields and the JanitorAI character/creator IDs in `data.extensions.janitavern`, and uploads it through SillyTavern's `/api/characters/import` endpoint. JanitorAI's **Personality** is placed in SillyTavern's **Description**, JanitorAI's **Bio** is placed above the default import note in SillyTavern's **Creator's Notes** (`Imported from JanitorAI with JaniTavern Extra.` followed by `Creator: <name>`), and SillyTavern's **Personality Summary** is left empty. First messages and alternate greetings follow JanitorAI's `first_messages` order. SillyTavern writes the card with its own metadata and portrait, and the extension refreshes the character list and sidebar/chat sync markers (green check when synced, red cross when not) afterwards.

The scan and cache endpoints use the same access checks as the other `/jani/*` endpoints: requests from another device need LAN mode on (HTTP 403 `LOCAL_ONLY` otherwise) and the API key when set (HTTP 401 `invalid_api_key`). A scan that cannot start because JaniTavern is not signed in reports the error to the extension. Invalid scan modes are rejected with HTTP 400 `INVALID_SCAN_MODE`.

For the **Enhance** and **Write** helpers, JaniTavern drives the real JanitorAI page:

1. Writes the draft into the JanitorAI composer.
2. Opens JanitorAI's **Commands** menu and clicks the requested helper action.
3. Waits for the review state, clicks **Keep**, and reads the kept text from the composer.
4. Returns the kept text to SillyTavern, which places it in the message box only if the box did not change while the helper was running.

Each menu entry can be hidden under **Extensions -> JaniTavern Extra**. The helpers use JanitorAI's own persona and chat context, do not call SillyTavern's prompt generator, and do not add messages to the SillyTavern chat. **Open New Chat**, **Open Chat Page**, and **Import Current Chat** work in new-chat or open-chat mode and require a single SillyTavern character (not a group); **Open New Chat** and **Import Current Chat** need JanitorAI open on a signed-in character chat, while **Open Chat Page** requires the character to be linked to a JanitorAI character and creates and opens a new chat if the character has none. **Import Current Chat** exports the chat that is open in the JanitorAI window and uses the messages that JanitorAI lists for it, including the most recent reply; every reply alternative and alternate greeting is imported as a SillyTavern swipe with the open alternative selected, and continuation chunks are folded into their reply, so the imported message count matches what JanitorAI displays. With the default **Switch the JanitorAI window to each new chat** behavior, **Write** sees the latest response in the new chat instead of only the bot's opening message. If the JanitorAI window stays on the open chat, helpers use whatever conversation is currently open there. If a helper times out or fails, JaniTavern discards the helper result when possible and restores the original JanitorAI composer text. The JanitorAI window must be open on a signed-in character chat. **Swipe**, the **swipe arrows**, **Continue**, **Regenerate**, and **Live Edit** / **Live Delete** / **Live Fork** additionally require open-chat mode (**Start a new JanitorAI chat for every prompt** off) and SillyTavern's chat completion to point at JaniTavern. Live Edit, Live Delete, and Live Fork also require the message to be synced first through **Sync Messages** / **Sync Chats**, and are hidden and rejected on the initial greeting because JanitorAI cannot match it safely; Regenerate works on the trailing user message even when it is not synced. If the JanitorAI reply does not have the target alternative or an arrow is missing or disabled, `POST /jani/swipe` reports an error instead of generating a new alternative. If a JaniTavern generation fails, stops, or returns no text, the extension cleans up the blank or `...` SillyTavern character message or swipe without removing existing reply text or earlier swipes.

#### Chat Management sync

The **Chat Management** tab compares chats without uploading or changing anything in JanitorAI:

- **Sync Messages** calls `POST /jani/chats/messages` with `{}` to read the chat that is currently open in the JaniTavern window. JaniTavern fetches that chat through its signed-in session and returns `{ "ok": true, "chatId", "characterId", "characterName", "summary", "isPublic", "updatedAt", "messages": [{ "role", "name", "text", "id", "personaId", "createdAt", "swipes"?, "swipeIds"?, "swipeId"? }] }` using the same transcript rules as Import Current Chat (all reply and greeting alternatives preserved, continuations folded). Optional `swipes`, `swipeIds`, and `swipeId` describe the alternatives and the active one. If no JanitorAI character chat is open, the endpoint returns HTTP 409 `NO_TARGET`. The extension compares every non-system SillyTavern message of the open chat in order against that transcript by normalized role and text (Unicode NFKC, collapsed whitespace, zero-width characters removed), checking the current text and every swipe alternative; a matching swipe marks the message synced instead of failed. Stored sync hashes cover every matching swipe text, so switching among matched alternatives keeps the marker while editing to or switching to unmatched text hides it. Each matched sync record also stores the JanitorAI message ID so per-message Live Edit, Live Delete, and Live Fork can target the exact JanitorAI message.
- **Sync Chats** reads every SillyTavern chat of the selected character through SillyTavern's `/api/characters/chats` and `/api/chats/get` endpoints and lists the character's JanitorAI chats through `POST /jani/chats/list` with `{ "characterId": "<id>" }`, which pages `GET /hampter/chats/character/{characterId}/chats` (30 per page, up to 50 pages) and returns `{ "ok": true, "characterId", "total", "chats": [{ "id", "characterId", "characterName", "summary", "lastMessagePreview", "messageCount", "isPublic", "updatedAt", "createdAt", "personaId" }] }`. It then reads each JanitorAI chat through `POST /jani/chats/messages` with `{ "chatId": "<id>" }` and assigns SillyTavern chats to JanitorAI chats one-to-one by the highest number of exactly matched messages (ties broken by message ratio, transcript coverage, lack of failures, then newest JanitorAI chat). SillyTavern chats with no matching JanitorAI chat have all their messages marked failed.
- Both endpoints validate their JSON body (`INVALID_CHAT_SYNC_REQUEST`, `INVALID_CHAT_ID`, `INVALID_CHARACTER_ID`), return HTTP 503 `CHAT_SYNC_UNAVAILABLE` if the provider is not wired, and use the same local/LAN and API-key access checks as the other `/jani/*` endpoints. When no chat is open, `/jani/chats/messages` returns HTTP 409 `NO_TARGET`, and when a `chatId` is supplied it reads that chat even if the JanitorAI window is showing a different one.

#### Automatic sync and chat switching

JaniTavern Extra can keep the bridge in sync automatically from the **Automatic sync** group under **Extensions -> JaniTavern Extra**. All automatic features are on by default and use the same Base URL, LAN rules, and API key as the manual actions:

- **Auto Character Sync** runs a Full or Quick scan at the configured interval (default every 30 minutes) using the scan type chosen in the group or last chosen with the Character Management scan buttons. Scans run in the background through `POST /jani/characters/scan` and `GET /jani/characters/scan/{jobId}` and update the synced-character cache and markers without opening Chat Management or showing completion toasts.
- **Auto Chat Sync** matches every SillyTavern chat of the current character with its JanitorAI chats at the configured interval (default every 15 minutes), using the same `/jani/chats/list` and `/jani/chats/messages` endpoints as **Sync Chats**. It updates the per-chat links, message markers, personas, and sync status silently.
- **Auto Messages Sync** checks the current SillyTavern chat against its linked JanitorAI chat after every character reply and/or at the configured interval (both on by default, the interval every 5 minutes). When the SillyTavern chat already has a linked JanitorAI chat ID, it sends that `chatId` to `POST /jani/chats/messages`, so the check works even if the JanitorAI window is showing another chat; otherwise it uses the open JanitorAI chat. Automatic runs never overlap a manual sync or another automatic sync of the same kind.
- **Automatic chat switching** opens the selected SillyTavern chat's linked JanitorAI chat in the JaniTavern window when you switch between chats of the same character. The extension calls `POST /jani/open-chat` with the linked `characterId` and `chatId`; the console records it as a selected linked chat from a chat switch. Chats without a stored JanitorAI link and switches to a different character are left alone.

Intervals are whole minutes from 1 to 1440, and every automatic feature can be turned off separately in the extension settings. Automatic sync requires JaniTavern to be open and signed in to JanitorAI; failures are reported in the extension status line and do not interrupt SillyTavern.

## Control panel

- **Connection**: shows the signed-in JanitorAI username/handle and plan, the active JanitorAI chat target, and buttons to open JanitorAI or clear the saved session. The current JaniTavern version is shown beside the JaniTavern name in the header.
- **Generation**: shows JanitorAI's account temperature, max response tokens, response length, the real account context limit, and whether SillyTavern sync is on.
- **Endpoint**: shows the Base URL for SillyTavern, LAN addresses when enabled, and a summary of the saved Settings.
- **Settings**: the **Settings** button in the header opens a dialog with two groups:
  - **Chat behavior**: **Start a new JanitorAI chat for every prompt** (on by default), **Send SillyTavern Whole Prompt** (off by default; sends every message SillyTavern puts in its request as one prompt instead of only the newest user message, in both new-chat and open-chat modes), **Switch the JanitorAI window to each new chat** (on by default), and **Response length** (**Standard** by default, or **Shorter** to match JanitorAI's Provider response length setting). The switch option is disabled while new-chat mode is off; its saved value is kept for when new-chat mode is turned back on. These four settings can also be read and changed from the **JaniTavern settings** group in JaniTavern Extra.
  - **Connection**: change the port (1024–65535), set an optional API key, allow LAN connections, and toggle request-based temperature/max-token overrides. Changes apply after **Save settings** and briefly restart the server when the port or LAN binding changes.
- **Console**: in-memory session log of prompts, replies, helper requests/results, new-chat, open-chat-page (including whether a new chat was created or a linked chat was selected by an automatic chat switch), chat-export, swipe-navigation, live edit/delete/fork, and JanitorAI character-scan actions and results, settings sync attempts and errors, and effective temperature, max tokens, response length, and context limit for each reply or helper result, including where each value came from. Each request shows whether it used a new chat or the open JanitorAI chat, whether it sent a prompt, performed an explicitly armed swipe, continuation, or trailing-user regeneration in the open chat, saved a Live Edit or Live Delete to JanitorAI, forked a JanitorAI message, or opened or created a character's JanitorAI chat page, and whether it sent the latest message or the whole SillyTavern prompt. Entries are capped at 80 and redacted before storage: bearer/basic credentials, JWT-shaped tokens, API-key-shaped strings, and named secrets such as `authorization`, `cookie`, `apiKey`, `openAIKey`, and `reverseProxyKey` are replaced with `[redacted]`. **Copy all** copies a readable transcript; **Clear** empties the list.
- **Activity**: a short live event log.

### Using JaniTavern from a phone or another computer

Open **Settings** and tick **Allow connections from other devices on my local network**, then save. The server restarts on `0.0.0.0` and the control panel lists the Base URLs to use from other devices, for example `http://192.168.1.3:7777/v1`. If a device cannot connect, allow JaniTavern through Windows Firewall for private networks.

LAN mode covers chat completions, **JaniTavern Extra** menu actions and swipe arrows (including Open New Chat, Open Chat Page, Import Current Chat, Swipe, Continue, Regenerate, Live Edit, Live Delete, Live Fork, and `/jani/swipe` navigation), Chat Management character scans, cache, chat sync, and persona sync (including `/jani/characters/scan`, `/jani/characters/scan/{jobId}`, `/jani/characters/cache`, `/jani/chats/messages`, `/jani/chats/list`, `/jani/personas`, and `/jani/personas/select`), app settings sync, and generation settings sync. SillyTavern on the other device reads the Base URL from **Chat Completion -> Custom** and uses it for the extension too. If JaniTavern has an API key set, enter the same key in SillyTavern's custom API key field and in **Extensions -> JaniTavern Extra -> JaniTavern API key**; without it the extension endpoints return HTTP 401. Without an API key, LAN mode accepts extension requests from any device that can reach JaniTavern on the network.

Enabling LAN mode exposes the endpoint to everyone on your network. Set an API key in JaniTavern and use the same key in SillyTavern before enabling it on a network you do not fully trust, and turn it off when you are done.

## Saved data and privacy

JaniTavern stores its data in `%APPDATA%\JaniTavern`:

- `settings.json`: control panel settings (port, API key, LAN mode, generation sync, new-chat mode, whole-prompt mode, window-switch behavior, and response length).
- `character-cache.json`: the persistent synced-character cache of readable characters from previous scans (character ID, name, avatar, creator, hidden-definition flag, and sync timestamps). Full scans update it; Quick scans use it to skip already synced characters and add newly discovered ones. It can be deleted to start with an empty cache.
- Electron session storage under `Partitions/` and related folders: the JanitorAI sign-in session for the persistent `persist:janitorai` partition, so you stay signed in across restarts until you click **Clear session**.

The Console is kept in memory only and is not written to disk. Avoid pasting unrelated secrets into SillyTavern prompts, since prompt text is displayed in the Console.

## Building

```sh
npm install
npm run dist:win        # builds all three Windows targets below
npm run dist:installer  # NSIS setup installer
npm run dist:portable   # single portable executable
npm run dist:zip        # zipped unpacked application
npm test                # node --test
```

Outputs are written to `dist/`:

| Command | Output |
| --- | --- |
| `npm run dist:installer` | `dist/JaniTavern-Setup-0.1.118.exe` |
| `npm run dist:portable` | `dist/JaniTavern-Portable-0.1.118.exe` |
| `npm run dist:zip` | `dist/JaniTavern-0.1.118-win-x64.zip` |

The version in file names follows `package.json`. The app icon is `src/ui/icon.ico` (Windows/builder/installer) and `src/ui/icon.png` (window and UI favicon).

## Project layout

- `src/main.js`, `src/preload.cjs`, `src/ui/` — Electron shell, embedded JanitorAI window, page helpers, open-chat page driving, account/settings refresh, console store, and control panel with Settings dialog
- `src/server/openai.js` — local/LAN server: `/v1/models`, `/v1/chat/completions` (new-chat or open-chat mode), `/health`, `/jani/generation-settings`, `/jani/helper`, `/jani/regenerate`, `/jani/continue`, `/jani/edit`, `/jani/delete`, `/jani/fork`, `/jani/open-chat`, `/jani/swipe`, `/jani/new-chat`, `/jani/import-current-chat`, `/jani/characters/scan`, `/jani/characters/scan/{jobId}`, `/jani/characters/cache`, `/jani/chats/messages`, and `/jani/chats/list` (extension endpoints are local-only unless LAN mode is enabled)
- `src/bridge.js` — one-prompt-to-one-fresh-chat flow and effective generation metadata
- `src/chat-export.js` — HTML transcript export, HTML parsing, and SillyTavern JSON conversion for Import Current Chat, including reply and greeting swipe alternatives
- `src/lib/think.js` — splits reasoning blocks out of page replies and keeps live forward streaming safe around partial tags
- `src/janitor/` — JanitorAI endpoint constants, auth-aware REST/SSE client, character scan aggregation, quick/full cache support and scan-job state, persistent character cache, request body builder, account plan/context derivation
- `src/console.js`, `src/lib/redact.js` — in-memory console entries, clipping, and secret redaction
- `src/network.js` — LAN IPv4 address discovery
- `src/config.js` — settings persistence
- `test/` — unit tests (`npm test`)
- `DESIGN.md` — control panel design notes
- Companion extension: [MTOriginal/JaniTavern-Extra](https://github.com/MTOriginal/JaniTavern-Extra)
