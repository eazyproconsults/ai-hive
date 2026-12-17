// Run a command as if in a real terminal. The CLIs' sign-in flows only print their
// sign-in link (and accept a pasted code) when attached to a terminal.
//   Windows:     node-pty (ships prebuilt binaries)
//   macOS/Linux: the built-in `script` command
//   fallback:    plain pipes
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let nodePty = null;
if (process.platform === 'win32') {
  try {
    nodePty = require('node-pty');
  } catch {}
}

const hasScript = process.platform !== 'win32' && spawnSync('sh', ['-c', 'command -v script'], { encoding: 'utf8' }).status === 0;
// Stop a process and everything it started (the terminal wrapper and the CLI inside it).
export function killTree(pid) {
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' }).on('error', () => {});
    return;
  }
  const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' });
  const kids = new Map();
  for (const line of (r.stdout || '').trim().split('\n')) {
    const [c, p] = line.trim().split(/\s+/).map(Number);
    if (!kids.has(p)) kids.set(p, []);
    kids.get(p).push(c);
  }
  const all = [];
  const walk = (p) => (kids.get(p) || []).forEach((c) => (all.push(c), walk(c)));
  walk(pid);
  for (const p of [...all.reverse(), pid]) {
    try {
      process.kill(p, 'SIGTERM');
    } catch {}
  }
}

const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

export function stripAnsi(s) {
  return String(s)
    .replace(/\x1b\]8;[^\x07\x1b]*(\x07|\x1b\\)/g, '') // hyperlinks
    .replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g, '') // other OSC
    .replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, '') // CSI
    .replace(/\x1b[()][A-Z0-9]/g, '')
    .replace(/\x1b[=>78DEHMc]/g, '')
    .replace(/\r(?!\n)/g, '\n')
    .replace(/\r/g, '');
}

/** Returns { write(text), kill(), onData(fn), onExit(fn), mode } */
export function openTerminal(command, args = [], { cwd, env, useCmd } = {}) {
  const dataFns = [];
  const exitFns = [];
  let exited = false;
  const emitData = (d) => dataFns.forEach((f) => f(String(d)));
  const emitExit = (code) => {
    if (exited) return;
    exited = true;
    exitFns.forEach((f) => f(code));
  };
  const termEnv = { ...process.env, ...env, TERM: 'xterm-256color', COLUMNS: '1000', LINES: '50' };
  const viaCmd = useCmd ?? (process.platform === 'win32' && !/\.exe$/i.test(command));

  if (nodePty) {
    try {
      const [file, argv] = viaCmd ? ['cmd.exe', ['/c', command, ...args]] : [command, args];
      const p = nodePty.spawn(file, argv, { name: 'xterm-256color', cols: 1000, rows: 50, cwd, env: termEnv });
      p.onData(emitData);
      p.onExit(({ exitCode }) => emitExit(exitCode));
      return { mode: 'node-pty', write: (t) => p.write(t), kill: () => killTree(p.pid), onData: (f) => dataFns.push(f), onExit: (f) => exitFns.push(f) };
    } catch {}
  }

  let child;
  let mode;
  if (hasScript) {
    const inner = `stty cols 1000 rows 50 2>/dev/null; exec ${[command, ...args].map(q).join(' ')}`;
    child =
      process.platform === 'darwin'
        ? spawn('script', ['-q', '/dev/null', 'sh', '-c', inner], { cwd, env: termEnv })
        : spawn('script', ['-qfec', `sh -c ${q(inner)}`, '/dev/null'], { cwd, env: termEnv });
    mode = 'script';
  } else {
    child = spawn(command, args, { cwd, env: termEnv, shell: viaCmd });
    mode = 'pipe';
  }
  child.stdout.on('data', emitData);
  child.stderr.on('data', emitData);
  child.on('error', (e) => {
    emitData(`\n${e.code === 'ENOENT' ? `"${command}" is not installed` : e.message}\n`);
    emitExit(127);
  });
  child.on('close', (code) => emitExit(code ?? 1));
  child.stdin.on('error', () => {});
  return {
    mode,
    write: (t) => child.stdin.write(mode === 'pipe' ? t.replace(/\r$/, '\n') : t),
    // stop the whole process group: the wrapper and the CLI inside it
    kill: () => killTree(child.pid),
    onData: (f) => dataFns.push(f),
    onExit: (f) => exitFns.push(f),
  };
}
