// Local web dashboard: tasks, shared memory, agent availability, live output.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runTask, ask, agentStatus } from './orchestrator.js';

const HTML = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui', 'index.html');

export function startUi(store, port) {
  process.env.HIVE_QUIET = '1';
  const jobs = []; // { id, kind, title, status, agent, output, startedAt, result }

  const track = (kind, title, fn) => {
    const job = { id: Date.now().toString(36), kind, title, status: 'running', agent: null, output: '', startedAt: new Date().toISOString() };
    jobs.unshift(job);
    jobs.splice(20);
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
        try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); }
      });
    });

  const server = http.createServer(async (req, res) => {
    const json = (code, data) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    try {
      const url = new URL(req.url, 'http://x');
      const p = url.pathname;
      if (req.method === 'GET' && p === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(fs.readFileSync(HTML));
      }
      if (req.method === 'GET' && p === '/api/state') {
        const cfg = store.config();
        return json(200, {
          agents: cfg.order.map((n) => agentStatus(store, n)),
          tasks: store.tasks().slice().reverse(),
          memory: store.memory().slice().reverse(),
          runs: store.runs(25).map(({ prompt, ...r }) => ({ ...r, text: (r.text || '').slice(0, 4000) })),
          jobs,
          project: path.dirname(store.dir),
        });
      }
      // Only accept writes from the dashboard itself (blocks other sites posting to localhost).
      if (req.method !== 'GET' && req.headers['x-hive'] !== '1') return json(403, { error: 'forbidden' });

      if (req.method === 'POST' && p === '/api/tasks') {
        const b = await body(req);
        if (!b.title) return json(400, { error: 'title required' });
        return json(200, store.addTask({ title: b.title, description: b.description || '', prefer: b.prefer || null }));
      }
      let m;
      if (req.method === 'POST' && (m = p.match(/^\/api\/tasks\/([\w]+)\/run$/))) {
        const b = await body(req);
        const t = store.task(m[1]);
        return json(200, track('task', t.title, (onEvent) => runTask(store, t.id, { agent: b.agent || undefined, review: b.review, onEvent })));
      }
      if (req.method === 'POST' && (m = p.match(/^\/api\/tasks\/([\w]+)$/))) {
        const b = await body(req);
        const patch = {};
        for (const k of ['status', 'title', 'description', 'prefer']) if (k in b) patch[k] = b[k];
        return json(200, store.updateTask(m[1], patch, { by: 'user', event: 'edited', summary: b.note || null }));
      }
      if (req.method === 'POST' && p === '/api/ask') {
        const b = await body(req);
        return json(200, track('ask', b.question.slice(0, 80), async (onEvent) => {
          const r = await ask(store, b.question, { agent: b.agent || undefined });
          onEvent({ type: 'output', stream: 'stdout', chunk: r.text || r.error || '' });
          return r;
        }));
      }
      if (req.method === 'POST' && p === '/api/memory') {
        const b = await body(req);
        return json(200, store.remember(b.text, 'user', b.tags || []));
      }
      if (req.method === 'DELETE' && (m = p.match(/^\/api\/memory\/([\w]+)$/))) return json(200, { ok: store.forget(m[1]) });
      if (req.method === 'POST' && p === '/api/reset-limits') {
        for (const n of store.config().order) store.updateUsage(n, (u) => { u.cooldownUntil = null; u.needsLogin = false; });
        return json(200, { ok: true });
      }
      json(404, { error: 'not found' });
    } catch (e) {
      json(500, { error: e.message });
    }
  });

  server.listen(port, '127.0.0.1', () => {
    console.log(`Hive dashboard: http://localhost:${port}   (project: ${path.dirname(store.dir)})`);
  });
  return server;
}
