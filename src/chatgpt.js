import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { AUDIO_DIR, IMAGES_DIR } from './config.js';
import {conversationHistory} from './conversation.js';

// Drives chatgpt.com in a real, signed-in Chrome tab: types the prompt into the composer,
// waits for the reply to finish streaming, and reads it back. Read-only calls (history,
// a single conversation) use the same backend endpoints the web app itself calls.
const ORIGIN = 'https://chatgpt.com';
export function isChatGptUrl(raw) {
  try { const u = new URL(raw); return u.origin === ORIGIN && !u.username && !u.password; } catch { return false; }
}
// chatgpt.com serves several UIs (classic React, the logged-out "octane" shell, the newer signed-in
// renderer); each selector lists the markers of all of them.
const SEL = {
  // Scoped to the form: code blocks in replies are contenteditable textboxes too ("Edit code").
  composer: '#prompt-textarea, textarea[name="prompt"], [data-mobile-composer-prompt], [contenteditable="true"][data-composer-markdown], form [contenteditable="true"][role="textbox"]',
  send: '[data-testid="send-button"], #composer-submit-button, button[data-composer-submit]:not([data-stop-generating]), button[type="submit"][aria-label="Send"]',
  stop: '[data-testid="stop-button"], [data-stop-generating], button[aria-label="Stop"]',
  assistant: '[data-message-author-role="assistant"], li[data-message-role="assistant"], [data-content-search-unit-key$=":assistant"]',
  user: '[data-message-author-role="user"], li[data-message-role="user"], [data-content-search-unit-key$=":user"]',
  // Image-only replies render outside any assistant message node.
  generatedImage: 'img[alt^="Generated image"]',
  markdown: '[data-assistant-markdown-root], [data-markdown-text-style="assistant-message"], .markdown',
  messageId: '[data-dil-message-id], [data-chatgpt-selection-message-id], [data-message-id]',
  plus: 'form button[aria-label="Add files and more"], [data-testid="composer-plus-btn"]',
  effort: 'form button[data-selected-reasoning-effort]',
  popover: '[data-radix-popper-content-wrapper], [role="menu"]',
  menuItem: '[data-list-navigation-item], [role="menuitem"], [role="menuitemradio"]',
};
// Labels of the "Thinking effort" slider stops, lowest first (Plus shows the first three).
const THINK_LEVELS = ['instant', 'medium', 'high', 'extra high', 'pro'];
const AUDIO_TYPES = { mp3: 'audio/mpeg', m4a: 'audio/mp4', mp4: 'audio/mp4', wav: 'audio/wav', webm: 'audio/webm', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', aac: 'audio/aac', flac: 'audio/flac' };
const REGENERATE = { try_again: 'Try again', thinking: 'Use Thinking', web_search: 'Search the web' };
// One-time info popups (e.g. the "Temporary Chat" intro) block the composer; only these buttons are clicked.
const DISMISS_LABELS = /^(continue|got it|okay|ok|close|dismiss|not now|maybe later|no thanks)$/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class ChatGPT {
  constructor({ context, answerTimeoutMs = 300000, temporaryByDefault = false, ownedEpoch = null }) {
    if(ownedEpoch&&!ownedEpoch.isOwnContext(context))throw Error('OWN_CONTEXT_MISMATCH');
    this.ownedEpoch=ownedEpoch;
    this.context = context;
    this.answerTimeoutMs = answerTimeoutMs;
    this.temporaryByDefault = temporaryByDefault;
    this.queue = Promise.resolve();
    this.page = null;
    this.job = { state: 'idle' };
    this.listeners = new Set();
    this.lastEmit = 0;
  }

  // ChatGPT has one composer per tab, so prompts run one at a time.
  // `action` names a long request; its live state is what progress() and watch() report.
  serial(fn, action = null) {
    const run = this.queue.then(async () => {
      if (!action) return fn();
      this.job = { id: randomUUID(), action, state: 'running', step: 'starting', startedAt: Date.now() };
      this.#step('starting', {}, true);
      try {
        const result = await fn();
        Object.assign(this.job, { state: 'done', endedAt: Date.now() });
        this.#step('done', {}, true);
        return result;
      } catch (e) {
        Object.assign(this.job, { state: 'failed', failedAt: this.job.step, error: e.message, endedAt: Date.now() });
        this.#step('failed', {}, true);
        throw e;
      }
    });
    this.queue = run.catch(() => {});
    return run;
  }

  /** What the current (or last) long request is doing, e.g. { action: 'ask', step: 'creating image', elapsedSeconds: 41 }. */
  progress() {
    const { startedAt, endedAt, ...job } = this.job;
    return { ...job, elapsedSeconds: startedAt ? Math.round(((endedAt || Date.now()) - startedAt) / 1000) : 0 };
  }

  /** Calls fn with progress() on every change of step (and every few seconds while it lasts); returns an unsubscribe function. */
  watch(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  #step(step, extra = {}, force = false) {
    const changed = step !== this.job.step;
    Object.assign(this.job, { step, ...extra });
    if (!force && !changed && Date.now() - this.lastEmit < 3000) return;
    this.lastEmit = Date.now();
    const snapshot = this.progress();
    for (const fn of this.listeners) {
      try { fn(snapshot); } catch { /* a listener's problem is not the request's */ }
    }
  }

  async getPage({allowLogin=false}={}) {
    this.ownedEpoch?.assertIO({allowLogin,lease:this.ownedLease});
    if (this.page && !this.page.isClosed() && isChatGptUrl(this.page.url())) return this.page;
    const pages = this.context.pages();
    this.page = pages.find((p) => isChatGptUrl(p.url())) || (await this.context.newPage());
    if (!isChatGptUrl(this.page.url())) await this.page.goto(ORIGIN, { waitUntil: 'domcontentloaded' });
    return this.page;
  }

  async authSession() {
    const page = await this.getPage({allowLogin:true});
    return page.evaluate(async () => {
      try {
        const r = await fetch('/api/auth/session', { credentials: 'include' });
        return r.ok ? await r.json() : {};
      } catch {
        return {};
      }
    });
  }

  async status() {
    const s = await this.authSession();
    this.ownedEpoch?.recordLogin({loggedIn:!!s.accessToken,accountId:s.account?.id});
    return {
      loggedIn: !!s.accessToken,
      email: s.user?.email ?? null,
      name: s.user?.name ?? null,
      plan: s.account?.planType ?? null,
      sessionExpires: s.expires ?? null,
    };
  }

  // Calls a chatgpt.com JSON endpoint from inside the tab, with the session's own token.
  async backend(path, { method = 'GET', body } = {}) {
    const verb = String(method).toUpperCase();
    // Search POST is read-only. Every account write must honour the same fence,
    // including future callers that do not yet have an entry-point guard.
    const write = !['GET','HEAD'].includes(verb) && !(verb === 'POST' && path === '/backend-api/global/search');
    if (write) this.operationGuard?.();
    const page = await this.getPage();
    // Page readiness is awaited; the fence may have appeared while opening it.
    if (write) this.operationGuard?.();
    const res = await page.evaluate(async ({ path, method, body }) => {
      const s = await fetch('/api/auth/session', { credentials: 'include' }).then((r) => r.json()).catch(() => ({}));
      if (!s.accessToken) return { status: 401, body: { error: 'not logged in to ChatGPT' } };
      const headers = { Authorization: `Bearer ${s.accessToken}` };
      if (body !== undefined) headers['content-type'] = 'application/json';
      const r = await fetch(path, { method, credentials: 'include', headers, body: body === undefined ? undefined : JSON.stringify(body) });
      let out;
      const text = await r.text();
      try { out = JSON.parse(text); } catch { out = { error: text }; }
      return { status: r.status, body: out };
    }, { path, method, body });
    if (res.status >= 400) throw new Error(`ChatGPT ${path} -> ${res.status}: ${JSON.stringify(res.body).slice(0, 300)}`);
    return res.body;
  }

  /** History, newest first. `archived: true` lists archived chats; `pinned: true` only pinned ones. */
  listConversations({ limit = 20, offset = 0, archived = false, pinned = false } = {}) {
    return this.serial(async () => {
      const q = new URLSearchParams({ offset, limit, order: 'updated' });
      if (archived) q.set('is_archived', 'true');
      if (pinned) q.set('is_starred', 'true');
      const data = await this.backend(`/backend-api/conversations?${q}`);
      return { total: data.total, conversations: (data.items || []).map(conversationSummary) };
    });
  }

  getConversation(id) {
    this.ownedEpoch?.assertConversation(id);
    return this.serial(async () => {
      const data = await this.backend(`/backend-api/conversation/${encodeURIComponent(id)}`);
      return { ...conversationSummary({ ...data, id }), ...conversationHistory(data) };
    });
  }

  /**
   * Pin, unpin, archive, unarchive or rename a chat — the same request as the chat's "More" menu.
   * @param {{conversationId:string, action:'pin'|'unpin'|'archive'|'unarchive'|'rename', title?:string}} o
   */
  manageConversation({ conversationId, action, title }) {
    return this.serial(async () => {
      this.operationGuard?.();
      const changes = {
        pin: { is_starred: true },
        unpin: { is_starred: false },
        archive: { is_archived: true },
        unarchive: { is_archived: false },
        rename: { title },
      }[action];
      if (!changes) throw new Error('action must be pin, unpin, archive, unarchive or rename');
      if (!conversationId) throw new Error('conversationId is required');
      if (action === 'rename' && !title?.trim()) throw new Error('rename needs a title');
      const id = encodeURIComponent(conversationId);
      await this.backend(`/backend-api/conversation/${id}`, { method: 'PATCH', body: changes });
      return { ok: true, action, ...conversationSummary({ ...(await this.backend(`/backend-api/conversation/${id}`)), id: conversationId }) };
    });
  }

  /** Search chats (and projects) the way the sidebar search does. */
  search({ query, limit = 10 }) {
    return this.serial(async () => {
      if (!query?.trim()) throw new Error('query is empty');
      const data = await this.backend('/backend-api/global/search', {
        method: 'POST',
        body: {
          entrypoint: 'global_search',
          limit,
          query,
          source_requests: [{ type: 'conversation' }, { type: 'project' }],
          cursor: null,
          query_id: randomUUID(),
        },
      });
      return {
        results: (data.items || []).map((it) => {
          const [, conversationId, , messageId] = String(it.id).split(':');
          return {
            type: it.source_type,
            title: it.title,
            snippet: it.snippet,
            updated: it.update_time,
            ...(it.source_type === 'conversation' ? { conversationId, messageId, url: `${ORIGIN}/c/${conversationId}` } : { id: it.id }),
          };
        }),
      };
    });
  }

  /** Saved memories (Settings → Personalization → Memory). */
  listMemories() {
    return this.serial(async () => {
      const data = await this.backend('/backend-api/memories');
      return {
        count: (data.memories || []).length,
        tokensUsed: data.memory_num_tokens,
        tokenLimit: data.memory_max_tokens,
        memories: (data.memories || []).map((m) => ({ id: m.id, content: m.content, updated: m.last_updated || m.updated_at })),
      };
    });
  }

  /** Deletes one saved memory and checks that it is really gone. */
  deleteMemory({ memoryId }) {
    return this.serial(async () => {
      this.operationGuard?.();
      if (!memoryId) throw new Error('memoryId is required');
      const before = (await this.backend('/backend-api/memories')).memories || [];
      const target = before.find((m) => m.id === memoryId);
      if (!target) throw new Error(`no saved memory ${memoryId}`);
      await this.backend(`/backend-api/memories/${encodeURIComponent(memoryId)}`, { method: 'DELETE' });
      const after = (await this.backend('/backend-api/memories')).memories || [];
      if (after.some((m) => m.id === memoryId)) throw new Error('ChatGPT accepted the delete but the memory is still there');
      return { ok: true, deleted: { id: memoryId, content: target.content }, remaining: after.length };
    });
  }

  /** Account, plan, custom instructions and memory usage. */
  profile() {
    return this.serial(async () => {
      const account = await this.status();
      if (!account.loggedIn) return account;
      const ci = await this.backend('/backend-api/user_system_messages').catch(() => ({}));
      const mem = await this.backend('/backend-api/memories').catch(() => ({}));
      const pick = (k) => ci[k] || null;
      return {
        ...account,
        customInstructions: {
          enabled: ci.enabled ?? null,
          nickname: pick('name_user_message'),
          occupation: pick('role_user_message'),
          aboutYou: pick('about_user_message') || pick('other_user_message'),
          howToRespond: pick('about_model_message') || pick('traits_model_message'),
        },
        memory: { count: (mem.memories || []).length, tokensUsed: mem.memory_num_tokens ?? null, tokenLimit: mem.memory_max_tokens ?? null },
      };
    });
  }

  /** Projects from the sidebar, with their latest chats. */
  listProjects({ limit = 20 } = {}) {
    return this.serial(async () => {
      const data = await this.backend(`/backend-api/gizmos/snorlax/sidebar?conversations_per_gizmo=5&limit=${limit}&owned_only=false`);
      return {
        projects: (data.items || []).map((it) => {
          const g = it.gizmo?.gizmo || it.gizmo || it;
          return {
            id: g.id,
            name: g.display?.name || g.name || null,
            conversations: (it.conversations?.items || []).map(conversationSummary),
          };
        }),
      };
    });
  }

  /**
   * Send a message and wait for ChatGPT's full reply.
   * @param {object} o
   * @param {string} [o.prompt] text to send (optional when audioFile or files are given)
   * @param {string} [o.conversationId] continue an existing chat
   * @param {string} [o.model] model slug for a new chat, e.g. "gpt-5", "gpt-5-thinking"
   * @param {boolean} [o.temporary] temporary chat (not saved to history); new chats only
   * @param {string[]} [o.files] local paths of photos, videos or other files to attach
   * @param {boolean|'instant'|'medium'|'high'} [o.think] thinking effort (true = high, false = instant);
   *   ChatGPT remembers it for later chats
   * @param {boolean} [o.webSearch] turn on web search for this message
   * @param {boolean} [o.image] use "Create image"; generated images are saved and returned as `images`
   * @param {string} [o.tool] any other + menu tool by its label, e.g. "Deep research" 
   * @param {string} [o.audioFile] local audio file; transcribed by ChatGPT and sent as the message (prompt is appended)
   * @param {(delta:string)=>void} [o.onDelta] streaming callback with text as it appears
   */
  ask(o) {
    return this.serial(() => { this.operationGuard?.(o.operationId); return this.#ask(o); }, 'ask');
  }

  async #ask({ prompt = '', conversationId, projectId, model, temporary, files = [], think, webSearch, image, tool, audioFile, timeoutSeconds, onDelta, onBeforeSend, downloadImages = true }) {
    if(this.ownedEpoch){if(!this.ownedLease)throw Object.assign(Error('OWN_DURABLE_OPERATION_REQUIRED'),{status:409,definite:true});this.ownedEpoch.assertIO({conversationId,lease:this.ownedLease});if(files.length||audioFile||image||downloadImages)throw Object.assign(Error('OWN_MEDIA_UNQUALIFIED'),{status:409,definite:true});}
    if (conversationId && model) throw new Error('model selection for an existing conversation is unsupported; no send performed');
    const currentPage = await this.getPage();
    await this.#assertComposerIdle(currentPage);
    files = (files || []).map(checkFile);
    if (audioFile) audioFile = checkFile(audioFile);
    if (!prompt.trim() && !audioFile && !files.length) throw new Error('prompt is empty');
    temporary = temporary ?? (!conversationId && !projectId && this.temporaryByDefault);
    this.#step('opening chat');
    const page = await this.#openChat({ conversationId, projectId, model, temporary, preserveDraft: true });
    await this.#assertComposerIdle(page);

    // Files first: a selected tool turns Send on, and that is what #attach waits for.
    if (files.length) {
      this.#step(`uploading ${files.length} file${files.length > 1 ? 's' : ''}`);
      await this.#assertComposerIdle(page);
      await this.#attach(page, files);
    }
    if (think !== undefined && think !== null) {
      this.#step('setting thinking effort');
      await this.#assertComposerIdle(page);
      await this.#setThinking(page, think);
    }
    for (const name of [webSearch && 'Web search', image && 'Create image', tool].filter(Boolean)) {
      this.#step(`turning on ${name}`);
      await this.#assertComposerIdle(page);
      await this.#useTool(page, name);
    }
    let transcript = null;
    if (audioFile) {
      this.#step('transcribing audio');
      transcript = (await this.#transcribeFile(page, audioFile)).text;
    }
    const message = [transcript, prompt.trim()].filter(Boolean).join('\n\n');
    const before = await page.locator(SEL.user).count();
    this.#step('sending message');
    if (message) await this.#typePrompt(page, message);
    await this.#submit(page, message, onBeforeSend);

    // Deep research and similar tools work for many minutes.
    const timeoutMs = timeoutSeconds ? timeoutSeconds * 1000 : /research/i.test(tool || '') ? 60 * 60 * 1000 : this.answerTimeoutMs;
    const text = await this.#waitForReply(page, { before, onDelta, timeoutMs, making: image ? 'creating image' : 'thinking' });
    return { ...(await this.#finish(page, text, downloadImages)), transcript, elapsedSeconds: this.progress().elapsedSeconds };
  }

  /**
   * Transcribe a local audio file with ChatGPT's speech-to-text, without sending anything.
   * Long recordings are split at quiet moments, since one request stops after about 10 minutes.
   * @returns {Promise<{text:string, seconds:number, chunks:number}>}
   */
  transcribe({ audioFile, lineage }) {
    if(this.ownedEpoch)throw Object.assign(Error('OWN_MEDIA_UNQUALIFIED'),{status:409,definite:true});
    return this.serial(async () => {
      this.operationGuard?.();
      this.#step('transcribing audio');
      return this.#transcribeFile(await this.getPage(), checkFile(audioFile));
    }, 'transcribe');
  }

  /** Mark a reply as a good or bad response (defaults to the last reply of the chat). */
  rate({ conversationId, messageId, rating }) {
    return this.serial(async () => {
      const label = { good: 'Good response', up: 'Good response', bad: 'Bad response', down: 'Bad response' }[String(rating).toLowerCase()];
      if (!label) throw new Error('rating must be "good" or "bad"');
      this.operationGuard?.();
      const page = await this.#openChat({ conversationId, existing: true });
      messageId ||= await this.#lastAssistantId(page);
      await page.keyboard.press('Escape'); // a menu left open would make the click close it instead
      const rateButton = await this.#turnButton(page, messageId, 'Rate response').catch((e) => {
        throw /no "Rate response"/.test(e.message) ? new Error('that reply is already rated (remove the rating in ChatGPT to change it)') : e;
      });
      await rateButton.click();
      // The menu items are plain text rows, not buttons.
      await page.getByText(label, { exact: true }).filter({ visible: true }).first().click();
      await sleep(800);
      await this.#dismissPopups(page); // "Bad response" may open an optional feedback form
      return { ok: true, rating: label === 'Good response' ? 'good' : 'bad', conversationId: await this.#conversationIdFromUrl(page), messageId };
    });
  }

  /**
   * Regenerate a reply (defaults to the last one) and wait for the new answer.
   * @param {'try_again'|'thinking'|'web_search'} [o.mode]
   */
  regenerate({ conversationId, messageId, mode = 'try_again', onDelta }) {
    return this.serial(async () => {
      const item = REGENERATE[mode];
      if (!item) throw new Error(`mode must be one of: ${Object.keys(REGENERATE).join(', ')}`);
      this.operationGuard?.();
      const page = await this.#openChat({ conversationId, existing: true });
      const prevText = await page.evaluate((SEL) => {
        const n = [...document.querySelectorAll(SEL.assistant)].pop();
        return ((n?.querySelector(SEL.markdown) || n)?.innerText || '').trim();
      }, SEL);
      await (await this.#turnButton(page, messageId, 'Regenerate response')).click();
      await page.locator(SEL.popover).getByText(item).first().click();
      const text = await this.#waitForReply(page, { prevText, onDelta, timeoutMs: this.answerTimeoutMs });
      return this.#finish(page, text);
    }, 'regenerate');
  }

  /**
   * Save ChatGPT's "Read aloud" audio of a reply (defaults to the last one) to a file.
   * @returns {Promise<{path:string, mimeType:string, bytes:number, messageId:string, conversationId:string, voice:string}>}
   */
  readAloud({ conversationId, messageId, voice = 'juniper', format = 'aac', outFile }) {
    if(this.ownedEpoch)throw Object.assign(Error('OWN_MEDIA_UNQUALIFIED'),{status:409,definite:true});
    return this.serial(async () => {
      this.operationGuard?.();
      const page = await this.#openChat({ conversationId, existing: true });
      conversationId = await this.#conversationIdFromUrl(page);
      messageId ||= await this.#lastAssistantId(page);
      if (!conversationId || !messageId) throw new Error('no reply to read aloud');
      // The same request the Read aloud button makes.
      const res = await page.evaluate(async (q) => {
        const s = await fetch('/api/auth/session', { credentials: 'include' }).then((r) => r.json()).catch(() => ({}));
        if (!s.accessToken) return { status: 401, error: 'not logged in to ChatGPT' };
        const r = await fetch(`/backend-api/synthesize?${new URLSearchParams(q)}`, {
          credentials: 'include',
          headers: { Authorization: `Bearer ${s.accessToken}` },
        });
        if (!r.ok) return { status: r.status, error: (await r.text()).slice(0, 300) };
        const buf = new Uint8Array(await r.arrayBuffer());
        let bin = '';
        for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
        return { status: r.status, type: r.headers.get('content-type'), b64: btoa(bin) };
      }, { conversation_id: conversationId, message_id: messageId, voice, format });
      if (res.error) throw new Error(`read aloud failed (${res.status}): ${res.error}`);
      const path = resolve(outFile || join(AUDIO_DIR, `${messageId}.${format}`));
      mkdirSync(dirname(path), { recursive: true });
      const data = Buffer.from(res.b64, 'base64');
      writeFileSync(path, data);
      return { path, mimeType: res.type, bytes: data.length, messageId, conversationId, voice };
    }, 'read-aloud');
  }

  // Opens a new chat, or an existing one (staying put if it is already the open tab).
  // existing: act on a chat that must already exist, defaulting to the one that is open.
  async #openChat({ conversationId, projectId, model, temporary, existing = false, preserveDraft = false }) {
    if (conversationId && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(conversationId)) throw new Error('Invalid conversation ID');
    this.ownedEpoch?.assertIO({conversationId,lease:this.ownedLease});
    const page = await this.getPage();
    if (existing && !conversationId) {
      conversationId = await this.#conversationIdFromUrl(page, 1);
      if (!conversationId) throw new Error('conversationId is required (no chat is open)');
    }
    const alreadyOpen = conversationId && isChatGptUrl(page.url()) && /\/(?:u?c)\/([0-9a-f-]+)\/?$/i.exec(new URL(page.url()).pathname)?.[1]?.toLowerCase() === conversationId.toLowerCase();
    if (!alreadyOpen) {
      const path = conversationId
        ? `/${(await this.status()).loggedIn ? 'c' : 'uc'}/${conversationId}`
        : projectId ? `/g/${encodeURIComponent(projectId)}/project` : '/';
      const url = new URL(path, ORIGIN);
      if (!conversationId && model) url.searchParams.set('model', model);
      if (!conversationId && temporary) url.searchParams.set('temporary-chat', 'true');
      await page.goto(url.toString(), { waitUntil: 'domcontentloaded' });
    }
    await page.waitForSelector(SEL.composer, { state: 'visible', timeout: 45000 });
    // Any message counts as loaded: image-only chats have no assistant text.
    if (conversationId) await page.waitForSelector(`${SEL.assistant}, ${SEL.user}`, { timeout: 30000 }).catch(() => {});
    await sleep(400);
    // Navigation can restore a different draft (including on the new-chat page).
    if (preserveDraft) await this.#assertComposerIdle(page);
    await this.#dismissPopups(page, preserveDraft);
    return page;
  }

  async #finish(page, text, downloadImages = true) {
    const conversationId = await this.#conversationIdFromUrl(page);
    const temporary = page.url().includes('temporary-chat=true');
    let messageId = await this.#lastAssistantId(page);
    // The DOM gives rendered text; the conversation API gives the exact markdown (code fences etc.).
    let reply = text;
    let model = null;
    let images = [];
    if (conversationId && !temporary) {
      let data = null;
      try {
        data = await this.backend(`/backend-api/conversation/${conversationId}`);
      } catch { /* logged out or not saved yet: keep DOM text */ }
      if (data) {
        const msgs = threadMessages(data).filter((m) => m.role === 'assistant' && !m.hidden && ['final',null].includes(m.channel) && ['all',null].includes(m.recipient));
        const last = msgs[msgs.length - 1];
        if (last?.text) ({ text: reply, model, id: messageId } = last);
        messageId ||= data.current_node; // image-only replies have no message node on the page
        const ids = latestTurnImages(data);
        if (ids.length && downloadImages) {
          this.#step(`saving ${ids.length} image${ids.length > 1 ? 's' : ''}`);
          images = await this.#saveImages(page, conversationId, ids);
        }
      }
    }
    return { text: reply, conversationId, messageId, model, temporary, images, url: page.url() };
  }

  async #dismissPopups(page, preserveDraft = false) {
    await sleep(800);
    for (let i = 0; i < 3 && (await page.locator('[role="dialog"]:not([aria-modal="false"]):visible').count()); i++) {
      if (preserveDraft) await this.#assertComposerIdle(page);
      await page.keyboard.press('Escape');
      await sleep(300);
      const buttons = page.locator('[role="dialog"]:not([aria-modal="false"]):visible button');
      for (const b of await buttons.all()) {
        const label = ((await b.innerText().catch(() => '')) || (await b.getAttribute('aria-label')) || '').trim();
        if (DISMISS_LABELS.test(label)) {
          if (preserveDraft) await this.#assertComposerIdle(page);
          await b.click().catch(() => {}); break;
        }
      }
      await sleep(300);
    }
  }

  // Each plan has its own control: Plus/Pro a "Thinking effort" slider (Instant, Medium, High, plus Extra High
  // and Pro on Pro plans), Go a "Thinking" item in the + menu, Free a "Think" on/off button.
  async #setThinking(page, think) {
    const level = think === true ? 'high' : think === false ? 'instant' : String(think).toLowerCase().replace(/[_-]/g, ' ');
    if (!THINK_LEVELS.includes(level)) throw new Error(`think must be true, false or one of: ${THINK_LEVELS.join(', ')}`);
    const on = level !== 'instant';

    const effort = page.locator(SEL.effort).first();
    if (await effort.count()) {
      await effort.click();
      const slider = page.locator('[role="menu"] [role="slider"]').first();
      await slider.waitFor({ state: 'attached', timeout: 5000 });
      const max = Number(await slider.getAttribute('aria-valuemax')) || 2;
      const track = await slider.evaluate((el) => {
        let t = el.parentElement;
        while (t && t.getBoundingClientRect().width < 100) t = t.parentElement;
        const r = (t || el).getBoundingClientRect();
        return { x: r.x, y: r.y + r.height / 2, w: r.width };
      });
      const label = async () => (await page.locator('[role="menu"]').first().innerText()).split('\n')[0].trim().toLowerCase();
      const offered = [];
      for (let i = 0; i <= max; i++) {
        await page.mouse.click(track.x + track.w * Math.min(0.98, Math.max(0.02, i / max)), track.y);
        await sleep(250);
        const now = await label();
        offered.push(now);
        if (now === level) { await page.keyboard.press('Escape'); return; }
      }
      await page.keyboard.press('Escape');
      throw new Error(`thinking level "${level}" is not offered on this account (available: ${offered.join(', ')})`);
    }

    const toggle = page.locator('form button[aria-pressed]', { hasText: /^Think$/ }).first();
    if (await toggle.count()) {
      if (((await toggle.getAttribute('aria-pressed')) === 'true') !== on) await toggle.click();
      return;
    }

    const pill = page.locator('form').getByText('Thinking', { exact: true });
    if (!on || (await pill.count())) return;
    await page.locator(SEL.plus).first().click();
    const item = this.#menuItem(page, 'Thinking');
    if (!(await item.count())) {
      await page.keyboard.press('Escape');
      throw new Error('this ChatGPT page has no thinking control');
    }
    await item.click();
    await sleep(400);
  }

  // Picks a tool from the + menu ("Web search", "Create image", "Deep research"…); it shows as a tag in the composer.
  async #useTool(page, name) {
    const tag = page.locator('form').getByText(name, { exact: true });
    if (await tag.count()) return;
    await page.locator(SEL.plus).first().click();
    const item = this.#menuItem(page, name);
    if (!(await item.count())) {
      await page.keyboard.press('Escape');
      throw new Error(`the + menu has no "${name}" on this account or in this kind of chat`);
    }
    await item.click();
    await sleep(400);
    if (!(await tag.count())) throw new Error(`could not turn on "${name}"`);
  }

  // An item of the open + menu by its exact label (the chat itself may contain the same words).
  #menuItem(page, name) {
    return page.locator(SEL.menuItem).filter({ has: page.getByText(name, { exact: true }) }).filter({ visible: true }).first();
  }

  // Downloads generated images the way the page's download button does.
  async #saveImages(page, conversationId, ids) {
    const files = await page.evaluate(fetchImagesInPage, { conversationId, ids });
    const dir = join(IMAGES_DIR, conversationId);
    mkdirSync(dir, { recursive: true });
    return files.map((f) => {
      if (f.error) return { fileId: f.id, error: f.error };
      const ext = { 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }[f.type] || 'png';
      const safe = (f.name || f.id).replace(/\.[a-z0-9]+$/i, '').replace(/[^\w.-]+/g, '_').slice(0, 80);
      const path = join(dir, `${safe}-${f.id.slice(-8)}.${ext}`);
      writeFileSync(path, Buffer.from(f.b64, 'base64'));
      return { path, fileId: f.id, mimeType: f.type };
    });
  }

  async #attach(page, files) {
    // "Attach files" (no accept filter) takes photos, videos and documents alike.
    const any = page.locator('input[type="file"][multiple]:not([accept])').first();
    await ((await any.count()) ? any : page.locator('input[type="file"]').last()).setInputFiles(files);
    // With an empty composer, Send only turns on once every upload has finished.
    const send = page.locator(SEL.send).first();
    await sleep(1000);
    for (const end = Date.now() + 120000; Date.now() < end; await sleep(500)) {
      const ready = await send.evaluate((b) => !(b.disabled || b.getAttribute('aria-disabled') === 'true')).catch(() => false);
      if (ready) return;
    }
    throw new Error('file upload did not finish within 120s');
  }

  // The same upload the Dictate button makes (POST /backend-api/transcribe), with the whole file at once.
  async #transcribeFile(page, audioFile) {
    const ext = extname(audioFile).slice(1).toLowerCase();
    return page.evaluate(async ({ b64, name, type, maxSeconds, chunkSeconds }) => {
      const s = await fetch('/api/auth/session', { credentials: 'include' }).then((r) => r.json()).catch(() => ({}));
      if (!s.accessToken) throw new Error('not logged in to ChatGPT');
      const send = async (blob, filename) => {
        const fd = new FormData();
        fd.append('file', blob, filename);
        const r = await fetch('/backend-api/transcribe', {
          method: 'POST',
          body: fd,
          credentials: 'include',
          headers: { Authorization: `Bearer ${s.accessToken}`, ...(s.account?.id ? { 'chatgpt-account-id': s.account.id } : {}) },
        });
        const body = await r.text();
        if (!r.ok) throw new Error(`transcribe failed (${r.status}): ${body.slice(0, 200)}`);
        return (JSON.parse(body).text || '').trim();
      };

      const raw = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const rate = 16000; // decodeAudioData resamples to the context's rate
      const audio = await new OfflineAudioContext(1, 1, rate).decodeAudioData(raw.slice().buffer).catch(() => null);
      if (!audio) throw new Error('could not decode that audio file (use mp3, m4a, wav, webm or ogg)');
      if (audio.duration <= maxSeconds) { const text = await send(new Blob([raw], { type }), name); if (!text) throw new Error('empty transcription segment'); return { text, seconds: audio.duration, chunks: 1, complete: true, segments: [{index:0,startSeconds:0,endSeconds:audio.duration,text}] }; }

      const pcm = new Float32Array(audio.length);
      for (let c = 0; c < audio.numberOfChannels; c++) {
        const ch = audio.getChannelData(c);
        for (let i = 0; i < pcm.length; i++) pcm[i] += ch[i] / audio.numberOfChannels;
      }
      // Cut near every `chunkSeconds`, at the quietest 100 ms within ±10 s, so words aren't split.
      const cuts = [0];
      const frame = rate / 10;
      while (pcm.length - cuts.at(-1) > maxSeconds * rate) {
        const aim = cuts.at(-1) + chunkSeconds * rate;
        let best = aim;
        let bestEnergy = Infinity;
        for (let f = aim - 10 * rate; f < aim + 10 * rate; f += frame) {
          let e = 0;
          for (let i = f; i < f + frame; i++) e += pcm[i] * pcm[i];
          if (e < bestEnergy) { bestEnergy = e; best = f + frame / 2; }
        }
        cuts.push(Math.round(best));
      }
      cuts.push(pcm.length);

      const wav = (samples) => {
        const out = new DataView(new ArrayBuffer(44 + samples.length * 2));
        const str = (o, t) => [...t].forEach((ch, i) => out.setUint8(o + i, ch.charCodeAt(0)));
        str(0, 'RIFF'); out.setUint32(4, 36 + samples.length * 2, true); str(8, 'WAVEfmt ');
        out.setUint32(16, 16, true); out.setUint16(20, 1, true); out.setUint16(22, 1, true);
        out.setUint32(24, rate, true); out.setUint32(28, rate * 2, true); out.setUint16(32, 2, true); out.setUint16(34, 16, true);
        str(36, 'data'); out.setUint32(40, samples.length * 2, true);
        for (let i = 0; i < samples.length; i++) out.setInt16(44 + i * 2, Math.max(-1, Math.min(1, samples[i])) * 0x7fff, true);
        return new Blob([out.buffer], { type: 'audio/wav' });
      };
      const parts = [];
      for (let i = 0; i < cuts.length - 1; i++) {
        const text = await send(wav(pcm.subarray(cuts[i], cuts[i + 1])), `part${i + 1}.wav`);
        if (!text) throw new Error('empty transcription segment');
        parts.push({index:i,startSeconds:cuts[i]/rate,endSeconds:cuts[i+1]/rate,text});
      }
      return { text: parts.map(part => part.text).join(' '), seconds: audio.duration, chunks: parts.length, complete: true, segments: parts };
    }, {
      b64: readFileSync(audioFile).toString('base64'),
      name: basename(audioFile),
      type: AUDIO_TYPES[ext] || 'application/octet-stream',
      maxSeconds: 9 * 60,
      chunkSeconds: 5 * 60,
    });
  }

  async #assertComposerIdle(page, expectedDraft = '') {
    if (!isChatGptUrl(page.url())) throw new Error('ChatGPT page origin changed; no send performed');
    const busy = await page.evaluate((selectors) => {
      const visible = el => !!el && el.getClientRects().length > 0;
      const drafts = [...document.querySelectorAll(selectors.composer)].filter(visible)
        .map(el => (el.value ?? el.innerText ?? el.textContent ?? '').trim());
      const streaming = [...document.querySelectorAll(`${selectors.stop}, .result-streaming`)].some(visible)
        || [...document.querySelectorAll(selectors.assistant)].some(el => visible(el) && [...el.querySelectorAll('[aria-busy="true"]')].some(visible));
      return { drafts, streaming };
    }, SEL);
    // After typing, only this request's exact draft may be submitted.
    if (!busy.drafts.length || busy.streaming || busy.drafts.some(text => text !== expectedDraft.trim())) {
      throw new Error('ChatGPT has an existing draft or active response; no further mutation or send performed');
    }
  }

  async #typePrompt(page, prompt) {
    await this.#assertComposerIdle(page);
    const box = page.locator(SEL.composer).first();
    await box.click();
    const tag = await box.evaluate((el, { selectors, prompt }) => {
      // Focus handlers can restore a draft. Check after focus, and keep the last
      // check and destructive textarea write in the same synchronous DOM task.
      const here = new URL(el.ownerDocument.location.href);
      if (here.origin !== 'https://chatgpt.com' || here.username || here.password) throw new Error('ChatGPT page origin changed; no send performed');
      const visible = node => !!node && node.getClientRects().length > 0;
      const composers = [...document.querySelectorAll(selectors.composer)].filter(visible);
      const draft = composers.some(node => (node.value ?? node.innerText ?? node.textContent ?? '').trim());
      const streaming = [...document.querySelectorAll(`${selectors.stop}, .result-streaming`)].some(visible)
        || [...document.querySelectorAll(selectors.assistant)].some(node => visible(node) && [...node.querySelectorAll('[aria-busy="true"]')].some(visible));
      if (!composers.includes(el) || draft || streaming) throw new Error('ChatGPT has an existing draft or active response; no further mutation or send performed');
      if (document.activeElement !== el && !el.contains(document.activeElement)) throw new Error('ChatGPT composer focus changed; no send performed');
      if (el.disabled || el.readOnly || el.getAttribute('aria-disabled') === 'true' || el.getAttribute('aria-readonly') === 'true') throw new Error('ChatGPT composer is not editable; no send performed');
      if (el.tagName === 'TEXTAREA') {
        // Use the native setter so controlled inputs receive the same input
        // notification as normal editing, without another awaited focus/fill.
        const view = el.ownerDocument.defaultView;
        Object.getOwnPropertyDescriptor(view.HTMLTextAreaElement.prototype, 'value').set.call(el, prompt);
        el.dispatchEvent(new view.InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: prompt }));
        el.dispatchEvent(new view.Event('change', { bubbles: true }));
      }
      return el.tagName;
    }, { selectors: SEL, prompt });
    if (tag === 'TEXTAREA') return;
    // Rich-text composers ignore synthetic paste events; real key input with Shift+Enter keeps newlines.
    // These are append operations; recheck the owned partial draft before each
    // key operation, without claiming an exclusive lock on the owner's UI.
    const lines = prompt.split('\n');
    let typed = '';
    for (let i = 0; i < lines.length; i++) {
      if (i) {
        await this.#assertComposerIdle(page, typed);
        await page.keyboard.press('Shift+Enter');
        typed += '\n';
      }
      if (lines[i]) {
        await this.#assertComposerIdle(page, typed);
        await page.keyboard.insertText(lines[i]);
        typed += lines[i];
      }
    }
  }

  async #submit(page, message, onBeforeSend) {
    const send = page.locator(SEL.send).first();
    // No keyboard retry: even a rejected click can already have reached the page.
    await send.waitFor({ state: 'visible', timeout: 10000 });
    const disabled = () => send.evaluate((b) => b.disabled || b.getAttribute('aria-disabled') === 'true');
    for (let i = 0; i < 40 && (await disabled()); i++) await sleep(250);
    if (await disabled()) throw new Error('send button remains disabled; no send performed');
    await this.#assertComposerIdle(page, message);
    if(this.ownedEpoch){if(!this.ownedLease)throw Object.assign(Error('OWN_DURABLE_OPERATION_REQUIRED'),{status:409,definite:true});this.ownedEpoch.assertLease(this.ownedLease,{newIO:true});}
    if (onBeforeSend) await onBeforeSend();
    // Recheck after the durable callback, since the owner can edit during IO.
    await this.#assertComposerIdle(page, message);
    if(this.ownedEpoch)this.ownedEpoch.assertLease(this.ownedLease,{newIO:true});
    await send.click();
  }

  async #lastAssistantId(page) {
    return page.evaluate((SEL) => {
      const n = [...document.querySelectorAll(SEL.assistant)].pop();
      if (!n) return null;
      const el = n.matches(SEL.messageId) ? n : n.querySelector(SEL.messageId);
      return el?.getAttribute('data-dil-message-id') || el?.getAttribute('data-chatgpt-selection-message-id') ||
        el?.getAttribute('data-message-id') || n.id || null;
    }, SEL);
  }

  // A reply's action buttons (Rate, Read aloud, Regenerate…) sit next to it, outside the message node.
  async #turnButton(page, messageId, label) {
    if (messageId && !/^[\w-]+$/.test(messageId)) throw new Error('invalid messageId');
    const turns = page.locator(SEL.assistant);
    const turn = messageId
      ? turns.filter({ has: page.locator(`[data-dil-message-id="${messageId}"], [data-chatgpt-selection-message-id="${messageId}"], [data-message-id="${messageId}"]`) })
        .or(page.locator(`li[id="${messageId}"]`)).first()
      : turns.last();
    if (!(await turn.count())) throw new Error(messageId ? `no reply ${messageId} in this chat` : 'this chat has no reply');
    await turn.hover();
    await sleep(300);
    const found = await turn.evaluate((node, { label, assistant }) => {
      for (let el = node; el && el !== document.body; el = el.parentElement) {
        if (el.querySelectorAll(assistant).length > 1) break;
        const b = el.querySelector(`button[aria-label="${label}"]`);
        if (b) {
          document.querySelectorAll('[data-bridge-target]').forEach((x) => x.removeAttribute('data-bridge-target'));
          b.setAttribute('data-bridge-target', '');
          return true;
        }
      }
      return false;
    }, { label, assistant: SEL.assistant });
    if (!found) throw new Error(`no "${label}" button on that reply`);
    return page.locator('[data-bridge-target]');
  }

  // New message: once there are more than `before` user messages, wait for text or an image after the newest one.
  // Regenerate: wait for the last reply to differ from `prevText`.
  async #waitForReply(page, { before, prevText, onDelta, timeoutMs = this.answerTimeoutMs, making = 'thinking' }) {
    const regen = prevText !== undefined;
    const deadline = Date.now() + timeoutMs;
    const sendDeadline = Date.now() + 30000;
    let started = false;
    let sawStreaming = false;
    let last = '';
    let stableTicks = 0;
    while (Date.now() < deadline) {
      await sleep(500);
      const st = await page.evaluate((SEL) => {
        const lastUser = [...document.querySelectorAll(SEL.user)].pop();
        const after = (el) => !!el && !!lastUser && !!(lastUser.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
        const node = [...document.querySelectorAll(SEL.assistant)].pop();
        const md = node?.querySelector(SEL.markdown) || node;
        const alert = document.querySelector('[role="alert"], .text-token-text-error');
        return {
          users: document.querySelectorAll(SEL.user).length,
          output: after(node) || after([...document.querySelectorAll(SEL.generatedImage)].pop()),
          replyText: md && after(node) ? md.innerText.trim() : '',
          text: md ? md.innerText.trim() : '',
          streaming:
            !!document.querySelector(SEL.stop) ||
            !!document.querySelector('.result-streaming') ||
            !!node?.querySelector('[aria-busy="true"]'),
          error: alert ? alert.innerText.trim().slice(0, 300) : '',
        };
      }, SEL);

      if (!regen) st.text = st.replyText;
      const arrived = regen ? started || (st.text && st.text !== prevText) : st.users > before && st.output;
      started ||= arrived || st.streaming;
      sawStreaming ||= st.streaming;
      this.#step(st.text ? 'writing answer' : st.streaming || arrived ? making : 'waiting for ChatGPT', { chars: st.text.length });
      if (!arrived) {
        if (st.error) throw new Error(`ChatGPT: ${st.error}`);
        if (!started && Date.now() > sendDeadline) throw new Error('the message was not sent (ChatGPT never started answering)');
        continue;
      }
      if (onDelta && st.text.length > last.length && st.text.startsWith(last)) onDelta(st.text.slice(last.length));
      // An image-only reply has no text, so an empty one counts once ChatGPT has visibly been working.
      if (st.text === last && !st.streaming && (st.text || sawStreaming)) {
        if (++stableTicks >= 3) return st.text;
      } else {
        stableTicks = 0;
      }
      last = st.text;
    }
    throw new Error(`ChatGPT did not finish answering within ${Math.round(timeoutMs / 1000)}s (pass timeoutSeconds for long tasks)`);
  }

  async #conversationIdFromUrl(page, tries = 20) {
    for (let i = 0; i < tries; i++) {
      const m = page.url().match(/\/u?c\/([0-9a-f-]{20,})/i);
      if (m) return m[1];
      await sleep(250);
    }
    return null;
  }
}

function conversationSummary(c) {
  return {
    id: c.id || c.conversation_id,
    title: c.title,
    updated: c.update_time,
    pinned: !!(c.is_starred || c.pinned_time),
    archived: !!c.is_archived,
    url: `${ORIGIN}/c/${c.id || c.conversation_id}`,
  };
}

// File ids of images (generated or attached) in the newest turn, i.e. after the last user message.
function latestTurnImages(data) {
  const ids = [];
  for (let id = data.current_node; id && data.mapping?.[id]; id = data.mapping[id].parent) {
    const m = data.mapping[id].message;
    if (m?.author?.role === 'user') break;
    for (const part of m?.content?.parts || []) {
      const pointer = part?.content_type === 'image_asset_pointer' && part.asset_pointer;
      const fileId = pointer && pointer.replace(/^[a-z-]+:\/\//, '');
      if (fileId && !ids.includes(fileId)) ids.unshift(fileId);
    }
  }
  return ids;
}

function checkFile(path) {
  const full = resolve(String(path));
  if (!existsSync(full)) throw new Error(`file not found: ${path}`);
  return full;
}

// Legacy reply rendering uses the active path, while getConversation also returns
// the complete graph for reliable ancestry verification.
function threadMessages(data) { return conversationHistory(data).messages; }

// Exported for credential-boundary regression tests; serialized by Playwright.
export const fetchImagesInPage = async ({ conversationId, ids }) => {
      const s = await fetch('/api/auth/session', { credentials: 'include' }).then((r) => r.json());
      const headers = { Authorization: `Bearer ${s.accessToken}` };
      const out = [];
      for (const id of ids) {
        const info = await fetch(`/backend-api/files/download/${id}?conversation_id=${conversationId}&inline=false`, { credentials: 'include', headers })
          .then((r) => r.json()).catch(() => ({}));
        if (!info.download_url) { out.push({ id, error: info.detail || 'no download link' }); continue; }
        let target; try { target = new URL(info.download_url); } catch { out.push({ id, error: 'invalid download URL' }); continue; }
        if (target.protocol !== 'https:' || target.username || target.password) { out.push({ id, error: 'invalid download origin' }); continue; }
        const sameOrigin = target.origin === 'https://chatgpt.com';
        const r = await fetch(target.href, { credentials: sameOrigin ? 'include' : 'omit', headers: sameOrigin ? headers : {} });
        const buf = new Uint8Array(await r.arrayBuffer());
        let bin = '';
        for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
        out.push({ id, name: info.file_name, type: r.headers.get('content-type'), b64: btoa(bin) });
      }
      return out;
    };
