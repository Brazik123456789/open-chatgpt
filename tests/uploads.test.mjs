import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { saveUpload } from '../src/uploads.js';

const input = { id: 'fixture', name: '../../private.txt', bytes: Buffer.from('fixture').toString('base64') };
function rootFor(t) {
  const root = mkdtempSync(join(tmpdir(), 'open-chatgpt-upload-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('one upload ID binds the original name, canonical path and bytes', t => {
  const root = rootFor(t);
  const a = saveUpload(root, input), b = saveUpload(root, input);
  assert.deepEqual(a, b);
  assert.equal(readFileSync(a.path, 'utf8'), 'fixture');
  assert.equal(a.path, join(root, input.id, 'file', 'private.txt'));
  for (const changed of [
    { name: 'other.txt', bytes: Buffer.from('changed').toString('base64') },
    { name: 'other.txt' },
    { name: 'private.txt' }, // Same sanitized basename still cannot change the original name.
    { bytes: Buffer.from('changed').toString('base64') },
  ]) assert.throws(() => saveUpload(root, { ...input, ...changed }), { status: 409 });
  assert.deepEqual(readdirSync(root), ['fixture']);
  assert.deepEqual(readdirSync(join(root, input.id, 'file')), ['private.txt']);
});

test('upload validation retains the 20 MiB cap and rejects malformed encoding and paths', t => {
  const root = rootFor(t);
  for (const changed of [{ id: '../escape' }, { id: 1 }, { bytes: '%%%' }, { bytes: '' }, { name: '' }]) {
    assert.throws(() => saveUpload(root, { ...input, ...changed }), { status: 400 });
  }
  assert.throws(() => saveUpload(root, null), { status: 400 });
  assert.throws(() => saveUpload(root, { ...input, bytes: Buffer.alloc(20 * 1024 * 1024 + 1).toString('base64') }), { status: 413 });
  const data = Buffer.alloc(20 * 1024 * 1024, 17);
  const accepted = saveUpload(root, { ...input, bytes: data.toString('base64') });
  assert.equal(accepted.bytes, data.length);
  assert(readFileSync(accepted.path).equals(data));
});

test('concurrent processes commit one upload per ID and reject competing names/content', { timeout: 10000 }, async t => {
  const root = rootFor(t);
  const competing = { ...input, name: 'other.txt', bytes: Buffer.from('other').toString('base64') };
  const workers = Array.from({ length: 6 }, (_, index) => {
    const child = fork(new URL('./fixtures/upload-worker.mjs', import.meta.url), [], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    t.after(() => { if (child.connected) child.kill(); });
    let stderr = '';
    child.stderr.on('data', data => { stderr += data; });
    let readyResolve, resultResolve, resultReject;
    const ready = new Promise(resolve => { readyResolve = resolve; });
    const result = new Promise((resolve, reject) => { resultResolve = resolve; resultReject = reject; });
    child.on('message', message => message.ready ? readyResolve() : resultResolve(message));
    child.on('error', resultReject);
    child.on('exit', code => { if (code) resultReject(new Error(`worker failed: ${stderr}`)); });
    return { child, ready, result, input: index % 2 ? competing : input };
  });
  await Promise.all(workers.map(worker => worker.ready));
  for (const worker of workers) worker.child.send({ root, input: worker.input });
  const results = await Promise.all(workers.map(worker => worker.result));
  const successful = results.filter(result => result.ok);
  assert.equal(successful.length, 3);
  assert(successful.every(result => result.name === successful[0].name));
  assert(successful.every(result => result.upload.path === successful[0].upload.path));
  assert(results.filter(result => !result.ok).every(result => result.status === 409));
  assert.deepEqual(readdirSync(root), ['fixture']);
  const winner = successful[0].name === input.name ? input : competing;
  assert.equal(readFileSync(successful[0].upload.path).toString('base64'), winner.bytes);
  assert.deepEqual(saveUpload(root, winner), successful[0].upload);
});

test('uncommitted crash remnants do not become an upload or prevent a complete retry', t => {
  const root = rootFor(t);
  const abandoned = join(root, '.pending-interrupted');
  mkdirSync(abandoned);
  writeFileSync(join(abandoned, 'partial'), 'incomplete');
  const a = saveUpload(root, input);
  assert.equal(readFileSync(a.path, 'utf8'), 'fixture');
  assert.deepEqual(saveUpload(root, input), a);
  assert.equal(readFileSync(join(abandoned, 'partial'), 'utf8'), 'incomplete');
  // An old/incomplete committed ID fails closed instead of silently adopting new bytes.
  mkdirSync(join(root, 'incomplete'));
  writeFileSync(join(root, 'incomplete', 'partial'), 'incomplete');
  assert.throws(() => saveUpload(root, { ...input, id: 'incomplete' }), { status: 409 });
});

test('upload roots, ID directories and payload symlinks cannot escape storage', t => {
  const root = rootFor(t), outside = rootFor(t);
  const linkedRoot = join(root, 'root-link');
  symlinkSync(outside, linkedRoot, 'dir');
  assert.throws(() => saveUpload(linkedRoot, input), { status: 409 });
  symlinkSync(outside, join(root, input.id), 'dir');
  assert.throws(() => saveUpload(root, input), { status: 409 });
  assert.deepEqual(readdirSync(outside), []);
  rmSync(join(root, input.id));
  const accepted = saveUpload(root, input);
  rmSync(accepted.path);
  const target = join(outside, 'target');
  writeFileSync(target, 'fixture');
  symlinkSync(target, accepted.path);
  assert.throws(() => saveUpload(root, input), { status: 409 });
  assert.equal(readFileSync(target, 'utf8'), 'fixture');
});

test('abrupt crash before first payload write leaves durable original staging lineage',async t=>{
  const {spawnSync}=await import('node:child_process');const root=rootFor(t),receivedAt=Date.now()-6*86400000;
  const lineage={sourceId:'fixture:crash',receivedAt,expiresAt:receivedAt+7*86400000};
  const result=spawnSync(process.execPath,[new URL('./fixtures/upload-crash-worker.mjs',import.meta.url).pathname,root,JSON.stringify({...input,lineage})]);
  assert.equal(result.status,73);
  const folders=readdirSync(root);assert.equal(folders.length,1);assert.ok(folders[0].startsWith('.pending-'));
  const staging=join(root,folders[0]);assert.deepEqual(JSON.parse(readFileSync(join(staging,'manifest.json'),'utf8')).lineage,lineage);
  assert.deepEqual(readdirSync(join(staging,'file')),['private.txt']);
  assert.equal(readFileSync(join(staging,'file','private.txt')).length,0);
  assert.deepEqual(saveUpload(root,{...input,lineage},{requireLineage:true}).lineage,lineage);
});
