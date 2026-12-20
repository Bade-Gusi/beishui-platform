/*
 * 背水反作弊 · 心跳接收端（Cloudflare Worker）
 * ------------------------------------------------------------
 * POST /ac/heartbeat       接收客户端心跳（HMAC-SHA256 验签），写入 KV，90 秒过期
 * GET  /ac/status          全站在线守护人数 + 各服务器分布，供进服大厅读取
 * GET  /ac/player?steamId= 查询某个 SteamID 最近一次心跳（供游戏服插件/管理端核对）
 * GET  /ac/bans            查看封禁列表（调试/管理用；正式环境建议加保护）
 *
 * 环境变量 / 绑定：
 *   AC_SHARED_KEY  共享密钥（wrangler secret put AC_SHARED_KEY），与客户端 config.json 的 SharedKey 一致
 *   AC_KV          KV 命名空间（wrangler.toml 里配置）
 *
 * 封禁：在 AC_KV 写入 key = ban:<steamId> 或 ban:<clientId>，值为 JSON：
 *   {"reason":"使用第三方作弊软件","until":"2027-01-01"}   （until 可省略）
 *   命中封禁的心跳请求返回 403 {"ok":false,"banned":true,"reason":"...","until":"..."}，
 *   客户端据此进入红色「已被封禁」状态并停止上报。
 *
 * 验签规则与客户端 Core/HeartbeatClient.cs 一致：
 *   canonical = clientId|timestamp|nonce|cs2Running|modulesOk|integrityOk（布尔值小写 true/false）
 *   signature = hex(HMAC-SHA256(AC_SHARED_KEY, canonical))
 */

const ALLOWED_ORIGINS = [
  'https://bade-gusi.github.io',
  'http://127.0.0.1:8765',
  'http://localhost:8765'
];

const HEARTBEAT_TTL_SECONDS = 90;   // 客户端 15 秒一跳，90 秒内没心跳视为离线
const MAX_CLOCK_SKEW_SECONDS = 120; // 允许的时间戳偏差
const GATE_TOKEN_TTL_SECONDS = 30 * 24 * 3600; // 全站人机校验令牌有效期：30 天（一次验证，全站通行）

function corsHeaders(request) {
  const origin = request.headers.get('Origin') || '';
  const allowed = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-BSP-Client',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
}

function jsonResponse(data, status, request, extraHeaders) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      ...corsHeaders(request),
      ...(extraHeaders || {})
    }
  });
}

// ---------------- 安全加固：限速 / 请求体上限 / 管理令牌 ----------------

const RATE_LIMIT_MAX_KEYS = 5000;
const rateBuckets = new Map();
let statusCache = { at: 0, data: null };
const STATUS_CACHE_MS = 10000;

function clientIp(request) {
  return request.headers.get('CF-Connecting-IP') || request.headers.get('X-Real-IP') || 'unknown';
}

// 每个实例内存级固定窗口限速（Cloudflare 边缘本身已做 DDoS 清洗，这层挡住应用层滥用与 KV 消耗）
function allowRate(request, bucket, max, windowMs) {
  const now = Date.now();
  if (rateBuckets.size > RATE_LIMIT_MAX_KEYS) {
    for (const [k, v] of rateBuckets) {
      if (now - v.start >= windowMs) rateBuckets.delete(k);
    }
  }
  const key = bucket + ':' + clientIp(request);
  let b = rateBuckets.get(key);
  if (!b || now - b.start >= windowMs) {
    b = { start: now, count: 0 };
    rateBuckets.set(key, b);
  }
  b.count++;
  return b.count <= max;
}

function tooMany(request) {
  return jsonResponse({ ok: false, error: 'too many requests' }, 429, request, { 'Retry-After': '30' });
}

// 限制请求体大小（字节），防止超大 JSON 消耗 CPU/内存
async function readJsonLimited(request, maxBytes) {
  const len = Number(request.headers.get('content-length') || 0);
  if (Number.isFinite(len) && len > maxBytes) return { error: 'payload too large', status: 413 };
  let text;
  try { text = await request.text(); }
  catch { return { error: 'bad body', status: 400 }; }
  if (typeof text !== 'string' || text.length > maxBytes) return { error: 'payload too large', status: 413 };
  try {
    const data = JSON.parse(text);
    if (data === null || typeof data !== 'object' || Array.isArray(data)) return { error: 'bad json', status: 400 };
    return { data };
  } catch {
    return { error: 'bad json', status: 400 };
  }
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// 管理接口（/ac/player、/ac/bans）需要 AC_ADMIN_TOKEN；未配置时一律拒绝（默认安全）
function isAdmin(request, env) {
  const expected = env.AC_ADMIN_TOKEN || '';
  const got = request.headers.get('X-BSP-Admin') || '';
  if (!expected || !got) return false;
  return timingSafeEqualStr(got, expected);
}

async function hmacHex(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function clean(v, max) {
  return typeof v === 'string' ? v.slice(0, max) : '';
}

function randomHex(bytes) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function findBan(env, steamId, clientId) {
  const keys = [];
  if (steamId) keys.push('ban:' + steamId);
  if (clientId) keys.push('ban:' + clientId);
  for (const k of keys) {
    try {
      const rec = await env.AC_KV.get(k, 'json');
      if (rec) return rec;
    } catch { /* 忽略单条读取失败 */ }
  }
  return null;
}

async function handleHeartbeat(request, env) {
  if (!env.AC_SHARED_KEY) return jsonResponse({ ok: false, error: 'server not configured' }, 500, request);
  if (!env.AC_KV) return jsonResponse({ ok: false, error: 'storage not bound' }, 500, request);

  const parsed = await readJsonLimited(request, 16384);
  if (parsed.error) return jsonResponse({ ok: false, error: parsed.error }, parsed.status, request);
  const payload = parsed.data;

  const clientId = typeof payload.clientId === 'string' ? payload.clientId : '';
  const nonce = typeof payload.nonce === 'string' ? payload.nonce : '';
  const signature = typeof payload.signature === 'string' ? payload.signature.toLowerCase() : '';
  const timestamp = Number(payload.timestamp);
  if (!/^[a-z0-9]{4,64}$/.test(clientId) || !/^[a-f0-9]{8,64}$/i.test(nonce) || !/^[a-f0-9]{64}$/i.test(signature) || !Number.isFinite(timestamp)) {
    return jsonResponse({ ok: false, error: 'bad fields' }, 400, request);
  }

  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - timestamp) > MAX_CLOCK_SKEW_SECONDS) {
    return jsonResponse({ ok: false, error: 'stale timestamp' }, 401, request);
  }

  const cs2Running = payload.cs2Running === true;
  const modulesOk = payload.modulesOk !== false;
  const integrityOk = payload.integrityOk !== false;
  const canonical = `${clientId}|${payload.timestamp}|${nonce}|${cs2Running}|${modulesOk}|${integrityOk}`;
  const expected = await hmacHex(env.AC_SHARED_KEY, canonical);
  if (!timingSafeEqualHex(expected, signature)) {
    return jsonResponse({ ok: false, error: 'bad signature' }, 401, request);
  }

  const steamId = clean(payload.steamId, 32);
  const serverId = clean(payload.serverId, 48);
  const serverName = clean(payload.serverName, 80);
  const serverAddress = clean(payload.serverAddress, 80);

  // 封禁校验：SteamID 或客户端 ID 命中即拒绝
  const ban = await findBan(env, steamId, clientId);
  if (ban) {
    return jsonResponse({ ok: false, banned: true, reason: ban.reason || '检测到违规行为', until: ban.until || '' }, 403, request);
  }

  // 挑战-响应（防重放）：上一跳下发的 challenge 必须在本次心跳原样带回，成功后立刻轮换
  const incoming = typeof payload.challenge === 'string' ? payload.challenge.slice(0, 64) : '';
  let expectedChallenge = '';
  try { expectedChallenge = (await env.AC_KV.get('chl:' + clientId)) || ''; } catch { /* 首次无挑战 */ }
  if (expectedChallenge && incoming !== expectedChallenge) {
    const fresh = randomHex(16);
    await env.AC_KV.put('chl:' + clientId, fresh, { expirationTtl: 180 });
    return jsonResponse({ ok: false, error: 'challenge mismatch', challenge: fresh }, 409, request);
  }
  const nextChallenge = randomHex(16);
  await env.AC_KV.put('chl:' + clientId, nextChallenge, { expirationTtl: 180 });

  const summary = {
    clientId,
    steamId,
    version: clean(payload.version, 24),
    clientHash: clean(payload.clientHash, 64),
    serverId,
    serverName,
    serverAddress,
    cs2Running,
    modulesOk,
    integrityOk,
    suspicious: Array.isArray(payload.suspiciousModules) ? payload.suspiciousModules.slice(0, 20).map((x) => clean(x, 120)) : [],
    mismatches: Array.isArray(payload.integrityMismatches) ? payload.integrityMismatches.slice(0, 20).map((x) => clean(x, 120)) : [],
    at: now
  };

  await env.AC_KV.put('hb:' + clientId, JSON.stringify(summary), {
    expirationTtl: HEARTBEAT_TTL_SECONDS,
    metadata: {
      ok: modulesOk && integrityOk,
      running: cs2Running,
      steamId,
      serverId
    }
  });

  return jsonResponse({ ok: true, next: 15, challenge: nextChallenge }, 200, request);
}

async function listHeartbeatKeys(env) {
  const keys = [];
  let cursor;
  do {
    const page = await env.AC_KV.list({ prefix: 'hb:', cursor, limit: 1000 });
    keys.push(...page.keys);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return keys;
}

async function handleStatus(request, env) {
  const nowMs = Date.now();
  if (statusCache.data && nowMs - statusCache.at < STATUS_CACHE_MS) {
    return jsonResponse(statusCache.data, 200, request);
  }
  let online = 0, healthy = 0, running = 0;
  const servers = {};
  if (env.AC_KV) {
    for (const key of await listHeartbeatKeys(env)) {
      online++;
      const meta = key.metadata || {};
      if (meta.ok === true) healthy++;
      if (meta.running === true) running++;
      const sid = meta.serverId || '';
      if (sid) {
        if (!servers[sid]) servers[sid] = { online: 0, healthy: 0 };
        servers[sid].online++;
        if (meta.ok === true) servers[sid].healthy++;
      }
    }
  }
  const data = { ok: true, online, healthy, running, servers, updatedAt: new Date().toISOString() };
  statusCache = { at: nowMs, data };
  return jsonResponse(data, 200, request);
}

async function handlePlayer(request, env, url) {
  if (!isAdmin(request, env)) return jsonResponse({ ok: false, error: 'forbidden' }, 403, request);
  const steamId = clean(url.searchParams.get('steamId') || '', 32);
  if (!/^[0-9]{17}$/.test(steamId)) return jsonResponse({ ok: false, error: 'steamId required' }, 400, request);
  if (env.AC_KV) {
    for (const key of await listHeartbeatKeys(env)) {
      const meta = key.metadata || {};
      if (meta.steamId === steamId) {
        const value = await env.AC_KV.get(key.name, 'json');
        return jsonResponse({ ok: true, online: true, record: value }, 200, request);
      }
    }
  }
  return jsonResponse({ ok: true, online: false }, 200, request);
}

async function handleBans(request, env) {
  if (!isAdmin(request, env)) return jsonResponse({ ok: false, error: 'forbidden' }, 403, request);
  if (!env.AC_KV) return jsonResponse({ ok: true, bans: [] }, 200, request);
  const bans = [];
  let cursor;
  do {
    const page = await env.AC_KV.list({ prefix: 'ban:', cursor, limit: 1000 });
    for (const k of page.keys) {
      const rec = await env.AC_KV.get(k.name, 'json');
      bans.push({ key: k.name, reason: rec && rec.reason || '', until: rec && rec.until || '' });
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return jsonResponse({ ok: true, bans }, 200, request);
}

// 人机校验：验证 Cloudflare Turnstile 令牌（大厅进入前的真人校验）
async function handleVerify(request, env) {
  if (!env.TURNSTILE_SECRET) return jsonResponse({ ok: false, error: 'verify not configured' }, 500, request);
  const parsed = await readJsonLimited(request, 2048);
  if (parsed.error) return jsonResponse({ ok: false, error: parsed.error }, parsed.status, request);
  const token = typeof parsed.data.token === 'string' ? parsed.data.token : '';
  if (!token || token.length > 2048) return jsonResponse({ ok: false, error: 'token required' }, 400, request);

  try {
    const form = new FormData();
    form.append('secret', env.TURNSTILE_SECRET);
    form.append('response', token);
    const ip = request.headers.get('CF-Connecting-IP') || '';
    if (ip) form.append('remoteip', ip);
    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form });
    const result = await r.json();
    if (!result || result.success !== true) return jsonResponse({ ok: false, error: 'human verification failed' }, 403, request);
    // 只接受来自本站大厅页面的令牌
    const host = String(result.hostname || '').toLowerCase();
    if (host && !['bade-gusi.github.io', '127.0.0.1', 'localhost'].includes(host)) {
      return jsonResponse({ ok: false, error: 'hostname not allowed' }, 403, request);
    }
    if (result.action && result.action !== 'hall_verify') {
      return jsonResponse({ ok: false, error: 'action mismatch' }, 403, request);
    }
    // 签发全站通行令牌（无状态 HMAC 签名，不写 KV，零存储开销）
    const nowSec = Math.floor(Date.now() / 1000);
    const exp = nowSec + GATE_TOKEN_TTL_SECONDS;
    const payloadJson = JSON.stringify({ v: 1, iat: nowSec, exp, r: randomHex(8) });
    const payload = btoa(payloadJson).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const tokenKey = env.SITE_TOKEN_SECRET || ('verify:' + env.TURNSTILE_SECRET);
    const sig = await hmacHex(tokenKey, payload);
    return jsonResponse({ ok: true, token: payload + '.' + sig, exp }, 200, request);
  } catch {
    return jsonResponse({ ok: false, error: 'verify upstream error' }, 502, request);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    // 应用层限速（按 IP + 接口分桶）
    let allowed = true;
    if (url.pathname.endsWith('/ac/heartbeat')) allowed = allowRate(request, 'hb', 180, 60000);
    else if (url.pathname.endsWith('/ac/verify')) allowed = allowRate(request, 'vf', 30, 60000);
    else if (url.pathname.endsWith('/ac/status')) allowed = allowRate(request, 'st', 180, 60000);
    else if (url.pathname.endsWith('/ac/player') || url.pathname.endsWith('/ac/bans')) allowed = allowRate(request, 'ad', 60, 60000);
    else allowed = allowRate(request, 'gen', 60, 60000);
    if (!allowed) return tooMany(request);

    if (url.pathname.endsWith('/ac/heartbeat')) {
      if (request.method !== 'POST') return jsonResponse({ ok: false, error: 'method not allowed' }, 405, request);
      return handleHeartbeat(request, env);
    }
    if (url.pathname.endsWith('/ac/status')) {
      if (request.method !== 'GET') return jsonResponse({ ok: false, error: 'method not allowed' }, 405, request);
      return handleStatus(request, env);
    }
    if (url.pathname.endsWith('/ac/player')) {
      if (request.method !== 'GET') return jsonResponse({ ok: false, error: 'method not allowed' }, 405, request);
      return handlePlayer(request, env, url);
    }
    if (url.pathname.endsWith('/ac/bans')) {
      if (request.method !== 'GET') return jsonResponse({ ok: false, error: 'method not allowed' }, 405, request);
      return handleBans(request, env);
    }
    if (url.pathname.endsWith('/ac/verify')) {
      if (request.method !== 'POST') return jsonResponse({ ok: false, error: 'method not allowed' }, 405, request);
      return handleVerify(request, env);
    }
    return jsonResponse({ ok: true, service: 'bsp-ac' }, 200, request);
  }
};
