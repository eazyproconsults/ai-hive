// Turn a folder into a Hive project: .hive/ (tasks + memory) and MCP wiring for all three AIs.
import fs from 'node:fs';
import path from 'node:path';
import { defaultConfig, writeMcpConfig, writeAgyMcpConfig, HIVE_BIN } from './agents.js';
import { registerProject } from './home.js';

export function initProject(dir, name) {
  const root = path.resolve(dir);
  fs.mkdirSync(root, { recursive: true });
  const hive = path.join(root, '.hive');
  fs.mkdirSync(hive, { recursive: true });
  const cfgPath = path.join(hive, 'config.json');
  if (!fs.existsSync(cfgPath)) fs.writeFileSync(cfgPath, JSON.stringify(defaultConfig(), null, 2));
  writeMcpConfig(hive);
  writeAgyMcpConfig(root, hive);

  // Legacy Gemini CLI reads project MCP servers from .gemini/settings.json
  const gset = path.join(root, '.gemini', 'settings.json');
  fs.mkdirSync(path.dirname(gset), { recursive: true });
  let g = {};
  try {
    g = JSON.parse(fs.readFileSync(gset, 'utf8'));
  } catch {}
  g.mcpServers = { ...(g.mcpServers || {}), hive: { command: 'node', args: [HIVE_BIN, 'mcp'], env: { HIVE_DIR: hive }, trust: true } };
  fs.writeFileSync(gset, JSON.stringify(g, null, 2));

  const gi = path.join(root, '.gitignore');
  const ignore = fs.existsSync(gi) ? fs.readFileSync(gi, 'utf8') : '';
  if (!ignore.includes('.hive/runs')) fs.appendFileSync(gi, `${ignore && !ignore.endsWith('\n') ? '\n' : ''}.hive/runs/\n.hive/.lock\n`);

  return registerProject(root, name);
}
