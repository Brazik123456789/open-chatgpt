// MCP tools. `backend` is either a local ChatGPT instance or the HTTP client for a running server.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

const asText = (obj) => ({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] });

export function buildMcpServer(backend) {
  const server = new McpServer({ name: 'chatgpt-bridge', version: '0.1.0' });

  const target = {
    conversation_id: z.string().optional().describe('The chat; defaults to the chat the bridge has open (the last one used)'),
    message_id: z.string().optional().describe('A specific reply; defaults to the last reply'),
  };
  const replyText = (r) => r.text + `\n\n---\nconversation_id: ${r.conversationId}\nmessage_id: ${r.messageId}`;

  server.registerTool(
    'chatgpt_ask',
    {
      title: 'Ask ChatGPT',
      description:
        'Send a message to ChatGPT using the signed-in chatgpt.com account and return the full reply. ' +
        'Pass conversation_id from an earlier reply to continue that chat; omit it to start a new chat. ' +
        'Can attach local files, set thinking effort, turn on web search, or dictate a local audio file.',
      inputSchema: {
        prompt: z.string().optional().describe('The message to send (optional when audio_file or files are given)'),
        conversation_id: z.string().optional().describe('Continue this existing conversation'),
        model: z.string().optional().describe('Model slug for a new chat, e.g. "gpt-5" or "gpt-5-thinking"'),
        temporary: z.boolean().optional().describe('Use a temporary chat that is not saved to ChatGPT history'),
        files: z.array(z.string()).optional().describe('Absolute paths of local photos, videos or files to attach'),
        think: z.union([z.boolean(), z.enum(['instant', 'medium', 'high', 'extra_high', 'pro'])]).optional()
          .describe('Thinking effort: true = high, false = instant. Plus offers instant/medium/high, Pro adds extra_high/pro; Free and Go only have on/off. ChatGPT keeps this setting for later chats'),
        web_search: z.boolean().optional().describe('Turn on web search for this message'),
        create_image: z.boolean().optional().describe('Generate an image ("Create image"); the images are saved locally and their paths returned. Not available in temporary chats'),
        tool: z.string().optional().describe('Another tool from the + menu by its label, e.g. "Deep research"'),
        audio_file: z.string().optional()
          .describe('Absolute path of a local audio file (mp3/m4a/wav/webm/ogg, any length); ChatGPT transcribes it and sends the text as the message, with prompt appended'),
      },
    },
    async ({ prompt, conversation_id, model, temporary, files, think, web_search, create_image, tool, audio_file }) => {
      const r = await backend.ask({
        prompt, conversationId: conversation_id, model, temporary, files, think,
        webSearch: web_search, image: create_image, tool, audioFile: audio_file,
      });
      const images = r.images?.length ? `\n\nimages:\n${r.images.map((i) => `- ${i.path || i.error}`).join('\n')}` : '';
      return asText((r.transcript ? `[transcribed audio: ${r.transcript}]\n\n` : '') + replyText(r) + images);
    },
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
    async ({ audio_file }) => asText((await backend.transcribe({ audioFile: audio_file })).text),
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
    async ({ conversation_id, message_id, mode }) =>
      asText(replyText(await backend.regenerate({ conversationId: conversation_id, messageId: message_id, mode }))),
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
    async ({ conversation_id, message_id, voice, format, out_file }) =>
      asText(await backend.readAloud({ conversationId: conversation_id, messageId: message_id, voice, format, outFile: out_file })),
  );

  server.registerTool(
    'chatgpt_list_conversations',
    {
      title: 'List ChatGPT conversations',
      description: 'List recent conversations from the ChatGPT history, newest first.',
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ limit, offset }) => asText(await backend.listConversations({ limit, offset })),
  );

  server.registerTool(
    'chatgpt_get_conversation',
    {
      title: 'Read a ChatGPT conversation',
      description: 'Return the messages of one ChatGPT conversation.',
      inputSchema: { conversation_id: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ conversation_id }) => asText(await backend.getConversation(conversation_id)),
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
