// The brain: picks which AI works, hands work over when one hits a limit,
// has a different AI review the result, and keeps each task as a conversation
// that any AI can continue.
import crypto from 'node:crypto';
import { runAgent, isInstalled, parseResetTime, migrateAgentConfig } from './agents.js';
import { snapshot, diff } from './files.js';
import { Store, newId, now, projectRoot } from './store.js';

const log = (...a) => process.env.HIVE_QUIET || console.error(...a);

// ---------------- availability / routing ----------------

export function agentStatus(store, name) {
  const cfg = store.config();
  const a = migrateAgentConfig(name, cfg.agents[name]);
  if (!a) return { name, available: false, reason: 'not configured' };
  if (!a.enabled) return { name, available: false, reason: 'disabled' };
  const u = store.usage()[name] || { tokens: 0, calls: 0 };
  const base = { name, tokensToday: u.tokens || 0, callsToday: u.calls || 0, budget: a.dailyTokenBudget || null };
  if (!isInstalled(a.command)) return { ...base, available: false, reason: 'not installed (install it on the Accounts page)' };
  if (u.needsLogin) return { ...base, available: false, reason: 'not signed in (sign in on the Accounts page)' };
  if (u.cooldownUntil && new Date(u.cooldownUntil) > new Date())
    return { ...base, available: false, reason: `limit hit, cooling down until ${new Date(u.cooldownUntil).toLocaleString()}` };
  if (a.dailyTokenBudget && u.tokens >= a.dailyTokenBudget)
    return { ...base, available: false, reason: `daily token budget used (${u.tokens}/${a.dailyTokenBudget})` };
  return { ...base, available: true, reason: 'ready' };
}

export function pickAgent(store, { prefer, exclude = [] } = {}) {
  const cfg = store.config();
  let candidates = cfg.order.filter((n) => !exclude.includes(n));
  if (prefer && candidates.includes(prefer)) candidates = [prefer, ...candidates.filter((n) => n !== prefer)];
  const statuses = candidates.map((n) => agentStatus(store, n)).filter((s) => s.available);
  if (!statuses.length) return null;
  if (cfg.strategy === 'most-budget-left' && !prefer) {
    statuses.sort((a, b) => (b.budget || Infinity) - b.tokensToday - ((a.budget || Infinity) - a.tokensToday));
  }
  return statuses[0].name;
}

// ---------------- prompts ----------------

function memoryBlock(store) {
  const cfg = store.config();
  const mem = store.memory().slice(-(cfg.contextMemoryItems || 40));
  if (!mem.length) return '(no shared memory yet)';
  return mem.map((m) => `- [${m.by}] ${m.text}`).join('\n');
}

const TEAM_RULES = `You are one member of an AI team (Claude, Codex, Gemini) working for the user in one shared project folder (the current directory).
Other members may have worked in this conversation before you, and may continue after you.
The files in the current directory are the shared work. Check what already exists before starting. Save everything you make (code, documents, images, audio, video…) into this folder so the user finds it on their computer.
You have MCP tools from the "hive" server: hive_memory_search, hive_remember, hive_task_list, hive_task_get, hive_task_add, hive_ask_agent. Use hive_remember for durable facts (decisions, conventions, gotchas). Use hive_ask_agent to get a second opinion from a teammate when it would genuinely help.
If something the user asked for needs a program that isn't installed (for example ffmpeg for video), say so plainly and explain how to install it, or use another approach that works.

ALWAYS end your reply with this block so the next teammate can pick up exactly where you stopped:
## HANDOFF
status: done | partial | blocked
summary: <what you did, 1-3 sentences>
next_steps: <what remains, or "none">
memory:
- <durable fact worth remembering, or leave empty>`;

const REVIEW_RULES = (worker) => `You are the REVIEWER for this step. ${name(worker)} just did the work. Inspect the actual files in the folder (and run tests if there are any). Don't trust the summary alone.
Do not redo the work yourself. Report problems precisely (file, what is wrong, how to fix).
Reply with your findings, then on its own line exactly one of:
VERDICT: APPROVE
VERDICT: CHANGES_REQUESTED
(and then the HANDOFF block).`;

const name = (a) => (a ? a[0].toUpperCase() + a.slice(1) : 'Someone');
const clipText = (t, n) => (t && t.length > n ? `${t.slice(0, n)}\n…(shortened)` : t || '');
export const stripHandoff = (t = '') => String(t).split(/^#+\s*HANDOFF\b/im)[0].trim();

// Old tasks (before chat) have no messages: start one from the title/description.
export function ensureMessages(task) {
  if (!Array.isArray(task.messages)) {
    task.messages = [{ id: newId('msg'), at: task.createdAt, role: 'user', text: task.description ? `${task.title}\n\n${task.description}` : task.title }];
  }
  task.sessions ||= {};
  return task;
}

function formatMessage(m) {
  const files = m.files && (m.files.created.length || m.files.modified.length)
    ? `\n[files ${[...m.files.created.map((f) => `created ${f}`), ...m.files.modified.map((f) => `changed ${f}`)].slice(0, 15).join(', ')}]`
    : '';
  if (m.role === 'user') return `### User\n${clipText(m.text, 6000)}`;
  if (m.status && m.status !== 'ok') return `### (${name(m.agent)} was cut off: ${m.status})\n${clipText(m.text, 1500)}`;
  const label = { review: `review${m.verdict ? ` (${m.verdict})` : ''}`, fix: 'fix', work: 'work', chat: 'reply' }[m.kind] || m.kind;
  return `### ${name(m.agent)} — ${label}\n${clipText(m.text, 3000)}${m.handoff?.next && m.handoff.next !== 'none' ? `\nNext steps it noted: ${m.handoff.next}` : ''}${files}`;
}

const INSTRUCTION = {
  work: 'Do what the user asked above now.',
  chat: "Reply to the user's latest message above. If they ask for changes or new work, do it in the project folder.",
  fix: "The reviewer's latest message above lists problems. Fix every point.",
};

/**
 * Build the prompt for one turn of a task conversation.
 * Same AI again → resume its own session and send only what is new since its last reply.
 * Different AI (or resume not possible) → full conversation so far.
 */
export function buildTurn(store, taskId, agent, kind, { previousFailure, worker, fresh } = {}) {
  const task = ensureMessages(store.task(taskId));
  const msgs = task.messages;
  const sess = task.sessions[agent];
  const failureNote = previousFailure
    ? `\n\nNOTE: ${name(previousFailure.agent)} was working on this but was cut off (${previousFailure.kind}). Its partial output:\n${clipText(previousFailure.partial, 5000) || '(none)'}\nCheck the folder and continue from where it stopped; don't redo finished work.`
    : '';
  const instruction = kind === 'review' ? REVIEW_RULES(worker) : INSTRUCTION[kind] || INSTRUCTION.chat;

  if (sess?.id && !fresh) {
    let last = -1;
    msgs.forEach((m, i) => m.role === 'assistant' && m.agent === agent && m.status === 'ok' && (last = i));
    const newer = msgs.slice(last + 1);
    return {
      session: { id: sess.id, resume: true },
      prompt: `## New in this conversation since your last reply\n${newer.map(formatMessage).join('\n\n') || '(nothing new)'}${failureNote}\n\n${instruction}\n\nAs always, end with the HANDOFF block.`,
    };
  }

  const shown = msgs.slice(-24);
  const prompt = `${TEAM_RULES}

# Shared project memory
${memoryBlock(store)}

# Conversation "${task.title}" (${task.id})${msgs.length > shown.length ? `\n(${msgs.length - shown.length} earlier messages not shown; use hive_task_get for full history)` : ''}
${shown.map(formatMessage).join('\n\n')}
${task.handoff ? `\n# Latest handoff note\n${task.handoff}` : ''}${failureNote}

${instruction}`;
  // Claude accepts an id we choose; Codex and Gemini report their own.
  const session = agent === 'claude' ? { id: crypto.randomUUID(), resume: false } : null;
  return { session, prompt };
}

export function workPrompt(store, task) {
  return buildTurn(store, task.id, 'claude', 'work', { fresh: true }).prompt;
}

export function parseHandoff(text = '') {
  const i = text.search(/^#+\s*HANDOFF\b/im);
  if (i < 0) return { status: null, summary: text.trim().slice(0, 400), next: null, memory: [], block: null };
  const block = text.slice(i);
  const get = (k) => (block.match(new RegExp(`^${k}:\\s*(.*)$`, 'im')) || [])[1]?.trim() || null;
  const memSection = block.split(/^memory:\s*$/im)[1] || '';
  const memory = memSection
    .split('\n')
    .map((l) => l.match(/^\s*[-*]\s+(.+)/)?.[1]?.trim())
    .filter((l) => l && !/^<.*>$/.test(l) && !/^(none|n\/a)$/i.test(l));
  return { status: get('status')?.toLowerCase().split(/\s/)[0] || null, summary: get('summary'), next: get('next_steps'), memory, block };
}

export function parseVerdict(text = '') {
  const m = text.match(/VERDICT:\s*(APPROVE|CHANGES_REQUESTED)/i);
  return m ? m[1].toUpperCase() : null;
}

// ---------------- running ----------------

function recordUsage(store, name, result, cooldownMinutes) {
  store.updateUsage(name, (u) => {
    u.tokens += result.tokens || 0;
    u.calls += 1;
    u.lastRunAt = now();
    u.lastKind = result.kind;
    if (result.kind === 'ok') {
      u.needsLogin = false;
      u.lastError = null;
    }
    if (result.kind === 'limit') {
      u.cooldownUntil = parseResetTime(`${result.text}\n${result.stderr}`, cooldownMinutes).toISOString();
      u.lastError = (result.stderr || result.text).slice(-300);
    }
    if (result.kind === 'auth') {
      u.needsLogin = true;
      u.lastError = (result.stderr || result.text).slice(-300);
    }
    if (result.kind === 'error' || result.kind === 'timeout') u.lastError = (result.stderr || result.text).slice(-300);
  });
}

/**
 * Run one turn on the best available AI, failing over to the next one on limits,
 * sign-in problems or a missing CLI. For task conversations, every attempt is
 * recorded as a message (with the files it changed and its steps).
 */
export async function runWithFailover(store, buildPrompt, { prefer, exclude = [], label = 'work', taskId = null, kind = 'work', onEvent, signal } = {}) {
  const cfg = store.config();
  const tried = [...exclude];
  const failures = [];
  const fresh = new Set();
  let previousFailure = null;
  const root = projectRoot(store.dir);

  while (true) {
    if (signal?.aborted) return { agent: null, result: null, failures, cancelled: true, error: 'Stopped by you' };
    const agent = pickAgent(store, { prefer, exclude: tried });
    if (!agent) {
      const failed = new Map(failures.map((f) => [f.agent, f.kind]));
      const why = cfg.order.map((n) => `${n}: ${failed.has(n) ? `failed just now (${failed.get(n)})` : agentStatus(store, n).reason}`).join('; ');
      const tip = failures.some((f) => f.kind === 'error') ? ' Open "Details" on the messages above to see what each AI said.' : '';
      if (taskId) addMessage(store, taskId, { role: 'assistant', agent: 'hive', kind: 'event', status: 'blocked', text: `No AI could finish this (${why}).${tip}` });
      return { agent: null, result: null, failures, error: `No AI available right now (${why})` };
    }
    const turn = buildPrompt(agent, previousFailure, { fresh: fresh.has(agent) });
    const { prompt, session } = typeof turn === 'string' ? { prompt: turn, session: null } : turn;
    onEvent?.({ type: 'start', agent, label });
    log(`▶ ${label}: ${agent} is working…`);

    const run = { id: newId('r'), taskId, agent, label, startedAt: now(), prompt };
    const before = taskId ? snapshot(root) : null;
    const steps = [];
    const result = await runAgent(agent, cfg.agents[agent], prompt, {
      cwd: root,
      hiveDir: store.dir,
      timeoutMinutes: cfg.timeoutMinutes,
      session,
      permissions: { mode: cfg.permissions || 'ask', allow: cfg.allowTools || [] },
      onData: (chunk, stream) => onEvent?.({ type: 'output', agent, chunk, stream }),
      onActivity: (line) => {
        if (steps.length < 150) steps.push({ ...line, at: now() });
        onEvent?.({ type: 'activity', agent, label, ...line });
      },
      signal,
    });
    const files = before ? diff(before, snapshot(root)) : null;
    recordUsage(store, agent, result, cfg.cooldownMinutes);
    store.saveRun({ ...run, finishedAt: now(), kind: result.kind, tokens: result.tokens, durationMs: result.durationMs, text: result.text, stderr: result.stderr?.slice(-5000), files });

    // Resuming an earlier conversation failed (e.g. it was deleted): try once more with the full conversation.
    if (session?.resume && result.kind === 'error' && !fresh.has(agent)) {
      fresh.add(agent);
      if (taskId) setSession(store, taskId, agent, null);
      onEvent?.({ type: 'activity', agent, label, icon: '↻', text: `Couldn't continue ${name(agent)}'s earlier conversation, so it gets the full conversation instead` });
      prefer = agent;
      continue;
    }
    onEvent?.({ type: 'end', agent, label, kind: result.kind, tokens: result.tokens });

    const sid = result.sessionId || (session && !session.resume ? session.id : null);
    if (taskId && sid && !['missing', 'auth'].includes(result.kind)) setSession(store, taskId, agent, sid);

    if (taskId) {
      const h = parseHandoff(result.text || '');
      const explain = {
        limit: `${name(agent)} hit its usage limit. Handing over to the next AI.`,
        auth: `${name(agent)} isn't signed in. Handing over to the next AI.`,
        missing: `${name(agent)} isn't installed. Handing over to the next AI.`,
        timeout: `${name(agent)} took longer than ${cfg.timeoutMinutes} minutes and was stopped.`,
        cancelled: `Stopped by you.`,
        error: `${name(agent)} stopped with an error. Trying another AI.`,
      }[result.kind];
      addMessage(store, taskId, {
        role: 'assistant',
        agent,
        kind,
        status: result.kind,
        text: result.ok ? stripHandoff(result.text) || h.summary || '(no reply text)' : `${explain}${result.text ? `\n\n${clipText(stripHandoff(result.text), 1500)}` : ''}${result.detail ? `\n\n${clipText(result.detail, 2000)}` : ''}`,
        handoff: result.ok ? { status: h.status, summary: h.summary, next: h.next } : null,
        verdict: kind === 'review' && result.ok ? parseVerdict(result.text) || 'APPROVE' : undefined,
        tokens: result.tokens,
        durationMs: result.durationMs,
        files,
        steps,
      });
    }

    if (result.ok) {
      log(`✓ ${agent} finished (${result.tokens} tokens, ${(result.durationMs / 1000).toFixed(0)}s)`);
      return { agent, result, failures, files };
    }
    if (result.kind === 'cancelled') {
      if (taskId) store.updateTask(taskId, {}, { by: 'user', event: 'stopped', summary: `Stopped ${agent} during ${label}. Anything it already changed stays in the folder; "Continue" picks up from there.` });
      return { agent: null, result, failures, cancelled: true, error: 'Stopped by you' };
    }

    log(`✗ ${agent} stopped: ${result.kind}${result.kind === 'limit' ? ' — switching AI' : ''}`);
    failures.push({ agent, kind: result.kind });
    tried.push(agent);
    if (taskId) {
      store.updateTask(taskId, {}, { by: agent, event: `stopped (${result.kind})`, summary: `${agent} was cut off (${result.kind}). Partial output saved in run log.` });
    }
    previousFailure = { agent, kind: result.kind, partial: result.text || '' };
    prefer = null;
  }
}

function addMessage(store, taskId, msg) {
  store.update('tasks.json', [], (tasks) => {
    const t = tasks.find((x) => x.id === taskId);
    if (!t) return;
    ensureMessages(t);
    t.messages.push({ id: newId('msg'), at: now(), ...msg });
    t.updatedAt = now();
  });
}

function setSession(store, taskId, agent, id) {
  store.update('tasks.json', [], (tasks) => {
    const t = tasks.find((x) => x.id === taskId);
    if (!t) return;
    ensureMessages(t);
    if (id) t.sessions[agent] = { id, at: now() };
    else delete t.sessions[agent];
  });
}

/** Add something the user said to a task's conversation. */
export function addUserMessage(store, taskId, text, attachments = []) {
  const clean = String(text || '').trim();
  if (!clean && !attachments.length) throw Object.assign(new Error('Type a message'), { status: 400 });
  const note = attachments.length ? `${clean ? '\n\n' : ''}Attached file${attachments.length > 1 ? 's' : ''} (in the project folder): ${attachments.join(', ')}` : '';
  addMessage(store, taskId, { role: 'user', text: clean + note, attachments });
  store.updateTask(taskId, {}, { by: 'user', event: 'message', summary: clipText(clean, 200) || 'sent files' });
}

function absorbHandoff(store, task, agent, text, event) {
  const h = parseHandoff(text);
  for (const m of h.memory) store.remember(m, agent, [task.id]);
  store.updateTask(
    task.id,
    { handoff: (h.block || text.slice(-1500)).replace(/^\s*[-*]\s*<[^>]*>\s*$/gm, '').trim(), assignee: agent },
    { by: agent, event, summary: [h.summary, h.next && `Next: ${h.next}`].filter(Boolean).join(' ') }
  );
  return h;
}

function lastAssistant(task) {
  return [...(task.messages || [])].reverse().find((m) => m.role === 'assistant' && m.status === 'ok' && m.kind !== 'review')?.agent;
}

/**
 * One turn of a task conversation, plus review → fix → re-review when enabled.
 * first: 'work' (start the task) or 'chat' (reply to the user's latest message).
 */
export async function runTask(store, taskId, { agent: forced, review, onEvent, signal, first = 'work' } = {}) {
  const cfg = store.config();
  store.update('tasks.json', [], (tasks) => {
    const t = tasks.find((x) => x.id === taskId || x.id.endsWith(taskId));
    if (t) ensureMessages(t);
  });
  let task = store.task(taskId);
  const reviewOn = review ?? (first === 'work' ? cfg.review?.enabled !== false : false);
  const maxRounds = cfg.review?.maxRounds ?? 2;

  store.updateTask(task.id, { status: 'in_progress' }, { by: 'hive', event: first === 'chat' ? 'replying' : 'started' });
  let lastWorker = null;

  for (let round = 0; round <= maxRounds; round++) {
    task = store.task(task.id);
    const kind = round ? 'fix' : first;
    const work = await runWithFailover(
      store,
      (agent, prevFail, o) => buildTurn(store, task.id, agent, kind, { previousFailure: prevFail, ...o }),
      { prefer: forced || lastWorker || lastAssistant(task) || task.prefer, label: round ? `fix round ${round}` : first === 'chat' ? 'reply' : 'work', taskId: task.id, kind, onEvent, signal }
    );
    if (work.cancelled) {
      store.updateTask(task.id, { status: 'todo' });
      return { status: 'stopped' };
    }
    if (!work.agent) {
      store.updateTask(task.id, { status: 'blocked' }, { by: 'hive', event: 'blocked', summary: work.error });
      return { status: 'blocked', error: work.error };
    }
    lastWorker = work.agent;
    const h = absorbHandoff(store, task, work.agent, work.result.text, round ? 'fixed' : first === 'chat' ? 'replied' : 'worked');

    if (h.status === 'blocked') {
      store.updateTask(task.id, { status: 'blocked' }, { by: work.agent, event: 'blocked', summary: h.next || 'worker reported blocked' });
      return { status: 'blocked', agent: work.agent, text: work.result.text };
    }
    if (!reviewOn) {
      const partial = h.status === 'partial';
      store.updateTask(task.id, { status: partial ? 'todo' : 'done' }, { by: 'hive', event: partial ? 'paused' : 'done' });
      return { status: partial ? 'partial' : 'done', agent: work.agent, text: work.result.text };
    }

    // ----- review by a different AI -----
    store.updateTask(task.id, { status: 'review' });
    const rev = await runWithFailover(
      store,
      (agent, prevFail, o) => buildTurn(store, task.id, agent, 'review', { worker: work.agent, ...o }),
      { exclude: [work.agent], label: 'review', taskId: task.id, kind: 'review', onEvent, signal }
    );
    if (rev.cancelled) {
      store.updateTask(task.id, { status: 'todo' });
      return { status: 'stopped' };
    }
    if (!rev.agent) {
      store.updateTask(task.id, { status: 'done' }, { by: 'hive', event: 'done (unreviewed)', summary: `No other AI free to review: ${rev.error}` });
      return { status: 'done', reviewed: false, agent: work.agent };
    }
    const verdict = parseVerdict(rev.result.text) || 'APPROVE';
    const rh = parseHandoff(rev.result.text);
    for (const m of rh.memory) store.remember(m, rev.agent, [task.id]);
    store.update('tasks.json', [], (tasks) => {
      const t = tasks.find((x) => x.id === task.id);
      t.reviews.push({ at: now(), by: rev.agent, of: work.agent, verdict, notes: rev.result.text.slice(0, 6000) });
      t.history.push({ at: now(), by: rev.agent, event: `review: ${verdict}`, summary: rh.summary || verdict });
    });

    if (verdict === 'APPROVE') {
      store.updateTask(task.id, { status: 'done' }, { by: 'hive', event: 'done' });
      return { status: 'done', reviewed: true, agent: work.agent, reviewer: rev.agent, rounds: round + 1 };
    }
  }

  store.updateTask(task.id, { status: 'review' }, { by: 'hive', event: 'needs human', summary: `Still has open review comments after ${maxRounds} fix rounds.` });
  return { status: 'needs_human' };
}

/** One-off question to a specific AI (used by `hive ask` and the hive_ask_agent MCP tool). */
export async function ask(store, prompt, { agent, failover = true, from, onEvent, signal } = {}) {
  const depth = Number(process.env.HIVE_DEPTH || 0);
  if (depth >= 3) return { agent: null, error: 'Too many nested agent-to-agent calls (max depth 3).' };
  const framed = `${from ? `Your teammate ${from} asks you:\n` : ''}${prompt}\n\n# Shared project memory\n${memoryBlock(store)}`;
  let exclude = from && !agent ? [from] : [];
  if (!failover && agent) {
    const st = agentStatus(store, agent);
    if (!st.available) return { agent: null, error: `${agent} unavailable: ${st.reason}` };
    exclude = store.config().order.filter((n) => n !== agent);
  }
  const r = await runWithFailover(store, () => framed, { prefer: agent, label: `ask${from ? ` from ${from}` : ''}`, exclude, onEvent, signal });
  if (!r.agent) return { agent: null, error: r.error };
  return { agent: r.agent, text: r.result.text, tokens: r.result.tokens };
}

export { Store };
