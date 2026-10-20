import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { AUDIO_DIR, IMAGES_DIR } from './config.js';

// Drives chatgpt.com in a real, signed-in Chrome tab: types the prompt into the composer,
// waits for the reply to finish streaming, and reads it back. Read-only calls (history,
// a single conversation) use the same backend endpoints the web app itself calls.
const ORIGIN = 'https://chatgpt.com';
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
};
// Labels of the "Thinking effort" slider stops, lowest first (Plus shows the first three).
const THINK_LEVELS = ['instant', 'medium', 'high', 'extra high', 'pro'];
const AUDIO_TYPES = { mp3: 'audio/mpeg', m4a: 'audio/mp4', mp4: 'audio/mp4', wav: 'audio/wav', webm: 'audio/webm', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', aac: 'audio/aac', flac: 'audio/flac' };
const REGENERATE = { try_again: 'Try again', thinking: 'Use Thinking', web_search: 'Search the web' };
// One-time info popups (e.g. the "Temporary Chat" intro) block the composer; only these buttons are clicked.
const DISMISS_LABELS = /^(continue|got it|okay|ok|close|dismiss|not now|maybe later|no thanks)$/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class ChatGPT {
  constructor({ context, answerTimeoutMs = 300000, temporaryByDefault = false }) {
    this.context = context;
    this.answerTimeoutMs = answerTimeoutMs;
    this.temporaryByDefault = temporaryByDefault;
    this.queue = Promise.resolve();
    this.page = null;
  }

  // ChatGPT has one composer per tab, so prompts run one at a time.
  serial(fn) {
    const run = this.queue.then(() => fn());
    this.queue = run.catch(() => {});
    return run;
  }

  async getPage() {
    if (this.page && !this.page.isClosed()) return this.page;
    const pages = this.context.pages();
    this.page = pages.find((p) => p.url().startsWith(ORIGIN)) || pages[0] || (await this.context.newPage());
    if (!this.page.url().startsWith(ORIGIN)) await this.page.goto(ORIGIN, { waitUntil: 'domcontentloaded' });
    return this.page;
  }

  async authSession() {
    const page = await this.getPage();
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
    return {
      loggedIn: !!s.accessToken,
      email: s.user?.email ?? null,
      name: s.user?.name ?? null,
      plan: s.account?.planType ?? null,
      sessionExpires: s.expires ?? null,
    };
  }

  async backend(path) {
    const page = await this.getPage();
    const res = await page.evaluate(async (path) => {
      const s = await fetch('/api/auth/session', { credentials: 'include' }).then((r) => r.json()).catch(() => ({}));
      if (!s.accessToken) return { status: 401, body: { error: 'not logged in to ChatGPT' } };
      const r = await fetch(path, { credentials: 'include', headers: { Authorization: `Bearer ${s.accessToken}` } });
      let body;
      try { body = await r.json(); } catch { body = { error: await r.text() }; }
      return { status: r.status, body };
    }, path);
    if (res.status >= 400) throw new Error(`ChatGPT ${path} -> ${res.status}: ${JSON.stringify(res.body).slice(0, 300)}`);
    return res.body;
  }

  listConversations({ limit = 20, offset = 0 } = {}) {
    return this.serial(async () => {
      const data = await this.backend(`/backend-api/conversations?offset=${offset}&limit=${limit}&order=updated`);
      return {
        total: data.total,
        conversations: (data.items || []).map((c) => ({
          id: c.id,
          title: c.title,
          updated: c.update_time,
          url: `${ORIGIN}/c/${c.id}`,
        })),
      };
    });
  }

  getConversation(id) {
    return this.serial(async () => {
      const data = await this.backend(`/backend-api/conversation/${encodeURIComponent(id)}`);
      return { id, title: data.title, messages: threadMessages(data) };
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
    return this.serial(() => this.#ask(o));
  }

  async #ask({ prompt = '', conversationId, model, temporary, files = [], think, webSearch, image, tool, audioFile, onDelta }) {
    files = (files || []).map(checkFile);
    if (audioFile) audioFile = checkFile(audioFile);
    if (!prompt.trim() && !audioFile && !files.length) throw new Error('prompt is empty');
    temporary = temporary ?? (!conversationId && this.temporaryByDefault);
    const page = await this.#openChat({ conversationId, model, temporary });

    if (think !== undefined && think !== null) await this.#setThinking(page, think);
    if (webSearch) await this.#useTool(page, 'Web search');
    if (image) await this.#useTool(page, 'Create image');
    if (tool) await this.#useTool(page, tool);
    if (files.length) await this.#attach(page, files);
    const transcript = audioFile ? (await this.#transcribeFile(page, audioFile)).text : null;
    const message = [transcript, prompt.trim()].filter(Boolean).join('\n\n');
    const before = await page.locator(SEL.user).count();
    if (message) await this.#typePrompt(page, message);
    await this.#submit(page);

    const text = await this.#waitForReply(page, { before, onDelta });
    return { ...(await this.#finish(page, text)), transcript };
  }

  /**
   * Transcribe a local audio file with ChatGPT's speech-to-text, without sending anything.
   * Long recordings are split at quiet moments, since one request stops after about 10 minutes.
   * @returns {Promise<{text:string, seconds:number, chunks:number}>}
   */
  transcribe({ audioFile }) {
    return this.serial(async () => this.#transcribeFile(await this.getPage(), checkFile(audioFile)));
  }

  /** Mark a reply as a good or bad response (defaults to the last reply of the chat). */
  rate({ conversationId, messageId, rating }) {
    return this.serial(async () => {
      const label = { good: 'Good response', up: 'Good response', bad: 'Bad response', down: 'Bad response' }[String(rating).toLowerCase()];
      if (!label) throw new Error('rating must be "good" or "bad"');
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
      const page = await this.#openChat({ conversationId, existing: true });
      const prevText = await page.evaluate((SEL) => {
        const n = [...document.querySelectorAll(SEL.assistant)].pop();
        return ((n?.querySelector(SEL.markdown) || n)?.innerText || '').trim();
      }, SEL);
      await (await this.#turnButton(page, messageId, 'Regenerate response')).click();
      await page.locator(SEL.popover).getByText(item).first().click();
      const text = await this.#waitForReply(page, { prevText, onDelta });
      return this.#finish(page, text);
    });
  }

  /**
   * Save ChatGPT's "Read aloud" audio of a reply (defaults to the last one) to a file.
   * @returns {Promise<{path:string, mimeType:string, bytes:number, messageId:string, conversationId:string, voice:string}>}
   */
  readAloud({ conversationId, messageId, voice = 'juniper', format = 'aac', outFile }) {
    return this.serial(async () => {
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
    });
  }

  // Opens a new chat, or an existing one (staying put if it is already the open tab).
  // existing: act on a chat that must already exist, defaulting to the one that is open.
  async #openChat({ conversationId, model, temporary, existing = false }) {
    const page = await this.getPage();
    if (existing && !conversationId) {
      conversationId = await this.#conversationIdFromUrl(page, 1);
      if (!conversationId) throw new Error('conversationId is required (no chat is open)');
    }
    const alreadyOpen = conversationId && page.url().includes(conversationId);
    if (!alreadyOpen) {
      const url = new URL(conversationId ? `/${(await this.status()).loggedIn ? 'c' : 'uc'}/${conversationId}` : '/', ORIGIN);
      if (!conversationId && model) url.searchParams.set('model', model);
      if (!conversationId && temporary) url.searchParams.set('temporary-chat', 'true');
      await page.goto(url.toString(), { waitUntil: 'domcontentloaded' });
    }
    await page.waitForSelector(SEL.composer, { state: 'visible', timeout: 45000 });
    if (conversationId) await page.waitForSelector(SEL.assistant, { timeout: 30000 }).catch(() => {});
    await sleep(400);
    await this.#dismissPopups(page);
    return page;
  }

  async #finish(page, text) {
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
        const msgs = threadMessages(data).filter((m) => m.role === 'assistant');
        const last = msgs[msgs.length - 1];
        if (last?.text) ({ text: reply, model, id: messageId } = last);
        messageId ||= data.current_node; // image-only replies have no message node on the page
        const ids = latestTurnImages(data);
        if (ids.length) images = await this.#saveImages(page, conversationId, ids);
      }
    }
    return { text: reply, conversationId, messageId, model, temporary, images, url: page.url() };
  }

  async #dismissPopups(page) {
    await sleep(800);
    for (let i = 0; i < 3 && (await page.locator('[role="dialog"]:not([aria-modal="false"]):visible').count()); i++) {
      await page.keyboard.press('Escape');
      await sleep(300);
      const buttons = page.locator('[role="dialog"]:not([aria-modal="false"]):visible button');
      for (const b of await buttons.all()) {
        const label = ((await b.innerText().catch(() => '')) || (await b.getAttribute('aria-label')) || '').trim();
        if (DISMISS_LABELS.test(label)) { await b.click().catch(() => {}); break; }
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
    const item = page.getByText('Thinking', { exact: true }).filter({ visible: true }).first();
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
    const item = page.getByText(name, { exact: true }).filter({ visible: true }).first();
    if (!(await item.count())) {
      await page.keyboard.press('Escape');
      throw new Error(`the + menu has no "${name}" on this account or in this kind of chat`);
    }
    await item.click();
    await sleep(400);
    if (!(await tag.count())) throw new Error(`could not turn on "${name}"`);
  }

  // Downloads generated images the way the page's download button does.
  async #saveImages(page, conversationId, ids) {
    const files = await page.evaluate(async ({ conversationId, ids }) => {
      const s = await fetch('/api/auth/session', { credentials: 'include' }).then((r) => r.json());
      const headers = { Authorization: `Bearer ${s.accessToken}` };
      const out = [];
      for (const id of ids) {
        const info = await fetch(`/backend-api/files/download/${id}?conversation_id=${conversationId}&inline=false`, { credentials: 'include', headers })
          .then((r) => r.json()).catch(() => ({}));
        if (!info.download_url) { out.push({ id, error: info.detail || 'no download link' }); continue; }
        const r = await fetch(info.download_url, { credentials: 'include', headers });
        const buf = new Uint8Array(await r.arrayBuffer());
        let bin = '';
        for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
        out.push({ id, name: info.file_name, type: r.headers.get('content-type'), b64: btoa(bin) });
      }
      return out;
    }, { conversationId, ids });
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
      if (audio.duration <= maxSeconds) return { text: await send(new Blob([raw], { type }), name), seconds: audio.duration, chunks: 1 };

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
      for (let i = 0; i < cuts.length - 1; i++) parts.push(await send(wav(pcm.subarray(cuts[i], cuts[i + 1])), `part${i + 1}.wav`));
      return { text: parts.filter(Boolean).join(' '), seconds: audio.duration, chunks: parts.length };
    }, {
      b64: readFileSync(audioFile).toString('base64'),
      name: basename(audioFile),
      type: AUDIO_TYPES[ext] || 'application/octet-stream',
      maxSeconds: 9 * 60,
      chunkSeconds: 5 * 60,
    });
  }

  async #typePrompt(page, prompt) {
    const box = page.locator(SEL.composer).first();
    await box.click();
    if ((await box.evaluate((el) => el.tagName)) === 'TEXTAREA') return box.fill(prompt);
    // Rich-text composers ignore synthetic paste events; real key input with Shift+Enter keeps newlines.
    const lines = prompt.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (i) await page.keyboard.press('Shift+Enter');
      if (lines[i]) await page.keyboard.insertText(lines[i]);
    }
  }

  async #submit(page) {
    const send = page.locator(SEL.send).first();
    try {
      await send.waitFor({ state: 'visible', timeout: 10000 });
      const disabled = () => send.evaluate((b) => b.disabled || b.getAttribute('aria-disabled') === 'true');
      for (let i = 0; i < 40 && (await disabled()); i++) await sleep(250);
      await send.click();
    } catch {
      await page.keyboard.press('Enter');
    }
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
  async #waitForReply(page, { before, prevText, onDelta }) {
    const regen = prevText !== undefined;
    const deadline = Date.now() + this.answerTimeoutMs;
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
    throw new Error(`ChatGPT did not finish answering within ${Math.round(this.answerTimeoutMs / 1000)}s`);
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

// Walks the conversation tree from the current leaf back to the root.
function threadMessages(data) {
  const out = [];
  let id = data.current_node;
  while (id && data.mapping?.[id]) {
    const n = data.mapping[id];
    const m = n.message;
    if (m && ['user', 'assistant'].includes(m.author?.role) && !m.metadata?.is_visually_hidden_from_conversation) {
      const c = m.content || {};
      const parts = (c.parts || []).filter((p) => typeof p === 'string');
      const text = (c.content_type === 'text' || c.content_type === 'multimodal_text') ? parts.join('\n').trim() : '';
      if (text) out.push({ id: m.id, role: m.author.role, text, model: m.metadata?.model_slug ?? null, created: m.create_time });
    }
    id = n.parent;
  }
  return out.reverse();
}
