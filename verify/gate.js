/* ============================================================
   背水官网 · 全站人机校验（一次验证，全站通行）
   - 通过 Cloudflare Turnstile + 服务端 /ac/verify 换取签名令牌
   - 令牌保存在 localStorage（同源全站共享，有效期 6 小时），之后访问任何页面直接放行、不再请求验证接口
   - 验证通过前不加载页面正式资源（字体 / 图片 / 样式 / 脚本），最大程度节省流量
   - Turnstile 按需加载，失败后手动重试；没有本地替代校验
   ============================================================ */
(function () {
  'use strict';

  var GATE_KEY = 'bsp-site-gate.v2';         // 全站共享（bade-gusi.github.io 同源，首页 / 经典版 / 政务版 / 大厅通用）
  var SITEKEY = '0x4AAAAAAG40ua0zYF2klqvl';
  var VERIFY_URL = 'https://bsp-ac.pages.dev/ac/verify';
  var FONTS_URL = 'https://fonts.googleapis.com/css2?family=Noto+Serif+SC:wght@400;500;600;700&family=Noto+Sans+SC:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600&display=swap';

  var page = document.documentElement.getAttribute('data-gate-page') || 'site';
  var target = document.documentElement.getAttribute('data-gate-target') || '';
  var gate = document.getElementById('humanGate');
  var assetsLoaded = false;
  var finished = false;
  var started = false;
  var submitting = false;

  // ---------- 令牌（只接受服务端签发的 payload.signature 格式） ----------
  function readToken() {
    try {
      var o = JSON.parse(localStorage.getItem(GATE_KEY) || 'null');
      if (o && typeof o.token === 'string' && o.token.indexOf('.') > 0 && Number(o.exp) > 0 && (Date.now() / 1000) < (Number(o.exp) - 60)) return o;
    } catch (e) { /* ignore */ }
    return null;
  }
  function saveToken(token, exp) {
    try { localStorage.setItem(GATE_KEY, JSON.stringify({ token: token, exp: exp })); } catch (e) { /* ignore */ }
  }

  // ---------- 延迟加载正式资源 ----------
  function addHeadLink(rel, href, crossOrigin) {
    var l = document.createElement('link');
    l.rel = rel;
    l.href = href;
    if (crossOrigin) l.crossOrigin = crossOrigin;
    document.head.appendChild(l);
    return l;
  }
  function loadScript(src, done) {
    var s = document.createElement('script');
    s.src = src;
    s.async = false;
    s.onload = function () { if (done) done(); };
    s.onerror = function () { if (done) done(); };
    document.body.appendChild(s);
  }
  function hydrateImages() {
    var imgs = document.querySelectorAll('img[data-src]');
    for (var i = 0; i < imgs.length; i++) {
      var src = imgs[i].getAttribute('data-src');
      if (src) { imgs[i].src = src; imgs[i].removeAttribute('data-src'); }
    }
  }

  function loadDeferred() {
    if (assetsLoaded) return;
    assetsLoaded = true;

    if (page === 'room') {
      addHeadLink('apple-touch-icon', 'assets/icon-192.png');
      addHeadLink('manifest', 'manifest.webmanifest');
      hydrateImages();
      addHeadLink('stylesheet', 'assets/room.css');
      addHeadLink('stylesheet', 'assets/motion.css');
      loadScript('data/servers.js', function () {
        loadScript('assets/motion.js', function () {
          loadScript('assets/room.js');
        });
      });
      return;
    }

    addHeadLink('preconnect', 'https://fonts.googleapis.com');
    addHeadLink('preconnect', 'https://fonts.gstatic.com', 'anonymous');
    addHeadLink('stylesheet', FONTS_URL);
    addHeadLink('stylesheet', 'bsp-anim.css');
    addHeadLink('stylesheet', 'motion.css');
    hydrateImages();
    loadScript('bsp-anim.js', function () {
      loadScript('motion.js');
    });
  }

  function proceed() {
    // 入口壳页：校验通过后带着本地令牌跳到真正的内容页（内容页守卫检测到令牌直接放行）
    if (target) { location.replace(target); return; }
    reveal();
  }

  function reveal() {
    document.documentElement.classList.remove('hg-lock');
    if (gate) {
      gate.classList.add('is-passed');
      setTimeout(function () { if (gate && gate.parentNode) gate.parentNode.removeChild(gate); }, 420);
    }
    loadDeferred();
  }

  // ---------- 已有有效令牌：直接通行，不加载验证组件、不请求验证接口 ----------
  if (readToken()) {
    finished = true;
    proceed();
    return;
  }

  if (!gate) { proceed(); return; }

  document.documentElement.classList.add('hg-lock');

  var descEl = document.getElementById('hgDesc');
  var statusEl = document.getElementById('hgStatus');
  var tsEl = document.getElementById('hgTurnstile');

  function setStatus(text, kind) {
    if (!statusEl) return;
    statusEl.textContent = text || '';
    statusEl.className = 'hg-status' + (kind ? ' is-' + kind : '');
  }


  function reuse() {
    if (finished) return true;
    if (!readToken()) return false;
    finished = true;
    proceed();
    return true;
  }

  function stop(message) {
    if (finished) return;
    finished = true;
    setStatus(message, 'err');
  }

  function verifyToken(token) {
    if (submitting || reuse()) return;
    submitting = true;
    setStatus('正在校验，请稍候…', '');
    fetch(VERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: token })
    })
      .then(function (res) { return res.json(); })
      .then(function (data) {
        if (reuse()) return;
        if (!data || data.ok !== true || !data.token) {
          stop('校验未通过，请稍后刷新页面重试');
          return;
        }
        saveToken(data.token, data.exp);
        if (!reuse()) stop('无法保存验证结果，请允许本站存储数据后刷新');
      })
      .catch(function () { stop('校验服务暂不可达，请稍后刷新页面重试'); });
  }

  function failChallenge() {
    if (!submitting) stop('验证超时或不可用，请刷新页面重试');
  }

  function initTurnstile() {
    if (reuse()) return;
    try {
      window.turnstile.render(tsEl, {
        sitekey: SITEKEY,
        action: 'hall_verify',
        theme: 'dark',
        language: 'zh-cn',
        retry: 'never',
        'refresh-expired': 'never',
        'refresh-timeout': 'never',
        callback: verifyToken,
        'expired-callback': failChallenge,
        'error-callback': failChallenge,
        'timeout-callback': failChallenge
      });
    } catch (e) { failChallenge(); }
  }

  var loadTries = 0;
  function waitTurnstile() {
    if (finished) return;
    if (window.turnstile && typeof window.turnstile.render === 'function') { initTurnstile(); return; }
    if (loadTries > 60) { setStatus('人机校验组件加载失败，请检查网络后刷新页面重试', 'err'); return; }
    loadTries++;
    setTimeout(waitTurnstile, 200);
  }

  function loadTurnstile() {
    setStatus('正在加载人机验证…', '');
    var s = document.createElement('script');
    s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    s.async = true;
    s.defer = true;
    s.onload = function () { waitTurnstile(); };
    s.onerror = function () { setStatus('人机校验组件加载失败，请检查网络后刷新页面重试', 'err'); };
    document.head.appendChild(s);
  }

  window.addEventListener('storage', function (event) {
    if (event.key === GATE_KEY) reuse();
  });
  descEl.textContent = '验证通过后，同一浏览器在本站 6 小时内免重复验证。';
  setStatus('', '');
  var button = document.createElement('button');
  button.type = 'button';
  button.textContent = '开始验证';
  button.style.cssText = 'padding:12px 32px;border:0;border-radius:10px;background:#71e4a3;color:#10281b;font:bold 16px sans-serif;cursor:pointer';
  button.onclick = function () {
    if (started || document.hidden || reuse()) return;
    try {
      var probe = GATE_KEY + '.probe';
      localStorage.setItem(probe, '1');
      localStorage.removeItem(probe);
    } catch (e) {
      setStatus('请允许本站存储数据后再验证', 'err');
      return;
    }
    started = true;
    button.remove();
    loadTurnstile();
  };
  tsEl.appendChild(button);
})();
