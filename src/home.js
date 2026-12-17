// App-wide data that is not tied to one project: the list of projects,
// API keys you chose to use instead of a subscription, installed CLIs,
// and usage/limits (limits belong to your account, not to a project).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const HIVE_HOME = path.resolve(process.env.HIVE_HOME || path.join(os.homedir(), '.ai-hive'));
export const TOOLS_DIR = path.join(HIVE_HOME, 'tools');

function ensureHome() {
  fs.mkdirSync(HIVE_HOME, { recursive: true });
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, data, mode) {
  ensureHome();
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), mode ? { mode } : undefined);
  fs.renameSync(tmp, file);
  if (mode) fs.chmodSync(file, mode);
}

// ---------- projects ----------
const PROJECTS = () => path.join(HIVE_HOME, 'projects.json');

export function listProjects() {
  const data = readJson(PROJECTS(), { projects: [], current: null });
  data.projects = data.projects.filter((p) => fs.existsSync(path.join(p.path, '.hive', 'config.json')));
  if (!data.projects.some((p) => p.id === data.current)) data.current = data.projects[0]?.id || null;
  return data;
}

export function registerProject(dir, name) {
  const abs = path.resolve(dir);
  const data = readJson(PROJECTS(), { projects: [], current: null });
  let p = data.projects.find((x) => x.path === abs);
  if (!p) {
    p = { id: crypto.createHash('sha1').update(abs).digest('hex').slice(0, 8), name: name || path.basename(abs), path: abs };
    data.projects.push(p);
  } else if (name) p.name = name;
  data.current = p.id;
  writeJson(PROJECTS(), data);
  return p;
}

export function selectProject(id) {
  const data = readJson(PROJECTS(), { projects: [], current: null });
  if (data.projects.some((p) => p.id === id)) data.current = id;
  writeJson(PROJECTS(), data);
}

export function removeProject(id) {
  const data = readJson(PROJECTS(), { projects: [], current: null });
  data.projects = data.projects.filter((p) => p.id !== id);
  if (data.current === id) data.current = data.projects[0]?.id || null;
  writeJson(PROJECTS(), data);
}

export function getProject(id) {
  const { projects, current } = listProjects();
  return projects.find((p) => p.id === (id || current)) || null;
}

// ---------- API keys (only if you choose keys over a subscription login) ----------
const SECRETS = () => path.join(HIVE_HOME, 'secrets.json');

export function getSecrets() {
  return readJson(SECRETS(), {});
}

export function setSecret(agent, value) {
  const s = getSecrets();
  if (value) s[agent] = value;
  else delete s[agent];
  writeJson(SECRETS(), s, 0o600);
}

// Environment variables an agent needs when you've given it an API key.
export function secretEnv(agent) {
  const key = getSecrets()[agent]?.apiKey;
  if (!key) return {};
  if (agent === 'claude') return { ANTHROPIC_API_KEY: key };
  if (agent === 'gemini') return { GEMINI_API_KEY: key };
  return {};
}
