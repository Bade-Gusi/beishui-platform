/*
 * 本地联调脚本（仅开发用，不部署）
 * 同时提供：room 静态文件 + /ac/heartbeat + /ac/status + /ac/player + 开发用封禁接口
 * 运行：node mock-server.mjs [port]
 * 默认端口 8765，SharedKey 与客户端 config.json 默认值一致。
 *
 * 开发调试封禁（仅本脚本提供，Worker 版用 wrangler kv key put 写 ban:<steamId>）：
 *   curl -X POST http://127.0.0.1:8765/ac/dev/ban  -H "Content-Type: application/json" -d "{\"steamId\":\"7656119...\",\"reason\":\"使用第三方作弊软件\",\"until\":\"2027-01-01\"}"
 *   curl -X POST http://127.0.0.1:8765/ac/dev/unban -H "Content-Type: application/json" -d "{\"steamId\":\"7656119...\"}"
 *   不带 steamId 时对 clientId 生效。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOM = path.resolve(__dirname, '..', 'room');
const PORT = Number(process.argv[2] || 8765);
const SHARED_KEY = process.env.AC_SHARED_KEY || 'bsp-ac-demo-key-please-change';
const TTL_MS = 90_000;
const hb = new Map();   // clientId -> { at, ok, running, steamId, serverId, payload }
const bans = new Map(); // steamId or clientId -> { reason, until }
const challenges = new Map(); // clientId -> 上一跳下发的一次性挑战（防重放）

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.ico': 'image/x-icon', '.svg': 'image/svg+xml'
};
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, X-BSP-Client' };

function send(res, status, body, headers = {}) {
  res.writeHead(status, headers);
  res.end(body);
}
const sendJson = (res, status, data) => send(res, status, JSON.stringify(data), { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS });
const readBody = (req) => new Promise((resolve) => { let raw = ''; req.on('data', (c) => { raw += c; }); req.on('end', () => resolve(raw)); });
const clean = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');

function hmacHex(msg) {
  return crypto.createHmac('sha256', SHARED_KEY).update(msg).digest('hex');
}

function prune() {
  const now = Date.now();
  for (const [k, v] of hb) if (now - v.at * 1000 > TTL_MS) hb.delete(k);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'OPTIONS') return send(res, 204, '', CORS);

  if (url.pathname === '/ac/heartbeat' && req.method === 'POST') {
    const raw = await readBody(req);
    let p;
    try { p = JSON.parse(raw); } catch { return sendJson(res, 400, { ok: false, error: 'bad json' }); }
    const now = Math.floor(Date.now() / 1000);
    const ts = Number(p.timestamp);
    if (!p.clientId || !p.nonce || !p.signature || Math.abs(now - ts) > 120) return sendJson(res, 401, { ok: false, error: 'stale or bad fields' });
    const canonical = `${p.clientId}|${p.timestamp}|${p.nonce}|${p.cs2Running === true}|${p.modulesOk !== false}|${p.integrityOk !== false}`;
    if (hmacHex(canonical) !== String(p.signature).toLowerCase()) return sendJson(res, 401, { ok: false, error: 'bad signature' });

    const steamId = clean(p.steamId, 32);
    for (const key of [steamId, p.clientId]) {
      if (key && bans.has(key)) {
        const b = bans.get(key);
        console.log(`[hb] ${p.clientId} steam=${steamId || '-'} -> BANNED (${b.reason})`);
        return sendJson(res, 403, { ok: false, banned: true, reason: b.reason, until: b.until || '' });
      }
    }

    // 挑战-响应（防重放）：上一跳下发到 challenge 必须原样带回，成功后轮换
    const incoming = typeof p.challenge === 'string' ? p.challenge : '';
    const expected = challenges.get(p.clientId) || '';
    if (expected && incoming !== expected) {
      const fresh = crypto.randomBytes(16).toString('hex');
      challenges.set(p.clientId, fresh);
      return sendJson(res, 409, { ok: false, error: 'challenge mismatch', challenge: fresh });
    }
    const nextChallenge = crypto.randomBytes(16).toString('hex');
    challenges.set(p.clientId, nextChallenge);

    hb.set(p.clientId, {
      at: now,
      ok: p.modulesOk !== false && p.integrityOk !== false,
      running: p.cs2Running === true,
      steamId,
      serverId: clean(p.serverId, 48),
      payload: p
    });
    console.log(`[hb] ${p.clientId} steam=${steamId || '-'} server=${clean(p.serverId, 48) || '-'} cs2=${p.cs2Running === true} ok=${p.modulesOk !== false && p.integrityOk !== false} hash=${clean(p.clientHash, 12) || '-'}`);
    return sendJson(res, 200, { ok: true, next: 15, challenge: nextChallenge });
  }

  if (url.pathname === '/ac/status' && req.method === 'GET') {
    prune();
    let online = 0, healthy = 0, running = 0;
    const servers = {};
    for (const v of hb.values()) {
      online++; if (v.ok) healthy++; if (v.running) running++;
      if (v.serverId) {
        if (!servers[v.serverId]) servers[v.serverId] = { online: 0, healthy: 0 };
        servers[v.serverId].online++;
        if (v.ok) servers[v.serverId].healthy++;
      }
    }
    return sendJson(res, 200, { ok: true, online, healthy, running, servers, updatedAt: new Date().toISOString() });
  }

  if (url.pathname === '/ac/player' && req.method === 'GET') {
    prune();
    const steamId = url.searchParams.get('steamId') || '';
    for (const v of hb.values()) {
      if (v.steamId && v.steamId === steamId) return sendJson(res, 200, { ok: true, online: true, record: v.payload });
    }
    return sendJson(res, 200, { ok: true, online: false });
  }

  if (url.pathname === '/ac/dev/ban' && req.method === 'POST') {
    let p = {};
    try { p = JSON.parse(await readBody(req)); } catch { /* ignore */ }
    const key = clean(p.steamId, 32) || clean(p.clientId, 64);
    if (!key) return sendJson(res, 400, { ok: false, error: 'steamId or clientId required' });
    bans.set(key, { reason: clean(p.reason, 80) || '检测到违规行为', until: clean(p.until, 40) });
    console.log(`[dev] banned ${key}: ${bans.get(key).reason}`);
    return sendJson(res, 200, { ok: true, key, bans: Array.from(bans.keys()) });
  }

  if (url.pathname === '/ac/dev/unban' && req.method === 'POST') {
    let p = {};
    try { p = JSON.parse(await readBody(req)); } catch { /* ignore */ }
    const key = clean(p.steamId, 32) || clean(p.clientId, 64);
    if (!key) { bans.clear(); return sendJson(res, 200, { ok: true, cleared: true }); }
    bans.delete(key);
    return sendJson(res, 200, { ok: true, key });
  }

  // 静态文件
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.resolve(ROOM, '.' + rel);
  if (!file.startsWith(ROOM) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return send(res, 404, 'not found');
  let data = fs.readFileSync(file);
  if (rel === '/data/anticheat.json') {
    // 本地联调：把为空的心跳/状态地址指向本机服务
    const cfg = JSON.parse(data.toString('utf8'));
    if (!cfg.heartbeatUrl) cfg.heartbeatUrl = `http://127.0.0.1:${PORT}/ac/heartbeat`;
    if (!cfg.statusUrl) cfg.statusUrl = `http://127.0.0.1:${PORT}/ac/status`;
    data = Buffer.from(JSON.stringify(cfg, null, 2));
  }
  send(res, 200, data, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
});

server.listen(PORT, '127.0.0.1', () => console.log(`mock server: http://127.0.0.1:${PORT}/  (room + /ac/heartbeat + /ac/status + /ac/player + /ac/dev/ban)`));
