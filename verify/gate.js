/* ============================================================
   背水官网 · 全站人机校验（一次验证，全站通行）
   - 通过 Cloudflare Turnstile + 服务端 /ac/verify 换取签名令牌
   - 令牌保存在 localStorage（同源全站共享，有效期 6 小时），之后访问任何页面直接放行、不再请求验证接口
   - 验证通过前不加载页面正式资源（字体 / 图片 / 样式 / 脚本），最大程度节省流量
   - Turnstile 出错/超时自动重试；没有本地替代校验
   ============================================================ */
(function () {
  'use strict';

  var GATE_KEY = 'bsp-site-gate.v1';         // 全站共享（bade-gusi.github.io 同源，首页 / 经典版 / 政务版 / 大厅通用）
  var SITEKEY = '0x4AAAAAAG40ua0zYF2klqvl';
  var VERIFY_URL = 'https://bsp-ac.pages.dev/ac/verify';
  var FONTS_URL = 'https://fonts.googleapis.com/css2?family=Noto+Serif+SC:wght@400;500;600;700&family=Noto+Sans+SC:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600&display=swap';

  var page = document.documentElement.getAttribute('data-gate-page') || 'site';
  var target = document.documentElement.getAttribute('data-gate-target') || '';
  var gate = document.getElementById('humanGate');
  var assetsLoaded = false;
  var finished = false;
  var widgetId = null;
  var turnstileRetries = 0;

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

  function verifyToken(turnstileToken) {
    if (finished) return;
    setStatus('正在校验，请稍候…', '');
    fetch(VERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: turnstileToken })
    })
      .then(function (res) { return res.json(); })
      .then(function (data) {
        if (data && data.ok === true && data.token) {
          saveToken(data.token, data.exp);
          setStatus('校验通过，正在进入…', 'ok');
          finished = true;
          proceed();
        } else {
          setStatus('校验未通过，请重新完成上方验证', 'err');
          if (window.turnstile && widgetId !== null) {
            try { window.turnstile.reset(widgetId); } catch (e) { /* ignore */ }
          }
        }
      })
      .catch(function () {
        setStatus('校验服务暂不可达，请稍后重试或刷新页面', 'err');
      });
  }

  // Turnstile 偶发错误/超时时自动重置重试，最多自动重试 3 次
  function retryTurnstile() {
    if (finished) return;
    if (turnstileRetries >= 3) {
      setStatus('人机校验暂时不可用，请检查网络后刷新页面重试', 'err');
      return;
    }
    turnstileRetries++;
    setStatus('正在重新加载人机验证…', '');
    setTimeout(function () {
      if (finished) return;
      try {
        if (window.turnstile && widgetId !== null) window.turnstile.reset(widgetId);
        else initTurnstile();
      } catch (e) { setStatus('人机校验暂时不可用，请刷新页面重试', 'err'); }
    }, 1500);
  }

  function initTurnstile() {
    try {
      if (!window.turnstile || typeof window.turnstile.render !== 'function') {
        retryTurnstile();
        return;
      }
      widgetId = window.turnstile.render(tsEl, {
        sitekey: SITEKEY,
        action: 'hall_verify',
        theme: 'dark',
        language: 'zh-cn',
        callback: function (token) { verifyToken(token); },
        'expired-callback': function () { setStatus('验证已过期，请重新完成验证', ''); },
        'error-callback': function (code) {
          try { console.warn('[背水人机校验] Turnstile error', code); } catch (e) { /* ignore */ }
          retryTurnstile();
        },
        'timeout-callback': function () {
          try { console.warn('[背水人机校验] Turnstile timeout'); } catch (e) { /* ignore */ }
          retryTurnstile();
        }
      });
      setStatus('请完成上方人机验证（一次通过，全站 6 小时免再验）', '');
    } catch (e) {
      retryTurnstile();
    }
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

  loadTurnstile();
})();
