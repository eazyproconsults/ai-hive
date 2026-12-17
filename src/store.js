// Shared state for all agents: tasks, memory, usage, run logs.
// Everything lives in plain JSON files under <project>/.hive so any agent
// (or you) can read it, and a simple lock keeps concurrent writers safe.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HIVE_HOME } from './home.js';

export function hiveDir(start = process.env.HIVE_DIR || process.cwd()) {
  if (process.env.HIVE_DIR) return path.resolve(process.env.HIVE_DIR);
  let dir = path.resolve(start);
  while (true) {
    const candidate = path.join(dir, '.hive');
    if (fs.existsSync(path.join(candidate, 'config.json'))) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return path.join(path.resolve(start), '.hive');
    dir = parent;
  }
}

export const projectRoot = (dir = hiveDir()) => path.dirname(dir);
export const newId = (prefix) => `${prefix}_${crypto.randomBytes(3).toString('hex')}`;
export const now = () => new Date().toISOString();
export const today = () => new Date().toISOString().slice(0, 10);

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withLock(dir, fn) {
  const lock = path.join(dir, '.lock');
  const start = Date.now();
  while (true) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > 10000) fs.rmSync(lock, { recursive: true, force: true });
      } catch {}
      if (Date.now() - start > 15000) throw new Error('Timed out waiting for .hive lock');
      sleepSync(25);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export class Store {
  constructor(dir = hiveDir()) {
    this.dir = dir;
  }

  file(name) {
    return path.join(this.dir, name);
  }

  read(name, fallback) {
    try {
      return JSON.parse(fs.readFileSync(this.file(name), 'utf8'));
    } catch {
      return fallback;
    }
  }

  write(name, data) {
    const target = this.file(name);
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, target);
  }

  update(name, fallback, fn) {
    return withLock(this.dir, () => {
      const data = this.read(name, fallback);
      const result = fn(data);
      this.write(name, data);
      return result;
    });
  }

  exists() {
    return fs.existsSync(this.file('config.json'));
  }

  config() {
    const cfg = this.read('config.json', null);
    if (!cfg) throw new Error(`No hive here. Run "hive init" in your project first (looked for ${this.dir}).`);
    return cfg;
  }

  // ---------- tasks ----------
  tasks() {
    return this.read('tasks.json', []);
  }

  task(id) {
    const t = this.tasks().find((x) => x.id === id || x.id.endsWith(id));
    if (!t) throw new Error(`Task not found: ${id}`);
    return t;
  }

  addTask({ title, description = '', prefer = null, by = 'user', message = null, attachments = [] }) {
    const task = {
      id: newId('t'),
      title,
      description,
      prefer,
      status: 'todo',
      assignee: null,
      createdAt: now(),
      updatedAt: now(),
      handoff: null,
      reviews: [],
      history: [{ at: now(), by, event: 'created' }],
      // the task is also a conversation that any AI can continue
      messages: [{ id: newId('msg'), at: now(), role: 'user', by, text: message || (description ? `${title}\n\n${description}` : title), attachments }],
      sessions: {},
    };
    this.update('tasks.json', [], (tasks) => tasks.push(task));
    return task;
  }

  updateTask(id, patch, event) {
    return this.update('tasks.json', [], (tasks) => {
      const t = tasks.find((x) => x.id === id || x.id.endsWith(id));
      if (!t) throw new Error(`Task not found: ${id}`);
      Object.assign(t, patch, { updatedAt: now() });
      if (event) t.history.push({ at: now(), ...event });
      return t;
    });
  }

  // ---------- memory ----------
  memory() {
    return this.read('memory.json', []);
  }

  remember(text, by = 'user', tags = []) {
    const entry = { id: newId('m'), at: now(), by, text: String(text).trim(), tags };
    if (!entry.text) return null;
    this.update('memory.json', [], (mem) => {
      if (!mem.some((m) => m.text === entry.text)) mem.push(entry);
    });
    return entry;
  }

  forget(id) {
    return this.update('memory.json', [], (mem) => {
      const i = mem.findIndex((m) => m.id === id);
      if (i >= 0) mem.splice(i, 1);
      return i >= 0;
    });
  }

  searchMemory(query = '', limit = 50) {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const mem = this.memory();
    const scored = mem.map((m) => ({
      m,
      score: words.length ? words.filter((w) => (m.text + ' ' + m.tags.join(' ')).toLowerCase().includes(w)).length : 1,
    }));
    return scored
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score || b.m.at.localeCompare(a.m.at))
      .slice(0, limit)
      .map((s) => s.m);
  }

  // ---------- usage / limits ----------
  // Stored app-wide (~/.ai-hive/usage.json): a limit on your Claude account applies to every project.
  usage() {
    const u = readJsonFile(path.join(HIVE_HOME, 'usage.json'), {});
    for (const name of Object.keys(u)) {
      if (u[name].date !== today()) Object.assign(u[name], { date: today(), tokens: 0, calls: 0 });
    }
    return u;
  }

  updateUsage(agent, fn) {
    fs.mkdirSync(HIVE_HOME, { recursive: true });
    const file = path.join(HIVE_HOME, 'usage.json');
    return withLock(HIVE_HOME, () => {
      const u = readJsonFile(file, {});
      const entry = (u[agent] ||= { date: today(), tokens: 0, calls: 0 });
      if (entry.date !== today()) Object.assign(entry, { date: today(), tokens: 0, calls: 0 });
      fn(entry);
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(u, null, 2));
      fs.renameSync(tmp, file);
      return entry;
    });
  }

  // ---------- run logs ----------
  saveRun(run) {
    fs.mkdirSync(this.file('runs'), { recursive: true });
    fs.writeFileSync(this.file(path.join('runs', `${run.id}.json`)), JSON.stringify(run, null, 2));
  }

  runs(limit = 30) {
    const dir = this.file('runs');
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => {
        try {
          return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .slice(0, limit);
  }
}
