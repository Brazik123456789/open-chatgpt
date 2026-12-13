// Linux producer owns the kernel guard and every launched browser descendant.
// This adapter never directly spawns/signals Chrome, adopts an existing profile,
// or interprets disconnect/main PID exit as an all-child barrier.
import { readFileSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { chromium } from 'playwright-core';
import { recipeFacts, OWN_LAYOUT } from './owned-media-recipe.js';
import { acquireOwnedSupervisor, createPreparedSlot, readTerminal, isOwnedAuthority } from './owned-supervisor.js';
const held = () => Object.assign(Error('owned browser custody is unavailable or unverified'), { status: 409, definite: true });
export const OWN_PRODUCER = 'owned-linux-subreaper-v2';
export const INVENTORY = { schema: 2, managed: ['fresh-process-profile', 'explicit-tmp', 'explicit-cache', 'explicit-uploads', 'explicit-playwright-artifacts', 'disabled-downloads', 'context-memory-decoder'], excluded: ['remote-provider-history', 'secure-erasure', 'unknown-os-shared-services'] };
const sha = value => createHash('sha256').update(value).digest('hex');
export function createOwnedChromeDriver(config, { browserType = chromium, read = readFileSync, stat = lstatSync, sleep = ms => new Promise(r => setTimeout(r, ms)), now = Date.now, supervisorFactory = acquireOwnedSupervisor } = {}) {
    return {
        producer: OWN_PRODUCER,
        async acquireAuthority() { this.authority = await supervisorFactory(config); return this.authority; },
        qualifiedCustody() { try {
            this.authority.assertAdmission();
            return isOwnedAuthority(this.authority);
        }
        catch {
            return false;
        } },
        prepareDescriptor({ epochId, generation, nonce, paths, accountBinding }) { const authority = this.authority; const inventory = sha(JSON.stringify(INVENTORY)), binding = sha(JSON.stringify({ protocol: 2, installationId: config.installationId, accountSlotId: config.accountSlotId ?? config.accountId, epochId, generation, nonce, namespace: paths.root, helperSha256: authority.artifact.manifest.artifact.sha256, helperSources: authority.artifact.manifest.sources, recipe: recipeFacts(config, accountBinding), layout: OWN_LAYOUT, packageLockSha256: authority.artifact.manifest.packageLockSha256, chromeSha256: config.executableSha256, accountBinding, inventory })); return createPreparedSlot(config, authority, { epochId, generation, nonce, binding, inventory, namespace: paths.root }); },
        async registerDescriptor(descriptor) { await this.authority.register(descriptor); },
        recoverDescriptor(descriptor) { this.authority.assertCustody(); if (!isOwnedAuthority(this.authority))
            throw held(); return readTerminal(config.identityRoot, descriptor); },
        async launch({ epochId, generation, paths, headless = false, descriptor }) {
            const authority = this.authority;
            authority.assertAdmission();
            if (descriptor?.epochId !== epochId || descriptor.generation !== generation)
                throw held();
            // Publish custody before launch/readiness; failed launch still requires STOP.
            const handle = { epochId, generation, descriptor, context: null, process: null, endpoint: null, writers: [], contextClosed: false };
            this.onProcess?.(handle);
            const pid = await authority.begin({ headless, display: config.display ?? '' });
            handle.process = { pid };
            handle.writers.push({ id: 'all-browser-descendants', stop: () => authority.stop(), stopped: () => !!authority.stopped?.allChildrenReaped });
            let endpoint;
            for (const end = now() + config.launchTimeoutMs; now() < end; await sleep(25)) {
                authority.assertAdmission();
                try {
                    const path = join(paths.process, 'DevToolsActivePort'), st = stat(path);
                    if (!st.isFile() || st.isSymbolicLink() || st.size > 1024)
                        throw held();
                    const lines = read(path, 'utf8').trim().split('\n');
                    if (lines.length !== 2 || !/^\d{1,5}$/.test(lines[0]) || Number(lines[0]) < 1 || Number(lines[0]) > 65535 || !/^\/devtools\/browser\/[a-zA-Z0-9-]+$/.test(lines[1]))
                        throw held();
                    endpoint = `ws://127.0.0.1:${Number(lines[0])}${lines[1]}`;
                    break;
                }
                catch (e) {
                    if (e.code !== 'ENOENT')
                        throw e;
                }
            }
            if (!endpoint)
                throw held();
            handle.endpoint = endpoint;
            const browser = await browserType.connectOverCDP(endpoint, { timeout: config.launchTimeoutMs, artifactsDir: paths.artifacts });
            handle.browser = browser;
            let disconnected = false;
            browser.once('disconnected', () => { disconnected = true; });
            handle.writers.unshift({ id: 'playwright-client', stop: () => browser.close(), stopped: () => disconnected });
            const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: 'block' });
            handle.context = context;
            handle.nonPersistent = true;
            context.once('close', () => { handle.contextClosed = true; });
            handle.writers.unshift({ id: 'working-context', stop: () => context.close(), stopped: () => handle.contextClosed });
            return handle;
        },
        async ackExpiry(expiresAt, binding) { await this.authority.expiry(expiresAt, binding); },
        async retire(handle) { const authority = this.authority; authority.assertCustody(); for (const writer of handle?.writers ?? [])
            if (writer.id !== 'all-browser-descendants')
                Promise.resolve().then(() => writer.stop()).catch(() => { }); return authority.stop(); },
        async purgeAck() { await this.authority.purgeAck(); },
        async closeAuthority() { await this.authority.close(); },
        abandonAuthority() { this.authority?.abandon(); },
    };
}
