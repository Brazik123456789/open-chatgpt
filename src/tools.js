// MCP tools. `backend` is either a local ChatGPT instance or the HTTP client for a running server.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

const asText = (obj) => ({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] });

// Long tools report their live step ("creating image", 41s…) as MCP progress notifications when the
// client asked for them (a progressToken); a failure comes back as an error result with ChatGPT's reason.
async function withProgress(backend, extra, run) {
  const token = extra?._meta?.progressToken;
  let stop = () => {};
  if (token !== undefined && backend.watch) {
    let n = 0;
    stop = backend.watch((p) => {
      extra.sendNotification({
        method: 'notifications/progress',
        params: { progressToken: token, progress: ++n, message: `${p.step} (${p.elapsedSeconds}s)` },
      }).catch(() => {});
    });
  }
  try {
    return await run();
  } catch (e) {
    const p = backend.progress ? await Promise.resolve(backend.progress()).catch(() => null) : null;
    return { isError: true, content: [{ type: 'text', text: `Failed${p?.failedAt ? ` while ${p.failedAt}` : ''}: ${e.message}` }] };
  } finally {
    stop();
  }
}

export function buildMcpServer(backend) {
  const server = new McpServer({ name: 'open-chatgpt', version: '0.3.0' });
  const long = (handler) => (args, extra) => withProgress(backend, extra, () => handler(args));

  const target = {
    conversation_id: z.string().optional().describe('The chat; defaults to the chat the bridge has open (the last one used)'),
    message_id: z.string().optional().describe('A specific reply; defaults to the last reply'),
  };
  const replyText = (r) => {
    const images = r.images?.length ? `\n\nimages:\n${r.images.map((i) => `- ${i.path || i.error}`).join('\n')}` : '';
    const took = r.elapsedSeconds ? `\ntook: ${r.elapsedSeconds}s` : '';
    return `${r.text}${images}\n\n---\nconversation_id: ${r.conversationId}\nmessage_id: ${r.messageId}${took}`;
  };

  server.registerTool(
    'chatgpt_ask',
    {
      title: 'Ask ChatGPT',
      description:
        'Send a message to ChatGPT using the signed-in chatgpt.com account and return the full reply. ' +
        'Pass conversation_id from an earlier reply to continue that chat; omit it to start a new chat. ' +
        'Can attach local files, set thinking effort, turn on web search, create images, use other + menu tools ' +
        'or send a transcribed recording. Reports live progress; call chatgpt_progress to check on it.',
      inputSchema: {
        prompt: z.string().optional().describe('The message to send (optional when audio_file or files are given)'),
        conversation_id: z.string().optional().describe('Continue this existing conversation'),
        project_id: z.string().optional().describe('Start the new chat inside this project (id from chatgpt_list_projects)'),
        model: z.string().optional().describe('Model slug for a new chat'),
        temporary: z.boolean().optional().describe('Use a temporary chat that is not saved to ChatGPT history'),
        files: z.array(z.string()).optional().describe('Absolute paths of local photos, videos or files to attach'),
        think: z.union([z.boolean(), z.enum(['instant', 'medium', 'high', 'extra_high', 'pro'])]).optional()
          .describe('Thinking effort: true = high, false = instant. Plus offers instant/medium/high, Pro adds extra_high/pro; Free and Go only have on/off. ChatGPT keeps this setting for later chats'),
        web_search: z.boolean().optional().describe('Turn on web search for this message'),
        create_image: z.boolean().optional().describe('Generate an image ("Create image"); the images are saved locally and their paths returned. To edit an image, attach it in files. Not available in temporary chats'),
        tool: z.string().optional().describe('Another tool from the + menu by its label, e.g. "Deep research"'),
        audio_file: z.string().optional()
          .describe('Absolute path of a local audio file (mp3/m4a/wav/webm/ogg, any length); ChatGPT transcribes it and sends the text as the message, with prompt appended'),
        timeout_seconds: z.number().int().min(10).optional()
          .describe('How long to wait for the answer (default 300; 3600 for Deep research)'),
      },
    },
    long(async ({ prompt, conversation_id, project_id, model, temporary, files, think, web_search, create_image, tool, audio_file, timeout_seconds }) => {
      const r = await backend.ask({
        prompt, conversationId: conversation_id, projectId: project_id, model, temporary, files, think,
        webSearch: web_search, image: create_image, tool, audioFile: audio_file, timeoutSeconds: timeout_seconds,
      });
      return asText((r.transcript ? `[transcribed audio: ${r.transcript}]\n\n` : '') + replyText(r));
    }),
  );

  server.registerTool(
    'chatgpt_progress',
    {
      title: 'Progress of the running ChatGPT request',
      description:
        'What the current (or last) long request is doing: action, state (running/done/failed), step ' +
        '(e.g. "uploading 2 files", "thinking", "creating image", "writing answer"), elapsedSeconds and error.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => asText(await backend.progress()),
  );

  server.registerTool(
    'chatgpt_transcribe',
    {
      title: 'Transcribe audio with ChatGPT',
      description:
        'Transcribe a local audio file with ChatGPT speech-to-text and return the text, without sending a message. ' +
        'Takes seconds even for long recordings; files over ~9 minutes are split automatically.',
      inputSchema: { audio_file: z.string().describe('Absolute path of an mp3/m4a/wav/webm/ogg file') },
    },
    long(async ({ audio_file }) => asText((await backend.transcribe({ audioFile: audio_file })).text)),
  );

  server.registerTool(
    'chatgpt_rate',
    {
      title: 'Rate a ChatGPT reply',
      description: 'Mark a reply as a good or bad response (thumbs up / down).',
      inputSchema: { ...target, rating: z.enum(['good', 'bad']) },
    },
    async ({ conversation_id, message_id, rating }) =>
      asText(await backend.rate({ conversationId: conversation_id, messageId: message_id, rating })),
  );

  server.registerTool(
    'chatgpt_regenerate',
    {
      title: 'Regenerate a ChatGPT reply',
      description: 'Regenerate a reply and return the new answer.',
      inputSchema: {
        ...target,
        mode: z.enum(['try_again', 'thinking', 'web_search']).optional().describe('try_again (default), thinking = "Use Thinking", web_search = "Search the web"'),
      },
    },
    long(async ({ conversation_id, message_id, mode }) =>
      asText(replyText(await backend.regenerate({ conversationId: conversation_id, messageId: message_id, mode })))),
  );

  server.registerTool(
    'chatgpt_read_aloud',
    {
      title: 'Read a ChatGPT reply aloud',
      description: 'Save ChatGPT\'s spoken "Read aloud" audio of a reply to a local file and return its path.',
      inputSchema: {
        ...target,
        voice: z.string().optional().describe('ChatGPT voice name (default "juniper")'),
        format: z.enum(['aac', 'mp3', 'opus']).optional().describe('Audio format (default aac)'),
        out_file: z.string().optional().describe('Where to save it; defaults to ~/.chatgpt-bridge/audio/<message_id>.<format>'),
      },
    },
    long(async ({ conversation_id, message_id, voice, format, out_file }) =>
      asText(await backend.readAloud({ conversationId: conversation_id, messageId: message_id, voice, format, outFile: out_file }))),
  );

  server.registerTool(
    'chatgpt_list_conversations',
    {
      title: 'List ChatGPT conversations',
      description: 'List conversations from the ChatGPT history, newest first, with pinned/archived flags (total is exact only when it is below the limit).',
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
        archived: z.boolean().optional().describe('List archived chats instead'),
        pinned: z.boolean().optional().describe('Only pinned chats'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ limit, offset, archived, pinned }) => asText(await backend.listConversations({ limit, offset, archived, pinned })),
  );

  server.registerTool(
    'chatgpt_get_conversation',
    {
      title: 'Read a ChatGPT conversation',
      description: 'Return every message of one conversation in order (role, text, id, model), plus its title and pinned/archived flags.',
      inputSchema: { conversation_id: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ conversation_id }) => asText(await backend.getConversation(conversation_id)),
  );

  server.registerTool(
    'chatgpt_search',
    {
      title: 'Search ChatGPT chats',
      description: 'Search chat titles and messages (and projects) like the sidebar search; returns matching chats with a snippet.',
      inputSchema: { query: z.string(), limit: z.number().int().min(1).max(50).optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ query, limit }) => asText(await backend.search({ query, limit })),
  );

  server.registerTool(
    'chatgpt_manage_conversation',
    {
      title: 'Pin, archive or rename a ChatGPT chat',
      description: 'Pin, unpin, archive, unarchive or rename a conversation (the chat\'s "More" menu). Returns the chat\'s new state.',
      inputSchema: {
        conversation_id: z.string(),
        action: z.enum(['pin', 'unpin', 'archive', 'unarchive', 'rename']),
        title: z.string().optional().describe('New title (rename only)'),
      },
    },
    async ({ conversation_id, action, title }) =>
      asText(await backend.manageConversation({ conversationId: conversation_id, action, title })),
  );

  server.registerTool(
    'chatgpt_list_memories',
    {
      title: 'List ChatGPT saved memories',
      description: 'Every saved memory (id, text, last update) and how much of the memory space is used.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => asText(await backend.listMemories()),
  );

  server.registerTool(
    'chatgpt_delete_memory',
    {
      title: 'Delete a ChatGPT saved memory',
      description: 'Delete one saved memory by id (from chatgpt_list_memories). This cannot be undone; only do it when the user asked.',
      inputSchema: { memory_id: z.string() },
      annotations: { destructiveHint: true },
    },
    async ({ memory_id }) => asText(await backend.deleteMemory({ memoryId: memory_id })),
  );

  server.registerTool(
    'chatgpt_profile',
    {
      title: 'ChatGPT profile',
      description: 'The signed-in account (name, email, plan), its custom instructions and memory usage.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => asText(await backend.profile()),
  );

  server.registerTool(
    'chatgpt_list_projects',
    {
      title: 'List ChatGPT projects',
      description: 'Projects with their id and latest chats; pass a project id to chatgpt_ask as project_id.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => asText(await backend.listProjects()),
  );

  server.registerTool(
    'chatgpt_status',
    {
      title: 'ChatGPT login status',
      description: 'Whether the bridge is signed in to ChatGPT, and as whom.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => asText(await backend.status()),
  );

  return server;
}
