---
name: open-chatgpt
description: Use a person's own signed-in ChatGPT web account (chatgpt.com) through the Open ChatGPT bridge — ask ChatGPT, continue chats, attach files, set thinking effort, web search, generate images, transcribe long audio recordings in seconds, rate/regenerate replies, save read-aloud audio, read chat history. Use when the user wants to set up or use Open ChatGPT (github.com/mkshaonexe/open-chatgpt), wants ChatGPT answers or images from their own ChatGPT plan, or needs a recording transcribed via ChatGPT.
---

# Open ChatGPT

Open ChatGPT turns the user's signed-in chatgpt.com session into an MCP server, an OpenAI-compatible API, a
REST API and a CLI. It drives a real Chrome tab: it types messages and uses the page's own buttons. It runs
only on the user's machine (127.0.0.1).

## Rules for the agent

- **Never type, ask for or store the user's ChatGPT password.** Sign-in is always done by the user in the
  Chrome window that `open-chatgpt login` opens. If you see a login page, CAPTCHA or "verify it's you", stop
  and ask the user to finish it in that window.
- It uses the user's real account and plan quota; messages normally appear in their ChatGPT history.
  Use `temporary: true` / `--temporary` for throwaway questions.
- One request at a time; don't fire parallel calls (they queue anyway).
- Rating a reply and regenerating are visible actions on the user's account — only do them when asked.

## Setup (do this once)

Needs Node.js 20+ and Google Chrome or Chromium.

```bash
git clone https://github.com/mkshaonexe/open-chatgpt.git
cd open-chatgpt
npm install
npm link                      # optional: makes `open-chatgpt` available everywhere
```

1. `open-chatgpt login` — tell the user: "A Chrome window opened on chatgpt.com — please sign in there."
   The command exits with `✓ Signed in as …` once they have. The login is saved for later runs.
2. `open-chatgpt serve` — run it in the background and leave its Chrome window open. It prints the API key
   (`open-chatgpt key` prints it again).
3. Connect your MCP client, e.g. Claude Code:

   ```bash
   claude mcp add --transport http chatgpt http://127.0.0.1:2790/mcp \
     --header "Authorization: Bearer $(open-chatgpt key)"
   ```

   Stdio clients: `{"command": "node", "args": ["<repo>/bin/cli.js", "mcp"]}` (needs `serve` running).
   Without MCP, use the CLI below or the REST/OpenAI API in the README.

Check it works: `open-chatgpt status` → `"loggedIn": true`, plus the account's `plan`.

## MCP tools

| Tool | Use it for | Key arguments |
|---|---|---|
| `chatgpt_ask` | send a message, get the full reply | `prompt`, `conversation_id` (continue), `temporary`, `files` (absolute paths), `think` (`true`/`false`/`instant`/`medium`/`high`/`extra_high`/`pro`), `web_search`, `create_image`, `tool` (any + menu label, e.g. `"Deep research"`), `audio_file` |
| `chatgpt_transcribe` | speech-to-text of a local recording, nothing sent | `audio_file` (mp3/m4a/wav/webm/ogg/flac, any length) |
| `chatgpt_rate` | 👍/👎 a reply | `rating` `good`/`bad`, `conversation_id`, `message_id` |
| `chatgpt_regenerate` | new version of a reply | `mode` `try_again`/`thinking`/`web_search` |
| `chatgpt_read_aloud` | save the spoken reply as audio | `format` `aac`/`mp3`/`opus`, `voice`, `out_file` |
| `chatgpt_progress` | check on a running request | — → `state`, `step`, `elapsedSeconds`, `error` |
| `chatgpt_list_conversations` | recent chats | `limit`, `offset`, `pinned`, `archived` |
| `chatgpt_get_conversation` | every message of one chat, in order | `conversation_id` |
| `chatgpt_search` | find chats by words in titles/messages | `query`, `limit` |
| `chatgpt_manage_conversation` | pin, unpin, archive, unarchive, rename | `conversation_id`, `action`, `title` |
| `chatgpt_list_memories` | the user's saved memories | — |
| `chatgpt_delete_memory` | delete one memory (only when asked; cannot be undone) | `memory_id` |
| `chatgpt_profile` | account, plan, custom instructions, memory usage | — |
| `chatgpt_list_projects` | projects (pass an id to `chatgpt_ask` as `project_id`) | — |
| `chatgpt_status` | who is signed in, which plan | — |

**Progress:** `chatgpt_ask`, `chatgpt_transcribe`, `chatgpt_regenerate` and `chatgpt_read_aloud` send MCP
progress notifications ("thinking", "creating image (41s)", "saving 1 image") if your client gives a
progressToken. Otherwise call `chatgpt_progress` while you wait. Image generation takes ~40–90 s; Deep research
can take many minutes — pass `timeout_seconds` (it defaults to 3600 for Deep research, 300 otherwise).
**Errors** come back as error results naming the step that failed, e.g. `Failed while setting thinking effort: …`.

Every reply ends with `conversation_id` and `message_id`; pass `conversation_id` back to continue the same chat.
Rate / regenerate / read aloud default to the last reply of the chat the bridge has open.
Generated images are saved as PNG files and their paths are listed after the reply.

## CLI equivalents

```bash
open-chatgpt ask "question"                      # new chat
open-chatgpt ask -c <conversation_id> "follow-up"
open-chatgpt ask --temporary --effort medium "…"
open-chatgpt ask -f /abs/photo.jpg -f /abs/doc.pdf "…"
open-chatgpt ask --web "…"
open-chatgpt ask --image "…"
open-chatgpt ask --tool "Deep research" "…"
open-chatgpt transcribe /abs/recording.mp3
open-chatgpt ask --audio /abs/voice.m4a "Reply in Bangla."
open-chatgpt rate good | bad
open-chatgpt regenerate --mode thinking
open-chatgpt read-aloud -o /abs/reply.mp3 --format mp3
open-chatgpt list --pinned | show <id> | search "…"
open-chatgpt pin|unpin|archive|unarchive <id> ; rename <id> "title"
open-chatgpt memories ; forget <memory_id> ; profile ; projects ; progress
open-chatgpt status
```

Add `--json` for machine-readable output. Long commands print progress on stderr (`--quiet` hides it).

## Recipes

- **Transcribe a meeting** → `chatgpt_transcribe` with the file. A 5-minute file takes ~8 s and a 12-minute
  one ~20 s; long files are split automatically. Then summarise it yourself, or send it with
  `chatgpt_ask(audio_file=…, prompt="Summarise this as action items")`.
- **Ask about a photo/PDF** → `chatgpt_ask(files=["/abs/path"], prompt="…")`.
- **Hard question** → `think: "high"` (Plus/Pro) or `think: true` (Free/Go: just on/off).
- **Fresh facts** → `web_search: true`.
- **Make an image** → `create_image: true` (not in temporary chats; ~40–90 s). Another image in the same chat:
  pass its `conversation_id` again. **Edit an image** → `files: ["/abs/image.png"], create_image: true,
  prompt: "make the background blue"`.
- **"How many chats / what was said in chat X?"** → `chatgpt_search` or `chatgpt_list_conversations` to find it,
  then `chatgpt_get_conversation` — messages come back in order with role and text.
- **Organise** → `chatgpt_manage_conversation` (pin / archive / rename).
- **What does ChatGPT know about me?** → `chatgpt_profile` and `chatgpt_list_memories`.

## Limits and plan differences

- Thinking: Free = Think on/off · Go = + → Thinking on/off (≈10 per 5 h) · Plus = Instant/Medium/High ·
  Pro = also Extra High/Pro. ChatGPT remembers the last setting for later chats.
- Files: ≤ 512 MB each (images ≤ 20 MB), about 10 per message; Free has a small daily upload allowance.
- Image generation needs a logged-in account and a normal (non-temporary) chat.
- One transcription request covers ≈ 10½ min; the bridge chunks longer audio for you.
- Memories can be listed and deleted, not added: ChatGPT decides itself what to remember (and may say it can't).
- Not possible on purpose: signing in or out automatically, switching accounts to get around plan limits, or
  disguising the automation. The user signs in themselves; the bridge uses the page's normal controls.
- Full table with sources: `docs/plans-and-limits.md`.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `server is not running` | start `open-chatgpt serve` |
| `loggedIn: false` / login page | ask the user to sign in in the bridge's Chrome window (or run `open-chatgpt login`) |
| `the message was not sent` / selector timeouts | chatgpt.com changed its page or a popup is open — look at the Chrome window; selectors live in `src/chatgpt.js` (`SEL`) |
| `thinking level … is not offered` | use one of the levels the error lists |
| `the + menu has no "…"` | that tool isn't on this plan or in this chat type (e.g. images in temporary chats) |
| `that reply is already rated` | ratings can only be changed in ChatGPT itself |
| Chrome not found | set `CHROME_PATH` or `chromePath` in `~/.chatgpt-bridge/config.json` |

Automating chatgpt.com is outside OpenAI's official terms; it is meant for personal use on the user's own
account. For production workloads point the user to the official OpenAI API.
