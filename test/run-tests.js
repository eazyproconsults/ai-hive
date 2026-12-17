// End-to-end tests using mock CLIs that print the real claude/codex/gemini output formats.
import assert from 'node:assert/strict';
import fs from 'node:fs';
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

function project(behaviours) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-test-'));
  const r = spawnSync('node', [HIVE, 'init'], { cwd: dir, encoding: 'utf8' });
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

const hive = (dir, ...args) => spawnSync('node', [HIVE, ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, HIVE_DIR: '' } });
const json = (dir, f) => JSON.parse(fs.readFileSync(path.join(dir, '.hive', f), 'utf8'));
delete process.env.HIVE_DIR;

const { parseOutput, parseResetTime, classifyFailure } = await import('../src/agents.js');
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
  assert.match(prompts, /previous teammate \(claude\) was cut off \(limit\)/, 'codex told claude was cut off');
  assert.match(prompts, /A reviewer asked for changes[\s\S]*missing a trailing newline/, 'fix round gets review feedback');

  const status = hive(dir, 'status').stdout;
  assert.match(status, /✕ claude .*cooling down/);
  assert.match(status, /✓ codex/);
});

await test('agent that needs login is skipped and flagged; next run skips it immediately', () => {
  const dir = project({ claude: 'auth', codex: 'ok', gemini: 'ok' });
  const id = hive(dir, 'add', 'Task').stdout.match(/(t_\w+)/)[1];
  assert.match(hive(dir, 'run', id, '--no-review').stdout, /Result: done/);
  assert.equal(json(dir, 'usage.json').claude.needsLogin, true);
  assert.match(hive(dir, 'status').stdout, /claude .*needs login/);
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
  const child = spawn('node', [HIVE, 'mcp'], { cwd: dir, env: { ...process.env, HIVE_DIR: path.join(dir, '.hive'), HIVE_AGENT: 'claude' } });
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

await test('dashboard serves state and blocks cross-site writes', async () => {
  const dir = project({ claude: 'ok', codex: 'ok', gemini: 'ok' });
  const port = 43210 + Math.floor(Math.random() * 500);
  const child = spawn('node', [HIVE, 'ui', '--port', String(port)], { cwd: dir, env: { ...process.env, HIVE_DIR: '' } });
  await new Promise((r) => child.stdout.once('data', r));
  const base = `http://127.0.0.1:${port}`;
  assert.equal((await fetch(`${base}/api/tasks`, { method: 'POST', body: '{"title":"x"}' })).status, 403);
  const t = await (await fetch(`${base}/api/tasks`, { method: 'POST', headers: { 'x-hive': '1' }, body: '{"title":"From UI"}' })).json();
  await fetch(`${base}/api/tasks/${t.id}/run`, { method: 'POST', headers: { 'x-hive': '1' }, body: '{"review":true}' });
  let state;
  for (let i = 0; i < 50; i++) {
    state = await (await fetch(`${base}/api/state`)).json();
    if (state.jobs[0]?.status !== 'running') break;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.equal(state.jobs[0].result.status, 'done');
  assert.equal(state.tasks[0].status, 'done');
  assert.match((await (await fetch(base)).text()), /<title>Hive<\/title>/);
  child.kill();
});

console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`);
