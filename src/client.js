import http from 'node:http';

// Talks to a running `chatgpt-bridge serve` over its local REST API.
export class BridgeClient {
  constructor({ baseUrl, apiKey }) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.apiKey = apiKey;
  }

  // node:http rather than fetch: fetch gives up waiting for headers after 300s, and long answers can take longer.
  call(method, path, body) {
    const payload = body ? JSON.stringify(body) : undefined;
    return new Promise((resolve, reject) => {
      const req = http.request(this.baseUrl + path, {
        method,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
      }, (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => {
          let data = {};
          try { data = JSON.parse(raw); } catch { /* keep {} */ }
          if (res.statusCode >= 400) reject(new Error(data.error?.message || data.error || `HTTP ${res.statusCode}`));
          else resolve(data);
        });
      });
      req.on('error', (e) => reject(e.code === 'ECONNREFUSED'
        ? new Error(`chatgpt-bridge server is not running at ${this.baseUrl}. Start it with: chatgpt-bridge serve`)
        : e));
      req.end(payload);
    });
  }

  ask(o) { return this.call('POST', '/api/ask', o); }
  transcribe(o) { return this.call('POST', '/api/transcribe', o); }
  rate(o) { return this.call('POST', '/api/rate', o); }
  regenerate(o) { return this.call('POST', '/api/regenerate', o); }
  readAloud(o) { return this.call('POST', '/api/read-aloud', o); }
  status() { return this.call('GET', '/api/status'); }
  progress() { return this.call('GET', '/api/progress'); }
  profile() { return this.call('GET', '/api/profile'); }
  listProjects() { return this.call('GET', '/api/projects'); }
  listMemories() { return this.call('GET', '/api/memories'); }
  deleteMemory({ memoryId }) { return this.call('DELETE', `/api/memories/${encodeURIComponent(memoryId)}`); }
  search({ query, limit }) { return this.call('GET', `/api/search?${new URLSearchParams({ q: query, limit: limit || 10 })}`); }
  manageConversation({ conversationId, action, title }) {
    return this.call('POST', `/api/conversations/${encodeURIComponent(conversationId)}/${action}`, { title });
  }
  listConversations({ limit, offset, archived, pinned } = {}) {
    const q = new URLSearchParams();
    if (limit) q.set('limit', limit);
    if (offset) q.set('offset', offset);
    if (archived) q.set('archived', 'true');
    if (pinned) q.set('pinned', 'true');
    return this.call('GET', `/api/conversations?${q}`);
  }

  // Same contract as ChatGPT#watch, by polling the server: reports only the request started after this call.
  watch(fn) {
    let stopped = false;
    let firstId;
    let last = '';
    (async () => {
      firstId = (await this.progress().catch(() => ({}))).id;
      while (!stopped) {
        const p = await this.progress().catch(() => null);
        const key = p && `${p.id}|${p.step}|${Math.floor(p.elapsedSeconds / 5)}`;
        if (p && (p.id !== firstId || p.state === 'running') && key !== last) {
          last = key;
          fn(p);
        }
        await new Promise((r) => setTimeout(r, 1500));
      }
    })();
    return () => { stopped = true; };
  }
  getConversation(id) { return this.call('GET', `/api/conversations/${encodeURIComponent(id)}`); }
}
