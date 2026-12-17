// The Hive web app: accounts (install / sign in), projects, task board, memory, activity.
// Listens on 127.0.0.1 only.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Store } from './store.js';
import { runTask, ask, agentStatus } from './orchestrator.js';
import { runAgent, defaultConfig, writeMcpConfig } from './agents.js';
import { HIVE_HOME, listProjects, selectProject, removeProject, getProject } from './home.js';
import { initProject } from './project.js';
import * as accounts from './accounts.js';

const APP_HTML = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui', 'app.html');
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

export function openBrowser(url) {
  if (process.env.HIVE_NO_OPEN) return;
  const [cmd, args] =
    process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  try {
    spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  } catch {}
}

export function startServer({ port = 4321, open = true } = {}) {
  process.env.HIVE_QUIET = '1';
  const jobs = new Map(); // projectId -> [{...}]
  const globalUsage = new Store(HIVE_HOME);

  const storeFor = (req) => {
    const p = getProject(req.headers['x-project'] || null);
    if (!p) throw Object.assign(new Error('Create or choose a project first'), { status: 409 });
    return { project: p, store: new Store(path.join(p.path, '.hive')) };
  };

  const track = (projectId, kind, title, fn) => {
    const list = jobs.get(projectId) || [];
    jobs.set(projectId, list);
    const job = { id: Date.now().toString(36), kind, title, status: 'running', agent: null, output: '', startedAt: new Date().toISOString() };
    list.unshift(job);
    list.splice(20);
    const onEvent = (e) => {
      if (e.type === 'start') {
        job.agent = e.agent;
        job.output += `\n── ${e.label}: ${e.agent} ──\n`;
      }
      if (e.type === 'output' && e.stream === 'stdout') job.output = (job.output + e.chunk).slice(-20000);
      if (e.type === 'end') job.output += `\n── ${e.agent}: ${e.kind}, ${e.tokens} tokens ──\n`;
    };
    fn(onEvent)
      .then((r) => Object.assign(job, { status: 'finished', result: r }))
      .catch((err) => Object.assign(job, { status: 'failed', result: { error: err.message } }));
    return job;
  };

  const body = (req) =>
    new Promise((resolve) => {
      let b = '';
      req.on('data', (c) => (b += c));
      req.on('end', () => {
        try {
          resolve(JSON.parse(b || '{}'));
        } catch {
          resolve({});
        }
      });
    });

  const routes = [];
  const route = (method, pattern, fn) => routes.push({ method, pattern, fn });

  // ---------- accounts ----------
  route('GET', /^\/api\/accounts$/, async () => {
    const list = await accounts.allAccounts();
    // keep the router's "needs login" flags in step with reality
    for (const a of list) if (a.installed) globalUsage.updateUsage(a.name, (u) => (u.needsLogin = !a.signedIn));
    return list;
  });
  route('POST', /^\/api\/accounts\/(\w+)\/install$/, (req, m) => accounts.startInstall(agentName(m[1])));
  route('POST', /^\/api\/accounts\/(\w+)\/login$/, (req, m) => accounts.startLogin(agentName(m[1])));
  route('POST', /^\/api\/accounts\/(\w+)\/apikey$/, async (req, m) => accounts.saveApiKey(agentName(m[1]), (await body(req)).key));
  route('POST', /^\/api\/accounts\/(\w+)\/logout$/, (req, m) => accounts.signOut(agentName(m[1])));
  route('POST', /^\/api\/accounts\/(\w+)\/test$/, async (req, m) => {
    const name = agentName(m[1]);
    const scratch = path.join(HIVE_HOME, 'scratch', '.hive');
    fs.mkdirSync(scratch, { recursive: true });
    writeMcpConfig(scratch);
    let cfg = defaultConfig().agents[name];
    try {
      cfg = storeFor(req).store.config().agents[name] || cfg;
    } catch {}
    const r = await runAgent(name, cfg, 'This is a connection test. Reply with exactly: OK', { cwd: path.dirname(scratch), hiveDir: scratch, timeoutMinutes: 3 });
    if (r.ok) globalUsage.updateUsage(name, (u) => Object.assign(u, { needsLogin: false, cooldownUntil: null, tokens: u.tokens + (r.tokens || 0) }));
    return { ok: r.ok, kind: r.kind, reply: (r.text || r.stderr || '').slice(0, 500), tokens: r.tokens };
  });
  route('GET', /^\/api\/sessions\/(\w+)$/, (req, m) => accounts.getSession(m[1]) || err(404, 'Session not found'));
  route('POST', /^\/api\/sessions\/(\w+)\/input$/, async (req, m) => accounts.sendCode(m[1], (await body(req)).text));
  route('POST', /^\/api\/sessions\/(\w+)\/cancel$/, (req, m) => accounts.cancelSession(m[1]));

  // ---------- projects ----------
  route('GET', /^\/api\/projects$/, () => ({ ...listProjects(), home: os.homedir(), suggested: path.join(os.homedir(), 'HiveProjects') }));
  route('POST', /^\/api\/projects$/, async (req) => {
    const b = await body(req);
    const name = String(b.name || '').trim();
    if (!name) err(400, 'Give the project a name');
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'project';
    const dir = b.path ? path.resolve(String(b.path).replace(/^~(?=$|[\\/])/, os.homedir())) : path.join(os.homedir(), 'HiveProjects', slug);
    if (fs.existsSync(dir) && !fs.statSync(dir).isDirectory()) err(400, `${dir} is a file, not a folder`);
    return initProject(dir, name);
  });
  route('POST', /^\/api\/projects\/(\w+)\/select$/, (req, m) => (selectProject(m[1]), listProjects()));
  route('DELETE', /^\/api\/projects\/(\w+)$/, (req, m) => (removeProject(m[1]), listProjects()));
  route('GET', /^\/api\/fs$/, (req) => {
    const url = new URL(req.url, 'http://x');
    const dir = path.resolve(url.searchParams.get('path') || os.homedir());
    let dirs = [];
    try {
      dirs = fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
        .map((d) => d.name)
        .sort((a, b) => a.localeCompare(b))
        .slice(0, 400)
        .map((n) => ({ name: n, path: path.join(dir, n) }));
    } catch (e) {
      err(400, `Can't open ${dir}`);
    }
    const parent = path.dirname(dir);
    return { path: dir, parent: parent === dir ? null : parent, dirs, isProject: fs.existsSync(path.join(dir, '.hive', 'config.json')) };
  });

  // ---------- project work ----------
  route('GET', /^\/api\/state$/, (req) => {
    const { project, store } = storeFor(req);
    const cfg = store.config();
    return {
      project,
      config: { order: cfg.order, strategy: cfg.strategy, review: cfg.review, budgets: Object.fromEntries(cfg.order.map((n) => [n, cfg.agents[n]?.dailyTokenBudget || null])) },
      agents: cfg.order.map((n) => agentStatus(store, n)),
      tasks: store.tasks().slice().reverse(),
      memory: store.memory().slice().reverse(),
      runs: store.runs(25).map(({ prompt, ...r }) => ({ ...r, text: (r.text || '').slice(0, 4000) })),
      jobs: jobs.get(project.id) || [],
    };
  });
  route('POST', /^\/api\/tasks$/, async (req) => {
    const { project, store } = storeFor(req);
    const b = await body(req);
    if (!b.title) err(400, 'A task needs a title');
    const t = store.addTask({ title: b.title, description: b.description || '', prefer: b.prefer || null });
    if (b.run) track(project.id, 'task', t.title, (onEvent) => runTask(store, t.id, { onEvent }));
    return t;
  });
  route('POST', /^\/api\/tasks\/(\w+)\/run$/, async (req, m) => {
    const { project, store } = storeFor(req);
    const b = await body(req);
    const t = store.task(m[1]);
    if ((jobs.get(project.id) || []).some((j) => j.status === 'running' && j.title === t.title)) err(409, 'This task is already running');
    return track(project.id, 'task', t.title, (onEvent) => runTask(store, t.id, { agent: b.agent || undefined, review: b.review, onEvent }));
  });
  route('POST', /^\/api\/tasks\/(\w+)$/, async (req, m) => {
    const { store } = storeFor(req);
    const b = await body(req);
    const patch = {};
    for (const k of ['status', 'title', 'description', 'prefer']) if (k in b) patch[k] = b[k];
    return store.updateTask(m[1], patch, { by: 'user', event: b.status ? `moved to ${b.status}` : 'edited', summary: b.note || null });
  });
  route('DELETE', /^\/api\/tasks\/(\w+)$/, (req, m) => {
    const { store } = storeFor(req);
    return store.update('tasks.json', [], (tasks) => {
      const i = tasks.findIndex((t) => t.id === m[1]);
      if (i >= 0) tasks.splice(i, 1);
      return { ok: i >= 0 };
    });
  });
  route('POST', /^\/api\/ask$/, async (req) => {
    const { project, store } = storeFor(req);
    const b = await body(req);
    if (!b.question) err(400, 'Type a question');
    return track(project.id, 'ask', b.question.slice(0, 80), async (onEvent) => {
      const r = await ask(store, b.question, { agent: b.agent || undefined });
      onEvent({ type: 'output', stream: 'stdout', chunk: r.text || r.error || '' });
      return r;
    });
  });
  route('POST', /^\/api\/memory$/, async (req) => storeFor(req).store.remember((await body(req)).text, 'user'));
  route('DELETE', /^\/api\/memory\/(\w+)$/, (req, m) => ({ ok: storeFor(req).store.forget(m[1]) }));
  route('POST', /^\/api\/settings$/, async (req) => {
    const { store } = storeFor(req);
    const b = await body(req);
    return store.update('config.json', {}, (cfg) => {
      if (Array.isArray(b.order) && b.order.every((n) => cfg.agents[n])) cfg.order = b.order;
      if (['order', 'most-budget-left'].includes(b.strategy)) cfg.strategy = b.strategy;
      if (typeof b.review === 'boolean') cfg.review.enabled = b.review;
      for (const [n, v] of Object.entries(b.budgets || {})) if (cfg.agents[n]) cfg.agents[n].dailyTokenBudget = Number(v) || null;
      return { ok: true };
    });
  });
  route('POST', /^\/api\/reset-limits$/, () => {
    for (const n of Object.keys(accounts.PROVIDERS)) globalUsage.updateUsage(n, (u) => Object.assign(u, { cooldownUntil: null, needsLogin: false }));
    return { ok: true };
  });

  const server = http.createServer(async (req, res) => {
    const send = (code, data) => {
      res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(data ?? null));
    };
    // Only this computer, and only this app's own page, may talk to the server.
    if (!LOCAL_HOST.test(req.headers.host || '')) return send(403, { error: 'forbidden host' });
    const url = new URL(req.url, 'http://x');
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(fs.readFileSync(APP_HTML));
    }
    if (req.method !== 'GET' && req.headers['x-hive'] !== '1') return send(403, { error: 'forbidden' });
    for (const r of routes) {
      const m = r.method === req.method && url.pathname.match(r.pattern);
      if (!m) continue;
      try {
        return send(200, await r.fn(req, m));
      } catch (e) {
        return send(e.status || 500, { error: e.message });
      }
    }
    send(404, { error: 'not found' });
  });

  server.listen(port, '127.0.0.1', () => {
    const url = `http://localhost:${port}`;
    console.log(`\n  Hive is running →  ${url}\n  (keep this window open; close it to stop Hive)\n`);
    if (open) openBrowser(url);
  });
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') {
      console.log(`Hive already seems to be running at http://localhost:${port}. Opening it.`);
      if (open) openBrowser(`http://localhost:${port}`);
      process.exit(0);
    }
    throw e;
  });
  return server;
}

function agentName(n) {
  if (!accounts.PROVIDERS[n]) err(404, `Unknown AI: ${n}`);
  return n;
}

function err(status, message) {
  throw Object.assign(new Error(message), { status });
}
