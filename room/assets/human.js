/* ============================================================
   背水平台 · 进服大厅人机校验
   - 优先使用 Cloudflare Turnstile（服务端 /ac/verify 二次校验）
   - Turnstile 加载失败/不可用时自动降级为本地按住校验，保证大厅可用
   - 校验通过后本次会话（sessionStorage）免重复校验
   ============================================================ */
(function () {
  'use strict';

  var GATE_KEY = 'bsp-room.human.v2';
  var SITEKEY = '0x4AAAAAAG40ua0zYF2klqvl';
  var VERIFY_URL = 'https://bsp-ac.pages.dev/ac/verify';

  var gate = document.getElementById('humanGate');
  if (!gate) return;

  // ---- 人机校验通过后才加载大厅资源（room.css / motion.css / logo / servers.js / motion.js / room.js）----
  var assetsLoaded = false;
  var gateRevealed = false;

  function revealGate() {
    if (gateRevealed) return;
    gateRevealed = true;
    gate.classList.add('is-passed');
    setTimeout(function () { if (gate && gate.parentNode) gate.parentNode.removeChild(gate); }, 420);
    try { window.dispatchEvent(new CustomEvent('bsp-human-passed')); } catch (e) { /* ignore */ }
  }

  function loadScript(src, done) {
    var s = document.createElement('script');
    s.src = src;
    s.async = false;
    s.onload = function () { if (done) done(); };
    s.onerror = function () { if (done) done(); };
    document.body.appendChild(s);
  }

  function addHeadLink(rel, href) {
    var l = document.createElement('link');
    l.rel = rel;
    l.href = href;
    document.head.appendChild(l);
  }

  function loadAssets() {
    if (assetsLoaded) return;
    assetsLoaded = true;

    // 图标 / manifest / logo 都在校验通过后才加载
    addHeadLink('apple-touch-icon', 'assets/icon-192.png');
    addHeadLink('manifest', 'manifest.webmanifest');
    var logo = document.querySelector('.brand-logo img');
    if (logo && logo.getAttribute('data-src')) logo.src = logo.getAttribute('data-src');

    // 样式：room.css 加载完成后再淡出校验层，避免无样式闪烁
    var roomCss = document.createElement('link');
    roomCss.rel = 'stylesheet';
    roomCss.href = 'assets/room.css';
    roomCss.onload = revealGate;
    roomCss.onerror = revealGate;
    document.head.appendChild(roomCss);
    addHeadLink('stylesheet', 'assets/motion.css');
    setTimeout(revealGate, 1500);

    // 脚本按依赖顺序加载：servers.js → motion.js → room.js（room.js 就绪后自动 init）
    loadScript('data/servers.js', function () {
      loadScript('assets/motion.js', function () {
        loadScript('assets/room.js');
      });
    });
  }

  function pass(silent) {
    try { if (!silent) sessionStorage.setItem(GATE_KEY, '1'); } catch (e) { /* ignore */ }
    document.documentElement.classList.remove('hg-lock');
    loadAssets();
  }

  // 本次会话已通过
  try {
    if (sessionStorage.getItem(GATE_KEY) === '1') { pass(true); return; }
  } catch (e) { /* ignore */ }

  document.documentElement.classList.add('hg-lock');

  var descEl = document.getElementById('hgDesc');
  var statusEl = document.getElementById('hgStatus');
  var tsEl = document.getElementById('hgTurnstile');
  var fallbackEl = document.getElementById('hgFallback');
  var holdBtn = document.getElementById('hgHold');
  var holdFill = holdBtn ? holdBtn.querySelector('.hg-hold-fill') : null;
  var holdText = holdBtn ? holdBtn.querySelector('.hg-hold-text') : null;
  var finished = false;
  var fallbackShown = false;
  var widgetId = null;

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
    if (descEl) descEl.textContent = '人机校验组件暂不可用，已切换为本地校验，完成后即可进入大厅。';
    setStatus(reason || '请按住下方按钮 2 秒完成校验', '');
  }

  function verifyToken(token) {
    if (finished) return;
    setStatus('正在校验，请稍候…', '');
    fetch(VERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: token })
    })
      .then(function (res) { return res.json(); })
      .then(function (data) {
        if (data && data.ok === true) {
          setStatus('校验通过，正在进入大厅…', 'ok');
          finished = true;
          pass(false);
        } else {
          setStatus('校验未通过，请重新完成上方验证', 'err');
          if (window.turnstile && widgetId !== null) {
            try { window.turnstile.reset(widgetId); } catch (e) { /* ignore */ }
          }
        }
      })
      .catch(function () {
        // 校验服务不可达时降级，不把正常玩家挡在门外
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
      setStatus('请完成上方人机验证', '');
    } catch (e) {
      showFallback();
    }
  }

  function loadTurnstile() {
    var s = document.createElement('script');
    s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    s.async = true;
    s.defer = true;
    s.onload = function () { waitTurnstile(0); };
    s.onerror = function () { showFallback('人机校验组件加载失败，请按住下方按钮完成本地校验'); };
    document.head.appendChild(s);
    // 兜底：8 秒内脚本仍未就绪则切本地校验
    setTimeout(function () { if (!finished && !fallbackShown && !window.turnstile) showFallback('人机校验组件加载超时，请按住下方按钮完成本地校验'); }, 8000);
  }

  function waitTurnstile(tries) {
    if (finished || fallbackShown) return;
    if (window.turnstile && typeof window.turnstile.render === 'function') { initTurnstile(); return; }
    if (tries > 40) { showFallback(); return; }
    setTimeout(function () { waitTurnstile(tries + 1); }, 200);
  }

  // 本地降级校验：按住按钮 2 秒
  if (holdBtn) {
    var holdTimer = null;
    var startHold = function (ev) {
      if (finished || !fallbackShown) return;
      if (ev && ev.cancelable) ev.preventDefault();
      holdBtn.classList.add('is-holding');
      holdTimer = setTimeout(function () {
        holdBtn.classList.remove('is-holding');
        if (holdText) holdText.textContent = '校验通过';
        setStatus('校验通过，正在进入大厅…', 'ok');
        finished = true;
        pass(false);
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
