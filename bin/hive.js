#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store, hiveDir } from '../src/store.js';
import { defaultConfig, writeMcpConfig, HIVE_BIN, isInstalled } from '../src/agents.js';
import { runTask, ask, agentStatus } from '../src/orchestrator.js';

const [cmd, ...rest] = process.argv.slice(2);

function flags(args) {
  const out = { _: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=');
      if (v !== undefined) out[k] = v;
      else if (args[i + 1] && !args[i + 1].startsWith('--')) out[k] = args[++i];
      else out[k] = true;
    } else out._.push(a);
  }
  return out;
}

const HELP = `hive — Claude, Codex and Gemini as one team

  hive init                         set up .hive/ (shared memory + tasks) in this project
  hive login                        check which AIs are installed/logged in, and how to log in
  hive connect                      register the shared-memory MCP server in all 3 CLIs (for interactive use too)
  hive status                       who's available, tokens used today, cooldowns

  hive add "title" [--desc "..."] [--prefer claude|codex|gemini]
  hive tasks                        list tasks
  hive show <task-id>               full task: history, handoffs, reviews
  hive run <task-id> [--agent X] [--no-review]
  hive next                         run the next "todo" task
  hive ask "question" [--agent X]   one-off question (fails over if X is out of quota)

  hive remember "fact"              add to shared memory
  hive memory [query]               search shared memory
  hive forget <memory-id>

  hive reset-limits [agent]         clear cooldown / login flags
  hive ui [--port 4321]             web dashboard
  hive mcp                          (internal) run the MCP server on stdio`;

function store() {
  const s = new Store();
  s.config();
  return s;
}

function printTask(t, full = false) {
  const badge = { todo: '○', in_progress: '◐', review: '◑', done: '●', blocked: '✕' }[t.status] || '?';
  console.log(`${badge} ${t.id}  [${t.status}]  ${t.title}${t.assignee ? `  (last: ${t.assignee})` : ''}`);
  if (!full) return;
  if (t.description) console.log(`\n${t.description}`);
  console.log('\nHistory:');
  for (const h of t.history) console.log(`  ${h.at.slice(0, 16).replace('T', ' ')}  ${h.by.padEnd(7)} ${h.event}${h.summary ? ` — ${h.summary}` : ''}`);
  if (t.handoff) console.log(`\nLatest handoff:\n${t.handoff}`);
  for (const r of t.reviews) console.log(`\nReview by ${r.by} of ${r.of}: ${r.verdict}\n${r.notes.slice(0, 1500)}`);
}

async function main() {
  const f = flags(rest);
  switch (cmd) {
    case 'init': {
      const dir = path.join(process.cwd(), '.hive');
      fs.mkdirSync(dir, { recursive: true });
      const cfgPath = path.join(dir, 'config.json');
      if (!fs.existsSync(cfgPath)) fs.writeFileSync(cfgPath, JSON.stringify(defaultConfig(), null, 2));
      writeMcpConfig(dir);
      // Gemini reads project MCP servers from .gemini/settings.json
      const gdir = path.join(process.cwd(), '.gemini');
      const gset = path.join(gdir, 'settings.json');
      fs.mkdirSync(gdir, { recursive: true });
      let g = {};
      try { g = JSON.parse(fs.readFileSync(gset, 'utf8')); } catch {}
      g.mcpServers = { ...(g.mcpServers || {}), hive: { command: 'node', args: [HIVE_BIN, 'mcp'], env: { HIVE_DIR: dir }, trust: true } };
      fs.writeFileSync(gset, JSON.stringify(g, null, 2));
      const gi = path.join(process.cwd(), '.gitignore');
      const ignore = fs.existsSync(gi) ? fs.readFileSync(gi, 'utf8') : '';
      if (!ignore.includes('.hive/runs')) fs.appendFileSync(gi, `${ignore && !ignore.endsWith('\n') ? '\n' : ''}.hive/runs/\n.hive/usage.json\n.hive/.lock\n`);
      console.log(`Hive ready in ${dir}\nNext: "hive login" to check your AIs, then "hive add" a task.`);
      break;
    }
    case 'login': {
      const s = store();
      const cfg = s.config();
      for (const name of cfg.order) {
        const a = cfg.agents[name];
        const installed = isInstalled(a.command);
        const st = agentStatus(s, name);
        console.log(`${installed ? (st.available ? '✓' : '!') : '✕'} ${name.padEnd(7)} ${installed ? st.reason : 'not installed'}`);
        if (!installed) {
          const pkg = { claude: '@anthropic-ai/claude-code', codex: '@openai/codex', gemini: '@google/gemini-cli' }[name];
          if (pkg) console.log(`    install: npm install -g ${pkg}`);
        }
        console.log(`    log in:  ${a.loginCommand}`);
      }
      console.log('\nEach AI uses its own subscription login. After logging in, "hive reset-limits" clears any stale "needs login" flag.');
      break;
    }
    case 'connect': {
      const dir = hiveDir();
      const cmds = {
        claude: ['claude', ['mcp', 'add', '--scope', 'user', 'hive', '-e', `HIVE_DIR=${dir}`, '--', 'node', HIVE_BIN, 'mcp']],
        codex: ['codex', ['mcp', 'add', 'hive', '--env', `HIVE_DIR=${dir}`, '--', 'node', HIVE_BIN, 'mcp']],
        gemini: ['gemini', ['mcp', 'add', '-s', 'user', '-e', `HIVE_DIR=${dir}`, 'hive', 'node', HIVE_BIN, 'mcp']],
      };
      for (const [name, [bin, args]] of Object.entries(cmds)) {
        if (!isInstalled(bin)) { console.log(`- ${name}: not installed, skipped`); continue; }
        const r = spawnSync(bin, args, { encoding: 'utf8' });
        console.log(`${r.status === 0 ? '✓' : '✕'} ${name}: ${bin} ${args.join(' ')}${r.status === 0 ? '' : `\n   ${(r.stderr || r.stdout).trim().split('\n')[0]}`}`);
      }
      console.log('\nNow even when you chat with claude / codex / gemini directly, they share this hive\'s memory and tasks.');
      break;
    }
    case 'status': {
      const s = store();
      for (const n of s.config().order) {
        const st = agentStatus(s, n);
        const budget = st.budget ? ` / ${st.budget.toLocaleString()}` : '';
        console.log(`${st.available ? '✓' : '✕'} ${n.padEnd(7)} ${String(st.tokensToday ?? 0).padStart(9)}${budget} tokens today, ${st.callsToday ?? 0} calls — ${st.reason}`);
      }
      const tasks = s.tasks();
      const count = (x) => tasks.filter((t) => t.status === x).length;
      console.log(`\nTasks: ${count('todo')} todo, ${count('in_progress')} in progress, ${count('review')} in review, ${count('done')} done, ${count('blocked')} blocked`);
      console.log(`Memory: ${s.memory().length} entries`);
      break;
    }
    case 'add': {
      const title = f._.join(' ');
      if (!title) throw new Error('Usage: hive add "title" [--desc "..."] [--prefer codex]');
      const t = store().addTask({ title, description: f.desc || '', prefer: f.prefer || null });
      printTask(t);
      break;
    }
    case 'tasks':
      for (const t of store().tasks()) printTask(t);
      break;
    case 'show':
      printTask(store().task(f._[0]), true);
      break;
    case 'run':
    case 'next': {
      const s = store();
      const id = cmd === 'next' ? s.tasks().find((t) => t.status === 'todo')?.id : f._[0];
      if (!id) throw new Error(cmd === 'next' ? 'No todo tasks.' : 'Usage: hive run <task-id>');
      const r = await runTask(s, id, { agent: f.agent, review: f['no-review'] ? false : undefined });
      console.log(`\nResult: ${r.status}${r.reviewer ? ` (built by ${r.agent}, approved by ${r.reviewer})` : ''}${r.error ? ` — ${r.error}` : ''}`);
      console.log(`See everything: hive show ${id}`);
      break;
    }
    case 'ask': {
      const r = await ask(store(), f._.join(' '), { agent: f.agent });
      if (!r.agent) throw new Error(r.error);
      console.log(`\n[${r.agent}]\n${r.text}`);
      break;
    }
    case 'remember': {
      const e = store().remember(f._.join(' '), 'user', f.tags ? String(f.tags).split(',') : []);
      console.log(e ? `Saved ${e.id}` : 'Nothing to save.');
      break;
    }
    case 'memory':
      for (const m of store().searchMemory(f._.join(' '), 100)) console.log(`${m.id}  [${m.by}] ${m.text}`);
      break;
    case 'forget':
      console.log(store().forget(f._[0]) ? 'Forgotten.' : 'Not found.');
      break;
    case 'reset-limits': {
      const s = store();
      for (const n of f._.length ? f._ : s.config().order) s.updateUsage(n, (u) => { u.cooldownUntil = null; u.needsLogin = false; });
      console.log('Cleared.');
      break;
    }
    case 'ui': {
      const { startUi } = await import('../src/ui.js');
      startUi(store(), Number(f.port) || 4321);
      break;
    }
    case 'mcp': {
      const { startMcpServer } = await import('../src/mcp.js');
      startMcpServer();
      break;
    }
    default:
      console.log(HELP);
  }
}

main().catch((e) => {
  console.error(`Error: ${e.message}`);
  process.exit(1);
});
