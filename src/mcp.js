// Minimal MCP server (stdio, JSON-RPC, no dependencies).
// Gives every AI the same tools: shared memory, shared tasks, and asking a teammate.
import readline from 'node:readline';
import http from 'node:http';
import { Store } from './store.js';
import { ask, agentStatus } from './orchestrator.js';

const me = () => process.env.HIVE_AGENT || 'unknown-agent';

const TOOLS = [
  {
    name: 'hive_memory_search',
    description: 'Search the team\'s shared long-term memory (decisions, conventions, facts written by any AI or the user). Empty query lists recent entries.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' } } },
    run: (s, a) => s.searchMemory(a.query || '', a.limit || 30),
  },
  {
    name: 'hive_remember',
    description: 'Save a durable fact to shared memory so Claude, Codex and Gemini all see it in future sessions. Keep it short and specific.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } } }, required: ['text'] },
    run: (s, a) => s.remember(a.text, me(), a.tags || []),
  },
  {
    name: 'hive_task_list',
    description: 'List the shared tasks with status (todo, in_progress, review, done, blocked) and who worked on them last.',
    inputSchema: { type: 'object', properties: { status: { type: 'string' } } },
    run: (s, a) =>
      s.tasks()
        .filter((t) => !a.status || t.status === a.status)
        .map(({ id, title, status, assignee, updatedAt }) => ({ id, title, status, assignee, updatedAt })),
  },
  {
    name: 'hive_task_get',
    description: 'Get one task in full: description, history of what every AI did, latest handoff, and review comments.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    run: (s, a) => s.task(a.id),
  },
  {
    name: 'hive_task_add',
    description: 'Add a follow-up task to the shared board (e.g. something you found but is out of scope).',
    inputSchema: {
      type: 'object',
      properties: { title: { type: 'string' }, description: { type: 'string' }, prefer: { type: 'string', enum: ['claude', 'codex', 'gemini'] } },
      required: ['title'],
    },
    run: (s, a) => s.addTask({ ...a, by: me() }),
  },
  {
    name: 'hive_task_note',
    description: 'Append a progress note to a task\'s history (useful mid-task so others can see where you are).',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, note: { type: 'string' } }, required: ['id', 'note'] },
    run: (s, a) => s.updateTask(a.id, {}, { by: me(), event: 'note', summary: a.note }).history.slice(-1)[0],
  },
  {
    name: 'hive_agents',
    description: 'See which teammates (claude, codex, gemini) are available right now, and their token use today.',
    inputSchema: { type: 'object', properties: {} },
    run: (s) => s.config().order.map((n) => agentStatus(s, n)),
  },
  {
    name: 'hive_ask_agent',
    description:
      'Ask another AI on the team (claude, codex or gemini) a question or for a review, and get its answer. It sees the same files and memory. If omitted or unavailable, another free teammate answers.',
    inputSchema: {
      type: 'object',
      properties: { agent: { type: 'string', enum: ['claude', 'codex', 'gemini'] }, question: { type: 'string' } },
      required: ['question'],
    },
    run: async (s, a) => {
      const r = await ask(s, a.question, { agent: a.agent, from: me() });
      return r.agent ? `${r.agent} answered:\n\n${r.text}` : `Could not ask: ${r.error}`;
    },
  },
];

// Claude calls this (via --permission-prompt-tool) when it wants to do something that needs your OK.
// The question is shown in the Hive app; this waits for your answer.
const APPROVE = {
  name: 'hive_approve',
  description: 'Internal: asks the person using Hive to approve an action. Called automatically; do not call it yourself.',
  inputSchema: { type: 'object', properties: { tool_name: { type: 'string' }, input: { type: 'object' }, tool_use_id: { type: 'string' } }, required: ['tool_name'] },
  run: (s, a) => askPerson(a),
};

function askPerson(a) {
  const deny = (message) => JSON.stringify({ behavior: 'deny', message });
  const server = process.env.HIVE_SERVER;
  if (!server) return Promise.resolve(deny('Nobody is available to approve this. In the Hive app, Settings → Permissions controls what the AIs may do.'));
  const body = JSON.stringify({ hiveDir: process.env.HIVE_DIR, agent: me(), tool: a.tool_name, input: a.input || {} });
  return new Promise((resolve) => {
    const u = new URL('/api/approvals', server);
    const req = http.request(
      { host: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { 'content-type': 'application/json', 'x-hive': '1', 'content-length': Buffer.byteLength(body) } },
      (res) => {
        let d = '';
        res.on('data', (c) => (d += c));
        res.on('end', () => {
          try {
            const r = JSON.parse(d);
            if (r.behavior === 'allow') resolve(JSON.stringify({ behavior: 'allow', updatedInput: a.input || {} }));
            else resolve(deny(r.message || 'The person using Hive said no. Do not try this again; find another way or explain what you need.'));
          } catch {
            resolve(deny('Could not reach the Hive app to ask for approval.'));
          }
        });
      }
    );
    req.on('error', () => resolve(deny('Could not reach the Hive app to ask for approval.')));
    req.end(body);
  });
}

export function startMcpServer() {
  process.env.HIVE_QUIET = '1';
  const store = new Store();
  const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  const rl = readline.createInterface({ input: process.stdin });

  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let req;
    try {
      req = JSON.parse(line);
    } catch {
      return send({ id: null, error: { code: -32700, message: 'Parse error' } });
    }
    const { id, method, params = {} } = req;
    if (id === undefined) return; // notification
    try {
      if (method === 'initialize') {
        return send({
          id,
          result: {
            protocolVersion: params.protocolVersion || '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'hive', version: '0.1.0' },
            instructions: 'Shared memory and task board for an AI team (Claude, Codex, Gemini). Check hive_memory_search before starting work; record durable decisions with hive_remember.',
          },
        });
      }
      if (method === 'ping') return send({ id, result: {} });
      if (method === 'tools/list') {
        return send({ id, result: { tools: [...TOOLS, ...(['codex', 'gemini'].includes(me()) ? [] : [APPROVE])].map(({ run, ...t }) => t) } });
      }
      if (method === 'tools/call') {
        const tool = [...TOOLS, APPROVE].find((t) => t.name === params.name);
        if (!tool) return send({ id, error: { code: -32602, message: `Unknown tool ${params.name}` } });
        try {
          const out = await tool.run(store, params.arguments || {});
          const text = typeof out === 'string' ? out : JSON.stringify(out, null, 2);
          return send({ id, result: { content: [{ type: 'text', text }] } });
        } catch (e) {
          return send({ id, result: { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true } });
        }
      }
      send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
    } catch (e) {
      send({ id, error: { code: -32603, message: e.message } });
    }
  });
}
