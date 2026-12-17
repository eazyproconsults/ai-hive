// Turn each CLI's streaming events into short, plain-English activity lines,
// e.g. "Reading src/app.js", "Running: npm test", "Editing index.html".
import path from 'node:path';

const clip = (s, n = 220) => {
  s = String(s ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};

export function createActivityParser({ cwd, onLine }) {
  let buf = '';
  let geminiText = '';
  const seenSteps = new Set();
  const rel = (p) => {
    if (!p) return '';
    try {
      const r = path.relative(cwd, String(p));
      return r && !r.startsWith('..') ? r : String(p);
    } catch {
      return String(p);
    }
  };
  const emit = (icon, text) => {
    if (icon === '💬' && text) {
      // the HANDOFF note is shown separately in the task panel
      const [said, handoff] = String(text).split(/^#+\s*HANDOFF\b/im);
      if (said.trim()) onLine({ icon, text: clip(said) });
      if (handoff !== undefined) onLine({ icon: '📋', text: 'Wrote its handoff note for the team' });
      return;
    }
    if (text) onLine({ icon, text: clip(text) });
  };
  const flushGemini = () => {
    if (geminiText.trim()) emit('💬', geminiText);
    geminiText = '';
  };

  function tool(name = '', input = {}) {
    const n = String(name);
    if (n === 'call_mcp_tool' && input.ToolName) {
      return tool(input.ServerName === 'hive' ? `mcp__hive__${input.ToolName}` : input.ToolName, input.Arguments || {});
    }
    const file = input.file_path || input.path || input.absolute_path || input.AbsolutePath || input.TargetFile || input.notebook_path || input.filename;
    if (/^mcp__hive__/.test(n) || /^mcp_hive_/.test(n) || /^hive_/.test(n)) {
      const what = n.replace(/^mcp__hive__|^mcp_hive_/, '');
      const label = {
        hive_memory_search: 'Checking shared memory',
        hive_remember: `Saving to shared memory: ${input.text || ''}`,
        hive_ask_agent: `Asking ${input.agent || 'a teammate'}: ${input.question || ''}`,
        hive_task_add: `Adding a task: ${input.title || ''}`,
        hive_task_note: `Progress note: ${input.note || ''}`,
      }[what];
      return emit('🧠', label || `Using team tool ${what}`);
    }
    if (/^(read|read_file|read_many_files|view|view_file)$/i.test(n)) return emit('📖', `Reading ${rel(file) || (input.paths || []).join(', ')}`);
    if (/^(write|write_file|write_to_file|create_file)$/i.test(n)) return emit('✍️', `Writing ${rel(file)}`);
    if (/^(edit|multiedit|replace|str_replace|apply_patch|edit_file|replace_file_content|multi_replace_file_content)$/i.test(n)) return emit('✏️', `Editing ${rel(file)}`);
    if (/^(bash|run_shell_command|run_command|shell|exec)$/i.test(n)) return emit('▶️', `Running: ${input.command || input.CommandLine || input.cmd || ''}`);
    if (/^(glob|list_directory|list_dir|ls|grep|grep_search|find_by_name|search_file_content|search|find)$/i.test(n))
      return emit('🔎', `Searching ${input.pattern || input.Pattern || input.query || input.Query || rel(input.path || input.SearchPath || input.DirectoryPath) || ''}`);
    if (/^(webfetch|web_fetch|read_url_content|browse|google_web_search|google_search|websearch|web_search)$/i.test(n))
      return emit('🌐', `Looking up ${input.url || input.Url || input.query || (input.queries || [])[0] || input.prompt || ''}`);
    if (/^(todowrite|write_todos|update_plan|update_steps)$/i.test(n)) return emit('📝', 'Updating its plan');
    if (/^(task|agent|invoke_subagent)$/i.test(n)) return emit('🧩', `Starting a sub-task: ${input.description || ''}`);
    emit('🔧', `Using ${n}${file ? ` on ${rel(file)}` : ''}`);
  }

  function event(o) {
    // ---------- Claude Code (stream-json) ----------
    if (o.type === 'system' && o.subtype === 'init') return emit('🚀', `Started${o.model ? ` (${o.model})` : ''}`);
    if (o.type === 'assistant' && Array.isArray(o.message?.content)) {
      for (const c of o.message.content) {
        if (c.type === 'tool_use') tool(c.name, c.input || {});
        else if (c.type === 'text') emit('💬', c.text);
        else if (c.type === 'thinking') emit('💭', 'Thinking…');
      }
      return;
    }
    if (o.type === 'user' && Array.isArray(o.message?.content)) {
      for (const c of o.message.content) if (c.type === 'tool_result' && c.is_error) emit('⚠️', `A step failed: ${typeof c.content === 'string' ? c.content : 'see log'}`);
      return;
    }
    if (o.type === 'result' && 'result' in o) return emit(o.is_error ? '⚠️' : '🏁', o.is_error ? `Stopped: ${o.result}` : 'Finished');

    // ---------- Codex (exec --json) ----------
    if (o.type === 'thread.started') return emit('🚀', 'Started');
    if ((o.type === 'item.started' || o.type === 'item.completed') && o.item) {
      const it = o.item;
      if (it.type === 'command_execution' && o.type === 'item.started') return emit('▶️', `Running: ${it.command}`);
      if (it.type === 'command_execution' && o.type === 'item.completed' && it.exit_code && it.exit_code !== 0) return emit('⚠️', `Command failed (exit ${it.exit_code}): ${it.command}`);
      if (it.type === 'file_change' && o.type === 'item.completed') return emit('✏️', `Editing ${(it.changes || []).map((c) => rel(c.path)).join(', ')}`);
      if (it.type === 'agent_message' && o.type === 'item.completed') return emit('💬', it.text);
      if (it.type === 'reasoning' && o.type === 'item.completed') return emit('💭', it.text ? `Thinking: ${it.text}` : 'Thinking…');
      if (it.type === 'mcp_tool_call' && o.type === 'item.started') return tool(it.tool || it.name, it.arguments || {});
      if (it.type === 'web_search' && o.type === 'item.started') return emit('🌐', `Searching the web: ${it.query || ''}`);
      if (it.type === 'todo_list' && o.type === 'item.started') return emit('📝', 'Making a plan');
      if (it.type === 'error') return emit('⚠️', it.message);
      return;
    }
    if (o.type === 'turn.completed') return emit('🏁', 'Finished');
    if (o.type === 'turn.failed' || o.type === 'error') return emit('⚠️', o.error?.message || o.message || 'Error');
    // older Codex event format
    if (o.msg) {
      const m = o.msg;
      if (m.type === 'exec_command_begin') return emit('▶️', `Running: ${[].concat(m.command || []).join(' ')}`);
      if (m.type === 'patch_apply_begin') return emit('✏️', `Editing ${Object.keys(m.changes || {}).map(rel).join(', ')}`);
      if (m.type === 'agent_message') return emit('💬', m.message);
      if (m.type === 'agent_reasoning') return emit('💭', `Thinking: ${m.text || ''}`);
      if (m.type === 'error') return emit('⚠️', m.message);
      return;
    }

    // ---------- Antigravity CLI / agy (stream-json) ----------
    if (o.event === 'init') return emit('🚀', `Started${o.init?.model ? ` (${o.init.model})` : ''}`);
    if (o.event === 'step_update' && o.step_update) {
      const su = o.step_update;
      if (su.step_type === 'agent_response') {
        geminiText += su.text_delta || '';
        if (su.state === 'DONE') flushGemini();
        return;
      }
      if (su.step_type === 'tool') {
        flushGemini();
        const key = `${su.step_index}:${su.tool_name || su.tool_info?.name || ''}`;
        if (!seenSteps.has(key)) {
          seenSteps.add(key);
          tool(su.tool_name || su.tool_info?.name || '', su.tool_info?.parameters || {});
        }
        if (su.state === 'DONE' && su.tool_info?.error) {
          emit('⚠️', `A step failed: ${su.tool_info.error.message || su.tool_info.error.type || 'error'}`);
        }
        return;
      }
      return;
    }
    if (o.event === 'result' && o.result) {
      flushGemini();
      const ok = o.result.status === 'SUCCESS';
      return emit(ok ? '🏁' : '⚠️', ok ? 'Finished' : `Stopped: ${o.result.error || o.result.status || 'error'}`);
    }

    // ---------- Legacy Gemini CLI (stream-json) ----------
    if (o.type === 'init') return emit('🚀', `Started${o.model ? ` (${o.model})` : ''}`);
    if (o.type === 'message' && o.role === 'assistant') {
      geminiText += o.content || '';
      if (!o.delta) flushGemini();
      return;
    }
    if (o.type === 'tool_use') {
      flushGemini();
      return tool(o.tool_name, o.parameters || {});
    }
    if (o.type === 'tool_result' && o.status === 'error') return emit('⚠️', `A step failed: ${o.error?.message || o.output || ''}`);
    if (o.type === 'result') {
      flushGemini();
      return emit(o.status === 'error' ? '⚠️' : '🏁', o.status === 'error' ? `Stopped: ${o.error?.message || 'error'}` : 'Finished');
    }
  }

  return {
    push(chunk) {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        if (line.startsWith('{')) {
          try {
            event(JSON.parse(line));
            continue;
          } catch {}
        }
        emit('·', line); // plain-text output
      }
    },
    end() {
      if (buf.trim()) this.push('\n');
      flushGemini();
    },
  };
}
