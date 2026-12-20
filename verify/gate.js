/* ============================================================
   背水官网 · 全站人机校验（一次验证，全站通行）
   - 通过 Cloudflare Turnstile + 服务端 /ac/verify 换取签名令牌
   - 令牌保存在 localStorage（同源全站共享，默认 30 天有效），之后访问任何页面直接放行、不再请求验证接口
   - 验证通过前不加载页面正式资源（字体 / 图片 / 样式 / 脚本），最大程度节省流量
   - Turnstile 不可用时降级为本地按住校验（发放 12 小时本地通行令牌）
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
  var fallbackShown = false;
  var widgetId = null;

  // ---------- 令牌 ----------
  function readToken() {
    try {
      var o = JSON.parse(localStorage.getItem(GATE_KEY) || 'null');
      if (o && typeof o.token === 'string' && o.token && Number(o.exp) > 0 && (Date.now() / 1000) < (Number(o.exp) - 60)) return o;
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
      // 进服大厅
      addHeadLink('apple-touch-icon', 'assets/icon-192.png');
      addHeadLink('manifest', 'manifest.webmanifest');
      hydrateImages();
      var roomCss = addHeadLink('stylesheet', 'assets/room.css');
      addHeadLink('stylesheet', 'assets/motion.css');
      loadScript('data/servers.js', function () {
        loadScript('assets/motion.js', function () {
          loadScript('assets/room.js');
        });
      });
      return;
    }

    // 官网页面（index.html / 经典版.html / 政务版.html）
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
  var fallbackEl = document.getElementById('hgFallback');
  var holdBtn = document.getElementById('hgHold');
  var holdFill = holdBtn ? holdBtn.querySelector('.hg-hold-fill') : null;
  var holdText = holdBtn ? holdBtn.querySelector('.hg-hold-text') : null;

  function setStatus(text, kind) {
    if (!statusEl) return;
    statusEl.textContent = text || '';
    statusEl.className = 'hg-status' + (kind ? ' is-' + kind : '');
  }

  function showFallback(reason) {
    if (finished || fallbackShown) return;
    fallbackShown = true;
    if (tsEl) tsEl.style.display = 'none';
    if (fallbackEl) fallbackEl.hidden = false;
    if (descEl) descEl.textContent = '人机校验组件暂不可用，已切换为本地校验，完成后即可全站通行。';
    setStatus(reason || '请按住下方按钮 2 秒完成校验', '');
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
        showFallback('校验服务暂不可达，请按住下方按钮完成本地校验');
      });
  }

  function initTurnstile() {
    try {
      widgetId = window.turnstile.render(tsEl, {
        sitekey: SITEKEY,
        action: 'hall_verify',
        theme: 'dark',
        language: 'zh-cn',
        callback: function (token) { verifyToken(token); },
        'expired-callback': function () { setStatus('验证已过期，请重新完成验证', ''); },
        'error-callback': function () { showFallback('验证组件出错，请按住下方按钮完成本地校验'); },
        'timeout-callback': function () { showFallback('验证超时，请按住下方按钮完成本地校验'); }
      });
      setStatus('请完成上方人机验证（一次通过，全站免再验）', '');
    } catch (e) {
      showFallback();
    }
  }

  function waitTurnstile(tries) {
    if (finished || fallbackShown) return;
    if (window.turnstile && typeof window.turnstile.render === 'function') { initTurnstile(); return; }
    if (tries > 40) { showFallback(); return; }
    setTimeout(function () { waitTurnstile(tries + 1); }, 200);
  }

  function loadTurnstile() {
    var s = document.createElement('script');
    s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    s.async = true;
    s.defer = true;
    s.onload = function () { waitTurnstile(0); };
    s.onerror = function () { showFallback('人机校验组件加载失败，请按住下方按钮完成本地校验'); };
    document.head.appendChild(s);
    setTimeout(function () { if (!finished && !fallbackShown && !window.turnstile) showFallback('人机校验组件加载超时，请按住下方按钮完成本地校验'); }, 8000);
  }

  // 本地降级校验：按住 2 秒，发放 12 小时本地通行令牌
  if (holdBtn) {
    var holdTimer = null;
    var startHold = function (ev) {
      if (finished || !fallbackShown) return;
      if (ev && ev.cancelable) ev.preventDefault();
      holdBtn.classList.add('is-holding');
      holdTimer = setTimeout(function () {
        holdBtn.classList.remove('is-holding');
        if (holdText) holdText.textContent = '校验通过';
        saveToken('local-fallback', Math.floor(Date.now() / 1000) + 12 * 3600);
        setStatus('校验通过，正在进入…', 'ok');
        finished = true;
        proceed();
      }, 2000);
    };
    var cancelHold = function () {
      if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
      if (!finished) holdBtn.classList.remove('is-holding');
    };
    holdBtn.addEventListener('pointerdown', startHold);
    holdBtn.addEventListener('pointerup', cancelHold);
    holdBtn.addEventListener('pointercancel', cancelHold);
    holdBtn.addEventListener('pointerleave', cancelHold);
    holdBtn.addEventListener('contextmenu', function (e) { e.preventDefault(); });
  }

  loadTurnstile();
})();
