/* 奇遇记 · 云端服务
 *  - 静态页：/  /player.html  /creator.html（来自 public/）
 *  - 接口： GET  /api/scripts        → { scripts, gone, v }        （玩家端也要读，不登录）
 *           POST /api/scripts        ← { scripts, gone }  → { ok, v }   （创作者写，必须登录，否则 401）
 *           GET  /api/me             → { user:{handle,sub} } | { user:null }
 *  - Semi 登录（OAuth2 授权码 + PKCE S256）：
 *           GET  /auth/semi/start?to=/creator.html
 *           GET  /auth/semi/callback
 *           POST /auth/logout
 *  数据落在 data/：scripts.json（剧本）、sessions.json（登录会话）、semi.json（Semi 应用凭证，服务端专用）
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PUB = path.join(__dirname, 'public');
const DATA = path.join(__dirname, 'data');
const FILE = path.join(DATA, 'scripts.json');
const SESS_FILE = path.join(DATA, 'sessions.json');
const SEMI_FILE = path.join(DATA, 'semi.json');
const MAX_BODY = 20 * 1024 * 1024;

function readJson(file, fb) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fb; }
}
function writeJson(file, obj) {
  fs.mkdirSync(DATA, { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, file);
}

let state = (() => { const d = readJson(FILE, null); return (d && Array.isArray(d.scripts)) ? d : { scripts: [], gone: [], v: 0 }; })();
function save() { writeJson(FILE, state); }

/* ===== Semi OAuth 配置 ===== */
const semiCfg = readJson(SEMI_FILE, {});
const SEMI = {
  clientId: process.env.SEMI_CLIENT_ID || semiCfg.client_id || '',
  clientSecret: process.env.SEMI_CLIENT_SECRET || semiCfg.client_secret || '',
  redirectUri: process.env.SEMI_REDIRECT_URI || semiCfg.redirect_uri || '',
  frontend: process.env.SEMI_FRONTEND_URL || 'https://www.semi.im',
  issuer: process.env.SEMI_ISSUER || 'https://api.semi.im',
  scope: 'openid profile',
  /* 创作者端超级密码：内部人员使用，放在 data/semi.json 的 creator_password */
  creatorPassword: process.env.CREATOR_PASSWORD || semiCfg.creator_password || '',
};
const SEMI_ENABLED = Boolean(SEMI.clientId && SEMI.clientSecret && SEMI.redirectUri);
/* 本地 http 调试时设 COOKIE_INSECURE=1，否则 cookie 带 Secure */
const SECURE = process.env.COOKIE_INSECURE ? '' : '; Secure';
const SESSION_TTL = 7 * 24 * 3600 * 1000;   // 7 天
const ATTEMPT_TTL = 10 * 60 * 1000;         // 10 分钟

/* ===== 玩家数据：每个登录玩家一份进度 { sub: { handle, firstAt, lastAt, device, progress: { key: {...} } } } ===== */
const PLAYERS_FILE = path.join(DATA, 'players.json');
let players = readJson(PLAYERS_FILE, {});
let playersTimer = null;
function savePlayers() {
  clearTimeout(playersTimer);
  playersTimer = setTimeout(() => writeJson(PLAYERS_FILE, players), 300);
}
/* 单个剧本进度允许写入的字段 */
const PROGRESS_FIELDS = ['title', 'mode', 'ids', 'ch', 'done', 'hints', 'answers', 'used', 'startedAt', 'lastAt', 'finishedAt', 'total', 'device'];
function clampProgress(p) {
  const o = {};
  for (const k of PROGRESS_FIELDS) {
    if (p[k] === undefined) continue;
    const v = p[k];
    if (k === 'done' || k === 'hints' || k === 'ids') { if (Array.isArray(v) && v.length <= 200) o[k] = v.slice(0, 200).map(x => (typeof x === 'boolean' || typeof x === 'number') ? x : String(x).slice(0, 40)); }
    else if (k === 'answers') { if (v && typeof v === 'object') { const a = {}; for (const kk of Object.keys(v).slice(0, 200)) a[kk] = String(v[kk]).slice(0, 500); o[k] = a; } }
    else if (k === 'title' || k === 'mode' || k === 'device') { if (typeof v === 'string') o[k] = v.slice(0, 80); }
    else if (typeof v === 'number' && isFinite(v)) o[k] = v;
  }
  return o;
}

/* ===== 会话：持久化，发布重启后不用重新登录 ===== */
let sessions = readJson(SESS_FILE, {});      // { id: { sub, handle, expires } }
let sessTimer = null;
function saveSessions() {
  clearTimeout(sessTimer);
  sessTimer = setTimeout(() => writeJson(SESS_FILE, sessions), 300);
}
function sweepSessions() {
  const now = Date.now(); let ch = false;
  for (const k of Object.keys(sessions)) if (!sessions[k] || sessions[k].expires <= now) { delete sessions[k]; ch = true; }
  if (ch) saveSessions();
}
sweepSessions();
setInterval(sweepSessions, 10 * 60 * 1000).unref();

/* 登录尝试：浏览器 ↔ state/verifier，内存保存即可 */
const attempts = new Map();

function parseCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach(p => { const i = p.indexOf('='); if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); });
  return out;
}
function cookie(name, val, maxAge) {
  return `${name}=${encodeURIComponent(val)}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${SECURE}`;
}
function getSession(req) {
  const s = sessions[parseCookies(req)['qyj_session']];
  return (s && s.expires > Date.now()) ? s : null;
}
function redirect(res, location, cookies) {
  res.writeHead(303, Object.assign({ location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }, cookies ? { 'set-cookie': cookies } : {}));
  res.end();
}
/* 只允许站内路径；Semi 回调只回玩家端（创作者端用超级密码，不走 Semi） */
function safeTo(to, fb) {
  const ok = typeof to === 'string' && to.startsWith('/') && !to.startsWith('//') && !to.includes('\\') && !to.includes('creator');
  return ok ? to : fb;
}
function page(res, code, title, body, link) {
  const html = `<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{margin:0;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;background:#0d0b09;color:#e8dcc4;font-family:system-ui,-apple-system,"PingFang SC","Noto Sans SC",sans-serif;text-align:center;padding:24px}
h1{font-size:22px;letter-spacing:4px;margin:0;color:#d4a24e}p{margin:0;color:#9a8d78;font-size:14px;line-height:1.8}a{color:#d4a24e;border:1px solid #7a5f2a;border-radius:99px;padding:10px 22px;text-decoration:none;font-size:14px}</style></head>
<body><h1>遇 · 奇遇记</h1><p>${body}</p>${link}</body></html>`;
  res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(html);
}
const BACK = '<a href="/creator.html">返回创作者端</a>';

async function semiStart(req, res, u) {
  const to = safeTo(u.searchParams.get('to'), '/player.html');
  if (!SEMI_ENABLED) return page(res, 503, '登录尚未配置', 'Semi 登录还没有配置凭证（data/semi.json）。', BACK);
  const browser = crypto.randomBytes(32).toString('base64url');
  const state = crypto.randomBytes(32).toString('base64url');
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  attempts.set(browser, { state, verifier, to, expires: Date.now() + ATTEMPT_TTL });
  if (attempts.size > 500) for (const [k, v] of attempts) if (v.expires <= Date.now()) attempts.delete(k);
  const target = new URL('/oauth/authorize', SEMI.frontend);
  target.search = new URLSearchParams({
    client_id: SEMI.clientId, redirect_uri: SEMI.redirectUri, response_type: 'code',
    scope: SEMI.scope, state, code_challenge_method: 'S256', code_challenge: challenge,
  }).toString();
  redirect(res, target.href, [cookie('qyj_attempt', browser, ATTEMPT_TTL / 1000)]);
}

async function semiCallback(req, res, u) {
  const browser = parseCookies(req)['qyj_attempt'];
  const attempt = attempts.get(browser);
  attempts.delete(browser);
  const clearAttempt = cookie('qyj_attempt', '', 0);
  if (!attempt || attempt.expires <= Date.now() || u.searchParams.getAll('state').length !== 1 || u.searchParams.get('state') !== attempt.state) {
    return redirect(res, '/player.html?login=expired', [clearAttempt]);
  }
  if (u.searchParams.has('error') || u.searchParams.getAll('code').length !== 1 || !u.searchParams.get('code')) {
    return redirect(res, '/player.html?login=denied', [clearAttempt]);
  }
  try {
    const opts = { redirect: 'error', signal: AbortSignal.timeout(10000) };
    const tr = await fetch(new URL('/oauth/token', SEMI.issuer), Object.assign({}, opts, {
      method: 'POST',
      body: new URLSearchParams({ grant_type: 'authorization_code', client_id: SEMI.clientId, client_secret: SEMI.clientSecret, code: u.searchParams.get('code'), code_verifier: attempt.verifier, redirect_uri: SEMI.redirectUri }),
    }));
    if (!tr.ok) throw new Error('token ' + tr.status);
    const token = await tr.json();
    if (token.token_type !== 'Bearer' || typeof token.access_token !== 'string' || !token.access_token) throw new Error('bad token');
    const ir = await fetch(new URL('/oauth/userinfo', SEMI.issuer), Object.assign({}, opts, { headers: { authorization: 'Bearer ' + token.access_token } }));
    if (!ir.ok) throw new Error('userinfo ' + ir.status);
    const user = await ir.json();
    const sub = typeof user.sub === 'string' ? user.sub.trim() : Number.isSafeInteger(user.sub) ? String(user.sub) : '';
    if (!sub) throw new Error('no sub');
    const id = crypto.randomBytes(32).toString('base64url');
    /* 同一 Semi 账号重复登录：复用旧会话条目，避免堆积 */
    for (const k of Object.keys(sessions)) if (sessions[k].sub === sub) delete sessions[k];
    sessions[id] = { role: 'player', sub, handle: (typeof user.handle === 'string' && user.handle) || '', expires: Date.now() + SESSION_TTL };
    players[sub] = players[sub] || { firstAt: Date.now() };
    players[sub].handle = sessions[id].handle; players[sub].lastAt = Date.now(); savePlayers();
    saveSessions();
    console.log('semi login ok', sub, user.handle || '');
    redirect(res, attempt.to, [clearAttempt, cookie('qyj_session', id, SESSION_TTL / 1000)]);
  } catch (e) {
    console.error('semi login failed:', e.message);
    redirect(res, '/player.html?login=failed', [clearAttempt]);
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > MAX_BODY) { reject(new Error('too large')); req.destroy(); return; } chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};

function json(res, code, obj) {
  const b = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(b),
  });
  res.end(b);
}

function staticFile(req, res, urlPath) {
  let p = urlPath === '/' ? '/index.html' : urlPath;
  const full = path.normalize(path.join(PUB, p));
  if (!full.startsWith(PUB)) { res.writeHead(403); return res.end(); }
  fs.readFile(full, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Not found'); }
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(full).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'Content-Length': buf.length,
    });
    res.end(buf);
  });
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const p = u.pathname;
  try {
    /* ===== 登录：玩家走 Semi；创作者走超级密码 ===== */
    if (p === '/auth/semi/start' && req.method === 'GET') return await semiStart(req, res, u);
    if (p === '/auth/semi/callback' && req.method === 'GET') return await semiCallback(req, res, u);
    if (p === '/auth/creator-login' && req.method === 'POST') {
      let d = {};
      try { d = JSON.parse(await readBody(req)); } catch (e) {}
      const pw = typeof d.password === 'string' ? d.password : '';
      if (!SEMI.creatorPassword || pw !== SEMI.creatorPassword) return json(res, 401, { ok: false, error: '密码不对' });
      const id = crypto.randomBytes(32).toString('base64url');
      sessions[id] = { role: 'creator', sub: 'creator', handle: '内部账号', expires: Date.now() + SESSION_TTL };
      saveSessions();
      res.setHeader('set-cookie', cookie('qyj_session', id, SESSION_TTL / 1000));
      return json(res, 200, { ok: true, user: { handle: '内部账号', sub: 'creator', role: 'creator' } });
    }
    if (p === '/auth/logout' && req.method === 'POST') {
      const id = parseCookies(req)['qyj_session'];
      if (id && sessions[id]) { delete sessions[id]; saveSessions(); }
      return redirect(res, '/player.html', [cookie('qyj_session', '', 0)]);
    }
    if (p === '/api/me' && req.method === 'GET') {
      const s = getSession(req);
      return json(res, 200, { ok: true, user: s ? { handle: s.handle, sub: s.sub, role: s.role || 'player' } : null, semi: SEMI_ENABLED });
    }
    /* ===== 玩家进度：只能读写自己的 ===== */
    if (p === '/api/progress' && req.method === 'GET') {
      const s = getSession(req);
      if (!s) return json(res, 401, { ok: false, error: 'unauthorized' });
      const pl = players[s.sub] || {};
      return json(res, 200, { ok: true, progress: pl.progress || {} });
    }
    if (p === '/api/progress' && req.method === 'POST') {
      const s = getSession(req);
      if (!s) return json(res, 401, { ok: false, error: 'unauthorized' });
      let d = {};
      try { d = JSON.parse(await readBody(req)); } catch (e) { return json(res, 400, { ok: false, error: 'bad json' }); }
      const key = typeof d.key === 'string' ? d.key.replace(/[^\w.:\-]/g, '').slice(0, 80) : '';
      if (!key) return json(res, 400, { ok: false, error: 'bad key' });
      const pl = players[s.sub] = players[s.sub] || { firstAt: Date.now() };
      pl.handle = s.handle; pl.lastAt = Date.now();
      if (typeof d.device === 'string') pl.device = d.device.slice(0, 20);
      pl.progress = pl.progress || {};
      const prev = pl.progress[key] || {};
      const patch = clampProgress(d.patch || {});
      /* ===== V2 进度保护：非显式重置（reset:true）的写入，进度只进不退 =====
         背景：页面重开竞态期玩家误点"开始"会把云端存档清零（实测丢过 16 关档）。
         规则：
           1) 归零型写入（第0关、零进度）→ 直接保留旧档
           2) 其余写入 → done 按位只增不减，ch 不倒退，finishedAt 不丢
           3) 玩家显式"从头开始 / 再玩一次"（reset:true）→ 允许正常清档重记 */
      const explicitReset = d.reset === true;
      if (!explicitReset) {
        const zeroWipe = Array.isArray(patch.done) && patch.done.length > 1 && patch.done.every(x => !x) && (patch.ch || 0) === 0;
        const hasReal = (Array.isArray(prev.done) && prev.done.some(Boolean)) || (prev.ch || 0) > 0;
        if (zeroWipe && hasReal) return json(res, 200, { ok: true, progress: prev, protected: true });
        if (Array.isArray(patch.done) && Array.isArray(prev.done)) {
          const len = Math.max(patch.done.length, prev.done.length);
          const merged = new Array(len);
          for (let i = 0; i < len; i++) merged[i] = patch.done[i] === true || prev.done[i] === true;
          patch.done = merged;
        }
        if (hasReal && (patch.ch || 0) < (prev.ch || 0)) patch.ch = prev.ch;
      }
      if (prev.finishedAt && !explicitReset) patch.finishedAt = prev.finishedAt;
      if (patch.done) { for (let i = 0; i < patch.done.length; i++) if (patch.done[i] && prev.done && prev.done[i]) patch.done[i] = true; }
      if (patch.hints && prev.hints) { for (let i = 0; i < patch.hints.length; i++) if (prev.hints[i] != null && patch.hints[i] == null) patch.hints[i] = prev.hints[i]; }
      if (!patch.startedAt && prev.startedAt) patch.startedAt = prev.startedAt;
      pl.progress[key] = Object.assign({}, prev, patch);
      savePlayers();
      return json(res, 200, { ok: true, progress: pl.progress[key] });
    }
    /* ===== 剧本库：只有创作者会话能写 ===== */
    if (p === '/api/scripts') {
      if (req.method === 'GET') return json(res, 200, state);
      if (req.method === 'POST') {
        const s = getSession(req);
        if (!s || s.role !== 'creator') return json(res, 401, { ok: false, error: 'unauthorized' });
        const body = await readBody(req);
        try {
          const d = JSON.parse(body);
          if (!Array.isArray(d.scripts)) throw new Error('bad');
          state = { scripts: d.scripts, gone: Array.isArray(d.gone) ? d.gone : [], v: (state.v || 0) + 1 };
          save();
          json(res, 200, { ok: true, v: state.v });
        } catch (e) { json(res, 400, { ok: false, error: 'bad json' }); }
        return;
      }
      res.writeHead(405); return res.end();
    }
    if (p === '/api/ping') return json(res, 200, { v: state.v, ver: VERSION, t: Date.now() });
    if (p.startsWith('/api/') || p.startsWith('/auth/')) { res.writeHead(404); return res.end(); }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    staticFile(req, res, p);
  } catch (e) {
    console.error('server error:', e.message);
    if (!res.headersSent) json(res, 500, { ok: false, error: 'server error' }); else res.end();
  }
});

const PORT = process.env.PORT || 3000;
const VERSION = 'V2';   // 内部版本号：与 docs/版本记录.md、git tag 对应，/api/ping 可查
server.listen(PORT, '0.0.0.0', () => console.log('qiyuji cloud on :' + PORT, 'ver', VERSION, 'semi login', SEMI_ENABLED ? 'enabled' : 'NOT configured'));
