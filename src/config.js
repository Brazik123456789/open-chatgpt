import { mkdirSync, readFileSync, writeFileSync, existsSync, lstatSync, openSync,closeSync,fsyncSync,renameSync,constants } from 'node:fs';
import { homedir } from 'node:os';
import { join, isAbsolute, resolve, parse, sep, dirname } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';

export const HOME = process.env.CHATGPT_BRIDGE_HOME || join(homedir(), '.chatgpt-bridge');
export const PROFILE_DIR = join(HOME, 'chrome-profile');
export const AUDIO_DIR = join(HOME, 'audio');
export const IMAGES_DIR = join(HOME, 'images');
const CONFIG_FILE = join(HOME, 'config.json');
const pendingSlots=new WeakMap();

const DEFAULTS = {
  port: 2790,
  cdpPort: 9339,
  chromePath: process.env.CHROME_PATH || defaultChrome(),
  // true = chats made through the bridge are "temporary" (kept out of your ChatGPT history) unless a call says otherwise.
  temporaryByDefault: false,
  answerTimeoutMs: 5 * 60 * 1000,
};

function defaultChrome() {
  if (process.platform === 'darwin') return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  if (process.platform === 'win32') return 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  return ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser']
    .find((p) => existsSync(p)) || 'google-chrome';
}

export function loadConfig({env=process.env}={}) {
  if(env.CHATGPT_BRIDGE_OWNED_CONFIG){
    const path=env.CHATGPT_BRIDGE_OWNED_CONFIG,st=lstatSync(path);
    if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||(st.mode&0o077)!==0||st.uid!==process.getuid?.())throw Error('owned configuration must be private');
    const saved=JSON.parse(readFileSync(path,'utf8'));
    if(![1,2].includes(saved.version)||typeof saved.apiKey!=='string'||saved.apiKey.length<32||saved.apiKey.startsWith('REPLACE_'))throw Error('owned configuration requires explicit private credentials');
    const ownedBrowser=validateOwnedBrowserConfig(saved.ownedBrowser);
    if(saved.ownedBrowser.version===2&&!saved.ownedBrowser.accountSlotId)pendingSlots.set(ownedBrowser,path);
    return {...DEFAULTS,...saved,browserMode:'owned-v'+ownedBrowser.version,ownedBrowser};
  }
  mkdirSync(HOME, { recursive: true });
  let saved = {};
  if (existsSync(CONFIG_FILE)) saved = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'));
  if (!saved.apiKey) {
    saved.apiKey = 'cgb_' + randomBytes(24).toString('hex');
    writeFileSync(CONFIG_FILE, JSON.stringify(saved, null, 2), { mode: 0o600 });
  }
  const cfg = { ...DEFAULTS, ...saved };
  if (process.env.CHATGPT_BRIDGE_PORT) cfg.port = Number(process.env.CHATGPT_BRIDGE_PORT);
  if (process.env.CHATGPT_BRIDGE_API_KEY) cfg.apiKey = process.env.CHATGPT_BRIDGE_API_KEY;
  return cfg;
}

// Explicit opt-in; no roots are inferred from HOME or from a running CDP port.
export function validateOwnedBrowserConfig(value) {
  const fail=()=>{throw new Error('invalid owned browser configuration');};
  if(!value||![1,2].includes(value.version)||Object.keys(value).some(k=>!['version','installationId','accountId','identityRoot','operationsRoot','transientRoot','executablePath','executableSha256','quotaBytes','minFreeBytes','drainTimeoutMs','launchTimeoutMs','display','accountSlotId','mediaQualification','supervisor'].includes(k)))fail();
  for(const key of ['installationId',...(value.version===1?['accountId']:[])])if(!/^[a-zA-Z0-9_-]{1,80}$/.test(value[key]??''))fail();
  if(value.version===2){
    if(value.accountId!==undefined)fail();
    value={...value,accountSlotId:value.accountSlotId??randomUUID()};
    if(!/^[a-zA-Z0-9_-]{1,80}$/.test(value.accountSlotId))fail();
    if(value.mediaQualification){const q=value.mediaQualification;if(Object.keys(q).some(k=>!['producer','publicKey','evidencePath'].includes(k))||typeof q.producer!=='string'||!q.producer||typeof q.publicKey!=='string'||!isAbsolute(q.evidencePath??''))fail();}
  }else if(value.accountSlotId!==undefined||value.mediaQualification!==undefined)fail();
  if(value.supervisor&&(Object.keys(value.supervisor).some(k=>!['manifestPath','manifestSha256'].includes(k))||!isAbsolute(value.supervisor.manifestPath??'')||!/^[a-f0-9]{64}$/.test(value.supervisor.manifestSha256??'')))fail();
  const roots=['identityRoot','operationsRoot','transientRoot'].map(k=>value[k]);
  if(roots.some(p=>typeof p!=='string'||!isAbsolute(p)||resolve(p)!==p||p===parse(p).root))fail();
  for(const a of roots)for(const b of roots)if(a!==b&&b.startsWith(a+sep))fail();
  if(new Set(roots).size!==3||!isAbsolute(value.executablePath??'')||!/^[a-f0-9]{64}$/.test(value.executableSha256??''))fail();
  for(const key of ['quotaBytes','minFreeBytes','drainTimeoutMs','launchTimeoutMs'])if(!Number.isSafeInteger(value[key])||value[key]<=0)fail();
  if(value.drainTimeoutMs>120000||value.launchTimeoutMs>120000||(value.display!==undefined&&!/^:[0-9]{1,3}(?:\.[0-9])?$/.test(value.display)))fail();
  return Object.freeze({...value});
}

// Called by BrowserEpochs only after private GUARD_READY, before any marker or
// recovery write. Merely loading config/capabilities never mutates settings.
export function commitGeneratedAccountSlot(config){
  const path=pendingSlots.get(config);if(!path)return;
  const st=lstatSync(path);if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||(st.mode&0o077)!==0||st.uid!==process.getuid?.())throw Error('owned configuration must be private');
  const saved=JSON.parse(readFileSync(path,'utf8'));
  if(saved.ownedBrowser?.version!==2||saved.ownedBrowser.accountSlotId&&saved.ownedBrowser.accountSlotId!==config.accountSlotId)throw Error('owned account slot changed before guard');
  saved.ownedBrowser={...saved.ownedBrowser,accountSlotId:config.accountSlotId};
  const temp=path+'.'+randomUUID(),fd=openSync(temp,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
  try{writeFileSync(fd,JSON.stringify(saved,null,2));fsyncSync(fd);}finally{closeSync(fd);}
  renameSync(temp,path);const parent=openSync(dirname(path),constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);try{fsyncSync(parent);}finally{closeSync(parent);}pendingSlots.delete(config);
}
