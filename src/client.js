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
  listConversations({ limit, offset } = {}) {
    const q = new URLSearchParams();
    if (limit) q.set('limit', limit);
    if (offset) q.set('offset', offset);
    return this.call('GET', `/api/conversations?${q}`);
  }
  getConversation(id) { return this.call('GET', `/api/conversations/${encodeURIComponent(id)}`); }
}
