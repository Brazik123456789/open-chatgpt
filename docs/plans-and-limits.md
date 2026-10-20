# Plans and limits

What Open ChatGPT can do depends on the ChatGPT plan of the signed-in account, because it uses the same
controls you see on chatgpt.com. ChatGPT changes plans, models and limits often; the numbers here are a
snapshot from **October 2026**, and each one says where it comes from:

- **Verified** — seen while building and testing Open ChatGPT.
- **OpenAI** — from OpenAI's help center.
- **Reported** — from third-party summaries only; treat as approximate.

## Thinking controls differ per plan

| Plan | Control on chatgpt.com | What `think` / `--effort` does | Source |
|---|---|---|---|
| Logged out | none | not available | Verified |
| **Free** | a **Think** on/off button in the composer | `instant` / `false` = off, anything else = on | Verified |
| **Go** | **+ → Thinking** in the composer menu (on/off) | anything except `instant` turns it on; about 10 Thinking messages per 5 hours | OpenAI (GPT-5.5 article) |
| **Plus** | **Thinking effort** slider: **Instant · Medium · High** | `instant`, `medium`, `high` (`true` = high) | Verified |
| **Pro** (and Business/Enterprise) | same slider plus **Extra High** and **Pro** | also `extra_high`, `pro` | OpenAI |

Asking for a level the account doesn't have fails with the list it does have, e.g.
`thinking level "extra high" is not offered on this account (available: instant, medium, high)`.

ChatGPT **remembers** the thinking setting for later chats, exactly as when you change it by hand.

## Models

- Plus/Pro have a model picker in the composer (on the tested Plus account in Oct 2026 it listed **GPT-6**
  and **GPT-5.6 Sol**; replies reported `gpt-6`). Verified.
- Free and Go don't get a free choice of model; ChatGPT picks it and falls back to a smaller model after the
  plan's message limit. OpenAI / Reported.
- The `model` option opens a new chat with `?model=<slug>`. That worked on older chatgpt.com versions; on the
  current page it is **not verified**, so prefer `think` to control effort.

## Feature availability

| Feature | Logged out | Free | Go | Plus | Pro | Source |
|---|---|---|---|---|---|---|
| Chat, follow-ups | ✓ (no history) | ✓ | ✓ | ✓ | ✓ | Verified (logged out, Free, Plus) |
| History, read a chat | — | ✓ | ✓ | ✓ | ✓ | Verified |
| Temporary chats | — | ✓ | ✓ | ✓ | ✓ | Verified |
| File / photo / video upload | "Log in to use" | limited | ✓ | ✓ | ✓ | Verified (Plus), Reported (limits) |
| Web search | ✓ | ✓ | ✓ | ✓ | ✓ | Verified (Plus) |
| Create image | "Log in to use" | limited | ✓ | ✓ | ✓ | Verified (Plus) |
| Deep research and other + tools | — | limited | limited | ✓ | ✓ | Reported |
| Transcription | — | ✓ | ✓ | ✓ | ✓ | Verified (Plus) |
| Read aloud | — | ✓ | ✓ | ✓ | ✓ | Verified (Plus) |
| Rate, regenerate | — | ✓ | ✓ | ✓ | ✓ | Verified (Plus) |

Image generation is **not available in temporary chats** (the + menu greys it out) — Verified.

## Known limits

| Limit | Value | Source |
|---|---|---|
| One file | 512 MB max; images 20 MB; text/documents 2M tokens; spreadsheets ≈ 50 MB | OpenAI (File uploads FAQ) |
| Files per message | about 10 | Reported |
| Uploads on Free | about 3 per day | Reported |
| Uploads on Plus | about 80 files per 3 hours | Reported |
| Files per Project | Free 5 · Go/Plus 25 · Pro 40 | Reported |
| Plus/Go flagship messages | ~160 per 3 hours (GPT-5.5-era article), then a mini model | OpenAI |
| **Transcription, one request** | stops after **≈ 10½ minutes** of audio (an 11.8-min file came back cut at ~89%) | Verified |
| Transcription in Open ChatGPT | **no length limit**: recordings over 9 min are split at quiet moments into ~5-min chunks; 5 min ≈ 8 s, 11.8 min ≈ 20 s | Verified |
| Transcribed audio kept by ChatGPT | 30 days (`asset_ttl: "30d"` in the response) | Verified |
| Image generation time | ~40–60 s per image | Verified |
| Answer timeout in Open ChatGPT | 5 min per answer (`answerTimeoutMs`); 60 min for Deep research; `timeout_seconds` per call | config |
| Saved memories | listing and deleting work; ChatGPT would not add a new memory on the tested Plus account (it said it can't confirm a permanent save), and there is no "add memory" endpoint | Verified |

## Audio formats

Transcription accepts anything Chrome can decode: **mp3, m4a/aac, wav, webm/opus, ogg, flac**. Short files are
uploaded as they are; long ones are converted to 16 kHz mono WAV chunks inside the browser.

Read aloud returns **aac** (default), **mp3** or **opus**; the default voice is `juniper`.

## Sources

- OpenAI Help Center, *File uploads FAQ* — https://help.openai.com/en/articles/8555545-file-uploads-faq
- OpenAI Help Center, *GPT-5.5 in ChatGPT* (Go Thinking via +, message limits) — https://help.openai.com/fr-fr/articles/11909943-gpt-55-dans-chatgpt
- OpenAI Help Center, thinking levels per plan — https://help.openai.com/en/articles/11909943
- Third-party plan comparisons (approximate): https://subchoice.com/blog/chatgpt-plans-complete-guide/ ,
  https://onefileapp.com/blog/how-many-files-upload-chatgpt , https://www.cometapi.com/chatgpt-pricing-2026-free-vs-go-vs-plus-vs-pro/
