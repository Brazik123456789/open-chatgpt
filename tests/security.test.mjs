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
function composerFixture(t, { source = '', target = '', streaming = false, tag = 'TEXTAREA', lateDraft, beforeSubmit, submitStreaming = false, assistantBusy = false, focusDraft, beforeMutationDraft, focusStreaming = false, focusOrigin, readOnly = false } = {}) {
  const prior = globalThis.document;
  t.after(() => { globalThis.document = prior; });
  let url = 'https://chatgpt.com/c/11111111-1111-1111-1111-111111111111';
  let text = source, generating = false;
  const mutations = [], navigations = [], events = [];
  class TextArea {
    get value() { return tag === 'TEXTAREA' ? text : undefined; }
    set value(value) { mutations.push('setValue'); text = value; }
    get innerText() { return text; }
    get textContent() { return text; }
    get tagName() { return tag; }
    disabled = false;
    readOnly = readOnly;
    getAttribute = () => null;
    getClientRects = () => [1];
    contains = () => false;
    dispatchEvent = event => { events.push(event.type); return true; };
  }
  const composer = new TextArea();
  const element = () => composer;
  globalThis.document = {
    activeElement: null,
    location: { get href() { return url; } },
    defaultView: { HTMLTextAreaElement: TextArea, InputEvent: Event, Event },
    querySelectorAll: selector => {
      if (selector.includes('#prompt-textarea')) return [composer];
      // Existing completed assistant messages must never count as generation.
      if (selector.includes('data-message-author-role')) return [{ ...element(), querySelectorAll: () => assistantBusy ? [composer] : [] }];
      return generating ? [composer] : [];
    },
  };
  composer.ownerDocument = globalThis.document;
  const box = {
    first() { return this; },
    count: async () => { if (lateDraft) text = lateDraft; return 0; },
    click: async () => {
      mutations.push('click');
      document.activeElement = composer;
      if (focusDraft !== undefined) text = focusDraft;
      if (focusOrigin) url = focusOrigin;
      if (focusStreaming) generating = true;
    },
    fill: async value => { mutations.push('fill'); text = value; },
    evaluate: async (fn, arg) => {
      if (beforeMutationDraft !== undefined) text = beforeMutationDraft;
      return fn(composer, arg);
    },
    waitFor: async () => { if (beforeSubmit !== undefined) text = beforeSubmit; generating = submitStreaming; },
  };
  const page = {
    isClosed: () => false, url: () => url,
    evaluate: async (fn, arg) => fn(arg),
    goto: async value => { url = value; navigations.push(value); text = target; generating = streaming; },
    waitForSelector: async () => {},
    locator: selector => selector.includes('send-button') ? { ...box, click: async () => { mutations.push('send'); throw new Error('fixture send completed'); } } : box,
    keyboard: {
      press: async key => {
        if (key === 'Shift+Enter') { mutations.push('newline'); text += '\n'; return; }
        mutations.push('press'); throw new Error('fixture send reached');
      },
      insertText: async value => { mutations.push('insertText'); text += value; },
    },
  };
  const bridge = new ChatGPT({ context: { pages: () => [page] } });
  bridge.status = async () => ({ loggedIn: true });
  return { bridge, mutations, navigations, events, text: () => text };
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
    assert.deepEqual(fixture.mutations, ['click', 'setValue']);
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
    await assert.rejects(fixture.bridge.ask({ prompt: 'fixture' }), /fixture send completed/);
    assert.deepEqual(fixture.mutations, ['click', tag === 'TEXTAREA' ? 'setValue' : 'insertText', 'send']);
    assert.equal(fixture.text(), 'fixture');
  });
}

for (const tag of ['TEXTAREA', 'DIV']) {
  for (const destination of ['conversation', 'new chat']) {
    test(`a ${tag} draft restored during focus on ${destination} is never replaced, appended or sent`, async t => {
      const fixture = composerFixture(t, { tag, focusDraft: 'restored during focus' });
      const opts = destination === 'conversation' ? { conversationId: '22222222-2222-2222-2222-222222222222' } : {};
      await assert.rejects(fixture.bridge.ask({ prompt: 'replacement', ...opts }), /existing draft/);
      assert.deepEqual(fixture.mutations, ['click']);
      assert.deepEqual(fixture.events, []);
      assert.equal(fixture.text(), 'restored during focus');
    });
  }
  test(`a ${tag} draft present when the final DOM operation begins is preserved`, async t => {
    const fixture = composerFixture(t, { tag, beforeMutationDraft: 'restored before DOM operation' });
    await assert.rejects(fixture.bridge.ask({ prompt: 'replacement' }), /existing draft/);
    assert.deepEqual(fixture.mutations, ['click']);
    assert.deepEqual(fixture.events, []);
    assert.equal(fixture.text(), 'restored before DOM operation');
  });
  test(`a ${tag} focus navigation to another origin blocks all typing`, async t => {
    const fixture = composerFixture(t, { tag, focusOrigin: 'https://other.example/' });
    await assert.rejects(fixture.bridge.ask({ prompt: 'replacement' }), /origin changed/);
    assert.deepEqual(fixture.mutations, ['click']);
    assert.deepEqual(fixture.events, []);
    assert.equal(fixture.text(), '');
  });
  test(`an idle ${tag} composer preserves multiline prompt editing and its exact send check`, async t => {
    const fixture = composerFixture(t, { tag });
    await assert.rejects(fixture.bridge.ask({ prompt: 'first\nsecond' }), /fixture send completed/);
    assert.deepEqual(fixture.mutations, tag === 'TEXTAREA'
      ? ['click', 'setValue', 'send']
      : ['click', 'insertText', 'newline', 'insertText', 'send']);
    assert.deepEqual(fixture.events, tag === 'TEXTAREA' ? ['input', 'change'] : []);
    assert.equal(fixture.text(), 'first\nsecond');
  });
}

test('a response started during focus blocks the atomic textarea write and send', async t => {
  const fixture = composerFixture(t, { focusStreaming: true });
  await assert.rejects(fixture.bridge.ask({ prompt: 'replacement' }), /active response/);
  assert.deepEqual(fixture.mutations, ['click']);
  assert.deepEqual(fixture.events, []);
  assert.equal(fixture.text(), '');
});

test('a readonly textarea is not changed through the native setter', async t => {
  const fixture = composerFixture(t, { readOnly: true });
  await assert.rejects(fixture.bridge.ask({ prompt: 'replacement' }), /not editable/);
  assert.deepEqual(fixture.mutations, ['click']);
  assert.deepEqual(fixture.events, []);
  assert.equal(fixture.text(), '');
});

test('durable boundary executes before one click and never retries a rejected click', async t => {
  const fixture = composerFixture(t);let boundaries=0;
  await assert.rejects(fixture.bridge.ask({prompt:'fixture',onBeforeSend:async()=>{boundaries++;assert.ok(!fixture.mutations.includes('send'));}}),/fixture send completed/);
  assert.equal(boundaries,1);assert.equal(fixture.mutations.filter(x=>x==='send').length,1);assert.ok(!fixture.mutations.includes('press'));
});
test('failed durable boundary prevents Send entirely', async t => {
  const fixture = composerFixture(t);
  await assert.rejects(fixture.bridge.ask({prompt:'fixture',onBeforeSend:async()=>{throw Error('receipt unavailable');}}),/receipt unavailable/);
  assert.ok(!fixture.mutations.includes('send'));assert.ok(!fixture.mutations.includes('press'));
});
test('existing conversation model is rejected before navigation, draft mutation or Send', async t => {
  const fixture = composerFixture(t);
  await assert.rejects(fixture.bridge.ask({prompt:'fixture',conversationId:'11111111-1111-1111-1111-111111111111',model:'fake'}),/unsupported/);
  assert.deepEqual(fixture.mutations,[]);assert.deepEqual(fixture.navigations,[]);
});
