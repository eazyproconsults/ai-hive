// Phone / remote access: passcode + pairing-token authentication, signed cookies,
// LAN & Tailscale URL discovery, and brute-force rate limiting.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HIVE_HOME } from './home.js';

export const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const COOKIE_NAME = 'hive_session';
const REMOTE_FILE = () => path.join(HIVE_HOME, 'remote.json');
// Unambiguous alphabet for human-typed passcodes (no 0/O, 1/I/L)
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

function makePasscode() {
  const bytes = crypto.randomBytes(8);
  let out = '';
  for (let i = 0; i < 8; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

function makeToken() {
  // 16 bytes = 32 hex chars (128 bits of entropy), fits easily in a small QR code
  return crypto.randomBytes(16).toString('hex');
}

function writeRemoteFile(data) {
  fs.mkdirSync(HIVE_HOME, { recursive: true });
  const file = REMOTE_FILE();
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch {}
}

export function getRemoteConfig() {
  try {
    const j = JSON.parse(fs.readFileSync(REMOTE_FILE(), 'utf8'));
    if (j && typeof j.token === 'string' && typeof j.passcode === 'string') {
      return { enabled: !!j.enabled, token: j.token, passcode: j.passcode };
    }
  } catch {}
  return { enabled: false, token: null, passcode: null };
}

export function ensureRemoteSecrets(enabled) {
  const cur = getRemoteConfig();
  const next = {
    enabled: enabled ?? cur.enabled,
    token: cur.token || makeToken(),
    passcode: cur.passcode || makePasscode(),
  };
  writeRemoteFile(next);
  return next;
}

export function rotateRemoteSecrets() {
  const cur = getRemoteConfig();
  const next = { enabled: cur.enabled, token: makeToken(), passcode: makePasscode() };
  writeRemoteFile(next);
  return next;
}

// ---------------- request classification & auth ----------------

function isLoopbackAddr(addr) {
  const a = String(addr || '').replace(/^::ffff:/, '');
  return a === '127.0.0.1' || a === '::1';
}

/** True only for direct connections from this computer (not LAN, not reverse proxies like tailscale serve). */
export function isLocalRequest(req) {
  if (!isLoopbackAddr(req.socket?.remoteAddress)) return false;
  if (!LOCAL_HOST.test(req.headers.host || '')) return false;
  if (req.headers['x-forwarded-for'] || req.headers['x-forwarded-host'] || req.headers['forwarded']) return false;
  return true;
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (!ba.length || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function sessionDigest(cfg) {
  if (!cfg?.token) return '';
  return crypto.createHmac('sha256', cfg.token).update('hive-remote-session-v1').digest('hex');
}

function parseCookie(header, name) {
  for (const part of String(header || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return '';
}

export function isAuthorizedRemote(req, cfg) {
  if (!cfg?.enabled || !cfg.token) return false;
  const val = parseCookie(req.headers.cookie, COOKIE_NAME);
  return !!val && safeEqual(val, sessionDigest(cfg));
}

export function verifyPairingToken(input, cfg) {
  if (!cfg?.enabled || !cfg.token) return false;
  return safeEqual(String(input || '').trim(), cfg.token);
}

export function verifyPasscode(input, cfg) {
  if (!cfg?.enabled || !cfg.passcode) return false;
  const norm = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return safeEqual(norm(input), norm(cfg.passcode));
}

export function makeSessionCookie(cfg, req) {
  const secure = req?.headers?.['x-forwarded-proto'] === 'https' || req?.socket?.encrypted;
  return `${COOKIE_NAME}=${sessionDigest(cfg)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${secure ? '; Secure' : ''}`;
}

export function clearSessionCookie() {
  return `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
}

// Per-IP brute-force guard for passcode attempts (10 failures per 5 minutes).
const failures = new Map();
export function clientKey(req) {
  const addr = req.socket?.remoteAddress || 'unknown';
  // Only trust a forwarded address from a proxy on this computer (e.g. tailscale serve). A device on the
  // network could otherwise send a different made-up address with each guess and never be rate limited.
  if (!isLoopbackAddr(addr)) return addr;
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',').pop().trim();
  return fwd || addr;
}
export function isRateLimited(req) {
  const now = Date.now();
  const list = (failures.get(clientKey(req)) || []).filter((t) => now - t < 5 * 60000);
  failures.set(clientKey(req), list);
  return list.length >= 10;
}
export function noteAuthFailure(req) {
  const key = clientKey(req);
  const now = Date.now();
  const list = (failures.get(key) || []).filter((t) => now - t < 5 * 60000);
  list.push(now);
  failures.set(key, list);
}
export function clearAuthFailures(req) {
  failures.delete(clientKey(req));
}

// ---------------- LAN & Tailscale URL discovery ----------------

function isTailscaleIp(ip) {
  const [a, b] = ip.split('.').map(Number);
  return a === 100 && b >= 64 && b <= 127;
}

const VIRTUAL_IFACE = /^(vethernet|docker|br-|veth|vmnet|vboxnet|virbr|wsl|hyper-v|loopback)/i;

export function networkAddresses(port, ifaces = os.networkInterfaces()) {
  const found = [];
  for (const [iface, list] of Object.entries(ifaces || {})) {
    for (const info of list || []) {
      if (info.family !== 'IPv4' || info.internal) continue;
      const ip = info.address;
      if (ip.startsWith('169.254.')) continue; // link-local fallback
      const tailscale = isTailscaleIp(ip) || /tailscale/i.test(iface);
      const virtual = !tailscale && VIRTUAL_IFACE.test(iface);
      const kind = tailscale ? 'tailscale' : virtual ? 'virtual' : 'wifi';
      const label = tailscale ? 'Tailscale (works anywhere)' : virtual ? `${iface}` : `Same Wi-Fi (${iface})`;
      found.push({
        ip,
        iface,
        kind,
        label,
        url: `http://${ip}:${port}`,
        priority: kind === 'wifi' ? 0 : kind === 'tailscale' ? 1 : 2,
      });
    }
  }
  found.sort((a, b) => a.priority - b.priority || a.ip.localeCompare(b.ip));
  // Deduplicate by IP
  const seen = new Set();
  return found.filter((x) => !seen.has(x.ip) && seen.add(x.ip)).map(({ priority, ...rest }) => rest);
}

// ---------------- remote unlock page ----------------

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function loginPageHtml(error = '') {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Unlock Hive</title>
<style>
  :root { --bg: #f6f5f1; --panel: #ffffff; --ink: #1c1b19; --muted: #6d6b65; --line: #e5e2da; --accent: #e8a33d; --bad: #b83b3b; --bad-bg: #f9e6e6; }
  @media (prefers-color-scheme: dark) { :root { --bg: #141413; --panel: #1d1d1b; --ink: #ecebe6; --muted: #9b988f; --line: #31302c; --bad-bg: #351f1f; } }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100dvh; display: grid; place-items: center; background: var(--bg); color: var(--ink); font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; padding: max(20px, env(safe-area-inset-top)) max(20px, env(safe-area-inset-right)) max(20px, env(safe-area-inset-bottom)) max(20px, env(safe-area-inset-left)); }
  .box { width: min(380px, 100%); background: var(--panel); border: 1px solid var(--line); border-radius: 16px; padding: 26px 24px; box-shadow: 0 8px 30px rgba(0,0,0,.08); }
  .logo { display: flex; align-items: center; gap: 10px; font-weight: 700; font-size: 20px; margin-bottom: 6px; }
  h1 { font-size: 20px; margin: 0 0 6px; text-wrap: balance; }
  p { margin: 0 0 18px; color: var(--muted); font-size: 14px; text-wrap: pretty; }
  label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 6px; }
  input { width: 100%; min-height: 48px; padding: 10px 14px; border: 1px solid var(--line); border-radius: 10px; background: var(--panel); color: var(--ink); font: 600 18px/1.2 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; letter-spacing: 2px; text-align: center; text-transform: uppercase; outline: none; }
  input:focus { border-color: var(--accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 24%, transparent); }
  button { width: 100%; min-height: 48px; margin-top: 14px; border: 0; border-radius: 10px; background: var(--ink); color: var(--panel); font: 600 16px/1 system-ui, sans-serif; cursor: pointer; }
  button:disabled { opacity: .6; }
  .err { margin-top: 12px; padding: 10px 12px; border-radius: 10px; background: var(--bad-bg); color: var(--bad); font-size: 13.5px; }
</style>
</head>
<body>
  <main class="box">
    <div class="logo"><svg width="24" height="24" viewBox="0 0 32 32" aria-hidden="true"><path d="M16 2l12 7v14l-12 7-12-7V9z" fill="#e8a33d"/><path d="M16 9l6 3.5v7L16 23l-6-3.5v-7z" fill="#fff" opacity=".85"/></svg>Hive</div>
    <h1>Enter your passcode</h1>
    <p>Open <b>Settings → Phone access</b> on your computer to view the passcode or scan the QR code.</p>
    <form id="f">
      <label for="code">Passcode</label>
      <input id="code" name="passcode" placeholder="XXXX-XXXX" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" required autofocus>
      <button id="btn" type="submit">Unlock Hive</button>
      <div id="err" class="err"${error ? '' : ' hidden'}>${esc(error)}</div>
    </form>
  </main>
<script>
const f = document.getElementById('f'), code = document.getElementById('code'), err = document.getElementById('err'), btn = document.getElementById('btn');
f.addEventListener('submit', async (e) => {
  e.preventDefault();
  btn.disabled = true; err.hidden = true;
  try {
    const r = await fetch('/api/remote/auth', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hive': '1' }, body: JSON.stringify({ passcode: code.value }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'Wrong passcode');
    location.replace('/');
  } catch (ex) {
    err.textContent = ex.message; err.hidden = false; btn.disabled = false; code.select();
  }
});
</script>
</body>
</html>`;
}
