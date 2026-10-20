# How it works

Open ChatGPT was built by watching what chatgpt.com does in a real, signed-in Chrome tab (the approach of
[reverse-api-engineer](https://github.com/kalil0321/reverse-api-engineer): capture the traffic, then turn it
into an API).

## Why it drives the page instead of calling the backend

Every message send first runs `sentinel/chat-requirements` prepare/finalize calls and then carries short-lived
`openai-sentinel-proof-token`, `openai-sentinel-turnstile-token` and `openai-sentinel-chat-requirements-token`
headers that the page computes itself (proof-of-work plus Cloudflare Turnstile). A plain HTTP client would have
to fake those bot checks. Open ChatGPT doesn't: it lets the page send messages through its own composer and
only reads the results.

## Architecture

```
bin/cli.js        CLI: login, serve, ask, transcribe, rate, regenerate, read-aloud, status, key, mcp
src/chrome.js     launches the real Chrome with its own profile + a 127.0.0.1 debugging port, attaches with Playwright (CDP)
src/chatgpt.js    the driver: one tab, a request queue, page selectors (SEL) and every feature
src/server.js     127.0.0.1 HTTP server: REST, OpenAI-compatible /v1, MCP at /mcp
src/tools.js      MCP tool definitions (shared by HTTP and stdio MCP)
src/client.js     HTTP client used by the CLI and stdio MCP when a server is running
src/config.js     ~/.chatgpt-bridge paths, API key, settings
```

Chrome is started with no automation flags; it is an ordinary window the user signs into. Only one request
runs at a time because the page has one composer.

## What goes through the page (UI)

| Feature | How |
|---|---|
| Send a message | types into the composer (`[data-composer-markdown]` / `#prompt-textarea` / `textarea[name=prompt]`) with real key input, Shift+Enter for newlines, clicks Send |
| Wait for the answer | the Stop button disappears and the newest reply text (or a generated image) after the newest user message stops changing |
| Attach files | `setInputFiles` on the composer's hidden "Attach files" `<input type=file multiple>`; waits until Send turns on |
| Thinking | Plus/Pro: opens the "Thinking effort" slider and clicks the stop whose label matches; Free: the Think toggle; Go: + → Thinking |
| Web search, Create image, other tools | + menu item by its label; the tool appears as a tag in the composer |
| Rate | the reply's "Rate response" button → "Good response" / "Bad response" |
| Regenerate | the reply's "Regenerate response" button → "Try again" / "Use Thinking" / "Search the web" |
| One-time popups | Escape, or a button labelled Continue / Got it / OK / Close / Not now (never Accept/Agree) |

chatgpt.com serves several page versions (classic, the logged-out "octane" shell, the current signed-in
renderer), so each selector in `SEL` lists the markers of all of them.

## What uses the same JSON endpoints the page calls (read-only or upload)

All of these run *inside the tab* with the session's own token from `GET /api/auth/session`:

| Endpoint | Used for |
|---|---|
| `GET /backend-api/conversations?offset&limit&order=updated` | history |
| `GET /backend-api/conversation/:id` | the message tree: exact Markdown of replies, model slug, image file ids |
| `POST /backend-api/transcribe` (multipart `file`) | speech-to-text — what the Dictate button uploads after recording |
| `GET /backend-api/synthesize?conversation_id&message_id&voice&format` | the Read aloud audio |
| `GET /backend-api/files/download/:file_id?conversation_id` → `download_url` | generated images |
| `PATCH /backend-api/conversation/:id` `{is_starred}` / `{is_archived}` / `{title}` | pin, archive, rename — what the chat's "More" menu sends |
| `POST /backend-api/global/search` | the sidebar search |
| `GET /backend-api/memories`, `DELETE /backend-api/memories/:id` | saved memories (the delete is checked by listing again) |
| `GET /backend-api/user_system_messages` | custom instructions |
| `GET /backend-api/gizmos/snorlax/sidebar` | projects |

None of these carry the sentinel anti-bot tokens; only sending a message does, and that goes through the page.

## Progress

Long requests (ask, transcribe, regenerate, read aloud) keep a live job record — action, state
(`running`/`done`/`failed`), step, elapsed seconds, error and the step it failed at. Steps include
`opening chat`, `uploading N files`, `setting thinking effort`, `turning on <tool>`, `transcribing audio`,
`sending message`, `waiting for ChatGPT`, `thinking`, `creating image`, `writing answer`, `saving N images`.
It is exposed as `GET /api/progress`, the `chatgpt_progress` tool, MCP progress notifications (the HTTP MCP
endpoint answers with SSE so they can stream) and progress lines in the CLI.

### Transcription

The Dictate button records the microphone into a WebM/Opus file and uploads it to `/backend-api/transcribe`,
which answers `{"text": …, "asset_pointer": "sediment://file_…", "asset_ttl": "30d"}`. Uploading a whole
recording file to the same endpoint skips the real-time recording, so a 5-minute file takes about 8 seconds.
One request stops after about 10½ minutes of audio, so longer files are decoded in the browser
(`decodeAudioData`), mixed to 16 kHz mono, cut at the quietest 100 ms within ±10 s of every 5 minutes, encoded
as WAV and transcribed chunk by chunk.

### Images

An image reply is stored as an `image_asset_pointer` part (`sediment://file_…`) on a tool message in the
conversation tree; there is no assistant text. The driver collects the pointers after the newest user message,
asks `files/download/:id` for a `download_url`, and saves the bytes under `~/.chatgpt-bridge/images/`.

## When chatgpt.com changes

Most breakage is a renamed attribute. Open a chat in the bridge's Chrome window, inspect the element, and add
its new marker to the matching `SEL` entry in `src/chatgpt.js`. The probes used while building this
(listing buttons, `data-*` attributes and network requests around an action) are the quickest way to find it.
