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
  fs.appendFileSync(path.join(process.env.HIVE_DIR, 'mock-prompts.log'), `=== ${me}\n${prompt}\n`);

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
    const fixing = prompt.includes('A reviewer asked for changes');
    reply = `Created hello.txt.\n## HANDOFF\nstatus: done\nsummary: ${fixing ? 'Fixed the newline issue in hello.txt' : 'Wrote hello.txt'} (${me}).\nnext_steps: none\nmemory:\n- Project greeting file is hello.txt\n- <durable fact worth remembering, or leave empty>`;
  }
  const tokens = { input: Math.ceil(prompt.length / 4), output: Math.ceil(reply.length / 4) };

  if (format === 'claude') {
    process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: reply, session_id: 's1', usage: { input_tokens: tokens.input, output_tokens: tokens.output } }));
  } else if (format === 'codex') {
    const lines = [
      { type: 'thread.started', thread_id: 'th1' },
      { type: 'turn.started' },
      { type: 'item.completed', item: { id: 'i0', type: 'reasoning', text: 'thinking' } },
      { type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: reply } },
      { type: 'turn.completed', usage: { input_tokens: tokens.input, cached_input_tokens: 0, output_tokens: tokens.output } },
    ];
    process.stdout.write(lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  } else {
    process.stdout.write(JSON.stringify({ response: reply, stats: { models: { 'gemini-pro': { tokens: { total: tokens.input + tokens.output } } } } }));
  }
});
