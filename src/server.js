// Local HTTP server: REST API, an OpenAI-compatible /v1/chat/completions, and MCP at /mcp.
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import {join} from 'node:path';
import {HOME} from './config.js';
import {saveUpload,getUpload} from './uploads.js';
import {AccountOperations} from './operations.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { buildMcpServer } from './tools.js';

const ACCOUNT_DEFAULT_MODELS = new Set(['', 'chatgpt', 'chatgpt-web', 'default', 'auto']);

function readJson(req) {
  return new Promise((resolve, reject) => {
    let raw = '', size = 0, rejected = false;
    req.on('data', c => {
      size += c.length;
      if(size > 30 * 1024 * 1024){if(!rejected)reject(Object.assign(new Error('body too large'),{status:413}));rejected=true;return;}
      if(!rejected)raw += c;
    });
    req.on('end', () => {
      if (rejected) return;
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(Object.assign(new Error('invalid JSON body'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

function send(res, status, obj, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(obj));
}

const partText = (content) =>
  typeof content === 'string' ? content : (content || []).filter((p) => p.type === 'text').map((p) => p.text).join('\n');

// ChatGPT web keeps its own memory per conversation, so a stateless OpenAI-style call
// becomes one prompt; with conversation_id only the newest user message is sent.
function promptFromMessages(messages, continuing) {
  const msgs = (messages || []).map((m) => ({ role: m.role, text: partText(m.content).trim() })).filter((m) => m.text);
  const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
  if (!lastUser) throw Object.assign(new Error('messages must include a user message'), { status: 400 });
  if (continuing) return lastUser.text;
  const system = msgs.filter((m) => m.role === 'system' || m.role === 'developer').map((m) => m.text);
  const turns = msgs.filter((m) => m.role === 'user' || m.role === 'assistant');
  if (!system.length && turns.length === 1) return lastUser.text;
  const history = turns.slice(0, -1).map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.text}`);
  return [
    system.length ? `Instructions:\n${system.join('\n\n')}` : '',
    history.length ? `Conversation so far:\n${history.join('\n\n')}` : '',
    `Now reply to this message:\n${lastUser.text}`,
  ].filter(Boolean).join('\n\n');
}

export function startServer({ chatgpt, port, apiKey, stateRoot = HOME,ownedEpoch=chatgpt.ownedEpoch??null }) {
  const uploads = ()=>ownedEpoch?.paths?.uploads??join(stateRoot,'uploads');
  const operations = new AccountOperations(ownedEpoch?.config.operationsRoot??join(stateRoot,'operations'),chatgpt,uploads(),{ownedEpoch});
  chatgpt.operationGuard = (id) => {const active=operations.active();if(active&&active.id!==id)throw Object.assign(new Error('browser profile has an unresolved operation; no mutation performed'),{status:409});};
  const authed = (req) => {
    const h = req.headers.authorization || '';
    return h === `Bearer ${apiKey}` || req.headers['x-api-key'] === apiKey;
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;
    try {
      if (path === '/health') return send(res, 200, { ok: true });
      if (!authed(req)) return send(res, 401, { error: { message: 'missing or wrong API key (Authorization: Bearer <key>)' } });

      if(ownedEpoch&&!['/api/status','/api/progress','/api/brazikai/capabilities','/api/brazikai/upload','/api/brazikai/ask','/api/brazikai/transcribe','/api/brazikai/session/open','/api/brazikai/session/confirm','/api/brazikai/projects','/api/brazikai/catalog/v1/list','/api/brazikai/catalog/v1/read','/api/brazikai/catalog/v1/attach'].includes(path)&&!/^\/api\/brazikai\/operations\//.test(path))throw Object.assign(Error('OWN_DURABLE_INTERFACE_REQUIRED'),{status:409,definite:true});
      if (path === '/mcp') {
        if (req.method !== 'POST') return send(res, 405, { error: { message: 'stateless MCP: use POST' } });
        const body = await readJson(req);
        const mcp = buildMcpServer(chatgpt);
        // SSE responses, so progress notifications reach the client while a tool runs.
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on('close', () => { transport.close(); mcp.close(); });
        await mcp.connect(transport);
        return transport.handleRequest(req, res, body);
      }

      if (req.method === 'GET' && path === '/api/status') return send(res, 200, await chatgpt.status());
      if (req.method === 'GET' && path === '/api/progress') return send(res, 200, chatgpt.progress());
      if (req.method === 'GET' && path === '/api/profile') return send(res, 200, await chatgpt.profile());
      if (req.method === 'GET' && path === '/api/projects') return send(res, 200, await chatgpt.listProjects());
      if (req.method === 'GET' && path === '/api/memories') return send(res, 200, await chatgpt.listMemories());
      const memMatch = path.match(/^\/api\/memories\/([^/]+)$/);
      if (req.method === 'DELETE' && memMatch) return send(res, 200, await chatgpt.deleteMemory({ memoryId: decodeURIComponent(memMatch[1]) }));
      if (req.method === 'GET' && path === '/api/search') {
        return send(res, 200, await chatgpt.search({ query: url.searchParams.get('q'), limit: Number(url.searchParams.get('limit')) || 10 }));
      }
      const manageMatch = path.match(/^\/api\/conversations\/([^/]+)\/(pin|unpin|archive|unarchive|rename)$/);
      if (req.method === 'POST' && manageMatch) {
        const b = await readJson(req);
        return send(res, 200, await chatgpt.manageConversation({ conversationId: decodeURIComponent(manageMatch[1]), action: manageMatch[2], title: b.title }));
      }

      if(req.method==='POST'&&['/api/brazikai/session/open','/api/brazikai/session/confirm'].includes(path)){
        const body=await readJson(req),allowed=path.endsWith('/open')?['generation']:['generation','expectedBindingRevision'];
        if(!body||Object.keys(body).some(k=>!allowed.includes(k))||Object.values(body).some(v=>!Number.isSafeInteger(v)||v<0)||path.endsWith('/confirm')&&(!Number.isSafeInteger(body.generation)||!Number.isSafeInteger(body.expectedBindingRevision)))throw Object.assign(Error('invalid session request'),{status:400});
        return send(res,200,{session:await (path.endsWith('/open')?chatgpt.openOwnedSession(body):chatgpt.confirmOwnedSession(body))});
      }
      if(req.method==='GET'&&path==='/api/brazikai/projects')return send(res,200,await chatgpt.listProjects());
      if(req.method==='POST'&&['/api/brazikai/catalog/v1/list','/api/brazikai/catalog/v1/read','/api/brazikai/catalog/v1/attach'].includes(path)){
        const body=await readJson(req),list=path.endsWith('/list'),allowed=list?['expectedTarget','cursor','limit']:['expectedTarget','conversationId','cursor','limit'];
        if(!body||Array.isArray(body)||Object.keys(body).some(k=>!allowed.includes(k)))throw Object.assign(Error('invalid catalog request'),{status:400});
        if(!ownedEpoch||ownedEpoch.config.version!==2)throw Object.assign(Error('OWN_V2_REQUIRED'),{status:409});
        return send(res,200,await (list?chatgpt.catalogList(body):chatgpt.catalogRead({...body,attach:path.endsWith('/attach')})));
      }
      const proofMatch=path.match(/^\/api\/brazikai\/operations\/([a-zA-Z0-9_-]{1,100})\/proof$/);
      if(req.method==='GET'&&proofMatch)return send(res,200,{proof:operations.proof(proofMatch[1])});

      if (req.method === 'POST' && path === '/api/brazikai/upload') {
        return send(res, 200, await saveUpload(uploads(), await readJson(req), {requireLineage:true,ownedEpoch}));
      }

      if (req.method === 'GET' && path === '/api/brazikai/capabilities') {
        const owned=ownedEpoch?.snapshot();
        const status = owned?{loggedIn:owned.loggedIn,plan:null}:await chatgpt.status();
        return send(res,200,{schema:1,loggedIn:status.loggedIn===true,plan:status.plan??null,models:[],modelCatalog:'unavailable',modelSelection:false,thinkingSelection:false,projects:true,projectsRoute:owned?'/api/brazikai/projects':'/api/projects',rename:owned?'local-title-only':'remote',uploadLineage:true,completeTranscription:owned?owned.mediaRecipe.completeAsr:true,durableAsk:true,interrupt:false,steer:false,generatedDownloads:false,...(owned?{ownedEpoch:owned,media:owned.media,files:owned.mediaRecipe.files,mediaRecipe:owned.mediaRecipe,ownedApi:owned.ownedApi,sessionProtocol:owned.version===2?2:1,operationProof:true,...(owned.version===2?{catalog:{schema:1,listRoute:'/api/brazikai/catalog/v1/list',readRoute:'/api/brazikai/catalog/v1/read',attachRoute:'/api/brazikai/catalog/v1/attach'}}:{})}:{})});
      }
      if (req.method === 'POST' && path === '/api/brazikai/ask') return send(res,200,{operation:await operations.ask(await readJson(req))});
      const operationMatch = path.match(/^\/api\/brazikai\/operations\/([a-zA-Z0-9_-]{1,100})$/);
      if (req.method === 'GET' && operationMatch) return send(res,200,{operation:await operations.read(operationMatch[1])});
      if (req.method === 'POST' && path === '/api/brazikai/transcribe') {
        const b=await readJson(req);
        if(ownedEpoch)return send(res,200,{operation:await operations.transcribe(b)});
        if(!b||Object.keys(b).some(k=>!['uploadId'].includes(k)))throw Object.assign(new Error('invalid transcription request'),{status:400});
        const upload=getUpload(uploads(),b.uploadId,{ownedEpoch});
        const result=await chatgpt.transcribe({audioFile:upload.path,lineage:upload.lineage});
        // Expiry can pass during browser ASR; never qualify a result afterward.
        getUpload(uploads(),b.uploadId,{ownedEpoch});
        return send(res,200,{...result,lineage:upload.lineage});
      }

      if (req.method === 'POST' && path === '/api/ask') {
        const b = await readJson(req);
        return send(res, 200, await chatgpt.ask({
          prompt: b.prompt,
          conversationId: b.conversationId || b.conversation_id,
          model: b.model,
          temporary: b.temporary,
          files: b.files,
          think: b.think,
          webSearch: b.webSearch ?? b.web_search,
          image: b.image ?? b.create_image,
          tool: b.tool,
          audioFile: b.audioFile || b.audio_file,
          projectId: b.projectId || b.project_id,
          timeoutSeconds: b.timeoutSeconds || b.timeout_seconds,
        }));
      }

      if (req.method === 'POST' && path === '/api/transcribe') {
        const b = await readJson(req);
        return send(res, 200, await chatgpt.transcribe({ audioFile: b.audioFile || b.audio_file }));
      }

      if (req.method === 'POST' && ['/api/rate', '/api/regenerate', '/api/read-aloud'].includes(path)) {
        const b = await readJson(req);
        const target = { conversationId: b.conversationId || b.conversation_id, messageId: b.messageId || b.message_id };
        if (path === '/api/rate') return send(res, 200, await chatgpt.rate({ ...target, rating: b.rating }));
        if (path === '/api/regenerate') return send(res, 200, await chatgpt.regenerate({ ...target, mode: b.mode }));
        return send(res, 200, await chatgpt.readAloud({ ...target, voice: b.voice, format: b.format, outFile: b.outFile || b.out_file }));
      }

      if (req.method === 'GET' && path === '/api/conversations') {
        return send(res, 200, await chatgpt.listConversations({
          limit: Number(url.searchParams.get('limit')) || 20,
          offset: Number(url.searchParams.get('offset')) || 0,
          archived: url.searchParams.get('archived') === 'true',
          pinned: url.searchParams.get('pinned') === 'true',
        }));
      }
      const convMatch = path.match(/^\/api\/conversations\/([^/]+)$/);
      if (req.method === 'GET' && convMatch) return send(res, 200, await chatgpt.getConversation(decodeURIComponent(convMatch[1])));

      if (req.method === 'GET' && path === '/v1/models') {
        const ids = (await chatgpt.status()).loggedIn ? ['chatgpt'] : [];
        return send(res, 200, { object: 'list', data: ids.map((id) => ({ id, object: 'model', owned_by: 'chatgpt-web' })) });
      }

      if (req.method === 'POST' && path === '/v1/chat/completions') return chatCompletions(req, res, chatgpt);

      return send(res, 404, { error: { message: `no route ${req.method} ${path}` } });
    } catch (e) {
      if (res.headersSent) return res.end();
      return send(res, e.status || 500, { error: { message: path.startsWith('/api/brazikai/') ? (e.status && e.status < 500 ? e.message : 'account operation failed') : e.message, ...(path.startsWith('/api/brazikai/') ? {definite:e.definite===true,...(e.notDispatched===true?{notDispatched:true}:{})} : {}) } });
    }
  });

  return new Promise((resolve,reject) => {server.once('error',reject);server.listen(port,'127.0.0.1',()=>resolve(server));});
}

async function chatCompletions(req, res, chatgpt) {
  const b = await readJson(req);
  const conversationId = b.conversation_id || req.headers['x-conversation-id'];
  const prompt = promptFromMessages(b.messages, !!conversationId);
  const model = ACCOUNT_DEFAULT_MODELS.has(b.model || '') ? undefined : b.model;
  const id = `chatcmpl-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const opts = { prompt, conversationId, model, temporary: b.temporary };

  if (!b.stream) {
    const r = await chatgpt.ask(opts);
    return send(res, 200, {
      id, object: 'chat.completion', created, model: r.model || b.model || 'chatgpt',
      conversation_id: r.conversationId,
      choices: [{ index: 0, message: { role: 'assistant', content: r.text }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }, r.conversationId ? { 'x-conversation-id': r.conversationId } : {});
  }

  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  const chunk = (delta, finish = null, extra = {}) =>
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: b.model || 'chatgpt', ...extra, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
  chunk({ role: 'assistant', content: '' });
  try {
    const r = await chatgpt.ask({ ...opts, onDelta: (d) => chunk({ content: d }) });
    chunk({}, 'stop', { conversation_id: r.conversationId });
  } catch (e) {
    res.write(`data: ${JSON.stringify({ error: { message: e.message } })}\n\n`);
  }
  res.write('data: [DONE]\n\n');
  res.end();
}
