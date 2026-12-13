import test from 'node:test';
import assert from 'node:assert/strict';
import { ChatGPT, isChatGptUrl, fetchImagesInPage } from '../src/chatgpt.js';

test('ChatGPT origin comparison rejects hostname prefixes and embedded credentials', () => {
  assert(isChatGptUrl('https://chatgpt.com/c/abc'));
  for (const url of ['https://chatgpt.com.evil.example', 'https://u:p@chatgpt.com', 'http://chatgpt.com']) assert(!isChatGptUrl(url));
});

test('image CDN fetch never receives the ChatGPT bearer or cookies', async t => {
  const prior = globalThis.fetch, calls = [];
  t.after(() => { globalThis.fetch = prior; });
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url, options });
    if (url === '/api/auth/session') return { json: async () => ({ accessToken: 'synthetic-secret' }) };
    if (url.startsWith('/backend-api/')) return { json: async () => ({ download_url: 'https://cdn.example/image', file_name: 'fixture.png' }) };
    return { headers: new Headers({ 'content-type': 'image/png' }), arrayBuffer: async () => Uint8Array.from([1, 2, 3]).buffer };
  };
  await fetchImagesInPage({ conversationId: 'synthetic', ids: ['one'] });
  const download = calls.at(-1);
  assert.deepEqual(download.options.headers, {});
  assert.equal(download.options.credentials, 'omit');
});

// Runs the actual DOM snapshot callback against synthetic visible elements. No
// Playwright/browser/account is used; every mutating API records its invocation.
function composerFixture(t, { source = '', target = '', streaming = false, tag = 'TEXTAREA', lateDraft, beforeSubmit, submitStreaming = false, assistantBusy = false } = {}) {
  const prior = globalThis.document;
  t.after(() => { globalThis.document = prior; });
  let url = 'https://chatgpt.com/c/11111111-1111-1111-1111-111111111111';
  let text = source, generating = false;
  const mutations = [], navigations = [];
  const element = () => ({ value: tag === 'TEXTAREA' ? text : undefined, innerText: text, tagName: tag, disabled: false, getAttribute: () => null, getClientRects: () => [1] });
  globalThis.document = { querySelectorAll: selector => {
    if (selector.includes('#prompt-textarea')) return [element()];
    // Existing completed assistant messages must never count as generation.
    if (selector.includes('data-message-author-role')) return [{ ...element(), querySelectorAll: () => assistantBusy ? [element()] : [] }];
    return generating ? [element()] : [];
  } };
  const box = {
    first() { return this; },
    count: async () => { if (lateDraft) text = lateDraft; return 0; },
    click: async () => { mutations.push('click'); },
    fill: async value => { mutations.push('fill'); text = value; },
    evaluate: async fn => fn(element()),
    waitFor: async () => { if (beforeSubmit !== undefined) text = beforeSubmit; generating = submitStreaming; },
  };
  const page = {
    isClosed: () => false, url: () => url,
    evaluate: async (fn, arg) => fn(arg),
    goto: async value => { url = value; navigations.push(value); text = target; generating = streaming; },
    waitForSelector: async () => {},
    locator: selector => selector.includes('send-button') ? { ...box, click: async () => { mutations.push('send'); throw new Error('fixture send completed'); } } : box,
    keyboard: { press: async () => { mutations.push('press'); throw new Error('fixture send reached'); }, insertText: async value => { mutations.push('insertText'); text += value; } },
  };
  const bridge = new ChatGPT({ context: { pages: () => [page] } });
  bridge.status = async () => ({ loggedIn: true });
  return { bridge, mutations, navigations, text: () => text };
}

test('an active source draft is preserved without navigating or typing', async t => {
  const fixture = composerFixture(t, { source: 'my source draft' });
  await assert.rejects(fixture.bridge.ask({ prompt: 'fixture' }), /existing draft/);
  assert.deepEqual(fixture.navigations, []);
  assert.deepEqual(fixture.mutations, []);
  assert.equal(fixture.text(), 'my source draft');
});

for (const tag of ['TEXTAREA', 'DIV']) {
  for (const destination of ['conversation', 'new chat']) {
    test(`a restored ${tag} draft on ${destination} is preserved before any mutation`, async t => {
      const fixture = composerFixture(t, { target: 'restored target draft', tag });
      const opts = destination === 'conversation' ? { conversationId: '22222222-2222-2222-2222-222222222222' } : {};
      await assert.rejects(fixture.bridge.ask({ prompt: 'replacement', ...opts }), /existing draft/);
      assert.equal(fixture.navigations.length, 1);
      assert.equal(new URL(fixture.navigations[0]).pathname, destination === 'conversation' ? `/c/${opts.conversationId}` : '/');
      assert.deepEqual(fixture.mutations, []);
      assert.equal(fixture.text(), 'restored target draft');
    });
  }
}

test('an active target response blocks new-chat mutations and send', async t => {
  const fixture = composerFixture(t, { streaming: true });
  await assert.rejects(fixture.bridge.ask({ prompt: 'fixture' }), /active response/);
  assert.deepEqual(fixture.mutations, []);
});

test('a draft restored after page readiness still blocks typing', async t => {
  const fixture = composerFixture(t, { lateDraft: 'late draft' });
  await assert.rejects(fixture.bridge.ask({ prompt: 'replacement' }), /existing draft/);
  assert.deepEqual(fixture.mutations, []);
  assert.equal(fixture.text(), 'late draft');
});

test('malformed conversation IDs are rejected before navigation', async t => {
  const fixture = composerFixture(t);
  await assert.rejects(fixture.bridge.ask({ prompt: 'fixture', conversationId: '../other' }), /Invalid conversation ID/);
  assert.deepEqual(fixture.navigations, []);
  assert.deepEqual(fixture.mutations, []);
});

for (const state of [{ beforeSubmit: 'late user draft' }, { submitStreaming: true }]) {
  test(`a late ${state.submitStreaming ? 'active response' : 'draft'} blocks both send and Enter fallback`, async t => {
    const fixture = composerFixture(t, state);
    await assert.rejects(fixture.bridge.ask({ prompt: 'fixture' }), /existing draft or active response/);
    assert.deepEqual(fixture.mutations, ['click', 'fill']);
    assert.equal(fixture.text(), state.beforeSubmit ?? 'fixture');
  });
}

test('an aria-busy response blocks navigation even without a stop button', async t => {
  const fixture = composerFixture(t, { assistantBusy: true });
  await assert.rejects(fixture.bridge.ask({ prompt: 'fixture' }), /active response/);
  assert.deepEqual(fixture.navigations, []);
  assert.deepEqual(fixture.mutations, []);
});

for (const tag of ['TEXTAREA', 'DIV']) {
  test(`an idle ${tag} composer with completed replies reaches send with its own draft`, async t => {
    const fixture = composerFixture(t, { tag });
    // The fixture stops at submission; it never creates an actual response.
    await assert.rejects(fixture.bridge.ask({ prompt: 'fixture' }), /fixture send reached/);
    assert.deepEqual(fixture.mutations, ['click', tag === 'TEXTAREA' ? 'fill' : 'insertText', 'send', 'press']);
    assert.equal(fixture.text(), 'fixture');
  });
}
