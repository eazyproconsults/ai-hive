// Install, sign in, check status, use API keys, sign out: for Claude, Codex and Gemini.
// Sign-in always goes through each CLI's own official login, so your subscription is used.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { openTerminal, stripAnsi } from './pty.js';
import { HIVE_HOME, TOOLS_DIR, getSecrets, setSecret, secretEnv } from './home.js';
import { resolveCommand, spawnTarget } from './agents.js';

export const PROVIDERS = {
  claude: {
    label: 'Claude',
    company: 'Anthropic',
    pkg: '@anthropic-ai/claude-code',
    command: 'claude',
    plan: 'Claude Pro or Max subscription',
    keyLabel: 'Anthropic API key',
    keyUrl: 'https://console.anthropic.com/settings/keys',
    keyPattern: /^sk-ant-/,
  },
  codex: {
    label: 'Codex',
    company: 'OpenAI',
    pkg: '@openai/codex',
    command: 'codex',
    plan: 'ChatGPT Plus, Pro, Team or Enterprise',
    keyLabel: 'OpenAI API key',
    keyUrl: 'https://platform.openai.com/api-keys',
    keyPattern: /^sk-/,
  },
  gemini: {
    label: 'Gemini',
    company: 'Google',
    pkg: '@google/gemini-cli',
    command: 'gemini',
    plan: 'Any Google account (free tier included)',
    keyLabel: 'Gemini API key',
    keyUrl: 'https://aistudio.google.com/apikey',
    keyPattern: /^AI/,
  },
};

const GEMINI_HOME = () => path.join(os.homedir(), '.gemini');

function geminiActiveAccount() {
  try {
    return JSON.parse(fs.readFileSync(path.join(GEMINI_HOME(), 'google_accounts.json'), 'utf8')).active || null;
  } catch {
    return null;
  }
}

function hasGeminiOauth() {
  if (fs.existsSync(path.join(GEMINI_HOME(), 'oauth_creds.json'))) return true;
  return process.env.GEMINI_FORCE_ENCRYPTED_FILE_STORAGE === 'true' && !!geminiActiveAccount();
}

function clearGeminiOauthFiles() {
  for (const f of ['oauth_creds.json', 'google_accounts.json']) fs.rmSync(path.join(GEMINI_HOME(), f), { force: true });
}

// Run a command to completion: { code, out }
function run(command, args, { input, timeoutMs = 20000, env } = {}) {
  fs.mkdirSync(HIVE_HOME, { recursive: true });
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      const t = spawnTarget(command, args);
      child = spawn(t.file, t.args, { env: { ...process.env, ...env }, shell: t.shell, cwd: HIVE_HOME, windowsHide: true });
    } catch (e) {
      return resolve({ code: 127, out: String(e) });
    }
    const t = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('error', (e) => {
      clearTimeout(t);
      resolve({ code: 127, out: out + String(e) });
    });
    child.on('close', (code) => {
      clearTimeout(t);
      resolve({ code, out: stripAnsi(out).trim() });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
  });
}

function mergeGeminiSettings(fn) {
  fs.mkdirSync(GEMINI_HOME(), { recursive: true });
  const file = path.join(GEMINI_HOME(), 'settings.json');
  let s = {};
  if (fs.existsSync(file)) {
    try {
      s = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return; // not plain JSON (e.g. has comments): leave the person's file alone
    }
  }
  if (fn(s) === false) return;
  fs.writeFileSync(file, JSON.stringify(s, null, 2));
}

const setGeminiAuthType = (type) =>
  mergeGeminiSettings((s) => {
    if (type) {
      s.security ||= {};
      s.security.auth ||= {};
      s.security.auth.selectedType = type;
    } else if (s.security?.auth) {
      delete s.security.auth.selectedType;
    }
    delete s.selectedAuthType;
  });

// ---------------- status ----------------

const versionCache = {};

export async function accountStatus(name) {
  const p = PROVIDERS[name];
  const cmd = resolveCommand(p.command);
  const base = { name, label: p.label, company: p.company, plan: p.plan, keyLabel: p.keyLabel, keyUrl: p.keyUrl };
  if (!cmd) return { ...base, installed: false, signedIn: false, detail: 'Not installed yet' };

  if (!versionCache[cmd]) {
    const v = await run(cmd, ['--version'], { timeoutMs: 15000 });
    const lines = v.out.split('\n');
    if (v.code === 0) versionCache[cmd] = (lines.find((l) => /\d+\.\d+/.test(l) && !/warn/i.test(l)) || lines[0]).trim().slice(0, 60);
  }
  const withVersion = { ...base, installed: true, version: versionCache[cmd] };
  const key = getSecrets()[name]?.apiKey;

  if (name === 'claude') {
    if (key) return { ...withVersion, signedIn: true, method: 'API key', detail: `API key …${key.slice(-4)}` };
    const r = await run(cmd, ['auth', 'status', '--json']);
    let j = {};
    try {
      j = JSON.parse(r.out.slice(r.out.indexOf('{')));
    } catch {}
    if (j.loggedIn) {
      const who = j.email || j.account?.email || j.emailAddress;
      const method = /api.?key/i.test(j.authMethod || '') ? 'API key' : 'Subscription';
      return { ...withVersion, signedIn: true, method, detail: who ? `Signed in as ${who}` : `Signed in (${method.toLowerCase()})` };
    }
    return { ...withVersion, signedIn: false, detail: 'Not signed in' };
  }

  if (name === 'codex') {
    const r = await run(cmd, ['login', 'status']);
    if (r.code === 0 && !/not logged in/i.test(r.out)) {
      const method = /api key/i.test(r.out) ? 'API key' : 'Subscription';
      return { ...withVersion, signedIn: true, method, detail: r.out.split('\n').pop() || 'Signed in' };
    }
    return { ...withVersion, signedIn: false, detail: 'Not signed in' };
  }

  // gemini has no status command: look at its credential files
  if (key) {
    // Ensure Gemini uses the stored API key rather than a leftover Google OAuth setting.
    mergeGeminiSettings((s) => {
      if (s.security?.auth?.selectedType === 'gemini-api-key' && !s.selectedAuthType) return false;
      s.security ||= {};
      s.security.auth ||= {};
      s.security.auth.selectedType = 'gemini-api-key';
      delete s.selectedAuthType;
    });
    return { ...withVersion, signedIn: true, method: 'API key', detail: `API key …${key.slice(-4)}` };
  }
  if (hasGeminiOauth()) {
    // Signed in with Google, but Gemini also needs its settings to say so to run in the background
    // (including repairing a stale gemini-api-key setting left over from a removed key).
    mergeGeminiSettings((s) => {
      const cur = s.security?.auth?.selectedType || s.selectedAuthType;
      if (cur && !(cur === 'gemini-api-key' && !process.env.GEMINI_API_KEY)) return false;
      s.security ||= {};
      s.security.auth ||= {};
      s.security.auth.selectedType = 'oauth-personal';
      delete s.selectedAuthType;
    });
    const who = geminiActiveAccount();
    return { ...withVersion, signedIn: true, method: 'Google account', detail: who ? `Signed in as ${who}` : 'Signed in with Google' };
  }
  return { ...withVersion, signedIn: false, detail: 'Not signed in' };
}

export const allAccounts = () =>
  Promise.all(
    Object.keys(PROVIDERS).map(async (name) => {
      const st = await accountStatus(name);
      // let a reloaded page pick up an install/sign-in that is still in progress
      const live = [...sessions.values()].find((x) => x.agent === name && x.status === 'running');
      return { ...st, session: live ? getSession(live.id) : null };
    })
  );

// ---------------- sessions (install + sign-in run in the background) ----------------

const sessions = new Map();

function newSession(agent, kind) {
  const s = {
    id: crypto.randomBytes(6).toString('hex'),
    agent,
    kind,
    status: 'running', // running | success | failed | cancelled
    output: '',
    urls: [],
    needsCode: false,
    codeSent: false,
    message: null,
    startedAt: new Date().toISOString(),
  };
  sessions.set(s.id, s);
  return s;
}

export function getSession(id) {
  const s = sessions.get(id);
  if (!s) return null;
  const { term, timers, ...pub } = s;
  return pub;
}

const URL_RE = /https?:\/\/[^\s"'<>\x07\x1b`]+/g;
const IGNORED_URL_RE = /^https?:\/\/(localhost|127\.0\.0\.1)|\/docs\/|tos-privacy/i;

// Extract sign-in URLs from terminal output, rejoining long URLs if a narrow terminal wrapped them.
export function extractLoginUrls(output) {
  const lines = String(output || '').split('\n');
  const joined = [];
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    if (/https?:\/\/[^\s"'<>\x07\x1b`]+$/.test(line)) {
      while (i + 1 < lines.length) {
        const next = lines[i + 1];
        if (!next || /\s/.test(next) || !/[=&%/_.-]/.test(next)) break;
        line += next;
        i++;
      }
    }
    joined.push(line);
  }
  const urls = [...new Set((joined.join('\n').match(URL_RE) || []).map((u) => u.replace(/[).,;]+$/, '')))];
  return urls.filter((u) => !urls.some((o) => o !== u && o.startsWith(u)) && !IGNORED_URL_RE.test(u));
}

function absorb(s, chunk) {
  const clean = stripAnsi(chunk);
  s.output = (s.output + clean).slice(-12000);
  s.urls = extractLoginUrls(s.output);
  if (/failed to authenticate|invalid.*code|retrying/i.test(clean)) s.codeSent = false;
  const tail = s.output.slice(-600);
  s.needsCode = /paste (the )?code|authori[sz]ation code|enter (the )?code|code here/i.test(tail);
}

function finish(s, status, message) {
  if (s.status !== 'running') return;
  s.status = status;
  s.message = message;
  for (const t of s.timers || []) clearInterval(t), clearTimeout(t);
  s.term?.kill();
}

export async function startInstall(agent) {
  const p = PROVIDERS[agent];
  const s = newSession(agent, 'install');
  fs.mkdirSync(TOOLS_DIR, { recursive: true });
  if (!fs.existsSync(path.join(TOOLS_DIR, 'package.json'))) fs.writeFileSync(path.join(TOOLS_DIR, 'package.json'), '{"name":"hive-tools","private":true}');
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const child = spawn(npm, ['install', '--no-fund', '--no-audit', `${p.pkg}@latest`], { cwd: TOOLS_DIR, shell: process.platform === 'win32' });
  s.term = { kill: () => child.kill() };
  child.stdout.on('data', (d) => absorb(s, d));
  child.stderr.on('data', (d) => absorb(s, d));
  child.on('error', (e) => finish(s, 'failed', `Could not run npm: ${e.message}. Is Node.js installed?`));
  child.on('close', (code) => {
    s.urls = [];
    if (code === 0 && resolveCommand(p.command)) {
      for (const k of Object.keys(versionCache)) delete versionCache[k];
      finish(s, 'success', `${p.label} installed`);
    } else finish(s, 'failed', `Install failed (exit ${code}). See details.`);
  });
  return getSession(s.id);
}

export async function startLogin(agent) {
  const p = PROVIDERS[agent];
  const cmd = resolveCommand(p.command);
  if (!cmd) throw new Error(`${p.label} is not installed yet`);
  for (const old of sessions.values()) if (old.agent === agent && old.status === 'running') finish(old, 'cancelled', 'Replaced by a new attempt');

  let args;
  const env = {};
  if (agent === 'claude') args = ['auth', 'login'];
  if (agent === 'codex') args = ['login'];
  if (agent === 'gemini') {
    // Gemini signs in on its first interactive start. Force manual code flow (NO_BROWSER=true) so
    // desktop OSes skip the interactive TUI consent screen and print the Google sign-in link + code prompt.
    clearGeminiOauthFiles();
    setGeminiAuthType('oauth-personal');
    env.NO_BROWSER = 'true';
    env.GEMINI_CLI_TRUST_WORKSPACE = 'true';
    args = [];
  }
  // a subscription login replaces any stored API key for this AI
  if (agent !== 'codex') setSecret(agent, null);

  const s = newSession(agent, 'login');
  fs.mkdirSync(HIVE_HOME, { recursive: true });
  const target = spawnTarget(cmd, args);
  s.term = openTerminal(target.file, target.args, { cwd: HIVE_HOME, env, useCmd: target.shell });
  s.term.onData((d) => absorb(s, d));
  s.timers = [];

  const check = async () => {
    if (s.status !== 'running') return;
    const st = await accountStatus(agent).catch(() => null);
    if (st?.signedIn && s.status === 'running') finish(s, 'success', st.detail || 'Signed in');
  };
  s.timers.push(setInterval(check, 3000));
  s.timers.push(setTimeout(() => finish(s, 'failed', 'Timed out after 10 minutes. Try again.'), 10 * 60000));
  s.term.onExit(async (code) => {
    if (s.status !== 'running') return;
    const st = await accountStatus(agent).catch(() => null);
    if (st?.signedIn) finish(s, 'success', st.detail || 'Signed in');
    else if (s.term.mode === 'pipe' && /non-interactive|manual authorization/i.test(s.output)) {
      finish(s, 'failed', `Could not open an interactive terminal for ${p.label}. Run "${p.command}" once in your terminal to sign in, or use an API key.`);
    } else finish(s, 'failed', code === 0 ? 'Sign-in did not complete. Try again.' : `Sign-in stopped (exit ${code}). See details.`);
  });
  return getSession(s.id);
}

export function sendCode(id, text) {
  const s = sessions.get(id);
  if (!s || s.status !== 'running') throw new Error('This sign-in is no longer running');
  s.term.write(String(text).trim() + '\r');
  s.codeSent = true;
  s.needsCode = false;
  return getSession(id);
}

export function cancelSession(id) {
  const s = sessions.get(id);
  if (s) finish(s, 'cancelled', 'Cancelled');
  return getSession(id);
}

// ---------------- API keys / sign out ----------------

export async function saveApiKey(agent, key) {
  key = String(key || '').trim();
  if (!key) throw new Error('Paste a key first');
  const p = PROVIDERS[agent];
  if (agent === 'codex') {
    const cmd = resolveCommand(p.command);
    if (!cmd) throw new Error('Install Codex first');
    const r = await run(cmd, ['login', '--with-api-key'], { input: key + '\n' });
    if (r.code !== 0) throw new Error(r.out || 'Codex rejected the key');
  } else {
    setSecret(agent, { apiKey: key });
    if (agent === 'gemini') setGeminiAuthType('gemini-api-key');
  }
  return accountStatus(agent);
}

export async function signOut(agent) {
  const cmd = resolveCommand(PROVIDERS[agent].command);
  setSecret(agent, null);
  if (agent === 'claude' && cmd) await run(cmd, ['auth', 'logout']);
  if (agent === 'codex' && cmd) await run(cmd, ['logout']);
  if (agent === 'gemini') {
    clearGeminiOauthFiles();
    setGeminiAuthType(null);
  }
  return accountStatus(agent);
}

export { secretEnv };
