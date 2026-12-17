// The brain: picks which AI works, hands work over when one hits a limit,
// and has a different AI review the result.
import { runAgent, isInstalled, parseResetTime } from './agents.js';
import { Store, newId, now, projectRoot } from './store.js';

const log = (...a) => process.env.HIVE_QUIET || console.error(...a);

// ---------------- availability / routing ----------------

export function agentStatus(store, name) {
  const cfg = store.config();
  const a = cfg.agents[name];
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

function historyBlock(task) {
  const items = task.history.filter((h) => h.summary).slice(-8);
  if (!items.length) return '(nothing yet — you are the first to work on this)';
  return items.map((h) => `- ${h.at.slice(0, 16)} ${h.by} (${h.event}): ${h.summary}`).join('\n');
}

const TEAM_RULES = `You are one member of an AI team (Claude, Codex, Gemini) sharing one workspace.
Other members may have worked on this task before you, and may continue after you.
The files in the current directory are the shared work — check what already exists (e.g. git status / git diff) before starting.
You have MCP tools from the "hive" server: hive_memory_search, hive_remember, hive_task_list, hive_task_get, hive_task_add, hive_ask_agent. Use hive_remember for durable facts (decisions, conventions, gotchas). Use hive_ask_agent to get a second opinion from a teammate when it would genuinely help.

ALWAYS end your reply with this block so the next teammate can pick up exactly where you stopped:
## HANDOFF
status: done | partial | blocked
summary: <what you did, 1-3 sentences>
next_steps: <what remains, or "none">
memory:
- <durable fact worth remembering, or leave empty>`;

export function workPrompt(store, task, { previousFailure, reviewFeedback } = {}) {
  return `${TEAM_RULES}

# Shared project memory
${memoryBlock(store)}

# Task ${task.id}: ${task.title}
${task.description || ''}

# What teammates have done on this task so far
${historyBlock(task)}
${task.handoff ? `\nLatest handoff:\n${task.handoff}` : ''}
${previousFailure ? `\n# NOTE: the previous teammate (${previousFailure.agent}) was cut off (${previousFailure.kind}). Their partial output:\n${previousFailure.partial.slice(-6000) || '(none)'}\nContinue from where they stopped; don't redo finished work.` : ''}
${reviewFeedback ? `\n# A reviewer asked for changes — address every point:\n${reviewFeedback}` : ''}

Do the task now.`;
}

export function reviewPrompt(store, task, workerName, workerSummary) {
  return `${TEAM_RULES}

You are the REVIEWER. ${workerName} just worked on this task. Inspect the actual changes in the workspace (git diff, run tests if there are any) — don't trust the summary alone.
Do not rewrite the work yourself; report problems precisely (file, line, what is wrong, how to fix).

# Shared project memory
${memoryBlock(store)}

# Task ${task.id}: ${task.title}
${task.description || ''}

# ${workerName}'s summary
${workerSummary}

Reply with your findings, then on its own line exactly one of:
VERDICT: APPROVE
VERDICT: CHANGES_REQUESTED
(and then the HANDOFF block).`;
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
 * Run a prompt on the best available agent, failing over to the next one on limits,
 * auth problems or a missing CLI. Returns { agent, result, failures[] }.
 */
export async function runWithFailover(store, buildPrompt, { prefer, exclude = [], label = 'work', taskId = null, onEvent, signal } = {}) {
  const cfg = store.config();
  const tried = [...exclude];
  const failures = [];
  let previousFailure = null;

  while (true) {
    if (signal?.aborted) return { agent: null, result: null, failures, cancelled: true, error: 'Stopped by you' };
    const agent = pickAgent(store, { prefer, exclude: tried });
    if (!agent) {
      const why = cfg.order.map((n) => `${n}: ${agentStatus(store, n).reason}`).join('; ');
      return { agent: null, result: null, failures, error: `No AI available right now (${why})` };
    }
    const prompt = buildPrompt(previousFailure);
    onEvent?.({ type: 'start', agent, label });
    log(`▶ ${label}: ${agent} is working…`);

    const run = { id: newId('r'), taskId, agent, label, startedAt: now(), prompt };
    const result = await runAgent(agent, cfg.agents[agent], prompt, {
      cwd: projectRoot(store.dir),
      hiveDir: store.dir,
      timeoutMinutes: cfg.timeoutMinutes,
      onData: (chunk, stream) => onEvent?.({ type: 'output', agent, chunk, stream }),
      onActivity: (line) => onEvent?.({ type: 'activity', agent, label, ...line }),
      signal,
    });
    recordUsage(store, agent, result, cfg.cooldownMinutes);
    store.saveRun({ ...run, finishedAt: now(), kind: result.kind, tokens: result.tokens, durationMs: result.durationMs, text: result.text, stderr: result.stderr?.slice(-5000) });
    onEvent?.({ type: 'end', agent, label, kind: result.kind, tokens: result.tokens });

    if (result.ok) {
      log(`✓ ${agent} finished (${result.tokens} tokens, ${(result.durationMs / 1000).toFixed(0)}s)`);
      return { agent, result, failures };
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

/**
 * Full loop for one task: work → review by another AI → fix → re-review … → done.
 */
export async function runTask(store, taskId, { agent: forced, review, onEvent, signal } = {}) {
  const cfg = store.config();
  let task = store.task(taskId);
  const reviewOn = review ?? cfg.review?.enabled !== false;
  const maxRounds = cfg.review?.maxRounds ?? 2;

  store.updateTask(task.id, { status: 'in_progress' }, { by: 'hive', event: 'started' });
  let feedback = null;
  let lastWorker = null;

  for (let round = 0; round <= maxRounds; round++) {
    task = store.task(task.id);
    const work = await runWithFailover(
      store,
      (prevFail) => workPrompt(store, store.task(task.id), { previousFailure: prevFail, reviewFeedback: feedback }),
      { prefer: forced || lastWorker || task.prefer, label: round ? `fix round ${round}` : 'work', taskId: task.id, onEvent, signal }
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
    const h = absorbHandoff(store, task, work.agent, work.result.text, round ? 'fixed' : 'worked');

    if (h.status === 'blocked') {
      store.updateTask(task.id, { status: 'blocked' }, { by: work.agent, event: 'blocked', summary: h.next || 'worker reported blocked' });
      return { status: 'blocked', agent: work.agent, text: work.result.text };
    }
    if (!reviewOn) {
      store.updateTask(task.id, { status: h.status === 'partial' ? 'todo' : 'done' }, { by: 'hive', event: h.status === 'partial' ? 'paused' : 'done' });
      return { status: h.status === 'partial' ? 'partial' : 'done', agent: work.agent, text: work.result.text };
    }

    // ----- review by a different AI -----
    store.updateTask(task.id, { status: 'review' });
    const rev = await runWithFailover(
      store,
      () => reviewPrompt(store, store.task(task.id), work.agent, h.summary || work.result.text.slice(-2000)),
      { exclude: [work.agent], label: 'review', taskId: task.id, onEvent, signal }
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
    feedback = `From ${rev.agent}:\n${rev.result.text.slice(0, 8000)}`;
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
