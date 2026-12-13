import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import { startServer } from '../src/server.js';

// Only the local HTTP handler is started: no Chrome/bridge CLI/provider exists.
test('upload HTTP errors are bounded 400/413 responses and retain auth/body limits', async t => {
  const stateRoot=mkdtempSync(join(tmpdir(),'open-chatgpt-http-'));t.after(()=>rmSync(stateRoot,{recursive:true,force:true}));
  const server = await startServer({ chatgpt: {}, port: 0, apiKey: 'fixture-local-key',stateRoot });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/api/brazikai/upload`;
  const post = (body, authenticated = true) => fetch(url, {
    method: 'POST', headers: authenticated ? { Authorization: 'Bearer fixture-local-key' } : {}, body,
  });
  assert.equal((await post('{}', false)).status, 401);
  for (const body of ['{', 'null', JSON.stringify({ id: 'fixture', name: 'file.txt', bytes: '%%%' }), JSON.stringify({ id: '../escape', name: 'file.txt', bytes: 'YWJj' })]) {
    const response = await post(body);
    assert.equal(response.status, 400);
    const error = (await response.json()).error.message;
    assert(error.length < 100);
    assert(!error.includes('uploads/'));
  }
  const oversized = await post(JSON.stringify({ id: 'fixture', name: 'file.txt', bytes: Buffer.alloc(20 * 1024 * 1024 + 1).toString('base64') }));
  assert.equal(oversized.status, 413);
  assert.equal((await post(' '.repeat(30 * 1024 * 1024 + 1))).status, 413);
});
