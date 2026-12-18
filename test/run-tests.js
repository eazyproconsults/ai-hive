// End-to-end tests using mock CLIs that print the real claude/codex/gemini output formats.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HIVE = path.join(ROOT, 'bin', 'hive.js');
const MOCK = path.join(ROOT, 'test', 'mock-agent.js');
let passed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`✓ ${name}`);
  } catch (e) {
    console.error(`✗ ${name}\n  ${e.stack}`);
    process.exitCode = 1;
  }
}

const homes = new Map();
const envFor = (dir) => ({ ...process.env, HIVE_DIR: '', HIVE_HOME: homes.get(dir), HIVE_NO_OPEN: '1' });

function project(behaviours) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-test-'));
  homes.set(dir, path.join(dir, '.app-home'));
  const r = spawnSync('node', [HIVE, 'init'], { cwd: dir, encoding: 'utf8', env: envFor(dir) });
  assert.equal(r.status, 0, r.stderr);
  const cfgPath = path.join(dir, '.hive', 'config.json');
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  for (const [name, behaviour] of Object.entries(behaviours)) {
    cfg.agents[name].command = 'node';
    cfg.agents[name].args = [MOCK, name, behaviour];
  }
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  return dir;
}

const hive = (dir, ...args) => spawnSync('node', [HIVE, ...args], { cwd: dir, encoding: 'utf8', env: envFor(dir) });
const json = (dir, f) => JSON.parse(fs.readFileSync(f === 'usage.json' ? path.join(homes.get(dir), f) : path.join(dir, '.hive', f), 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
delete process.env.HIVE_DIR;
process.env.HIVE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-unit-home-'));

const { parseOutput, parseResetTime, classifyFailure, upgradeArgs } = await import('../src/agents.js');
const { createActivityParser } = await import('../src/activity.js');
const { parseHandoff, parseVerdict } = await import('../src/orchestrator.js');

await test('parses Claude, Codex and Gemini output + tokens', () => {
  const c = parseOutput(JSON.stringify({ type: 'result', result: 'hi', usage: { input_tokens: 10, output_tokens: 5 } }));
  assert.deepEqual([c.text, c.tokens], ['hi', 15]);
  const x = parseOutput(['{"type":"item.completed","item":{"type":"agent_message","text":"yo"}}', '{"type":"turn.completed","usage":{"input_tokens":7,"output_tokens":3}}'].join('\n'));
  assert.deepEqual([x.text, x.tokens], ['yo', 10]);
  const g = parseOutput(JSON.stringify({ response: 'hey', stats: { models: { m: { tokens: { total: 42 } } } } }));
  assert.deepEqual([g.text, g.tokens], ['hey', 42]);
  const plain = parseOutput('just text');
  assert.deepEqual([plain.text, plain.tokens], ['just text', null]);
});

await test('turns Claude, Codex and Gemini stream events into plain-English activity', () => {
  const lines = [];
  const p = createActivityParser({ cwd: '/proj', onLine: (l) => lines.push(l.text) });
  const ev = [
    { type: 'system', subtype: 'init', model: 'opus' },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/proj/src/app.js' } }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__hive__hive_remember', input: { text: 'Use pnpm' } }] } },
    { type: 'item.started', item: { type: 'command_execution', command: 'ls' } },
    { type: 'item.completed', item: { type: 'file_change', changes: [{ path: '/proj/index.html' }] } },
    { type: 'tool_use', tool_name: 'replace', parameters: { file_path: '/proj/a.css' } },
    { type: 'message', role: 'assistant', content: 'Hel', delta: true },
    { type: 'message', role: 'assistant', content: 'lo', delta: true },
    { type: 'result', status: 'success', stats: {} },
  ];
  const text = ev.map((e) => JSON.stringify(e)).join('\n');
  p.push(text.slice(0, 50)); // arrives in arbitrary chunks
  p.push(text.slice(50) + '\n');
  p.end();
  assert.deepEqual(lines, [
    'Started (opus)', 'Reading src/app.js', 'Running: npm test', 'Saving to shared memory: Use pnpm',
    'Running: ls', 'Editing index.html', 'Editing a.css', 'Hello', 'Finished',
  ]);
  const g = parseOutput(ev.slice(7).map((e) => JSON.stringify(e)).join('\n').replace('"stats":{}', '"stats":{"total_tokens":99}'));
  assert.deepEqual([g.text, g.tokens], ['Hello', 99]);
  assert.deepEqual(upgradeArgs('claude', ['-p', '--output-format', 'json', '--x']), ['-p', '--output-format', 'stream-json', '--verbose', '--x']);
  assert.deepEqual(upgradeArgs('gemini', ['--output-format', 'json']), ['--output-format', 'stream-json']);
});

await test('detects limits / auth and reads reset times', () => {
  assert.equal(classifyFailure('Claude AI usage limit reached|1900000000'), 'limit');
  assert.equal(classifyFailure('RESOURCE_EXHAUSTED: Quota exceeded'), 'limit');
  assert.equal(classifyFailure("You've hit your usage limit"), 'limit');
  assert.equal(classifyFailure('Not logged in. Please run /login'), 'auth');
  assert.equal(classifyFailure('SyntaxError somewhere'), 'error');
  assert.equal(parseResetTime('limit reached|1900000000', 60).getTime(), 1900000000000);
  const inTwoHours = parseResetTime('Try again in 2 hours', 60).getTime() - Date.now();
  assert.ok(inTwoHours > 7.1e6 && inTwoHours < 7.3e6);
});

await test('permissions: ask mode routes Claude to the approval pop-up; allow-everything mode skips questions', async () => {
  const { permissionArgs, defaultConfig } = await import('../src/agents.js');
  const { ruleFor, describeRequest } = await import('../src/server.js');
  const d = defaultConfig();
  const ask = permissionArgs('claude', d.agents.claude.args, { mode: 'ask', allow: ['WebSearch'], canAsk: true });
  assert.ok(ask.join(' ').includes('--permission-mode acceptEdits'));
  assert.ok(ask.join(' ').includes('--permission-prompt-tool mcp__hive__hive_approve'));
  assert.equal(ask[ask.indexOf('--allowedTools') + 1], 'WebSearch');
  const all = permissionArgs('claude', d.agents.claude.args, { mode: 'all' });
  assert.ok(all.join(' ').includes('--permission-mode bypassPermissions') && !all.includes('acceptEdits') && !all.includes('--permission-prompt-tool'));
  assert.ok(permissionArgs('codex', d.agents.codex.args, {}).includes('sandbox_workspace_write.network_access=true'));
  assert.ok(permissionArgs('codex', d.agents.codex.args, { mode: 'all' }).includes('--dangerously-bypass-approvals-and-sandbox'));
  const old = permissionArgs('codex', ['exec', '--json', '--full-auto', '--skip-git-repo-check', '-'], {});
  assert.deepEqual(old.slice(0, 6), ['exec', '--json', '--sandbox', 'workspace-write', '-c', 'sandbox_workspace_write.network_access=true'], 'old saved configs drop --full-auto (removed in new Codex)');
  assert.ok(!permissionArgs('codex', d.agents.codex.args, { mode: 'all' }).includes('workspace-write'));
  assert.equal(ruleFor('Bash', { command: 'python scout.py' }), 'Bash(python scout.py)');
  assert.equal(ruleFor('WebFetch', { url: 'https://news.example.com/a' }), 'WebFetch(domain:news.example.com)');
  assert.equal(describeRequest('WebSearch', { query: 'news' }).title, 'search the web');
});

await test('Windows: npm .cmd launchers are started directly (no cmd.exe mangling quotes)', async () => {
  const { windowsTarget } = await import('../src/agents.js');
  const shim = (target) => `@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${target}" %*\r\n`;
  const args = ['exec', '-c', 'mcp_servers.hive.args=["C:\\\\Users\\\\me\\\\hive.js","mcp"]', '-'];
  const codex = windowsTarget('C:\\Users\\me\\.ai-hive\\tools\\node_modules\\.bin\\codex.cmd', args, () => shim('..\\@openai\\codex\\bin\\codex.js'));
  assert.equal(codex.shell, false);
  assert.equal(codex.file, process.execPath);
  assert.deepEqual(codex.args, ['C:\\Users\\me\\.ai-hive\\tools\\node_modules\\@openai\\codex\\bin\\codex.js', ...args], 'arguments passed through untouched');
  const claude = windowsTarget('C:\\npm\\claude.cmd', ['-p'], () => shim('node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe'));
  assert.deepEqual([claude.file, claude.args, claude.shell], ['C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe', ['-p'], false]);
  const odd = windowsTarget('C:\\x\\tool.bat', ['a b', 'say "hi"'], () => 'echo nothing useful');
  assert.equal(odd.shell, true);
  assert.deepEqual(odd.args, ['"a b"', '"say \\"hi\\""']);
});

await test('failures show the AI tool real error, not harmless terminal warnings', async () => {
  const { parseOutput, cleanLines, sessionArgs, classifyFailure, migrateAgentConfig, defaultConfig } = await import('../src/agents.js');
  const { extractLoginUrls } = await import('../src/accounts.js');
  const out = [
    { type: 'init', session_id: 'g1' },
    { type: 'error', severity: 'error', message: 'Model gemini-x is not available for your account' },
    { type: 'result', status: 'error', error: { type: 'FatalModelError', message: 'Model gemini-x is not available for your account' }, stats: { total_tokens: 0 } },
  ].map((o) => JSON.stringify(o)).join('\n');
  const r = parseOutput(out);
  assert.equal(r.isError, true);
  assert.equal(r.errorText, 'Model gemini-x is not available for your account');
  // Antigravity CLI (agy) stream-json success + error + activity
  const agyOut = [
    { event: 'init', conversation_id: 'c-123', init: { model: 'gemini-4-neon-high' } },
    { event: 'step_update', step_update: { conversation_id: 'c-123', step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'npm test' } } } },
    { event: 'step_update', step_update: { conversation_id: 'c-123', step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'npm test' }, output: 'ok' } } },
    { event: 'step_update', step_update: { conversation_id: 'c-123', step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Hel' } },
    { event: 'step_update', step_update: { conversation_id: 'c-123', step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: 'lo' } },
    { event: 'result', result: { conversation_id: 'c-123', status: 'SUCCESS', response: 'Hello', num_turns: 1, usage: { input_tokens: 40, output_tokens: 10, total_tokens: 50 } } },
  ].map((o) => JSON.stringify(o)).join('\n');
  const agyParsed = parseOutput(agyOut);
  assert.deepEqual([agyParsed.text, agyParsed.tokens, agyParsed.sessionId, agyParsed.isError], ['Hello', 50, 'c-123', false]);
  const agyLines = [];
  const ap = createActivityParser({ cwd: '/proj', onLine: (l) => agyLines.push(l.text) });
  ap.push(agyOut + '\n');
  ap.end();
  assert.deepEqual(agyLines, ['Started (gemini-4-neon-high)', 'Running: npm test', 'Hello', 'Finished']);
  const agyErr = parseOutput(JSON.stringify({ event: 'result', result: { conversation_id: '', status: 'ERROR', response: '', error: 'Authentication required' } }));
  assert.deepEqual([agyErr.isError, agyErr.errorText], [true, 'Authentication required']);
  assert.deepEqual(cleanLines('Warning: Windows 10 detected. Some UI features like smooth scrolling may be degraded. Windows 11 is recommended for the best experience.\nWarning: 256-color support not detected. Using a terminal with at least 256-color support is recommended for a better visual experience.\nWarning: True color (24-bit) support not detected.\nRipgrep is not available. Falling back to GrepTool.\nYOLO mode is enabled. All tool calls will be automatically approved.\n\x1b[31mReal problem here\x1b[0m'), ['Real problem here']);
  assert.equal(classifyFailure('When using Gemini API, you must specify the GEMINI_API_KEY environment variable.'), 'auth');
  assert.equal(classifyFailure('Authentication consent could not be obtained.'), 'auth');
  assert.equal(classifyFailure('This client is no longer supported for Gemini Code Assist for individuals.'), 'auth');
  assert.equal(classifyFailure('Token has been expired or revoked'), 'auth');
  assert.deepEqual(sessionArgs('gemini', defaultConfig().agents.gemini.args, { id: 'c-1', resume: false }), defaultConfig().agents.gemini.args);
  assert.ok(sessionArgs('gemini', defaultConfig().agents.gemini.args, { id: 'c-1', resume: true }).join(' ').includes('--conversation c-1'));
  const migrated = migrateAgentConfig('gemini', { enabled: true, command: 'gemini', args: ['--output-format', 'stream-json', '--yolo'] });
  assert.equal(migrated.command, 'agy');
  assert.ok(migrated.args.includes('--input-format') && migrated.args.includes('--dangerously-skip-permissions'));
  const wrapped = 'Terms: https://geminicli.com/docs/resources/tos-privacy/\n\nhttps://accounts.google.com/o/oauth2/v2/auth?redirect_uri=https%3A%2F%2Fcodeassist.google.com%2Fauthcode\n&state=abc123&client_id=test.apps.googleusercontent.com\n\nEnter the authorization code: ';
  assert.deepEqual(extractLoginUrls(wrapped), ['https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=https%3A%2F%2Fcodeassist.google.com%2Fauthcode&state=abc123&client_id=test.apps.googleusercontent.com']);
});

await test('Claude gets the approval tool even when its MCP server starts with a bare environment (Windows)', async () => {
  const { writeClaudeMcpConfig } = await import('../src/agents.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-mcpcfg-'));
  process.env.HIVE_SERVER = 'http://127.0.0.1:4321';
  const file = writeClaudeMcpConfig(dir);
  delete process.env.HIVE_SERVER;
  const hive = JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers.hive;
  assert.equal(hive.env.HIVE_AGENT, 'claude');
  assert.equal(hive.env.HIVE_SERVER, 'http://127.0.0.1:4321');
  // start it like Claude on Windows does: only the env from the config, nothing inherited
  const bare = { ...hive.env, PATH: process.env.PATH, HOME: dir, USERPROFILE: dir };
  const r = spawnSync(hive.command, hive.args, {
    env: bare, encoding: 'utf8', timeout: 10000,
    input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n' + JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n',
  });
  const list = r.stdout.trim().split('\n').map((l) => JSON.parse(l)).find((m) => m.id === 2);
  assert.ok(list.result.tools.some((t) => t.name === 'hive_approve'), r.stderr);
});

await test('parses handoff and verdict', () => {
  const h = parseHandoff('work\n## HANDOFF\nstatus: partial\nsummary: did A\nnext_steps: do B\nmemory:\n- fact one\n- <durable fact worth remembering, or leave empty>\n');
  assert.deepEqual([h.status, h.summary, h.next, h.memory], ['partial', 'did A', 'do B', ['fact one']]);
  assert.equal(parseVerdict('ok\nVERDICT: CHANGES_REQUESTED'), 'CHANGES_REQUESTED');
});

await test('Claude hits limit → Codex takes over → Gemini reviews (asks for fix) → Codex fixes → approved', () => {
  const dir = project({ claude: 'limit', codex: 'ok', gemini: 'picky' });
  hive(dir, 'remember', 'Use tabs not spaces');
  const add = hive(dir, 'add', 'Write hello file');
  const id = add.stdout.match(/(t_\w+)/)[1];
  const run = hive(dir, 'run', id);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Result: done \(built by codex, approved by gemini\)/);

  const usage = json(dir, 'usage.json');
  assert.ok(new Date(usage.claude.cooldownUntil) > new Date(), 'claude should be cooling down');
  assert.ok(usage.codex.tokens > 0 && usage.gemini.tokens > 0);

  const task = json(dir, 'tasks.json')[0];
  assert.equal(task.status, 'done');
  assert.deepEqual(task.reviews.map((r) => r.verdict), ['CHANGES_REQUESTED', 'APPROVE']);
  const events = task.history.map((h) => `${h.by}:${h.event}`);
  assert.ok(events.includes('claude:stopped (limit)'));
  assert.ok(events.includes('codex:worked') && events.includes('codex:fixed'));

  const memory = json(dir, 'memory.json').map((m) => m.text);
  assert.ok(memory.includes('Use tabs not spaces'));
  assert.ok(memory.includes('Project greeting file is hello.txt'));
  assert.ok(!memory.some((m) => m.startsWith('<')), 'template placeholder must not be saved');

  const prompts = fs.readFileSync(path.join(dir, '.hive', 'mock-prompts.log'), 'utf8');
  assert.match(prompts, /=== codex[\s\S]*Use tabs not spaces/, 'codex receives shared memory');
  assert.match(prompts, /Claude was working on this but was cut off \(limit\)/, 'codex told claude was cut off');
  assert.match(prompts, /=== codex\n## New in this conversation since your last reply[\s\S]*missing a trailing newline[\s\S]*reviewer's latest message above lists problems/, 'fix round resumes codex with the review feedback');

  const status = hive(dir, 'status').stdout;
  assert.match(status, /✕ claude .*cooling down/);
  assert.match(status, /✓ codex/);
});

await test('agent that needs login is skipped and flagged; next run skips it immediately', () => {
  const dir = project({ claude: 'auth', codex: 'ok', gemini: 'ok' });
  const id = hive(dir, 'add', 'Task').stdout.match(/(t_\w+)/)[1];
  assert.match(hive(dir, 'run', id, '--no-review').stdout, /Result: done/);
  assert.equal(json(dir, 'usage.json').claude.needsLogin, true);
  assert.match(hive(dir, "status").stdout, /claude .*not signed in/);
  hive(dir, 'reset-limits');
  assert.equal(json(dir, 'usage.json').claude.needsLogin, false);
});

await test('daily token budget forces a switch', () => {
  const dir = project({ claude: 'ok', codex: 'ok', gemini: 'ok' });
  const cfgPath = path.join(dir, '.hive', 'config.json');
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  cfg.agents.claude.dailyTokenBudget = 1;
  fs.writeFileSync(cfgPath, JSON.stringify(cfg));
  const id = hive(dir, 'add', 'A').stdout.match(/(t_\w+)/)[1];
  hive(dir, 'run', id, '--no-review'); // claude does it, crosses its tiny budget
  const id2 = hive(dir, 'add', 'B').stdout.match(/(t_\w+)/)[1];
  hive(dir, 'run', id2, '--no-review');
  const tasks = json(dir, 'tasks.json');
  assert.deepEqual(tasks.map((t) => t.assignee), ['claude', 'codex']);
});

await test('all AIs out → task blocked with reasons', () => {
  const dir = project({ claude: 'limit', codex: 'limit', gemini: 'limit' });
  const id = hive(dir, 'add', 'X').stdout.match(/(t_\w+)/)[1];
  const out = hive(dir, 'run', id).stdout;
  assert.match(out, /Result: blocked — No AI available/);
  assert.equal(json(dir, 'tasks.json')[0].status, 'blocked');
});

await test('MCP server: tools list, remember, task add/get, ask another agent', async () => {
  const dir = project({ claude: 'ok', codex: 'ok', gemini: 'ok' });
  const child = spawn('node', [HIVE, 'mcp'], { cwd: dir, env: { ...envFor(dir), HIVE_DIR: path.join(dir, '.hive'), HIVE_AGENT: 'claude' } });
  let buf = '';
  const waiters = {};
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      waiters[msg.id]?.(msg);
    }
  });
  let n = 0;
  const call = (method, params) =>
    new Promise((res) => {
      const id = ++n;
      waiters[id] = res;
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  const init = await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  assert.equal(init.result.serverInfo.name, 'hive');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const list = await call('tools/list', {});
  assert.ok(list.result.tools.map((t) => t.name).includes('hive_ask_agent'));
  await call('tools/call', { name: 'hive_remember', arguments: { text: 'API base is /v2' } });
  const added = await call('tools/call', { name: 'hive_task_add', arguments: { title: 'Follow-up from claude' } });
  const tid = JSON.parse(added.result.content[0].text).id;
  const got = await call('tools/call', { name: 'hive_task_get', arguments: { id: tid } });
  assert.match(got.result.content[0].text, /Follow-up from claude/);
  const asked = await call('tools/call', { name: 'hive_ask_agent', arguments: { question: 'Second opinion?' } });
  assert.match(asked.result.content[0].text, /^(codex|gemini) answered/, 'asking with no agent goes to a teammate, not yourself');
  const mem = json(dir, 'memory.json');
  assert.equal(mem.find((m) => m.text === 'API base is /v2').by, 'claude');
  child.kill();
});

async function startApp(dir, extraEnv = {}) {
  const port = 43000 + Math.floor(Math.random() * 2000);
  const child = spawn('node', [HIVE, 'app', '--port', String(port)], { cwd: dir, env: { ...envFor(dir), ...extraEnv } });
  await new Promise((r) => child.stdout.once('data', r));
  const base = `http://127.0.0.1:${port}`;
  const call = async (method, url, data, headers = { 'x-hive': '1' }) => {
    const r = await fetch(base + url, { method, headers, body: data ? JSON.stringify(data) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  return { child, base, call };
}

await test('web app: projects, tasks run with review, security checks', async () => {
  const dir = project({ claude: 'ok', codex: 'ok', gemini: 'ok' });
  const { child, base, call } = await startApp(dir);
  try {
    assert.equal((await call('POST', '/api/tasks', { title: 'x' }, {})).status, 403, 'writes need the app header');
    const evil = await new Promise((resolve) => {
      const u = new URL(base);
      http.get({ host: u.hostname, port: u.port, path: '/api/state', headers: { host: 'evil.example' } }, (r) => resolve(r.statusCode)).on('error', () => resolve(0));
    });
    assert.equal(evil, 403, 'other hosts rejected (DNS rebinding)');
    const projects = (await call('GET', '/api/projects')).body;
    assert.equal(projects.projects.length, 1);
    const t = (await call('POST', '/api/tasks', { title: 'From the app', run: true })).body;
    let state;
    for (let i = 0; i < 60; i++) {
      state = (await call('GET', '/api/state')).body;
      if (state.jobs[0]?.status !== 'running') break;
      await sleep(200);
    }
    assert.equal(state.jobs[0].result.status, 'done');
    assert.equal(state.tasks.find((x) => x.id === t.id).reviews[0].verdict, 'APPROVE');
    // create a second project in a new folder and switch to it
    const p2 = (await call('POST', '/api/projects', { name: 'Second One', path: path.join(dir, 'second') })).body;
    assert.ok(fs.existsSync(path.join(dir, 'second', '.hive', 'config.json')));
    const s2 = (await call('GET', '/api/state', null, { 'x-project': p2.id })).body;
    assert.equal(s2.tasks.length, 0);
    const browse = (await call('GET', '/api/fs?path=' + encodeURIComponent(dir))).body;
    assert.ok(browse.dirs.some((d) => d.name === 'second' && d.path === path.join(dir, 'second')));
    await call('POST', '/api/settings', { order: ['gemini', 'claude', 'codex'], budgets: { gemini: 5000 } }, { 'x-hive': '1', 'x-project': projects.projects[0].id });
    const cfg = json(dir, 'config.json');
    assert.deepEqual([cfg.order[0], cfg.agents.gemini.dailyTokenBudget], ['gemini', 5000]);
    assert.match(await (await fetch(base)).text(), /<title>Hive<\/title>/);
  } finally {
    child.kill();
  }
});

await test('web app: chat — reply continues the same AI session, files are listed, uploads and file serving', async () => {
  const dir = project({ claude: 'ok', codex: 'ok', gemini: 'ok' });
  const { child, base, call } = await startApp(dir);
  const waitIdle = async () => {
    for (let i = 0; i < 80; i++) {
      const s = (await call('GET', '/api/state')).body;
      if (!s.jobs.some((j) => j.status === 'running')) return s;
      await sleep(150);
    }
    throw new Error('still running');
  };
  try {
    // upload a file into the project
    const up = await fetch(`${base}/api/upload?name=${encodeURIComponent('../clip one.mp4')}`, { method: 'POST', headers: { 'x-hive': '1' }, body: Buffer.from('0123456789') });
    const att = await up.json();
    assert.equal(att.path, 'uploads/clip one.mp4');
    assert.ok(fs.existsSync(path.join(dir, 'uploads', 'clip one.mp4')));
    const again = await (await fetch(`${base}/api/upload?name=clip%20one.mp4`, { method: 'POST', headers: { 'x-hive': '1' }, body: 'x' })).json();
    assert.equal(again.path, 'uploads/clip one (2).mp4', 'never overwrites');

    // start a chat from a message (no review)
    const t = (await call('POST', '/api/tasks', { message: 'Make a greeting file\nplease', attachments: [att.path], review: false, run: true })).body;
    assert.equal(t.title, 'Make a greeting file');
    await waitIdle();
    let chat = (await call('GET', `/api/tasks/${t.id}`)).body;
    assert.deepEqual(chat.messages.map((m) => m.role), ['user', 'assistant']);
    assert.match(chat.messages[0].text, /uploads\/clip one\.mp4/);
    const reply = chat.messages[1];
    assert.equal(reply.agent, 'claude');
    assert.equal(reply.status, 'ok');
    assert.equal(reply.text, 'Created hello.txt.', 'handoff block hidden from the reply');
    assert.deepEqual(reply.files.created, ['hello.txt']);
    assert.ok(reply.steps.length > 0);
    assert.equal(chat.sessions.claude.id, 's1');

    // follow-up message resumes Claude's own session with only the new message
    await call('POST', `/api/tasks/${t.id}/message`, { text: 'Now make it shout' });
    await waitIdle();
    chat = (await call('GET', `/api/tasks/${t.id}`)).body;
    assert.deepEqual(chat.messages.map((m) => m.role), ['user', 'assistant', 'user', 'assistant']);
    const log = fs.readFileSync(path.join(dir, '.hive', 'mock-prompts.log'), 'utf8').split('=== ').filter(Boolean);
    assert.equal(log.length, 2);
    assert.match(log[0], /ARGS: .*--session-id [0-9a-f-]{36}/);
    assert.match(log[1], /^claude\n## New in this conversation since your last reply[\s\S]*Now make it shout/);
    assert.ok(!log[1].includes('Make a greeting file'), 'old messages are not re-sent on resume');
    assert.match(log[1], /ARGS: .*--resume s1/);
    assert.deepEqual(chat.messages[3].files.modified, ['hello.txt']);

    // serve files from the project, with ranges, and refuse anything outside it
    const raw = await fetch(`${base}/api/files/raw?path=hello.txt`);
    assert.equal(raw.status, 200);
    assert.equal(await raw.text(), 'written by claude\n');
    const part = await fetch(`${base}/api/files/raw?path=${encodeURIComponent('uploads/clip one.mp4')}`, { headers: { range: 'bytes=2-5' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-type'), 'video/mp4');
    assert.equal(await part.text(), '2345');
    assert.equal((await fetch(`${base}/api/files/raw?path=${encodeURIComponent('../../etc/passwd')}`)).status, 403);
    assert.equal((await fetch(`${base}/api/files/raw?path=nope.txt`)).status, 404);
    assert.equal((await call('POST', '/api/files/open', { path: '../outside' })).status, 403);
    const listing = (await call('GET', '/api/files')).body;
    assert.ok(listing.items.some((i) => i.name === 'uploads' && i.dir) && listing.items.some((i) => i.name === 'hello.txt'));
    // state lists chats without the full conversation
    const st = (await call('GET', '/api/state')).body;
    const sum = st.tasks.find((x) => x.id === t.id);
    assert.equal(sum.messages, undefined);
    assert.equal(sum.lastMessage.role, 'assistant');
  } finally {
    child.kill();
  }
});

await test('web app: live step-by-step progress while an AI works, and Stop', async () => {
  const dir = project({ claude: 'ok', codex: 'ok', gemini: 'ok' });
  const { child, call } = await startApp(dir, { MOCK_DELAY_MS: '700' });
  try {
    const t = (await call('POST', '/api/tasks', { title: 'Slow task', run: true })).body;
    let job;
    for (let i = 0; i < 40; i++) {
      job = (await call('GET', '/api/state')).body.jobs[0];
      if (job.activity.some((a) => a.text.startsWith('Running:'))) break;
      await sleep(150);
    }
    assert.equal(job.status, 'running');
    assert.equal(job.taskId, t.id);
    assert.equal(job.agent, 'claude');
    const texts = job.activity.map((a) => a.text);
    assert.ok(texts.includes('Claude is working on it'), texts.join(' | '));
    assert.ok(texts.some((x) => x.startsWith('Reading ') && x.endsWith('hello.txt')), texts.join(' | '));
    assert.ok(texts.includes('Running: npm test'), texts.join(' | '));

    await call('POST', `/api/jobs/${job.id}/stop`);
    for (let i = 0; i < 40 && job.status === 'running'; i++) {
      await sleep(150);
      job = (await call('GET', '/api/state')).body.jobs[0];
    }
    assert.equal(job.status, 'stopped');
    assert.ok(job.activity.some((a) => a.text.includes('stopped by you')));
    const task = json(dir, 'tasks.json')[0];
    assert.equal(task.status, 'todo');
    assert.ok(task.history.some((h) => h.by === 'user' && h.event === 'stopped'));
    // nothing else was started after the stop (no failover to another AI)
    await sleep(800);
    assert.equal(json(dir, 'tasks.json')[0].history.filter((h) => h.by === 'codex' || h.by === 'gemini').length, 0);
  } finally {
    child.kill();
  }
});

await test('web app: sign in to Claude (code), Codex (auto) and Gemini (code), API key, sign out', async () => {
  const dir = project({});
  const fakeHome = path.join(dir, 'fake-user-home');
  fs.mkdirSync(fakeHome);
  const FAKE = path.join(ROOT, 'test', 'fake-cli');
  const { child, call } = await startApp(dir, { PATH: `${FAKE}${path.delimiter}${process.env.PATH}`, HOME: fakeHome, USERPROFILE: fakeHome });
  const waitFor = async (id, pred, label) => {
    for (let i = 0; i < 80; i++) {
      const s = (await call('GET', `/api/sessions/${id}`)).body;
      if (pred(s)) return s;
      await sleep(250);
    }
    throw new Error(`timed out waiting for ${label}`);
  };
  try {
    let accts = (await call('GET', '/api/accounts')).body;
    assert.deepEqual(accts.map((a) => [a.name, a.installed, a.signedIn]), [['claude', true, false], ['codex', true, false], ['gemini', true, false]]);

    // Claude: link + paste code
    let s = (await call('POST', '/api/accounts/claude/login')).body;
    s = await waitFor(s.id, (x) => x.urls.length && x.needsCode, 'claude link');
    assert.equal(s.urls[0], 'https://claude.ai/oauth/authorize?code=true&state=abc');
    await call('POST', `/api/sessions/${s.id}/input`, { text: 'GOODCODE' });
    s = await waitFor(s.id, (x) => x.status !== 'running', 'claude done');
    assert.equal(s.status, 'success', s.output);
    assert.match(s.message, /me@example.com/);

    // Codex: finishes by itself after the browser callback; localhost link is hidden
    s = (await call('POST', '/api/accounts/codex/login')).body;
    s = await waitFor(s.id, (x) => x.urls.length, 'codex link');
    assert.ok(s.urls.every((u) => u.startsWith('https://auth.openai.com/')), JSON.stringify(s.urls));
    s = await waitFor(s.id, (x) => x.status !== 'running', 'codex done');
    assert.equal(s.status, 'success', s.output);

    // Gemini (via Antigravity CLI `agy`): link + authorization code, then connection test
    s = (await call('POST', '/api/accounts/gemini/login')).body;
    s = await waitFor(s.id, (x) => x.urls.length && x.needsCode, 'gemini link');
    assert.match(s.urls[0], /^https:\/\/accounts\.google\.com\/.*client_id=681255809395-/);
    await call('POST', `/api/sessions/${s.id}/input`, { text: '4/GOOGLECODE' });
    s = await waitFor(s.id, (x) => x.status !== 'running', 'gemini done');
    assert.equal(s.status, 'success', s.output);
    assert.match(s.message, /me@gmail.com/);

    accts = (await call('GET', '/api/accounts')).body;
    assert.deepEqual(accts.map((a) => a.signedIn), [true, true, true]);
    assert.equal(accts[2].detail, 'Signed in as me@gmail.com');

    // Connection test via agy stream-json (Google account)
    let gt = (await call('POST', '/api/accounts/gemini/test')).body;
    assert.deepEqual([gt.ok, gt.reply.trim(), gt.tokens], [true, 'OK', 15]);
    assert.ok(fs.existsSync(path.join(dir, '.agents', 'mcp_config.json')), 'initProject writes .agents/mcp_config.json for agy');

    // wrong code → failure is reported, not a hang
    await call('POST', '/api/accounts/claude/logout');
    s = (await call('POST', '/api/accounts/claude/login')).body;
    s = await waitFor(s.id, (x) => x.needsCode, 'claude prompt');
    await call('POST', `/api/sessions/${s.id}/input`, { text: 'WRONG' });
    s = await waitFor(s.id, (x) => x.status !== 'running', 'claude fail');
    assert.equal(s.status, 'failed');

    // API keys
    const k = (await call('POST', '/api/accounts/claude/apikey', { key: 'sk-ant-test-1234' })).body;
    assert.deepEqual([k.signedIn, k.method, k.detail], [true, 'API key', 'API key …1234']);
    const secrets = path.join(homes.get(dir), 'secrets.json');
    if (process.platform !== 'win32') assert.equal(fs.statSync(secrets).mode & 0o777, 0o600);
    assert.equal((await call('POST', '/api/accounts/codex/apikey', { key: 'bad' })).status, 500);

    // sign out via `agy logout`, then connect and test Gemini via API key (--settings modelProvider=gemini)
    await call('POST', '/api/accounts/gemini/logout');
    accts = (await call('GET', '/api/accounts')).body;
    assert.equal(accts[2].signedIn, false);
    // router learned that gemini needs a login
    assert.equal(json(dir, 'usage.json').gemini.needsLogin, true);
    const gk = (await call('POST', '/api/accounts/gemini/apikey', { key: 'AIza-test-9876' })).body;
    assert.deepEqual([gk.signedIn, gk.method, gk.detail], [true, 'API key', 'API key …9876']);
    gt = (await call('POST', '/api/accounts/gemini/test')).body;
    assert.deepEqual([gt.ok, gt.reply.trim(), gt.tokens], [true, 'OK', 15]);
  } finally {
    child.kill();
  }
});

await test('phone access: QR code SVG generator and LAN/Tailscale URL discovery', async () => {
  const { qrMatrix, qrSvg } = await import('../src/qr.js');
  const { networkAddresses } = await import('../src/remote.js');
  const sample = 'http://192.168.1.42:4321/?pair=0123456789abcdef0123456789abcdef';
  const m = qrMatrix(sample);
  assert.ok(m.length >= 29 && m.every((row) => row.length === m.length));
  const svg = qrSvg(sample);
  assert.match(svg, /^<svg[^>]+viewBox="0 0 \d+ \d+"[^>]*><rect[^>]+><path d="[^"]+"[^>]*><\/svg>$/);

  const addrs = networkAddresses(4321, {
    lo: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
    docker0: [{ family: 'IPv4', internal: false, address: '172.17.0.1' }],
    tailscale0: [{ family: 'IPv4', internal: false, address: '100.88.12.34' }],
    'Wi-Fi': [
      { family: 'IPv6', internal: false, address: 'fe80::1' },
      { family: 'IPv4', internal: false, address: '169.254.10.1' },
      { family: 'IPv4', internal: false, address: '192.168.1.20' },
    ],
  });
  assert.deepEqual(
    addrs.map((a) => [a.kind, a.url]),
    [
      ['wifi', 'http://192.168.1.20:4321'],
      ['tailscale', 'http://100.88.12.34:4321'],
      ['virtual', 'http://172.17.0.1:4321'],
    ],
  );
});

await test('phone access: a device on the network cannot dodge the passcode rate limit with fake forwarded addresses', async () => {
  const { clientKey } = await import('../src/remote.js');
  const lan = (fwd) => ({ socket: { remoteAddress: '192.168.1.50' }, headers: { 'x-forwarded-for': fwd } });
  assert.equal(clientKey(lan('1.1.1.1')), '192.168.1.50');
  assert.equal(clientKey(lan('2.2.2.2')), '192.168.1.50');
  const viaLocalProxy = { socket: { remoteAddress: '::ffff:127.0.0.1' }, headers: { 'x-forwarded-for': '100.64.0.9' } };
  assert.equal(clientKey(viaLocalProxy), '100.64.0.9', 'tailscale serve on this computer passes the real phone address');
});

await test('web app: phone/remote access (passcode, QR pairing, rotation, rate limit, local-only controls)', async () => {
  const dir = project({ claude: 'ok', codex: 'ok', gemini: 'ok' });
  const { child, base, call } = await startApp(dir);
  const u = new URL(base);
  const rawReq = (method, reqPath, { headers = {}, data = null } = {}) =>
    new Promise((resolve, reject) => {
      const payload = data ? JSON.stringify(data) : null;
      const req = http.request(
        {
          host: u.hostname,
          port: u.port,
          method,
          path: reqPath,
          headers: {
            ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
            ...headers,
          },
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let jsonBody = null;
            try { jsonBody = JSON.parse(text); } catch {}
            resolve({ status: res.statusCode, headers: res.headers, text, body: jsonBody });
          });
        },
      );
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  const waitUp = async () => {
    for (let i = 0; i < 30; i++) {
      try {
        const r = await rawReq('GET', '/api/version', { headers: { host: u.host } });
        if (r.status === 200) return;
      } catch {}
      await sleep(50);
    }
    throw new Error('server did not come back after rebind');
  };
  try {
    // Disabled by default: localhost works, remote & proxied requests are rejected with 403
    const init = (await call('GET', '/api/remote')).body;
    assert.deepEqual([init.isLocal, init.enabled, init.passcode], [true, false, null]);
    assert.equal((await rawReq('GET', '/api/state', { headers: { host: 'my-pc.ts.net' } })).status, 403);
    assert.equal((await rawReq('GET', '/api/state', { headers: { host: u.host, 'x-forwarded-for': '203.0.113.5' } })).status, 403);

    // Enable phone access from localhost
    const enabled = (await call('POST', '/api/remote', { enabled: true })).body;
    assert.equal(enabled.enabled, true);
    assert.match(enabled.passcode, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    assert.match(enabled.pairPath, /^\/\?pair=[0-9a-f]{32}$/);
    const remoteFile = path.join(homes.get(dir), 'remote.json');
    if (process.platform !== 'win32') assert.equal(fs.statSync(remoteFile).mode & 0o777, 0o600);
    await sleep(100);
    await waitUp();

    // Unauthenticated remote requests see the unlock page on / and 401 JSON on /api/*
    const remoteHeaders = { host: 'my-pc.ts.net', 'x-forwarded-for': '100.64.0.9', 'x-forwarded-proto': 'https' };
    const loginPage = await rawReq('GET', '/', { headers: remoteHeaders });
    assert.equal(loginPage.status, 401);
    assert.match(loginPage.text, /<title>Unlock Hive<\/title>/);
    assert.equal((await rawReq('GET', '/api/state', { headers: remoteHeaders })).status, 401);

    // Wrong passcode fails; correct passcode (case/dash-insensitive) sets HttpOnly Secure cookie
    const bad = await rawReq('POST', '/api/remote/auth', { headers: { ...remoteHeaders, 'x-hive': '1' }, data: { passcode: 'WRONG-CODE' } });
    assert.equal(bad.status, 401);
    const ok = await rawReq('POST', '/api/remote/auth', {
      headers: { ...remoteHeaders, 'x-hive': '1' },
      data: { passcode: enabled.passcode.toLowerCase().replace('-', '') },
    });
    assert.equal(ok.status, 200);
    const setCookie = String(ok.headers['set-cookie']?.[0] || '');
    assert.match(setCookie, /^hive_session=[0-9a-f]{64};.*HttpOnly;.*Secure/);
    const cookie = setCookie.split(';')[0];

    // Authenticated remote session can use Hive, sees isLocal: false, cannot read secrets or change remote/desktop controls
    const authed = { ...remoteHeaders, cookie };
    assert.match((await rawReq('GET', '/', { headers: authed })).text, /<title>Hive<\/title>/);
    assert.equal((await rawReq('GET', '/api/state', { headers: authed })).status, 200);
    assert.equal((await rawReq('GET', '/api/version', { headers: authed })).body.isLocal, false);
    const remoteInfo = (await rawReq('GET', '/api/remote', { headers: authed })).body;
    assert.deepEqual(remoteInfo, { isLocal: false, enabled: true });
    assert.equal((await rawReq('POST', '/api/remote', { headers: { ...authed, 'x-hive': '1' }, data: { enabled: false } })).status, 403);
    assert.equal((await rawReq('POST', '/api/shutdown', { headers: { ...authed, 'x-hive': '1' } })).status, 403);
    assert.equal((await rawReq('POST', '/api/files/open', { headers: { ...authed, 'x-hive': '1' }, data: { path: '' } })).status, 403);

    // QR pairing link sets cookie and redirects; invalid pairing token returns 401
    const badPair = await rawReq('GET', '/?pair=deadbeef', { headers: remoteHeaders });
    assert.equal(badPair.status, 401);
    assert.match(badPair.text, /expired/i);
    const paired = await rawReq('GET', enabled.pairPath, { headers: remoteHeaders });
    assert.equal(paired.status, 302);
    assert.equal(paired.headers.location, '/');
    const pairCookie = String(paired.headers['set-cookie']?.[0] || '').split(';')[0];
    assert.equal((await rawReq('GET', '/api/state', { headers: { ...remoteHeaders, cookie: pairCookie } })).status, 200);

    // Rotating secrets from localhost immediately signs out existing phones
    const rotated = (await call('POST', '/api/remote', { rotate: true })).body;
    assert.notEqual(rotated.passcode, enabled.passcode);
    assert.notEqual(rotated.pairPath, enabled.pairPath);
    assert.equal((await rawReq('GET', '/api/state', { headers: authed })).status, 401);
    assert.equal((await rawReq('GET', '/api/state', { headers: { ...remoteHeaders, cookie: pairCookie } })).status, 401);

    // Logout clears cookie
    const out = await rawReq('POST', '/api/remote/logout', { headers: { ...remoteHeaders, 'x-hive': '1' } });
    assert.equal(out.status, 200);
    assert.match(String(out.headers['set-cookie']?.[0] || ''), /Max-Age=0/);

    // Per-IP rate limit blocks after 10 wrong passcodes
    const bruteHeaders = { host: 'my-pc.ts.net', 'x-forwarded-for': '198.51.100.7', 'x-hive': '1' };
    for (let i = 0; i < 10; i++) {
      assert.equal((await rawReq('POST', '/api/remote/auth', { headers: bruteHeaders, data: { passcode: 'AAAA-AAAA' } })).status, 401);
    }
    assert.equal((await rawReq('POST', '/api/remote/auth', { headers: bruteHeaders, data: { passcode: 'AAAA-AAAA' } })).status, 429);

    // Turning phone access off from localhost rebinds back to localhost-only (403 for remote)
    const disabled = (await call('POST', '/api/remote', { enabled: false })).body;
    assert.equal(disabled.enabled, false);
    await sleep(100);
    await waitUp();
    assert.equal((await rawReq('GET', '/api/state', { headers: remoteHeaders })).status, 403);
  } finally {
    child.kill();
  }
});

console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`);
