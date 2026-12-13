import { spawn } from 'node:child_process';
import { constants, openSync, closeSync, readFileSync, writeFileSync, fsyncSync, lstatSync, fstatSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
export const OWN_PROTOCOL = 2, REGISTRATION_SIZE = 449;
export const MSG = { GUARD_READY: 1, REGISTER: 2, SLOT_ACK: 3, BEGIN: 4, STARTED: 5, EXPIRY: 6, EXPIRY_ACK: 7, STOP: 8, STOPPED: 9, PURGE: 10, PURGED: 11, CLOSE: 12, CLOSED: 13, FAILED: 14 };
const held = reason => Object.assign(Error(reason ?? 'OWN_SUPERVISOR_HELD'), { status: 409, definite: true });
const sha = value => createHash('sha256').update(value).digest('hex');
const branded = new WeakSet();
const fields = [['epoch', 37], ['generation', 24], ['nonce', 65], ['binding', 65], ['inventory', 65], ['basename', 80], ['dev', 24], ['ino', 24], ['lifetime', 65]];
export function registrationBytes(value) { if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.epoch ?? '') || value.basename !== 'terminal-' + value.epoch + '.slot' || !['nonce', 'binding', 'inventory', 'lifetime'].every(k => /^[a-f0-9]{64}$/.test(value[k] ?? '')) || !['generation', 'dev', 'ino'].every(k => /^(?:0|[1-9][0-9]{0,20})$/.test(String(value[k]))) || BigInt(value.generation) < 1n)
    throw held('OWN_REGISTRATION_INVALID'); const out = Buffer.alloc(REGISTRATION_SIZE); let offset = 0; for (const [name, size] of fields) {
    const text = String(value[name]);
    if (!text || !/^[a-zA-Z0-9._-]+$/.test(text) || Buffer.byteLength(text) >= size)
        throw held('OWN_REGISTRATION_INVALID');
    out.write(text, offset, 'ascii');
    offset += size;
} return out; }
export function frame(type, sequence, payload = Buffer.alloc(0)) { if (!Number.isInteger(type) || type < 1 || type > 14 || !Number.isSafeInteger(sequence) || sequence < 1 || sequence > 0xffffffff || payload.length > 4096)
    throw held('OWN_PROTOCOL_INVALID'); const out = Buffer.alloc(16 + payload.length); out.writeUInt32BE(0x42414f32, 0); out.writeUInt32BE((OWN_PROTOCOL << 16) | type, 4); out.writeUInt32BE(payload.length, 8); out.writeUInt32BE(sequence, 12); payload.copy(out, 16); return out; }
export class FrameReader {
    constructor() { this.buffer = Buffer.alloc(0); this.sequence = 0; }
    push(chunk) { this.buffer = Buffer.concat([this.buffer, chunk]); if (this.buffer.length > 8192)
        throw held('OWN_PROTOCOL_INVALID'); const results = []; while (this.buffer.length >= 16) {
        const b = this.buffer, version = b.readUInt32BE(4), size = b.readUInt32BE(8), sequence = b.readUInt32BE(12);
        if (b.readUInt32BE(0) !== 0x42414f32 || (version >>> 16) !== 2 || size > 4096 || sequence !== this.sequence + 1)
            throw held('OWN_PROTOCOL_INVALID');
        if (b.length < 16 + size)
            break;
        const type = version & 65535;
        if (type < 1 || type > 14)
            throw held('OWN_PROTOCOL_INVALID');
        results.push({ type, payload: Buffer.from(b.subarray(16, 16 + size)) });
        this.sequence = sequence;
        this.buffer = b.subarray(16 + size);
    } return results; }
}
function regular(path, { privateMode = false } = {}) { const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.nlink !== 1 || s.size > 16 * 1024 * 1024 || privateMode && ((s.mode & 0o077) !== 0 || s.uid !== process.getuid?.()))
        throw held('OWN_FILE_UNQUALIFIED');
    return { stat: s, bytes: readFileSync(fd) };
}
finally {
    closeSync(fd);
} }
export function packageLockBytes(config){try{return readFileSync(new URL('../package-lock.json',import.meta.url));}catch(error){if(error.code!=='ENOENT'||!config.supervisor)throw error;return regular(join(dirname(config.supervisor.manifestPath),'package-lock.snapshot.json')).bytes;}}
export function validateSupervisorArtifact(config, { platform = process.platform, arch = process.arch, runtimeGlibc } = {}) { if (platform !== 'linux' || arch !== 'x64' || !config.supervisor || config.drainTimeoutMs < 100)
    throw held('OWN_SUPERVISOR_UNSUPPORTED'); const pin = config.supervisor, raw = regular(pin.manifestPath).bytes; if (sha(raw) !== pin.manifestSha256)
    throw held('OWN_SUPERVISOR_MANIFEST_DRIFT'); const manifest = JSON.parse(raw); if (manifest.schema !== 2 || manifest.protocol !== 2 || manifest.target?.platform !== platform || manifest.target?.arch !== arch || manifest.target?.abi !== 'glibc' || manifest.artifact?.file !== 'owned-browser-supervisor'||manifest.packageLockSnapshot!=='package-lock.snapshot.json' || !manifest.compiler?.version || !Array.isArray(manifest.compiler.flags))
    throw held('OWN_SUPERVISOR_MANIFEST_INVALID'); for (const path of ['native/owned-browser-supervisor.c', 'native/owned-supervisor-protocol.h','native/owned-clock.h', 'scripts/build-owned-supervisor.mjs']) {
    if (manifest.sources?.[path] !== sha(readFileSync(new URL('../' + path, import.meta.url))))
        throw held('OWN_SUPERVISOR_SOURCE_DRIFT');
} if (manifest.packageLockSha256 !== sha(packageLockBytes(config)))
    throw held('OWN_SUPERVISOR_LOCK_DRIFT'); const version=value=>/^([0-9]+)\.([0-9]+)$/.exec(value??'')?.slice(1).map(Number);const minimum=version(manifest.target.minimumGlibc),runtime=version(runtimeGlibc);if(!minimum||!runtime||runtime[0]<minimum[0]||runtime[0]===minimum[0]&&runtime[1]<minimum[1])throw held('OWN_SUPERVISOR_ABI_UNSUPPORTED');
    const path = join(dirname(pin.manifestPath), manifest.artifact.file), binary = regular(path); if ((binary.stat.mode & 0o222) !== 0 || binary.bytes.length<20||!binary.bytes.subarray(0,4).equals(Buffer.from([0x7f,0x45,0x4c,0x46]))||binary.bytes[4]!==2||binary.bytes[5]!==1||binary.bytes.readUInt16LE(18)!==62||sha(binary.bytes) !== manifest.artifact.sha256)
    throw held('OWN_SUPERVISOR_BINARY_DRIFT'); return { path, manifest, manifestSha256: sha(raw) }; }
export function terminalBytes(descriptor, late = false) { return Buffer.concat([Buffer.from('BRAZIK_OWN_TERMINAL_V2\n'), Buffer.from(descriptor.registration, 'base64'), Buffer.from('STOPPED_REAPED\n'), Buffer.from([late ? 1 : 0]), Buffer.from('COMMIT-V2\n')]); }
export function readTerminal(identityRoot, descriptor) { if (descriptor?.schema !== 2 || !Number.isSafeInteger(descriptor.generation) || descriptor.generation < 1 || !Buffer.from(descriptor.registration ?? '', 'base64').equals(registrationBytes({ ...descriptor, epoch: descriptor.epochId })))
    throw held('OWN_TERMINAL_UNREGISTERED'); const path = join(identityRoot, descriptor.basename), fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); try {
    const s = fstatSync(fd, { bigint: true });
    if (!s.isFile() || s.nlink !== 1n || s.uid !== BigInt(process.getuid()) || (s.mode & 511n) !== 384n || s.dev.toString() !== descriptor.dev || s.ino.toString() !== descriptor.ino || s.size > 2048n)
        throw held('OWN_TERMINAL_IDENTITY_MISMATCH');
    const bytes = readFileSync(fd);
    for (const late of [false, true])
        if (bytes.equals(terminalBytes(descriptor, late)))
            return { schema: 2, epochId: descriptor.epochId, generation: descriptor.generation, namespace: descriptor.namespace, binding: descriptor.binding, inventory: descriptor.inventory, allChildrenReaped: true, deadlineMet: !late, terminalSha256: sha(bytes) };
    throw held('OWN_TERMINAL_UNCOMMITTED');
}
finally {
    closeSync(fd);
} }
export function isOwnedAuthority(value) { return branded.has(value); }
export async function acquireOwnedSupervisor(config) { const artifact = validateSupervisorArtifact(config,{runtimeGlibc:process.platform==='linux'?process.report?.getReport().header.glibcVersionRuntime:undefined}); const chrome = openSync(config.executablePath, constants.O_RDONLY | constants.O_NOFOLLOW); let child; try {
    const s = fstatSync(chrome);
    if (!s.isFile() || s.nlink !== 1 || sha(readFileSync(chrome)) !== config.executableSha256)
        throw held('OWN_BROWSER_EXECUTABLE_DRIFT');
    const lifetime = randomBytes(32).toString('hex');
    child = spawn(artifact.path, ['--guard', config.identityRoot, config.transientRoot, lifetime, String(config.drainTimeoutMs)], { env: {}, stdio: ['ignore', 'ignore', 'ignore', 'pipe', chrome] });
    const authority = new OwnedAuthority(child, config, artifact, lifetime);
    await authority.ready;
    return authority;
}
catch (e) {
    if (child)
        child.stdio[3]?.destroy();
    throw e;
}
finally {
    closeSync(chrome);
} }
class OwnedAuthority {
    constructor(child, config, artifact, lifetime) { branded.add(this); this.child = child; this.config = config; this.artifact = artifact; this.lifetime = lifetime; this.channel = child.stdio[3]; this.reader = new FrameReader(); this.sequence = 0; this.live = true; this.failed = false; this.queue = Promise.resolve(); this.waiter = null; this.registration = null; this.stopped = null; this.minimumExpiry = null; this.ready = this.wait(MSG.GUARD_READY, config.launchTimeoutMs).then(payload => { if (payload.length !== 160 || payload.subarray(0, 64).toString() !== lifetime)
        throw held('OWN_GUARD_BINDING_MISMATCH'); const values = [64, 88, 112, 136].map(offset => payload.subarray(offset, offset + 24).toString('ascii').replace(/\0+$/, '')); if (values.some(value => !/^(?:0|[1-9][0-9]{0,20})$/.test(value)))
        throw held('OWN_GUARD_BINDING_MISMATCH'); this.guardIdentity = { dev: values[0], ino: values[1], rootDev: values[2], rootIno: values[3] }; }); this.exited = new Promise(resolve => child.once('exit', () => { this.live = false; if (!this.closing)
        this.reject(); resolve(); })); child.once('error', () => { this.live = false; this.reject(); }); this.channel.once('close', () => { this.live = false; this.reject(); }); this.channel.on('data', bytes => { try {
        for (const message of this.reader.push(bytes)) {
            if (message.type === MSG.FAILED) {
                this.failed = true;
                this.reject();
                continue;
            }
            if (message.type === MSG.STOPPED && this.registration)
                this.stopped = readTerminal(config.identityRoot, this.registration);
            if (this.waiter?.type === message.type) {
                if (message.type === MSG.CLOSED)
                    this.closedAcknowledged = true;
                const waiter = this.waiter;
                this.waiter = null;
                clearTimeout(waiter.timer);
                waiter.resolve(message.payload);
            }
            else if (message.type !== MSG.STOPPED)
                throw held('OWN_PROTOCOL_UNEXPECTED');
        }
    }
    catch {
        this.live = false;
        this.reject();
        this.channel.destroy();
    } }); }
    reject() { if (this.waiter) {
        const w = this.waiter;
        this.waiter = null;
        clearTimeout(w.timer);
        w.reject(held('OWN_SUPERVISOR_LOST_OR_FAILED'));
    } }
    assertCustody() { if (!this.live || !branded.has(this) || !this.guardIdentity)
        throw held('OWN_AUTHORITY_LOST'); const guard = lstatSync(join(this.config.identityRoot, 'authority.lock'), { bigint: true }), root = lstatSync(this.config.identityRoot, { bigint: true }), id = this.guardIdentity; if (!guard.isFile() || guard.isSymbolicLink() || guard.nlink !== 1n || guard.uid !== BigInt(process.getuid()) || (guard.mode & 511n) !== 384n || guard.dev.toString() !== id.dev || guard.ino.toString() !== id.ino || !root.isDirectory() || root.isSymbolicLink() || root.uid !== BigInt(process.getuid()) || (root.mode & 511n) !== 448n || root.dev.toString() !== id.rootDev || root.ino.toString() !== id.rootIno)
        throw held('OWN_GUARD_IDENTITY_CHANGED'); }
    assertAdmission() { this.assertCustody(); if (this.failed || this.stopped)
        throw held('OWN_SUPERVISOR_FAILED'); }
    wait(type, timeout) { if (this.waiter)
        throw held('OWN_PROTOCOL_OVERLAP'); return new Promise((resolve, reject) => { const timer = setTimeout(() => { if (this.waiter?.timer === timer)
        this.waiter = null; reject(held('OWN_SUPERVISOR_TIMEOUT')); }, timeout); this.waiter = { type, resolve, reject, timer }; }); }
    request(type, payload, expected, timeout = this.config.launchTimeoutMs) { const run = this.queue.then(async () => { this.assertCustody(); const result = this.wait(expected, timeout); this.channel.write(frame(type, ++this.sequence, payload)); return result; }); this.queue = run.catch(() => { }); return run; }
    async register(descriptor) { this.assertAdmission(); if (this.registration)
        throw held('OWN_REGISTRATION_EXISTS'); const bytes = Buffer.from(descriptor.registration, 'base64'), ack = await this.request(MSG.REGISTER, bytes, MSG.SLOT_ACK); if (!ack.equals(bytes))
        throw held('OWN_SLOT_ACK_MISMATCH'); this.registration = descriptor; }
    async begin({ headless = false, display = '' }) { this.assertAdmission(); if (!this.registration)
        throw held('OWN_SLOT_NOT_REGISTERED'); const payload = Buffer.alloc(18); payload[0] = headless ? 1 : 0; payload.write(display, 1, 'ascii'); const ack = await this.request(MSG.BEGIN, payload, MSG.STARTED); const pid = Number(ack.toString('ascii').replace(/\0+$/, '')); if (!Number.isSafeInteger(pid) || pid <= 0)
        throw held('OWN_PID_INVALID'); this.pid = pid; return pid; }
    async expiry(expiresAt, binding) { this.assertAdmission(); const value = Math.min(this.minimumExpiry ?? Infinity, expiresAt); if (!Number.isSafeInteger(value) || value < 1 || !/^[a-f0-9]{64}$/.test(binding))
        throw held('OWN_EXPIRY_INVALID'); const payload = Buffer.alloc(112); payload.write(String(value), 0, 'ascii'); payload.write(String(value + 7200000), 24, 'ascii'); payload.write(binding, 48, 'ascii'); const ack = await this.request(MSG.EXPIRY, payload, MSG.EXPIRY_ACK); if (!ack.equals(payload))
        throw held('OWN_EXPIRY_ACK_MISMATCH'); this.minimumExpiry = value; }
    async stop() { this.assertCustody(); if (this.stopped)
        return this.stopped; await this.request(MSG.STOP, Buffer.alloc(0), MSG.STOPPED, this.config.drainTimeoutMs + 1000); this.assertCustody(); if (!this.stopped)
        throw held('OWN_STOP_UNPROVEN'); return this.stopped; }
    async purgeAck() { this.assertCustody(); await this.request(MSG.PURGE, Buffer.alloc(0), MSG.PURGED); this.registration = null; this.stopped = null; this.minimumExpiry = null; this.failed = false; }
    async close() { this.assertCustody(); if (this.registration)
        throw held('OWN_EPOCH_NOT_PURGED'); this.closing = true; await this.request(MSG.CLOSE, Buffer.alloc(0), MSG.CLOSED); let timer; try {
        await Promise.race([this.exited, new Promise((_, reject) => { timer = setTimeout(() => reject(held('OWN_GUARD_EXIT_UNCONFIRMED')), this.config.drainTimeoutMs); })]);
    }
    finally {
        clearTimeout(timer);
    } }
    abandon() { this.live = false; this.channel.destroy(); this.child.unref(); }
}
export function createPreparedSlot(config, authority, { epochId, generation, nonce, binding, inventory, namespace }) { authority.assertCustody(); if (!isOwnedAuthority(authority))
    throw held('OWN_GUARD_REQUIRED'); const name = 'terminal-' + epochId + '.slot', path = join(config.identityRoot, name), fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); let stat; try {
    stat = fstatSync(fd, { bigint: true });
    fsyncSync(fd);
}
finally {
    closeSync(fd);
} const parent = openSync(config.identityRoot, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); try {
    fsyncSync(parent);
}
finally {
    closeSync(parent);
} const descriptor = { schema: 2, epochId, generation, nonce, binding, inventory, namespace, basename: name, dev: stat.dev.toString(), ino: stat.ino.toString(), lifetime: authority.lifetime, helperSha256: authority.artifact.manifest.artifact.sha256 }; descriptor.registration = registrationBytes({ ...descriptor, epoch: epochId }).toString('base64'); return descriptor; }
