// Files in a project: what each AI run created or changed, opening files on your
// computer, previews, and uploads. Everything stays inside the project folder.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const SKIP = new Set(['.git', 'node_modules', '.hive', '.agents', '.gemini', '.claude', '.codex', '.venv', 'venv', '__pycache__', '.next', '.cache']);
const MAX_FILES = 50000;

/** Map of relative path -> "size:mtime" for every file in the project (skipping tool folders). */
export function snapshot(root) {
  const out = new Map();
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.size >= MAX_FILES) return;
      if (SKIP.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) {
        try {
          const st = fs.statSync(full);
          out.set(path.relative(root, full).split(path.sep).join('/'), `${st.size}:${Math.round(st.mtimeMs)}`);
        } catch {}
      }
    }
  };
  walk(root);
  return out;
}

export function diff(before, after) {
  const created = [];
  const modified = [];
  const deleted = [];
  for (const [p, v] of after) {
    if (!before.has(p)) created.push(p);
    else if (before.get(p) !== v) modified.push(p);
  }
  for (const p of before.keys()) if (!after.has(p)) deleted.push(p);
  const sort = (a) => a.sort().slice(0, 200);
  return { created: sort(created), modified: sort(modified), deleted: sort(deleted) };
}

/** Resolve a project-relative path, refusing anything outside the project. */
export function safePath(root, rel) {
  const full = path.resolve(root, String(rel || '').replace(/^[/\\]+/, ''));
  const r = path.relative(root, full);
  if (r.startsWith('..') || path.isAbsolute(r)) throw Object.assign(new Error('That file is outside the project folder'), { status: 403 });
  return full;
}

const TYPES = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.m4v': 'video/mp4', '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg',
  '.pdf': 'application/pdf', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.json': 'text/plain; charset=utf-8',
  '.html': 'text/plain; charset=utf-8', '.css': 'text/plain; charset=utf-8', '.js': 'text/plain; charset=utf-8', '.csv': 'text/plain; charset=utf-8',
};
export const contentType = (p) => TYPES[path.extname(p).toLowerCase()] || 'application/octet-stream';

/** Stream a file to an HTTP response, with byte ranges so videos can be scrubbed. */
export function sendFile(req, res, full) {
  const st = fs.statSync(full);
  if (!st.isFile()) throw Object.assign(new Error('Not a file'), { status: 404 });
  const headers = {
    'content-type': contentType(full),
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
    // never let a project file run as a page on this server
    'content-security-policy': "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'",
    'x-content-type-options': 'nosniff',
  };
  const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
  if (m && st.size > 0) {
    let start = m[1] ? Number(m[1]) : st.size - Number(m[2]);
    let end = m[1] && m[2] ? Number(m[2]) : st.size - 1;
    start = Math.max(0, start);
    end = Math.min(end, st.size - 1);
    if (start > end) {
      res.writeHead(416, { 'content-range': `bytes */${st.size}` });
      return res.end();
    }
    res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${st.size}`, 'content-length': end - start + 1 });
    return fs.createReadStream(full, { start, end }).pipe(res);
  }
  res.writeHead(200, { ...headers, 'content-length': st.size });
  fs.createReadStream(full).pipe(res);
}

/** Open a file with its usual app, or show it in Finder / File Explorer. */
export function openOnComputer(full, { reveal = false } = {}) {
  if (process.env.HIVE_NO_OPEN) return;
  let cmd;
  let args;
  if (process.platform === 'darwin') [cmd, args] = ['open', reveal ? ['-R', full] : [full]];
  else if (process.platform === 'win32') [cmd, args] = reveal ? ['explorer', [`/select,${full}`]] : ['cmd', ['/c', 'start', '', full]];
  else [cmd, args] = ['xdg-open', [reveal && !fs.statSync(full).isDirectory() ? path.dirname(full) : full]];
  spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}

/** Save an upload (streamed) into <project>/uploads/, never overwriting. Returns the relative path. */
export function saveUpload(req, root, name, maxBytes = 4 * 1024 ** 3) {
  const clean = path.basename(String(name || 'file')).replace(/[^\w.\- ()]+/g, '_').slice(0, 120) || 'file';
  const dir = path.join(root, 'uploads');
  fs.mkdirSync(dir, { recursive: true });
  const ext = path.extname(clean);
  const base = clean.slice(0, clean.length - ext.length);
  let target = path.join(dir, clean);
  for (let i = 2; fs.existsSync(target); i++) target = path.join(dir, `${base} (${i})${ext}`);
  return new Promise((resolve, reject) => {
    let size = 0;
    const out = fs.createWriteStream(target);
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) {
        req.destroy();
        out.destroy();
        fs.rmSync(target, { force: true });
        reject(Object.assign(new Error('File is too large (max 4 GB)'), { status: 413 }));
      }
    });
    req.pipe(out);
    out.on('finish', () => resolve({ path: path.relative(root, target).split(path.sep).join('/'), size }));
    out.on('error', reject);
  });
}
