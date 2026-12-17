// The Hive web app: accounts (install / sign in), projects, task board, memory, activity.
// Listens on 127.0.0.1 only.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Store } from './store.js';
import { runTask, ask, agentStatus, addUserMessage, ensureMessages } from './orchestrator.js';
import { safePath, sendFile, openOnComputer, saveUpload } from './files.js';
import { runAgent, defaultConfig, writeMcpConfig, isNoise } from './agents.js';
import { HIVE_HOME, listProjects, selectProject, removeProject, getProject } from './home.js';
import { initProject } from './project.js';
import * as accounts from './accounts.js';
import { stripAnsi } from './pty.js';
import { qrSvg } from './qr.js';
import {
  getRemoteConfig,
  ensureRemoteSecrets,
  rotateRemoteSecrets,
  isLocalRequest,
  isAuthorizedRemote,
  verifyPairingToken,
  verifyPasscode,
  makeSessionCookie,
  clearSessionCookie,
  isRateLimited,
  noteAuthFailure,
  clearAuthFailures,
  networkAddresses,
  loginPageHtml,
} from './remote.js';

const APP_HTML = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui', 'app.html');

export function openBrowser(url) {
  if (process.env.HIVE_NO_OPEN) return;
  const [cmd, args] =
    process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  try {
    spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  } catch {}
}


// ---------- version / replacing an older running copy ----------
const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const VERSION = 'v' + JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8')).version;
export const BUILD = (() => {
  const h = crypto.createHash('sha1');
  for (const d of ['src', 'ui', 'bin']) {
    for (const f of fs.readdirSync(path.join(ROOT_DIR, d)).sort()) {
      try { h.update(f).update(fs.readFileSync(path.join(ROOT_DIR, d, f))); } catch {}
    }
  }
  return h.digest('hex').slice(0, 10);
})();

async function probe(port) {
  const get = async (p) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { signal: AbortSignal.timeout(2000) });
    return { ok: r.ok, text: await r.text() };
  };
  try {
    const v = await get('/api/version');
    if (v.ok) {
      const j = JSON.parse(v.text);
      if (j.app === 'hive') return { up: true, hive: true, version: j.version, build: j.build };
    }
    const home = await get('/');
    return { up: true, hive: /<title>Hive<\/title>/.test(home.text) };
  } catch {
    return { up: false };
  }
}

async function stopOther(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/shutdown`, { method: 'POST', headers: { 'x-hive': '1' }, signal: AbortSignal.timeout(2000) });
    if (r.ok) return;
  } catch {}
  // Older versions have no shutdown button: find the process listening on the port.
  const pids = new Set();
  try {
    if (process.platform === 'win32') {
      const out = spawnSync('netstat', ['-ano', '-p', 'tcp'], { encoding: 'utf8' }).stdout || '';
      for (const line of out.split(/\r?\n/)) {
        const c = line.trim().split(/\s+/);
        if (c[1]?.endsWith(`:${port}`) && /LISTEN/i.test(c[3] || '')) pids.add(c[4]);
      }
    } else {
      const out = spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8' }).stdout || '';
      out.split(/\s+/).filter(Boolean).forEach((p) => pids.add(p));
      if (!pids.size) {
        const ss = spawnSync('ss', ['-ltnp', `sport = :${port}`], { encoding: 'utf8' }).stdout || '';
        for (const m of ss.matchAll(/pid=(\d+)/g)) pids.add(m[1]);
      }
    }
  } catch {}
  for (const pid of pids) {
    if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', pid, '/T', '/F']);
    else try { process.kill(Number(pid), 'SIGTERM'); } catch {}
  }
}

/** The "Always allow" rule for a request, in Claude's own allow-list syntax. */
export function ruleFor(tool, input) {
  if (tool === 'Bash' && input.command) return `Bash(${input.command})`;
  if (tool === 'WebFetch' && input.url) {
    try {
      return `WebFetch(domain:${new URL(input.url).hostname})`;
    } catch {}
  }
  return String(tool || '');
}

/** Plain-English description of what the AI wants to do. */
export function describeRequest(tool, input) {
  const files = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'];
  if (tool === 'Bash') return { title: 'run a command on your computer', detail: input.command || '', why: input.description || '', always: 'Always allow this exact command' };
  if (tool === 'WebSearch') return { title: 'search the web', detail: input.query || '', always: 'Always allow web searches' };
  if (tool === 'WebFetch') {
    let host = '';
    try { host = new URL(input.url).hostname; } catch {}
    return { title: 'open a web page', detail: input.url || '', always: `Always allow ${host || 'this site'}` };
  }
  if (files.includes(tool)) return { title: 'change a file', detail: input.file_path || input.notebook_path || '', always: `Always allow ${tool}` };
  if (String(tool).startsWith('mcp__')) return { title: `use the ${String(tool).split('__').slice(1).join(' ')} tool`, detail: JSON.stringify(input, null, 1).slice(0, 600), always: 'Always allow this tool' };
  return { title: `use ${tool}`, detail: JSON.stringify(input, null, 1).slice(0, 600), always: `Always allow ${tool}` };
}

export function startServer({ port = 4321, open = true, remote = false } = {}) {
  process.env.HIVE_QUIET = '1';
  let remoteCfg = remote ? ensureRemoteSecrets(true) : getRemoteConfig();
  let boundHost = remoteCfg.enabled ? '0.0.0.0' : '127.0.0.1';
  const jobs = new Map(); // projectId -> [{...}]
  const approvals = new Map(); // id -> pending question for the person
  const globalUsage = new Store(HIVE_HOME);

  const storeFor = (req) => {
    const q = new URL(req.url, 'http://x').searchParams.get('project');
    const p = getProject(req.headers['x-project'] || q || null);
    if (!p) throw Object.assign(new Error('Create or choose a project first'), { status: 409 });
    return { project: p, store: new Store(path.join(p.path, '.hive')) };
  };

  // A background job (task run or question) with a live, human-readable activity feed.
  const track = (projectId, kind, title, fn, taskId = null) => {
    const list = jobs.get(projectId) || [];
    jobs.set(projectId, list);
    const controller = new AbortController();
    const job = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
      kind,
      title,
      taskId,
      status: 'running',
      agent: null,
      step: null,
      startedAt: new Date().toISOString(),
      stepStartedAt: new Date().toISOString(),
      lastActivityAt: new Date().toISOString(),
      activity: [], // { at, agent, icon, text }
      output: '',
    };
    Object.defineProperty(job, 'controller', { value: controller, enumerable: false });
    Object.defineProperty(job, 'allowed', { value: new Set(), enumerable: false, writable: true });
    list.unshift(job);
    list.splice(20);
    const add = (agent, icon, text) => {
      const at = new Date().toISOString();
      job.activity.push({ at, agent, icon, text });
      if (job.activity.length > 300) job.activity.splice(0, job.activity.length - 300);
      job.lastActivityAt = at;
      job.output = (job.output + `${icon} ${text}\n`).slice(-20000);
    };
    Object.defineProperty(job, 'add', { value: add, enumerable: false });
    const onEvent = (e) => {
      if (e.type === 'start') {
        job.agent = e.agent;
        job.step = e.label;
        job.stderrShown = 0;
        job.stepStartedAt = new Date().toISOString();
        const what = e.label === 'review' ? 'is reviewing the work' : e.label.startsWith('fix') ? 'is fixing what the reviewer found' : e.label.startsWith('ask') ? 'is answering' : 'is working on it';
        add(e.agent, '▶', `${e.agent[0].toUpperCase() + e.agent.slice(1)} ${what}`);
      }
      if (e.type === 'activity') add(e.agent, e.icon, e.text);
      if (e.type === 'output' && e.stream === 'stderr') {
        // messages the AI tool prints on its error channel (warnings, "please log in", …)
        for (const line of stripAnsi(e.chunk).split('\n').map((l) => l.trim()).filter((l) => l && !isNoise(l))) {
          if (job.stderrShown >= 40) break;
          job.stderrShown = (job.stderrShown || 0) + 1;
          add(e.agent, '🖥', line.length > 220 ? line.slice(0, 219) + '…' : line);
        }
      }
      if (e.type === 'end') {
        const label = { ok: 'done', limit: 'hit its usage limit, switching to another AI', auth: 'is not signed in, switching', timeout: 'took too long and was stopped', cancelled: 'stopped by you', missing: 'is not installed' }[e.kind] || `stopped (${e.kind})`;
        add(e.agent, e.kind === 'ok' ? '✅' : e.kind === 'cancelled' ? '⏹' : '⚠️', `${e.agent[0].toUpperCase() + e.agent.slice(1)} ${label} · ${(e.tokens || 0).toLocaleString()} tokens`);
      }
    };
    fn(onEvent, controller.signal)
      .then((r) => Object.assign(job, { status: r?.status === 'stopped' || controller.signal.aborted ? 'stopped' : 'finished', result: r, finishedAt: new Date().toISOString() }))
      .catch((err) => Object.assign(job, { status: 'failed', result: { error: err.message }, finishedAt: new Date().toISOString() }));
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
    return { ok: r.ok, kind: r.kind, reply: (r.ok ? r.text : r.detail || r.text || r.stderr || '').slice(0, 500), tokens: r.tokens };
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

  route('GET', /^\/api\/version$/, (req) => ({ app: 'hive', version: VERSION, build: BUILD, isLocal: isLocalRequest(req) }));
  route('POST', /^\/api\/shutdown$/, (req) => {
    if (!isLocalRequest(req)) err(403, 'forbidden');
    console.log('Closing this copy of Hive because a newer one is starting.');
    setTimeout(() => process.exit(0), 150);
    return { ok: true };
  });

  // ---------- approvals: an AI asks the person before doing something ----------
  route('POST', /^\/api\/approvals$/, async (req) => {
    const b = await body(req);
    const root = path.dirname(path.resolve(String(b.hiveDir || '')));
    const project = listProjects().projects.find((p) => path.resolve(p.path) === root);
    if (!project) return { behavior: 'deny', message: 'This project is not open in Hive, so nobody can approve this.' };
    const store = new Store(path.join(root, '.hive'));
    const rule = ruleFor(b.tool, b.input || {});
    const cfg = store.config();
    if ((cfg.allowTools || []).includes(rule) || cfg.permissions === 'all') return { behavior: 'allow' };
    const job = (jobs.get(project.id) || []).find((j) => j.status === 'running' && (j.agent === b.agent || !j.agent));
    if (job?.allowed?.has(rule)) return { behavior: 'allow' };
    const a = {
      id: crypto.randomBytes(5).toString('hex'),
      projectId: project.id,
      projectName: project.name,
      jobId: job?.id || null,
      taskId: job?.taskId || null,
      agent: b.agent,
      tool: String(b.tool || ''),
      rule,
      ...describeRequest(b.tool, b.input || {}),
      at: new Date().toISOString(),
    };
    job?.add?.(b.agent, '✋', `Waiting for your OK: ${a.title}${a.detail ? ` (${a.detail.split('\n')[0].slice(0, 120)})` : ''}`);
    return new Promise((resolve) => {
      const done = (r) => {
        if (!approvals.has(a.id)) return;
        approvals.delete(a.id);
        clearTimeout(timer);
        job?.controller?.signal.removeEventListener('abort', onAbort);
        resolve(r);
      };
      const onAbort = () => done({ behavior: 'deny', message: 'Stopped by the person.' });
      const timer = setTimeout(() => {
        job?.add?.(b.agent, '⌛', `No answer after 15 minutes, so it was not allowed: ${a.title}`);
        done({ behavior: 'deny', message: 'Nobody answered the approval request within 15 minutes. Do not retry; tell the person what you need permission for.' });
      }, 15 * 60 * 1000);
      job?.controller?.signal.addEventListener('abort', onAbort);
      req.on('close', () => done({ behavior: 'deny', message: 'gone' }));
      Object.defineProperty(a, 'decide', { value: done, enumerable: false });
      approvals.set(a.id, a);
    });
  });
  route('POST', /^\/api\/approvals\/(\w+)$/, async (req, m) => {
    const a = approvals.get(m[1]);
    if (!a) err(404, 'That request is no longer waiting (the AI may have finished or been stopped).');
    const b = await body(req);
    const job = (jobs.get(a.projectId) || []).find((j) => j.id === a.jobId);
    if (b.decision === 'deny') {
      job?.add?.(a.agent, '🚫', `You said no: ${a.title}`);
      a.decide({ behavior: 'deny', message: `The person said no${b.note ? `: ${b.note}` : ''}. Do not try this again; find another way or explain what you need.` });
      return { ok: true };
    }
    if (b.decision === 'always') {
      const store = new Store(path.join(getProject(a.projectId).path, '.hive'));
      store.update('config.json', {}, (cfg) => {
        cfg.allowTools = [...new Set([...(cfg.allowTools || []), a.rule])];
      });
    }
    if (job) {
      job.allowed ||= new Set();
      job.allowed.add(a.rule);
    }
    job?.add?.(a.agent, '👍', `You allowed${b.decision === 'always' ? ' (always)' : ''}: ${a.title}`);
    a.decide({ behavior: 'allow' });
    return { ok: true };
  });

  // ---------- project work ----------
  route('GET', /^\/api\/state$/, (req) => {
    const { project, store } = storeFor(req);
    const cfg = store.config();
    return {
      build: BUILD,
      project,
      config: { permissions: cfg.permissions || 'ask', allowTools: cfg.allowTools || [], order: cfg.order, strategy: cfg.strategy, review: cfg.review, timeoutMinutes: cfg.timeoutMinutes, budgets: Object.fromEntries(cfg.order.map((n) => [n, cfg.agents[n]?.dailyTokenBudget || null])) },
      agents: cfg.order.map((n) => agentStatus(store, n)),
      tasks: store.tasks().slice().reverse().map(summary),
      memory: store.memory().slice().reverse(),
      runs: store.runs(25).map(({ prompt, ...r }) => ({ ...r, text: (r.text || '').slice(0, 4000) })),
      jobs: jobs.get(project.id) || [],
      approvals: [...approvals.values()],
    };
  });
  route('POST', /^\/api\/tasks$/, async (req) => {
    const { project, store } = storeFor(req);
    const b = await body(req);
    const attachments = Array.isArray(b.attachments) ? b.attachments.map(String) : [];
    let title = String(b.title || '').trim();
    let message = null;
    if (b.message !== undefined) {
      // started from the chat box: the first message is the task
      const text = String(b.message || '').trim();
      if (!text && !attachments.length) err(400, 'Type a message');
      title ||= (text.split('\n')[0] || attachments[0] || 'New chat').slice(0, 80);
      message = text + (attachments.length ? `${text ? '\n\n' : ''}Attached file${attachments.length > 1 ? 's' : ''} (in the project folder): ${attachments.join(', ')}` : '');
    }
    if (!title) err(400, 'A task needs a title');
    const t = store.addTask({ title, description: b.description || '', prefer: b.prefer || b.agent || null, message, attachments });
    if (b.run) track(project.id, 'task', t.title, (onEvent, signal) => runTask(store, t.id, { onEvent, signal, agent: b.agent || undefined, review: b.review }), t.id);
    return summary(t);
  });
  route('GET', /^\/api\/tasks\/(\w+)$/, (req, m) => {
    const { project, store } = storeFor(req);
    const t = ensureMessages(store.task(m[1]));
    return { ...t, job: (jobs.get(project.id) || []).find((j) => j.taskId === t.id) || null };
  });
  route('POST', /^\/api\/tasks\/(\w+)\/message$/, async (req, m) => {
    const { project, store } = storeFor(req);
    const b = await body(req);
    const t = store.task(m[1]);
    if ((jobs.get(project.id) || []).some((j) => j.status === 'running' && j.taskId === t.id)) err(409, 'Wait for the current reply to finish (or press Stop) before sending another message');
    addUserMessage(store, t.id, b.text, Array.isArray(b.attachments) ? b.attachments.map(String) : []);
    return track(project.id, 'task', t.title, (onEvent, signal) => runTask(store, t.id, { agent: b.agent || undefined, review: !!b.review, first: 'chat', onEvent, signal }), t.id);
  });
  route('POST', /^\/api\/tasks\/(\w+)\/run$/, async (req, m) => {
    const { project, store } = storeFor(req);
    const b = await body(req);
    const t = store.task(m[1]);
    if ((jobs.get(project.id) || []).some((j) => j.status === 'running' && j.taskId === t.id)) err(409, 'This task is already running');
    return track(project.id, 'task', t.title, (onEvent, signal) => runTask(store, t.id, { agent: b.agent || undefined, review: b.review, onEvent, signal }), t.id);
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
    return track(project.id, 'ask', b.question.slice(0, 80), async (onEvent, signal) => {
      const r = await ask(store, b.question, { agent: b.agent || undefined, onEvent, signal });
      return r.agent ? { status: 'answered', agent: r.agent, answer: r.text } : { status: 'failed', error: r.error };
    });
  });
  route('POST', /^\/api\/jobs\/(\w+)\/stop$/, (req, m) => {
    const { project } = storeFor(req);
    const job = (jobs.get(project.id) || []).find((j) => j.id === m[1]);
    if (!job) err(404, 'Not found');
    if (job.status === 'running') job.controller.abort();
    return { ok: true };
  });
  // ---------- files in the project folder ----------
  route('POST', /^\/api\/upload$/, async (req) => {
    const { project } = storeFor(req);
    const name = new URL(req.url, 'http://x').searchParams.get('name');
    return saveUpload(req, project.path, name);
  });
  route('GET', /^\/api\/files$/, (req) => {
    const { project } = storeFor(req);
    const rel = new URL(req.url, 'http://x').searchParams.get('dir') || '';
    const dir = safePath(project.path, rel);
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      err(404, 'Folder not found');
    }
    const items = entries
      .filter((e) => !['.git', '.hive', '.agents', '.gemini', 'node_modules', '.DS_Store'].includes(e.name))
      .map((e) => {
        const full = path.join(dir, e.name);
        let st = null;
        try {
          st = fs.statSync(full);
        } catch {}
        return { name: e.name, path: path.relative(project.path, full).split(path.sep).join('/'), dir: e.isDirectory(), size: st?.size || 0, mtime: st?.mtime || null };
      })
      .sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
    return { root: project.path, dir: path.relative(project.path, dir).split(path.sep).join('/'), items };
  });
  route('POST', /^\/api\/files\/open$/, async (req) => {
    if (!isLocalRequest(req)) err(403, 'Opening files on the desktop is only available on your computer');
    const { project } = storeFor(req);
    const b = await body(req);
    const full = safePath(project.path, b.path || '');
    if (!fs.existsSync(full)) err(404, 'That file no longer exists');
    openOnComputer(full, { reveal: !!b.reveal });
    return { ok: true, path: full };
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
      if (['ask', 'all'].includes(b.permissions)) cfg.permissions = b.permissions;
      if (Array.isArray(b.allowTools)) cfg.allowTools = b.allowTools.map(String);
      for (const [n, v] of Object.entries(b.budgets || {})) if (cfg.agents[n]) cfg.agents[n].dailyTokenBudget = Number(v) || null;
      return { ok: true };
    });
  });
  route('POST', /^\/api\/reset-limits$/, () => {
    for (const n of Object.keys(accounts.PROVIDERS)) globalUsage.updateUsage(n, (u) => Object.assign(u, { cooldownUntil: null, needsLogin: false }));
    return { ok: true };
  });

  // ---------- phone / remote access ----------
  let pendingRebind = null;
  const remotePayload = (local) => {
    if (!local) return { isLocal: false, enabled: !!remoteCfg.enabled };
    const urls = remoteCfg.enabled
      ? networkAddresses(port).map((a) => {
          const pairUrl = `${a.url}/?pair=${encodeURIComponent(remoteCfg.token)}`;
          return { ...a, pairUrl, qrSvg: qrSvg(pairUrl) };
        })
      : [];
    return {
      isLocal: true,
      enabled: !!remoteCfg.enabled,
      port,
      passcode: remoteCfg.enabled ? remoteCfg.passcode : null,
      pairPath: remoteCfg.enabled ? `/?pair=${encodeURIComponent(remoteCfg.token)}` : null,
      urls,
    };
  };
  route('GET', /^\/api\/remote$/, (req) => remotePayload(isLocalRequest(req)));
  route('POST', /^\/api\/remote$/, async (req) => {
    if (!isLocalRequest(req)) err(403, 'Phone access settings can only be changed on your computer');
    const b = await body(req);
    const prev = remoteCfg.enabled;
    if (b.rotate) remoteCfg = rotateRemoteSecrets();
    if (typeof b.enabled === 'boolean') remoteCfg = ensureRemoteSecrets(b.enabled);
    if (remoteCfg.enabled !== prev) pendingRebind = remoteCfg.enabled ? '0.0.0.0' : '127.0.0.1';
    return remotePayload(true);
  });

  const rebind = (host) => {
    if (!host || boundHost === host) return;
    boundHost = host;
    server.close(() => server.listen(port, boundHost));
    server.closeIdleConnections?.();
  };

  const server = http.createServer(async (req, res) => {
    const send = (code, data, extraHeaders = {}) => {
      const nextHost = pendingRebind;
      pendingRebind = null;
      const headers = { 'content-type': 'application/json', 'cache-control': 'no-store', ...extraHeaders };
      if (nextHost) {
        headers.connection = 'close';
        res.on('finish', () => rebind(nextHost));
      }
      res.writeHead(code, headers);
      res.end(JSON.stringify(data ?? null));
    };
    const local = isLocalRequest(req);
    // When phone access is off, only this computer (localhost/127.0.0.1) may talk to the server.
    if (!remoteCfg.enabled && !local) return send(403, { error: 'forbidden host' });

    const url = new URL(req.url, 'http://x');

    // Remote pairing link: /?pair=<token> -> sets HttpOnly session cookie and redirects to /
    if (!local && req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html') && url.searchParams.has('pair')) {
      if (verifyPairingToken(url.searchParams.get('pair'), remoteCfg)) {
        clearAuthFailures(req);
        res.writeHead(302, { 'set-cookie': makeSessionCookie(remoteCfg, req), location: '/', 'cache-control': 'no-store' });
        return res.end();
      }
      res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(loginPageHtml('That pairing link has expired. Scan the latest QR code or enter the passcode from your computer.'));
    }

    // Remote passcode sign-in & sign-out
    if (req.method === 'POST' && url.pathname === '/api/remote/auth') {
      if (req.headers['x-hive'] !== '1') return send(403, { error: 'forbidden' });
      if (!remoteCfg.enabled) return send(403, { error: 'Phone access is turned off on your computer' });
      if (isRateLimited(req)) return send(429, { error: 'Too many wrong passcodes. Wait 5 minutes and try again.' });
      const b = await body(req);
      if (verifyPasscode(b.passcode, remoteCfg)) {
        clearAuthFailures(req);
        return send(200, { ok: true }, { 'set-cookie': makeSessionCookie(remoteCfg, req) });
      }
      noteAuthFailure(req);
      return send(401, { error: 'Wrong passcode. Check Settings → Phone access on your computer.' });
    }
    if (req.method === 'POST' && url.pathname === '/api/remote/logout') {
      if (req.headers['x-hive'] !== '1') return send(403, { error: 'forbidden' });
      return send(200, { ok: true }, { 'set-cookie': clearSessionCookie() });
    }

    // Require valid session cookie for all non-local requests
    if (!local && !isAuthorizedRemote(req, remoteCfg)) {
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(loginPageHtml());
      }
      return send(401, { error: 'Sign in required' });
    }

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(fs.readFileSync(APP_HTML));
    }
    if (req.method === 'GET' && url.pathname === '/api/files/raw') {
      try {
        const { project } = storeFor(req);
        return sendFile(req, res, safePath(project.path, url.searchParams.get('path')));
      } catch (e) {
        return send(e.status || 404, { error: e.code === 'ENOENT' ? 'File not found' : e.message });
      }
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

  let startedOnce = false;
  const listen = () => server.listen(port, boundHost);
  server.on('listening', () => {
    const url = `http://localhost:${port}`;
    process.env.HIVE_SERVER = `http://127.0.0.1:${port}`; // lets the AIs ask you for permission
    if (!startedOnce) {
      startedOnce = true;
      const phone = remoteCfg.enabled
        ? (() => {
            const first = networkAddresses(port)[0];
            return `\n  Phone access ON →  ${first ? first.url : `http://<your-ip>:${port}`}  (passcode: ${remoteCfg.passcode})`;
          })()
        : '';
      console.log(`\n  Hive ${VERSION} is running →  ${url}${phone}\n  (keep this window open; close it to stop Hive)\n`);
      if (open) openBrowser(url);
    }
  });
  let retried = false;
  server.on('error', async (e) => {
    if (e.code !== 'EADDRINUSE') throw e;
    const other = await probe(port);
    if (other.build === BUILD) {
      console.log(`Hive is already running at http://localhost:${port}. Opening it.`);
      if (open) openBrowser(`http://localhost:${port}`);
      process.exit(0);
    }
    if (other.hive && !retried) {
      // An older copy of Hive is still running: replace it with this one.
      retried = true;
      console.log(`An older Hive${other.version ? ` (${other.version})` : ''} is still running. Closing it and starting ${VERSION}…`);
      await stopOther(port);
      for (let i = 0; i < 40 && (await probe(port)).up; i++) await new Promise((r) => setTimeout(r, 250));
      return listen();
    }
    console.log(`Port ${port} is busy${other.hive ? ' (the old Hive could not be closed: close its window, or restart your computer)' : ' (used by another program)'}. Trying ${port + 1}…`);
    port += 1;
    retried = false;
    listen();
  });
  listen();
  return server;
}

// Task list entries without the full conversation (that is fetched per task).
function summary(t) {
  const { messages = [], sessions, ...rest } = t;
  const last = [...messages].reverse().find((m) => m.role === 'user' || m.status === 'ok');
  return { ...rest, messageCount: messages.length, lastMessage: last ? { role: last.role, agent: last.agent, text: String(last.text || '').slice(0, 160), at: last.at } : null };
}

function agentName(n) {
  if (!accounts.PROVIDERS[n]) err(404, `Unknown AI: ${n}`);
  return n;
}

function err(status, message) {
  throw Object.assign(new Error(message), { status });
}
