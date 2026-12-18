// Adapters for each AI CLI. Each agent runs through its own official CLI,
// so it uses the login/subscription you already have (claude login, codex login, gemini auth).
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { HIVE_HOME, TOOLS_DIR, secretEnv } from './home.js';
import { createActivityParser } from './activity.js';
import { killTree, stripAnsi } from './pty.js';

export const HIVE_BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'hive.js');

const AGY_ARGS = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--dangerously-skip-permissions'];

// Placeholders in args: {mcpConfig} (path to a JSON MCP config), {hiveBin}, {hiveDir}, {hiveBinJson}, {hiveDirJson}, {model}.
// The prompt is always sent on stdin, so it can be as long as needed.
export function defaultConfig() {
  return {
    order: ['claude', 'codex', 'gemini'],
    strategy: 'order', // "order" = first available in order; "most-budget-left" = the one with most budget left today
    review: { enabled: true, maxRounds: 2 },
    cooldownMinutes: 60,
    timeoutMinutes: 30,
    contextMemoryItems: 40,
    agents: {
      claude: {
        enabled: true,
        command: 'claude',
        args: ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits', '--mcp-config', '{mcpConfig}', '--allowedTools', 'mcp__hive'],
        loginCommand: 'claude   (then type /login)',
        dailyTokenBudget: 3000000,
        strengths: ['architecture', 'refactor', 'review', 'writing'],
      },
      codex: {
        enabled: true,
        command: 'codex',
        args: [
          'exec', '--json', '--sandbox', 'workspace-write', '--skip-git-repo-check',
          '-c', 'mcp_servers.hive.command="node"',
          '-c', 'mcp_servers.hive.args=[{hiveBinJson},"mcp"]',
          '-c', 'mcp_servers.hive.env={HIVE_DIR={hiveDirJson}}',
          '-',
        ],
        loginCommand: 'codex login',
        dailyTokenBudget: 3000000,
        strengths: ['implementation', 'tests', 'debugging'],
      },
      gemini: {
        enabled: true,
        command: 'agy',
        args: [...AGY_ARGS],
        loginCommand: 'agy login',
        dailyTokenBudget: 3000000,
        strengths: ['research', 'large-context', 'docs'],
      },
    },
  };
}

// Existing projects created before Google retired personal Gemini CLI sign-in have command: "gemini".
// Automatically upgrade those to Google's replacement Antigravity CLI ("agy").
export function migrateAgentConfig(name, agentCfg) {
  if (name === 'gemini' && agentCfg?.command === 'gemini') {
    return { ...agentCfg, command: 'agy', args: [...AGY_ARGS], loginCommand: 'agy login' };
  }
  return agentCfg;
}

const LIMIT_RE =
  /usage limit|rate[ _-]?limit|quota|resource[_ ]exhausted|\b429\b|too many requests|limit reached|exceeded your|out of credits|credit balance is too low|hit your (usage )?limit|try again (at|in|later)/i;
const AUTH_RE =
  /not logged in|not authenticated|please (run )?(\/)?login|log ?in (first|again|required)|invalid api key|unauthori[sz]ed|\b401\b|authentication (failed|required|consent)|no credentials|run `?\w+ login|set an auth method|api key not valid|manual authorization is required|must specify the gemini_api_key|failed to sign in|invalid_grant|token has been expired or revoked|no longer supported for gemini code assist/i;

// Known default install locations for native CLIs (e.g. Antigravity CLI `agy`) so Hive finds them
// right after installation even before a new shell reloads PATH.
function defaultBinaryPaths(cmd) {
  if (cmd !== 'agy') return [];
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return [path.join(localAppData, 'agy', 'bin', 'agy.exe')];
  }
  return [path.join(os.homedir(), '.local', 'bin', 'agy')];
}

// Find a CLI: first in Hive's tools folder (~/.ai-hive/tools), then on PATH, then default install locations.
const resolved = new Map();
export function clearCommandCache(cmd) {
  if (cmd) resolved.delete(cmd);
  else resolved.clear();
}
export function resolveCommand(cmd) {
  if (path.isAbsolute(cmd)) return fs.existsSync(cmd) ? cmd : null;
  const local = path.join(TOOLS_DIR, 'node_modules', '.bin', process.platform === 'win32' ? `${cmd}.cmd` : cmd);
  if (fs.existsSync(local)) return local;
  if (resolved.has(cmd) && Date.now() - resolved.get(cmd).at < 30000) return resolved.get(cmd).value;
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { encoding: 'utf8' });
  let value = r.status === 0 ? cmd : null;
  if (!value) value = defaultBinaryPaths(cmd).find((p) => fs.existsSync(p)) || null;
  resolved.set(cmd, { value, at: Date.now() });
  return value;
}

export const isInstalled = (cmd) => !!resolveCommand(cmd);

/**
 * How to start a CLI without a shell. On Windows the npm launchers are .cmd files, and running them
 * through cmd.exe strips quotes and breaks arguments (paths, JSON). So we read the launcher and start
 * the program it points to directly: `node <script>` or the .exe.
 */
export function spawnTarget(cmd, args) {
  if (process.platform !== 'win32') return { file: cmd, args, shell: false };
  let full = cmd;
  if (!path.isAbsolute(full)) {
    const r = spawnSync('where', [cmd], { encoding: 'utf8' });
    full = (r.stdout || '').split(/\r?\n/).map((x) => x.trim()).find((x) => /\.(cmd|bat|exe)$/i.test(x)) || cmd;
  }
  return windowsTarget(full, args);
}

export function windowsTarget(full, args, read = (f) => fs.readFileSync(f, 'utf8')) {
  if (/\.exe$/i.test(full)) return { file: full, args, shell: false };
  if (/\.(cmd|bat)$/i.test(full)) {
    try {
      const hits = [...read(full).matchAll(/"%~?dp0%?\\([^"%*]+?\.(?:js|mjs|cjs|exe))"/gi)].map((m) => m[1]).filter((x) => !/(^|\\)node\.exe$/i.test(x));
      const rel = hits[hits.length - 1];
      if (rel) {
        const target = path.win32.resolve(path.win32.dirname(full), rel);
        return /\.exe$/i.test(target) ? { file: target, args, shell: false } : { file: process.execPath, args: [target, ...args], shell: false };
      }
    } catch {}
  }
  // Last resort: go through cmd.exe, quoting every argument.
  const q = (a) => (/[\s"&|<>^()%!]/.test(a) ? `"${String(a).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"` : a);
  return { file: full, args: args.map(q), shell: true };
}

function fill(args, vars) {
  return args.map((a) => a.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m)));
}

// Collect every JSON object from stdout: whole-document JSON or JSON Lines.
function jsonObjects(stdout) {
  const t = stdout.trim();
  if (!t) return [];
  try {
    const v = JSON.parse(t);
    return Array.isArray(v) ? v : [v];
  } catch {}
  const out = [];
  for (const line of t.split('\n')) {
    const l = line.trim();
    if (!l.startsWith('{')) continue;
    try {
      out.push(JSON.parse(l));
    } catch {}
  }
  return out;
}

// Pull reply text + token usage out of whatever shape each CLI prints.
export function parseOutput(stdout) {
  const objs = jsonObjects(stdout);
  if (!objs.length) return { text: stdout.trim(), tokens: null, isError: false, structured: false };

  let text = null;
  let tokens = 0;
  let sawTokens = false;
  let isError = false;
  let sessionId = null;
  const errors = [];
  const noteError = (e) => {
    const m = typeof e === 'string' ? e : e?.message || e?.error?.message || (e ? JSON.stringify(e) : '');
    if (m && !errors.includes(m)) errors.push(String(m).slice(0, 1500));
  };
  const addTokens = (n) => {
    if (typeof n === 'number' && n > 0) {
      tokens += n;
      sawTokens = true;
    }
  };

  let geminiStreamText = '';
  for (const o of objs) {
    // Error events from any CLI: keep their message so the person can see why it stopped
    if (o.type === 'error') noteError(o.message || o.error || o);
    if (o.type === 'turn.failed') noteError(o.error || 'The turn failed');
    if (o.msg?.type === 'error') noteError(o.msg.message);
    if (o.type === 'result' && (o.status === 'error' || o.is_error) && o.error) noteError(o.error);
    // Antigravity CLI / agy (stream-json): {event:"init"|"step_update"|"result", ...}
    if (o.event === 'init') {
      if (o.conversation_id) sessionId = o.conversation_id;
      continue;
    }
    if (o.event === 'step_update' && o.step_update) {
      const su = o.step_update;
      if (su.conversation_id) sessionId = su.conversation_id;
      if (su.step_type === 'agent_response' && su.text_delta) geminiStreamText += su.text_delta;
      continue;
    }
    if (o.event === 'result' && o.result) {
      const res = o.result;
      if (res.conversation_id) sessionId = res.conversation_id;
      if (typeof res.response === 'string' && res.response) text = res.response;
      else if (geminiStreamText) text = geminiStreamText;
      if (res.status && res.status !== 'SUCCESS') {
        isError = true;
        if (res.error) noteError(res.error);
      }
      if (res.usage) addTokens(res.usage.total_tokens ?? (res.usage.input_tokens || 0) + (res.usage.output_tokens || 0));
      continue;
    }
    // Antigravity CLI / agy (--output-format json): {conversation_id, status, response, error, usage}
    if ('conversation_id' in o && 'status' in o) {
      if (o.conversation_id) sessionId = o.conversation_id;
      if (typeof o.response === 'string' && o.response) text = o.response;
      if (o.status !== 'SUCCESS') {
        isError = true;
        if (o.error) noteError(o.error);
      }
      if (o.usage) addTokens(o.usage.total_tokens ?? (o.usage.input_tokens || 0) + (o.usage.output_tokens || 0));
      continue;
    }
    // Legacy Gemini CLI (stream-json): assistant message chunks, then {type:"result", status, stats:{total_tokens}}
    if (o.type === 'message' && o.role === 'assistant') {
      geminiStreamText += o.content || '';
      continue;
    }
    if (o.type === 'init' && o.session_id) sessionId = o.session_id;
    if (o.type === 'result' && !('result' in o) && o.stats) {
      text = geminiStreamText || text;
      if (o.status === 'error') isError = true;
      addTokens(o.stats.total_tokens ?? (o.stats.input_tokens || 0) + (o.stats.output_tokens || 0));
      continue;
    }
    // Claude Code: {type:"result", result, usage:{input_tokens, output_tokens, ...}, is_error, session_id}
    if (o.type === 'result' && 'result' in o) {
      text = o.result;
      isError ||= !!o.is_error;
      sessionId = o.session_id || sessionId;
      if (o.usage) {
        addTokens(o.usage.input_tokens);
        addTokens(o.usage.output_tokens);
        addTokens(o.usage.cache_creation_input_tokens);
      }
      continue;
    }
    // Legacy Gemini CLI: {response, stats:{models:{<name>:{tokens:{total}}}}, error}
    if ('response' in o || o.stats) {
      if (typeof o.response === 'string') text = o.response;
      if (o.error) {
        isError = true;
        noteError(o.error);
      }
      for (const m of Object.values(o.stats?.models || {})) addTokens(m?.tokens?.total);
      continue;
    }
    // Codex exec --json (newer): item.completed with agent_message; turn.completed with usage
    if (o.type === 'item.completed' && o.item?.type === 'agent_message') text = o.item.text;
    if (o.type === 'turn.completed' && o.usage) {
      addTokens(o.usage.input_tokens);
      addTokens(o.usage.output_tokens);
    }
    if (o.type === 'turn.failed' || o.type === 'error') isError = true;
    if (o.type === 'thread.started') sessionId = o.thread_id || sessionId;
    // Codex (older event format): {msg:{type:"agent_message", message}} / token_count
    if (o.msg?.type === 'agent_message') text = o.msg.message;
    if (o.msg?.type === 'task_complete' && o.msg.last_agent_message) text = o.msg.last_agent_message;
    if (o.msg?.type === 'token_count') {
      const u = o.msg.info?.last_token_usage || o.msg;
      addTokens(u.total_tokens ?? (u.input_tokens || 0) + (u.output_tokens || 0));
    }
    if (o.msg?.type === 'error') isError = true;
  }
  return { text: text ?? (geminiStreamText || stdout.trim()), tokens: sawTokens ? tokens : null, isError, sessionId, structured: true, errorText: errors.join('\n') };
}

// Try to read a reset time from a limit message, e.g. Claude's "limit reached|1734567890".
export function parseResetTime(message, cooldownMinutes) {
  const epoch = message.match(/\|(\d{10})\b/);
  if (epoch) return new Date(Number(epoch[1]) * 1000);
  const mins = message.match(/(?:try again|retry|resets?) in (\d+)\s*(second|minute|hour|day)s?/i);
  if (mins) {
    const mult = { second: 1e3, minute: 6e4, hour: 36e5, day: 864e5 }[mins[2].toLowerCase()];
    return new Date(Date.now() + Number(mins[1]) * mult);
  }
  return new Date(Date.now() + cooldownMinutes * 60000);
}

// Harmless lines the CLIs print (terminal warnings etc.); never shown as the reason something failed.
const NOISE = /^(warning: windows 10 detected|warning: 256-color|warning: true color|⚠?\s*warning you are running gemini cli in your home directory|this warning can be disabled in \/settings|ripgrep is not available\.|yolo mode is enabled|loaded cached credentials|data collection is disabled|approval mode overridden|.*some ui features like smooth scrolling|.*is recommended for (the best|a better) (visual )?experience)/i;
export const isNoise = (line) => NOISE.test(stripAnsi(line).trim());
export const cleanLines = (s) => stripAnsi(s || '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !isNoise(l));

export function classifyFailure(text) {
  if (LIMIT_RE.test(text)) return 'limit';
  if (AUTH_RE.test(text)) return 'auth';
  return 'error';
}

/**
 * Run one agent with a prompt. Resolves to:
 * { ok, text, tokens, kind: 'ok'|'limit'|'auth'|'error'|'missing'|'timeout'|'cancelled', raw, stderr, durationMs }
 */
// Projects created before streaming was added have "--output-format json" saved in
// their config, which prints nothing until the very end. Switch those to streaming.
export function upgradeArgs(name, args = []) {
  const out = [...args];
  const i = out.indexOf('--output-format');
  if (i >= 0 && out[i + 1] === 'json' && (name === 'claude' || name === 'gemini')) {
    out[i + 1] = 'stream-json';
    if (name === 'claude' && !out.includes('--verbose')) out.splice(i + 2, 0, '--verbose');
  }
  return out;
}

// Continue an earlier conversation with the same AI (so it keeps everything it already knows),
// or start a new one with an id Hive chose.  session = { id, resume: boolean }
export function sessionArgs(name, args, session) {
  if (!session?.id) return args;
  const out = [...args];
  if (name === 'claude') out.push(...(session.resume ? ['--resume', session.id] : ['--session-id', session.id]));
  else if (name === 'gemini' && session.resume) {
    out.push(out.includes('--input-format') ? '--conversation' : '--resume', session.id);
  } else if (name === 'codex' && session.resume) {
    // codex exec [options] resume <id> -
    const i = out.lastIndexOf('-');
    out.splice(i >= 0 ? i : out.length, 0, 'resume', session.id);
  }
  return out;
}

/**
 * What an AI may do without asking.
 * mode 'ask': file edits in the project are fine; anything else (commands, web) is sent to you in the Hive app
 *   for Claude; Codex works in its sandbox (with internet); Gemini cannot ask, so it runs in its auto-approve mode.
 * mode 'all': nothing is asked.
 * allow: rules you chose "Always allow" for, e.g. "WebSearch" or "Bash(python scout.py)".
 */
export function permissionArgs(name, args, { mode = 'ask', allow = [], canAsk = false } = {}) {
  const out = [...args];
  if (name === 'claude') {
    const i = out.indexOf('--permission-mode');
    if (i >= 0) out.splice(i, 2);
    if (mode === 'all') out.push('--permission-mode', 'bypassPermissions');
    else {
      out.push('--permission-mode', 'acceptEdits');
      if (canAsk) out.push('--permission-prompt-tool', 'mcp__hive__hive_approve');
      const a = out.indexOf('--allowedTools');
      if (allow.length) a >= 0 ? out.splice(a + 1, 0, ...allow) : out.push('--allowedTools', ...allow);
    }
  } else if (name === 'codex') {
    const fa = out.indexOf('--full-auto');
    if (fa >= 0) out.splice(fa, 1, '--sandbox', 'workspace-write');
    const i = out.indexOf('--sandbox') >= 0 ? out.indexOf('--sandbox') + 1 : -1;
    if (mode === 'all') {
      if (i >= 0) out.splice(i - 1, 2, '--dangerously-bypass-approvals-and-sandbox');
    } else if (i >= 0 && !out.some((x) => String(x).startsWith('sandbox_workspace_write.network_access'))) {
      out.splice(i + 1, 0, '-c', 'sandbox_workspace_write.network_access=true');
    }
  }
  return out;
}

const isAgyCommand = (cmd) => /(^|[\\/])agy(\.exe)?$/i.test(String(cmd || ''));

function agyApiKeySettingsPath() {
  fs.mkdirSync(HIVE_HOME, { recursive: true });
  const file = path.join(HIVE_HOME, 'agy-apikey.json');
  if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify({ modelProvider: 'gemini' }, null, 2));
  return file;
}

// Keep Gemini non-interactive in background runs.
function geminiAuthEnv(name) {
  if (name !== 'gemini') return {};
  return { NO_BROWSER: 'true' };
}

export function runAgent(name, rawCfg, prompt, { cwd, hiveDir, timeoutMinutes = 30, onData, onActivity, signal, session, permissions } = {}) {
  const agentCfg = migrateAgentConfig(name, rawCfg);
  let mcpConfig = path.join(hiveDir, 'mcp.json');
  // Claude (on Windows especially) starts MCP servers without passing on our environment, so the
  // hive tool server wouldn't know it serves Claude or where to send approval requests. Spell it out.
  if (name === 'claude') {
    try {
      mcpConfig = writeClaudeMcpConfig(hiveDir);
    } catch {}
  }
  const perm = { canAsk: !!process.env.HIVE_SERVER, ...(permissions || {}) };
  const args = fill(sessionArgs(name, permissionArgs(name, upgradeArgs(name, agentCfg.args || []), perm), session), {
    mcpConfig,
    hiveBin: HIVE_BIN,
    hiveDir,
    hiveBinJson: JSON.stringify(HIVE_BIN),
    hiveDirJson: JSON.stringify(hiveDir),
    model: agentCfg.model || '',
  });
  const agy = name === 'gemini' && isAgyCommand(agentCfg.command);
  if (agy && cwd && fs.existsSync(path.join(hiveDir, 'config.json'))) {
    try {
      writeAgyMcpConfig(cwd, hiveDir);
    } catch {}
  }
  if (agy && (secretEnv('gemini').GEMINI_API_KEY || process.env.GEMINI_API_KEY) && !args.includes('--settings')) {
    args.push('--settings', agyApiKeySettingsPath());
  }
  const env = {
    ...process.env,
    ...secretEnv(name),
    ...(agentCfg.env || {}),
    HIVE_DIR: hiveDir,
    HIVE_AGENT: name,
    GEMINI_CLI_TRUST_WORKSPACE: 'true',
    ...geminiAuthEnv(name),
    HIVE_DEPTH: String(Number(process.env.HIVE_DEPTH || 0) + 1),
  };
  const started = Date.now();
  const inputFmtIdx = args.indexOf('--input-format');
  const streamJsonInput = inputFmtIdx >= 0 && args[inputFmtIdx + 1] === 'stream-json';

  return new Promise((resolve) => {
    let child;
    try {
      const t = spawnTarget(resolveCommand(agentCfg.command) || agentCfg.command, args);
      child = spawn(t.file, t.args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], shell: t.shell, windowsHide: true });
    } catch (e) {
      return resolve({ ok: false, kind: 'missing', text: '', tokens: 0, raw: '', stderr: String(e), durationMs: 0 });
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let cancelled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, timeoutMinutes * 60000);
    const onAbort = () => {
      cancelled = true;
      killTree(child.pid);
    };
    if (signal?.aborted) onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const activity = createActivityParser({ cwd, onLine: (l) => onActivity?.(l) });

    child.stdout.on('data', (d) => {
      stdout += d;
      activity.push(String(d));
      onData?.(String(d), 'stdout');
    });
    child.stderr.on('data', (d) => {
      stderr += d;
      onData?.(String(d), 'stderr');
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      const kind = e.code === 'ENOENT' ? 'missing' : 'error';
      resolve({ ok: false, kind, text: '', tokens: 0, raw: stdout, stderr: stderr + String(e), durationMs: Date.now() - started });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      activity.end();
      const parsed = parseOutput(stdout);
      const estimate = Math.ceil((prompt.length + stdout.length) / 4);
      const tokens = parsed.tokens ?? estimate;
      const base = { text: parsed.text, tokens, sessionId: parsed.sessionId, raw: stdout, stderr, durationMs: Date.now() - started };
      if (cancelled) return resolve({ ...base, ok: false, kind: 'cancelled' });
      if (timedOut) return resolve({ ...base, ok: false, kind: 'timeout' });
      if (code === 0 && !parsed.isError) return resolve({ ...base, ok: true, kind: 'ok' });
      const blob = `${parsed.text}\n${parsed.errorText || ''}\n${stderr}\n${stdout.slice(-4000)}`;
      // The best explanation we have, in the AI tool's own words
      const plain = stdout.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith('{'));
      const detail =
        [parsed.errorText, cleanLines(stderr).slice(-15).join('\n'), cleanLines(plain.join('\n')).slice(-10).join('\n')].filter(Boolean).join('\n\n') ||
        `It stopped (exit code ${code}) without saying why.`;
      resolve({ ...base, ok: false, kind: classifyFailure(blob), exitCode: code, detail });
    });

    child.stdin.on('error', () => {});
    child.stdin.end(streamJsonInput ? JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n' : prompt);
  });
}

export function writeClaudeMcpConfig(hiveDir) {
  const file = path.join(hiveDir, 'mcp.claude.json');
  const env = { HIVE_DIR: hiveDir, HIVE_AGENT: 'claude', HIVE_DEPTH: String(Number(process.env.HIVE_DEPTH || 0) + 1) };
  if (process.env.HIVE_SERVER) env.HIVE_SERVER = process.env.HIVE_SERVER;
  if (process.env.HIVE_HOME) env.HIVE_HOME = process.env.HIVE_HOME;
  const cfg = { mcpServers: { hive: { command: process.execPath, args: [HIVE_BIN, 'mcp'], env } } };
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
  return file;
}

export function writeMcpConfig(hiveDir) {
  const cfg = {
    mcpServers: {
      hive: { command: 'node', args: [HIVE_BIN, 'mcp'], env: { HIVE_DIR: hiveDir } },
    },
  };
  fs.writeFileSync(path.join(hiveDir, 'mcp.json'), JSON.stringify(cfg, null, 2));
}

// Antigravity CLI (`agy`) reads workspace MCP servers from <project>/.agents/mcp_config.json.
export function writeAgyMcpConfig(root, hiveDir) {
  const file = path.join(root, '.agents', 'mcp_config.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let cur = {};
  try {
    cur = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {}
  cur.mcpServers = {
    ...(cur.mcpServers || {}),
    hive: { command: 'node', args: [HIVE_BIN, 'mcp'], env: { HIVE_DIR: hiveDir } },
  };
  fs.writeFileSync(file, JSON.stringify(cur, null, 2));
}
