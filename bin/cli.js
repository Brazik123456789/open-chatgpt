#!/usr/bin/env node
// open-chatgpt: use your signed-in ChatGPT web account as a CLI, local API and MCP server.
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig, PROFILE_DIR } from '../src/config.js';
import { openChrome } from '../src/chrome.js';
import { ChatGPT } from '../src/chatgpt.js';
import { startServer } from '../src/server.js';
import { BridgeClient } from '../src/client.js';
import { buildMcpServer } from '../src/tools.js';

const HELP = `open-chatgpt (alias chatgpt-bridge) — your ChatGPT web login as an API / CLI / MCP server

Setup:
  open-chatgpt login                  Open Chrome and sign in to ChatGPT once
  open-chatgpt serve [--headless]     Run the local API + MCP server (default port 2790)
  open-chatgpt key                    Print the local API key
  open-chatgpt mcp                    MCP over stdio (forwards to a running "serve")

Ask:
  open-chatgpt ask "<prompt>" [options]
      -c <conversation_id>   continue a chat          --project <id>    new chat inside a project
      -f <file> (repeatable) attach photo/video/file  --think / --no-think, --effort instant|medium|high|extra_high|pro
      --web                  turn on web search        --audio <file>    transcribe a recording and send it
      --image                generate an image         --tool "<name>"   another + menu tool, e.g. "Deep research"
      --temporary            temporary chat            --timeout <sec>   wait longer for long tasks
      -m <model>             model for a new chat      --json            full JSON result
  open-chatgpt transcribe <audio-file>                 Speech-to-text only (any length)
  open-chatgpt rate good|bad [-c <id>] [--message <id>]
  open-chatgpt regenerate [-c <id>] [--message <id>] [--mode try_again|thinking|web_search]
  open-chatgpt read-aloud [-c <id>] [--message <id>] [-o out.aac] [--voice juniper] [--format aac|mp3|opus]
  open-chatgpt progress                What the running request is doing

Chats:
  open-chatgpt list [--limit 20] [--pinned] [--archived]
  open-chatgpt show <conversation_id>  Every message of a chat, in order
  open-chatgpt search "<query>"
  open-chatgpt pin|unpin|archive|unarchive <conversation_id>
  open-chatgpt rename <conversation_id> "<new title>"
  open-chatgpt projects

Account:
  open-chatgpt status                  Who is signed in
  open-chatgpt profile                 Account, plan, custom instructions, memory usage
  open-chatgpt memories                Saved memories
  open-chatgpt forget <memory_id>      Delete one saved memory

Without -c, rate / regenerate / read-aloud act on the last reply of the chat the bridge has open.
Long requests print their progress on stderr (--quiet hides it). Commands use a running server when
there is one, otherwise they open Chrome themselves.`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const { values: opts, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    headless: { type: 'boolean' },
    port: { type: 'string', short: 'p' },
    conversation: { type: 'string', short: 'c' },
    model: { type: 'string', short: 'm' },
    temporary: { type: 'boolean', short: 't' },
    file: { type: 'string', short: 'f', multiple: true },
    think: { type: 'boolean' },
    'no-think': { type: 'boolean' },
    effort: { type: 'string' },
    web: { type: 'boolean' },
    image: { type: 'boolean' },
    tool: { type: 'string' },
    audio: { type: 'string' },
    message: { type: 'string' },
    mode: { type: 'string' },
    out: { type: 'string', short: 'o' },
    voice: { type: 'string' },
    format: { type: 'string' },
    project: { type: 'string' },
    timeout: { type: 'string' },
    limit: { type: 'string' },
    pinned: { type: 'boolean' },
    archived: { type: 'boolean' },
    quiet: { type: 'boolean', short: 'q' },
    json: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
});

const cfg = loadConfig();
if (opts.port) cfg.port = Number(opts.port);
const [cmd, ...rest] = positionals;
const baseUrl = `http://127.0.0.1:${cfg.port}`;

async function serverRunning() {
  try { return (await fetch(`${baseUrl}/health`)).ok; } catch { return false; }
}

async function localChatGPT({ headless = false } = {}) {
  const chrome = await openChrome({ chromePath: cfg.chromePath, cdpPort: cfg.cdpPort, headless,ownedBrowser:cfg.ownedBrowser });
  const chatgpt = new ChatGPT({ context: chrome.context, answerTimeoutMs: cfg.answerTimeoutMs, temporaryByDefault: cfg.temporaryByDefault,ownedEpoch:chrome.ownedEpoch });
  return { chrome, chatgpt };
}

// Prefer the running server (it owns the Chrome profile); otherwise drive Chrome directly.
async function withBackend(fn) {
  if(cfg.browserMode==='owned-v1')throw new Error('OWN CLI mutations require the qualified durable server interface; no legacy fallback');
  if (await serverRunning()) return fn(new BridgeClient({ baseUrl, apiKey: cfg.apiKey }));
  const { chrome, chatgpt } = await localChatGPT({ headless: opts.headless });
  try { return await fn(chatgpt); } finally { if (chrome.launched) await chrome.close(); }
}

async function login() {
  if(cfg.browserMode==='owned-v1'){console.log('OWN login is limited to this live epoch; auth export/import is unqualified.');return serve();}
  console.log(`Opening Chrome (profile: ${PROFILE_DIR}). Sign in to ChatGPT in that window…`);
  const { chrome, chatgpt } = await localChatGPT();
  for (;;) {
    const s = await chatgpt.status().catch(() => ({}));
    if (s.loggedIn) {
      console.log(`✓ Signed in as ${s.email}${s.plan ? ` (${s.plan})` : ''}. You can close the window; the login is saved.`);
      break;
    }
    await sleep(2000);
  }
  await chrome.close();
}

async function serve() {
  if (await serverRunning()) throw new Error(`a server is already running at ${baseUrl}`);
  const { chrome, chatgpt } = await localChatGPT({ headless: opts.headless });
  let s;
  try {
    if(chrome.ownedEpoch)await chatgpt.getPage({allowLogin:true});
    s=chrome.ownedEpoch?{loggedIn:false}:await chatgpt.status();
    await startServer({chatgpt,port:cfg.port,apiKey:cfg.apiKey,ownedEpoch:chrome.ownedEpoch});
  }catch(e){if(chrome.ownedEpoch)await chrome.close().catch(()=>{});throw e;}
  console.log(`open-chatgpt listening on ${baseUrl}`);
  console.log(`  account : ${s.loggedIn ? s.email : 'NOT SIGNED IN — sign in in the Chrome window (or run "open-chatgpt login")'}`);
  console.log('  API key : stored in owner-only config; use the explicit key command if needed');
  console.log(`  REST    : POST ${baseUrl}/api/ask {"prompt": "..."}`);
  console.log(`  OpenAI  : ${baseUrl}/v1  (base_url for any OpenAI SDK)`);
  console.log(`  MCP     : ${baseUrl}/mcp  (streamable HTTP, header Authorization: Bearer <key>)`);
  const stop = async () => { await chrome.close(); process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

// Prints "… creating image (41s)" lines on stderr while a long request runs.
async function withProgress(b, run) {
  if (opts.quiet || !b.watch) return run();
  const stop = b.watch((p) => process.stderr.write(`… ${p.step} (${p.elapsedSeconds}s)\n`));
  try { return await run(); } finally { stop(); }
}

const printJson = (r) => console.log(JSON.stringify(r, null, 2));

// Paths go to the server as absolute paths: it may run from another directory.
const abs = (p) => (p ? resolve(p) : undefined);
const target = () => ({ conversationId: opts.conversation, messageId: opts.message });

function printReply(r) {
  if (opts.json) return console.log(JSON.stringify(r, null, 2));
  if (r.transcript) console.error(`[transcribed: ${r.transcript}]\n`);
  console.log(r.text);
  for (const img of r.images || []) console.log(img.path ? `[image] ${img.path}` : `[image failed] ${img.error}`);
  if (r.conversationId) console.error(`\n[conversation_id: ${r.conversationId}  message_id: ${r.messageId}]`);
}

async function ask() {
  const piped = rest.length || process.stdin.isTTY ? '' : await new Response(process.stdin).text();
  const prompt = rest.join(' ') || piped;
  if (!prompt.trim() && !opts.audio && !opts.file) throw new Error('usage: chatgpt-bridge ask "<prompt>"');
  const think = opts.effort ?? (opts.think ? true : opts['no-think'] ? false : undefined);
  printReply(await withBackend((b) => withProgress(b, () => b.ask({
    prompt,
    conversationId: opts.conversation,
    projectId: opts.project,
    timeoutSeconds: opts.timeout ? Number(opts.timeout) : undefined,
    model: opts.model,
    temporary: opts.temporary,
    files: opts.file?.map(abs),
    think,
    webSearch: opts.web,
    image: opts.image,
    tool: opts.tool,
    audioFile: abs(opts.audio),
  }))));
}

async function transcribe() {
  if (!rest[0]) throw new Error('usage: chatgpt-bridge transcribe <audio-file>');
  console.log((await withBackend((b) => withProgress(b, () => b.transcribe({ audioFile: abs(rest[0]) })))).text);
}

async function rate() {
  if (!['good', 'bad'].includes(rest[0])) throw new Error('usage: chatgpt-bridge rate good|bad [-c <conversation_id>] [--message <id>]');
  console.log(JSON.stringify(await withBackend((b) => b.rate({ ...target(), rating: rest[0] })), null, 2));
}

async function regenerate() {
  printReply(await withBackend((b) => withProgress(b, () => b.regenerate({ ...target(), mode: opts.mode }))));
}

async function readAloud() {
  const r = await withBackend((b) => b.readAloud({ ...target(), voice: opts.voice, format: opts.format, outFile: abs(opts.out) }));
  if (opts.json) return console.log(JSON.stringify(r, null, 2));
  console.log(r.path);
}

async function show() {
  if (!rest[0]) throw new Error('usage: open-chatgpt show <conversation_id>');
  const c = await withBackend((b) => b.getConversation(rest[0]));
  if (opts.json) return printJson(c);
  console.log(`${c.title}${c.pinned ? '  [pinned]' : ''}${c.archived ? '  [archived]' : ''}\n`);
  c.messages.forEach((m, i) => console.log(`${i + 1}. ${m.role === 'user' ? 'You' : 'ChatGPT'}:\n${m.text}\n`));
}

async function list() {
  const r = await withBackend((b) => b.listConversations({ limit: Number(opts.limit) || 20, pinned: opts.pinned, archived: opts.archived }));
  if (opts.json) return printJson(r);
  console.log(`showing ${r.conversations.length}${r.total > r.conversations.length ? ' (more available — use --limit)' : ''}`);
  for (const c of r.conversations) console.log(`${c.id}  ${c.pinned ? '📌 ' : ''}${(c.title || '').trim()}`);
}

async function search() {
  const query = rest.join(' ');
  if (!query.trim()) throw new Error('usage: open-chatgpt search "<query>"');
  const r = await withBackend((b) => b.search({ query, limit: Number(opts.limit) || 10 }));
  if (opts.json) return printJson(r);
  for (const x of r.results) console.log(`${x.conversationId || x.id}  ${x.title}${x.snippet ? `\n    ${x.snippet.slice(0, 120)}` : ''}`);
}

const manage = (action) => async () => {
  const [conversationId, ...titleWords] = rest;
  if (!conversationId) throw new Error(`usage: open-chatgpt ${action} <conversation_id>${action === 'rename' ? ' "<new title>"' : ''}`);
  printJson(await withBackend((b) => b.manageConversation({ conversationId, action, title: titleWords.join(' ') })));
};

async function memories() {
  const r = await withBackend((b) => b.listMemories());
  if (opts.json) return printJson(r);
  console.log(`${r.count} saved memories (${r.tokensUsed} tokens used)\n`);
  for (const m of r.memories) console.log(`${m.id}\n  ${m.content}\n`);
}

async function forget() {
  if (!rest[0]) throw new Error('usage: open-chatgpt forget <memory_id>');
  printJson(await withBackend((b) => b.deleteMemory({ memoryId: rest[0] })));
}

async function mcpStdio() {
  // Logs must stay off stdout: it carries the MCP protocol.
  const server = buildMcpServer(new BridgeClient({ baseUrl, apiKey: cfg.apiKey }));
  await server.connect(new StdioServerTransport());
}

const commands = {
  login,
  serve,
  ask,
  transcribe,
  rate,
  regenerate,
  'read-aloud': readAloud,
  progress: async () => printJson(await withBackend((b) => b.progress())),
  show,
  list,
  search,
  pin: manage('pin'),
  unpin: manage('unpin'),
  archive: manage('archive'),
  unarchive: manage('unarchive'),
  rename: manage('rename'),
  projects: async () => printJson(await withBackend((b) => b.listProjects())),
  memories,
  forget,
  profile: async () => printJson(await withBackend((b) => b.profile())),
  status: async () => printJson(await withBackend((b) => b.status())),
  key: async () => console.log(cfg.apiKey),
  mcp: mcpStdio,
};

if (opts.help || !cmd || !commands[cmd]) {
  console.log(HELP);
  process.exit(cmd && !commands[cmd] ? 1 : 0);
}
commands[cmd]().then(() => {
  if (cmd !== 'serve' && cmd !== 'mcp') process.exit(0);
}, (e) => {
  console.error(`error: ${e.message}`);
  process.exit(1);
});
