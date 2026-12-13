import { constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, basename, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import {validateLineage} from './lineage.js';
import {normalizeExpectedTarget,targetDigest,OWN_MAX_UPLOAD_BYTES} from './owned-target.js';

const MAX_BYTES = OWN_MAX_UPLOAD_BYTES;
const rejected = (message, status = 400) => Object.assign(new Error(message), { status });

function directory(path) {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw rejected('unsafe upload directory', 409);
}

function syncDirectory(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function writeDurable(path, data) {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
}

function readRegular(path, maxBytes) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes) throw rejected('unsafe upload file', 409);
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

// A complete directory is the commit unit: competing processes can only observe
// one immutable ID -> original name / canonical path / content. Private staging
// directories left by a crash are never treated as committed IDs.
export function saveUpload(root,input,options={}){
  // Protocol0 cannot narrow journal expiry or send an ACK for a rejected target.
  if(options.ownedEpoch?.config.version!==2&&input?.expectedTarget!==undefined)throw rejected('strict OWN target requires owned-v2',409);
  if(options.ownedEpoch){
    if(options.ownedEpoch.config.version===2&&input&&Object.keys(input).some(k=>!['id','name','bytes','lineage','expectedTarget'].includes(k)))throw rejected('unsupported strict upload option');
    return options.ownedEpoch.prepareUpload(input?.lineage,input?.expectedTarget).then(()=>commitUpload(root,input,options));
  }
  return commitUpload(root,input,options);
}
function commitUpload(root, input, {requireLineage = false,ownedEpoch=null} = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw rejected('invalid upload');
  const { id, name, bytes } = input;
  let expectedTarget=ownedEpoch?.config.version===2?normalizeExpectedTarget(input.expectedTarget):undefined;
  if(ownedEpoch?.config.version===2){ownedEpoch.assertTarget(expectedTarget);expectedTarget=ownedEpoch.expectedTarget();if(resolve(root)!==ownedEpoch.paths?.uploads)throw rejected('upload namespace mismatch',409);}else if(input.expectedTarget!==undefined)throw rejected('strict OWN target requires owned-v2',409);
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(id) || typeof name !== 'string' || !name || name.length > 1024 || typeof bytes !== 'string') {
    throw rejected('invalid upload');
  }
  if (bytes.length > 4 * Math.ceil(MAX_BYTES / 3)) throw rejected('upload size rejected', 413);
  const data = Buffer.from(bytes, 'base64');
  if (data.length > MAX_BYTES) throw rejected('upload size rejected', 413);
  if (!data.length || data.toString('base64') !== bytes) throw rejected('upload encoding rejected');
  let lineage = input.lineage || requireLineage ? validateLineage(input.lineage,ownedEpoch?.clock()??Date.now()) : undefined;
  const safe = basename(name.replace(/\\/g, '/')).replace(/[^a-zA-Z0-9_.-]/g, '_').replace(/^\.+/, '').slice(0, 120) || 'file.bin';
  const sha256 = createHash('sha256').update(data).digest('hex');
  if(ownedEpoch)lineage=ownedEpoch.admitUpload({id,name,sha256,bytes:data.length,lineage,expectedTarget});
  root = resolve(root);
  const folder = join(root, id);
  const path = join(folder, 'file', safe);
  let staging;
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    directory(root);
    staging = mkdtempSync(join(root, '.pending-'));
    mkdirSync(join(staging, 'file'), { mode: 0o700 });
    // A crash can leave staging bytes. Publish their original lineage durably first.
    writeDurable(join(staging, 'manifest.json'), JSON.stringify({ name, safe, sha256, bytes: data.length, ...(lineage ? {lineage} : {}),...(expectedTarget?{uploadId:id,expectedTarget}:{}) }));
    syncDirectory(staging);
    syncDirectory(root);
    writeDurable(join(staging, 'file', safe), data);
    syncDirectory(join(staging, 'file'));
    syncDirectory(staging);
    try {
      renameSync(staging, folder);
      staging = null;
    } catch (error) {
      if (!['EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EISDIR'].includes(error.code)) throw error;
      // Fail closed on old/incomplete directories, links, or changed name/bytes.
      directory(folder);
      directory(join(folder, 'file'));
      const entries = readdirSync(folder).sort();
      const files = readdirSync(join(folder, 'file'));
      if (entries.join(',') !== 'file,manifest.json' || files.length !== 1 || files[0] !== safe) {
        throw rejected('upload ID conflicts with existing upload', 409);
      }
      let manifest;
      try { manifest = JSON.parse(readRegular(join(folder, 'manifest.json'), 16 * 1024)); }
      catch { throw rejected('upload ID conflicts with existing upload', 409); }
      if (JSON.stringify(manifest.lineage) !== JSON.stringify(lineage) || targetDigest(manifest.expectedTarget??null)!==targetDigest(expectedTarget??null) || manifest.name !== name || manifest.safe !== safe || manifest.sha256 !== sha256 || manifest.bytes !== data.length || !readRegular(path, MAX_BYTES).equals(data)) {
        throw rejected('upload ID reused with different name or content', 409);
      }
    }
    // Also fsync on retries: a process may have died between rename and fsync.
    syncDirectory(root);
    ownedEpoch?.uploadDone(id);
    return { path, sha256, bytes: data.length, ...(lineage ? {lineage} : {}),...(expectedTarget?{uploadId:id,expectedTarget}:{}) };
  } catch (error) {
    ownedEpoch?.uploadDone(id);
    if (error.status) throw error;
    // Do not expose local filesystem paths through the HTTP error response.
    throw rejected('upload storage unavailable or unsafe', 409);
  } finally {
    if (staging) {
      try { rmSync(staging, { recursive: true, force: true }); }
      catch { ownedEpoch?.holdCleanup();throw rejected('upload staging cleanup failed', 409); }
    }
  }
}

// Resolve only committed IDs, never a caller-provided filesystem path.
export function getUpload(root, id, {ownedEpoch=null,expectedTarget}={}) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(id)) throw rejected('invalid upload ID');
  try {
    ownedEpoch?.assertTarget(expectedTarget);
    root = resolve(root); directory(root); const folder = join(root,id); directory(folder); directory(join(folder,'file'));
    const manifest = JSON.parse(readRegular(join(folder,'manifest.json'),16*1024));
    const lineage = validateLineage(manifest.lineage,ownedEpoch?.clock()??Date.now());
    ownedEpoch?.validateUpload(id,lineage,expectedTarget);
    if(ownedEpoch?.config.version===2&&(manifest.uploadId!==id||targetDigest(manifest.expectedTarget)!==targetDigest(normalizeExpectedTarget(expectedTarget))))throw Error();
    if (typeof manifest.safe !== 'string' || basename(manifest.safe) !== manifest.safe || !manifest.safe || manifest.safe === '..') throw Error();
    const path = join(folder,'file',manifest.safe), bytes = readRegular(path,MAX_BYTES);
    if (bytes.length !== manifest.bytes || createHash('sha256').update(bytes).digest('hex') !== manifest.sha256) throw Error();
    return {path,sha256:manifest.sha256,bytes:manifest.bytes,lineage,...(manifest.expectedTarget?{uploadId:id,expectedTarget:manifest.expectedTarget}:{})};
  } catch { throw rejected('upload unavailable, expired or unsafe',409); }
}
