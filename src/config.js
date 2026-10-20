import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

export const HOME = process.env.CHATGPT_BRIDGE_HOME || join(homedir(), '.chatgpt-bridge');
export const PROFILE_DIR = join(HOME, 'chrome-profile');
export const AUDIO_DIR = join(HOME, 'audio');
export const IMAGES_DIR = join(HOME, 'images');
const CONFIG_FILE = join(HOME, 'config.json');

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

export function loadConfig() {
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
