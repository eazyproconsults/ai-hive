#!/usr/bin/env node
// Stand-in for the claude / codex / gemini CLIs, printing their real output formats.
// usage: mock-agent.js <format: claude|codex|gemini> <behaviour: ok|limit|auth|picky>
import fs from 'node:fs';
import path from 'node:path';

const [format, behaviour] = process.argv.slice(2);
let prompt = '';
process.stdin.on('data', (d) => (prompt += d));
process.stdin.on('end', () => {
  const me = process.env.HIVE_AGENT;
  fs.appendFileSync(path.join(process.env.HIVE_DIR, 'mock-prompts.log'), `=== ${me}\n${prompt}\nARGS: ${process.argv.slice(4).join(' ')}\n`);

  if (behaviour === 'limit') {
    if (format === 'claude') {
      process.stdout.write(JSON.stringify({ type: 'result', is_error: true, result: 'Claude AI usage limit reached|' + Math.floor(Date.now() / 1000 + 3600) }));
    } else process.stderr.write('Error: You have hit your usage limit. Try again in 2 hours.');
    process.exit(1);
  }
  if (behaviour === 'auth') {
    process.stderr.write('Not logged in. Please run /login');
    process.exit(1);
  }

  const isReview = prompt.includes('You are the REVIEWER');
  let reply;
  if (isReview) {
    // "picky" reviewers request changes the first time, approve the second
    const counter = path.join(process.env.HIVE_DIR, `mock-${me}-reviews`);
    const n = Number(fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8') : 0) + 1;
    fs.writeFileSync(counter, String(n));
    const approve = behaviour !== 'picky' || n > 1;
    reply = approve
      ? `Looked at hello.txt, it is correct.\nVERDICT: APPROVE\n## HANDOFF\nstatus: done\nsummary: Reviewed, all good.\nnext_steps: none\nmemory:\n- Reviews should check hello.txt exists`
      : `hello.txt is missing a trailing newline.\nVERDICT: CHANGES_REQUESTED\n## HANDOFF\nstatus: partial\nsummary: Requested a fix.\nnext_steps: add newline\nmemory:\n`;
  } else {
    fs.writeFileSync(path.join(process.cwd(), 'hello.txt'), `written by ${me}\n`);
    const fixing = prompt.includes("reviewer's latest message above lists problems");
    reply = `Created hello.txt.\n## HANDOFF\nstatus: done\nsummary: ${fixing ? 'Fixed the newline issue in hello.txt' : 'Wrote hello.txt'} (${me}).\nnext_steps: none\nmemory:\n- Project greeting file is hello.txt\n- <durable fact worth remembering, or leave empty>`;
  }
  const tokens = { input: Math.ceil(prompt.length / 4), output: Math.ceil(reply.length / 4) };
  const delay = Number(process.env.MOCK_DELAY_MS || 0);
  const file = path.join(process.cwd(), 'hello.txt');
  let lines;

  // Streaming output in each CLI's real format, step by step.
  if (format === 'claude') {
    lines = [
      { type: 'system', subtype: 'init', model: 'claude-mock' },
      { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: file } }] } },
      { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] } },
      { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: file } }] } },
      { type: 'assistant', message: { content: [{ type: 'text', text: reply }] } },
      { type: 'result', subtype: 'success', is_error: false, result: reply, session_id: 's1', usage: { input_tokens: tokens.input, output_tokens: tokens.output } },
    ];
  } else if (format === 'codex') {
    lines = [
      { type: 'thread.started', thread_id: 'th1' },
      { type: 'turn.started' },
      { type: 'item.completed', item: { id: 'i0', type: 'reasoning', text: 'Planning the change' } },
      { type: 'item.started', item: { id: 'i1', type: 'command_execution', command: 'ls -la', status: 'in_progress' } },
      { type: 'item.completed', item: { id: 'i2', type: 'file_change', changes: [{ path: file, kind: 'update' }] } },
      { type: 'item.completed', item: { id: 'i3', type: 'agent_message', text: reply } },
      { type: 'turn.completed', usage: { input_tokens: tokens.input, cached_input_tokens: 0, output_tokens: tokens.output } },
    ];
  } else {
    const half = Math.floor(reply.length / 2);
    lines = [
      { type: 'init', model: 'gemini-mock' },
      { type: 'tool_use', tool_name: 'read_file', parameters: { absolute_path: file } },
      { type: 'tool_result', status: 'success' },
      { type: 'message', role: 'assistant', content: reply.slice(0, half), delta: true },
      { type: 'message', role: 'assistant', content: reply.slice(half), delta: true },
      { type: 'result', status: 'success', stats: { total_tokens: tokens.input + tokens.output, input_tokens: tokens.input, output_tokens: tokens.output } },
    ];
  }
  (async () => {
    for (const l of lines) {
      process.stdout.write(JSON.stringify(l) + '\n');
      if (delay) await new Promise((r) => setTimeout(r, delay));
    }
  })();
});
