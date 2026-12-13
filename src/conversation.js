// Preserve every graph node and message boundary. Empty/image/tool/hidden nodes
// must never disappear and make a later answer look adjacent to an older user.
export function conversationHistory(data) {
  const mapping = data?.mapping;
  const entries = mapping && typeof mapping === 'object' && !Array.isArray(mapping) ? Object.entries(mapping) : [];
  const nodes = entries.map(([nodeId, node]) => {
    const message = node?.message, content = message?.content || {};
    const parts = Array.isArray(content.parts) ? content.parts : [];
    return {
      nodeId, parentNodeId: node?.parent ?? null,
      id: typeof message?.id === 'string' ? message.id : null,
      role: typeof message?.author?.role === 'string' ? message.author.role : null,
      text: ['text','multimodal_text'].includes(content.content_type) ? parts.filter(part => typeof part === 'string').join('\n').trim() : '',
      contentType: content.content_type ?? null,
      hidden: message?.metadata?.is_visually_hidden_from_conversation === true,
      channel: message?.channel ?? null, recipient: message?.recipient ?? null,
      model: message?.metadata?.model_slug ?? null, created: message?.create_time ?? null,
      status: message?.status ?? null,
    };
  });
  const byId = new Map(nodes.map(node => [node.nodeId,node]));
  let complete = entries.every(([,node]) => node && Object.hasOwn(node,'parent') && (node.parent === null || typeof node.parent === 'string')) && nodes.length > 0 && nodes.length <= 20000 && typeof data?.current_node === 'string' && byId.has(data.current_node);
  // Validate all graph branches, not only the active visible path. Missing edges
  // and cycles are inconclusive evidence, never authority to clear a receipt.
  const done = new Set();
  for (const node of nodes) {
    const path = new Set(); let current = node;
    while (current && !done.has(current.nodeId)) {
      if (path.has(current.nodeId)) { complete = false; break; }
      path.add(current.nodeId);
      if (current.parentNodeId === null) break;
      if (typeof current.parentNodeId !== 'string' || !byId.has(current.parentNodeId)) { complete = false; break; }
      current = byId.get(current.parentNodeId);
    }
    for (const id of path) done.add(id);
  }
  const active = [], seen = new Set(); let current = byId.get(data?.current_node);
  while (current && !seen.has(current.nodeId)) {
    active.push(current); seen.add(current.nodeId); current = byId.get(current.parentNodeId);
  }
  return { messages: active.reverse(), graph: { complete, currentNodeId: data?.current_node ?? null, nodes } };
}

/** A public final text answer must descend from the exact marker user, without
 * crossing any other user or opaque boundary. Branch ambiguity remains unknown. */
export function exactTurnAnswer(history, prompt, messageId) {
  if (history?.graph?.complete !== true || !Array.isArray(history.graph.nodes) || history.graph.nodes.length > 20000) return null;
  const nodes = history.graph.nodes, byId = new Map(nodes.map(node => [node.nodeId,node]));
  if (byId.size !== nodes.length || !byId.has(history.graph.currentNodeId)) return null;
  const users = nodes.filter(node => node.role === 'user' && node.id && node.text === prompt);
  if (users.length !== 1 || users[0].hidden) return null;
  const user = users[0], matches = [];
  for (const answer of nodes) {
    if (answer.role !== 'assistant' || !answer.id || answer.hidden || !['final',null].includes(answer.channel) || !['all',null].includes(answer.recipient) || typeof answer.text !== 'string' || !answer.text.trim() || answer.text.length > 500000 || answer.status !== 'finished_successfully' || (messageId && answer.id !== messageId)) continue;
    const visited = new Set([answer.nodeId]); let parentId = answer.parentNodeId, belongs = false;
    while (typeof parentId === 'string') {
      if (visited.has(parentId)) break;
      visited.add(parentId); const parent = byId.get(parentId);
      if (!parent) break;
      if (parent.nodeId === user.nodeId) { belongs = true; break; }
      if (!['assistant','tool','system'].includes(parent.role)) break;
      // A prior public final answer is another response boundary. Do not select
      // a later text node to stand in for an image-only/completed first answer.
      if (parent.role === 'assistant' && !parent.hidden && ['final',null].includes(parent.channel) && ['all',null].includes(parent.recipient)) break;
      parentId = parent.parentNodeId;
    }
    if (belongs) matches.push({user,answer});
  }
  if (matches.length !== 1) return null;
  const match = matches[0], after = [], seen = new Set();
  let current = byId.get(history.graph.currentNodeId);
  while (current && current.nodeId !== match.answer.nodeId && !seen.has(current.nodeId)) {
    after.push(current); seen.add(current.nodeId); current = byId.get(current.parentNodeId);
  }
  // An answer on an inactive alternate branch cannot qualify the current turn.
  if (!current || current.nodeId !== match.answer.nodeId) return null;
  after.reverse();
  // Further work before a new user boundary is inconclusive, even if an earlier
  // public item says finished. Another user's later turn may safely follow ours.
  if (after.length && after[0].role !== 'user') return null;
  return match;
}
