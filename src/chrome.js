// Launches the user's real Google Chrome with a dedicated profile and attaches over CDP.
// No automation flags are added: it is an ordinary Chrome window the user signs into once.
import { spawn } from 'node:child_process';
import { chromium } from 'playwright-core';
import {BrowserEpochs} from './browser-epochs.js';
import { PROFILE_DIR } from './config.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function cdpAlive(cdpPort) {
  try {
    const r = await fetch(`http://127.0.0.1:${cdpPort}/json/version`);
    return r.ok;
  } catch {
    return false;
  }
}

export async function openChrome(options) {
  const {chromePath,cdpPort,headless=false,url='https://chatgpt.com/',ownedBrowser,ownedDependencies}=options;
  if(ownedBrowser){
    const ownedEpoch=new BrowserEpochs(ownedBrowser,ownedDependencies);
    try{const context=await ownedEpoch.open({headless});return {context,ownedEpoch,launched:true,close:()=>ownedEpoch.close()};}
    catch(e){await ownedEpoch.close().catch(()=>{});throw e;} // Never fall through to legacy CDP.
  }
  let child = null;
  if (!(await cdpAlive(cdpPort))) {
    const args = [
      `--user-data-dir=${PROFILE_DIR}`,
      `--remote-debugging-port=${cdpPort}`,
      '--remote-debugging-address=127.0.0.1',
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=1100,900',
    ];
    if (headless) args.push('--headless=new');
    args.push(url);
    child = spawn(chromePath, args, { stdio: 'ignore', detached: false });
    child.on('error', (e) => console.error('[chrome] failed to start:', e.message));
    for (let i = 0; i < 60 && !(await cdpAlive(cdpPort)); i++) await sleep(250);
    if (!(await cdpAlive(cdpPort))) throw new Error(`Chrome did not open its debugging port ${cdpPort}`);
  }
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
  const context = browser.contexts()[0];
  return {
    browser,
    context,
    launched: !!child,
    async close() {
      await browser.close().catch(() => {});
      if (child && !child.killed) child.kill('SIGTERM');
    },
  };
}
