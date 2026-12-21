// 猫抓合并版：视频旁下载按钮（content script）
// 核心思路：优先直接下载「猫抓已经抓到的真实资源地址」，绕开 video.src 的 blob 问题；
// 直链下载统一交给 background 的 chrome.downloads（content script 里没有该 API）。
(function () {
  'use strict';

  const CFG = { saveAs: true, offset: 8, throttle: 120 };
  const DL_TYPE = 'CATCATCH_DL';
  const buttons = new Map();
  let enabled = false;          // 默认不开启，需左上角开关手动打开
  let toggleEl = null;
  let lockedHasVideo = false;   // 一旦检测到视频就锁定：开关不再因后续扫描漏检而隐藏
  let raf = 0, lastTick = 0, scanTimer = 0;

  // ---------------- 工具 ----------------
  function safeName(raw) {
    return String(raw || '')
      .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
      .slice(0, 120) || 'video.mp4';
  }

  function nameFromUrl(url) {
    try {
      const u = new URL(url, location.href);
      const base = decodeURIComponent(u.pathname.split('/').pop() || '');
      return safeName(base || 'video.mp4');
    } catch (_) {
      return 'video.mp4';
    }
  }

  let toastEl, toastTimer;
  function toast(msg, ms) {
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.style.cssText =
        'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);' +
        'z-index:2147483647;background:rgba(20,20,22,.92);color:#fff;' +
        'font:13px/1.5 system-ui,sans-serif;padding:8px 14px;border-radius:8px;' +
        'pointer-events:none;max-width:80vw;text-align:center';
      (document.body || document.documentElement).appendChild(toastEl);
    }
    toastEl.textContent = msg;
    toastEl.style.display = 'block';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.style.display = 'none'; }, ms || 3200);
  }

  function fallback(url, name) {
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.target = '_blank';
    a.rel = 'noopener';
    a.style.display = 'none';
    (document.body || document.documentElement).appendChild(a);
    a.click();
    setTimeout(() => a.remove(), 1000);
  }

  // ---------------- 从被点击的 video 元素上提取真实地址线索 ----------------
  const VIDEO_EXT = /\.(mp4|webm|mkv|flv|mov|m4v|ts|m3u8|mpd)(\?|#|$)/i;
  function isVideoUrl(u) {
    if (!u) return false;
    return VIDEO_EXT.test(u) || /video\//i.test(u);
  }
  function extractVideoUrls(video) {
    const out = [];
    const add = (u) => {
      if (!u) return;
      u = String(u).trim();
      if (/^https?:/i.test(u) && isVideoUrl(u)) out.push(u);
    };
    // 1) video 自身
    try { add(video.currentSrc); } catch (_) {}
    try { add(video.getAttribute('src')); } catch (_) {}
    try { video.querySelectorAll('source[src]').forEach((s) => add(s.getAttribute('src'))); } catch (_) {}
    // 2) 元素及祖先上的 data-* 属性（很多站点把真实地址放在 data-src / data-url 等）
    let el = video;
    for (let i = 0; i < 6 && el; i++) {
      try {
        for (const a of el.attributes) {
          if (/^https?:/i.test(a.value) && isVideoUrl(a.value)) out.push(a.value);
        }
      } catch (_) {}
      el = el.parentElement;
    }
    return [...new Set(out)];
  }

  // ---------------- 判断页面是否"有视频"（不要求 video 已播放/可见） ----------------
  // 很多站点未播放时 DOM 里没有 <video>，只有封面图 + 视频直链（data-src / href 等），
  // 点击播放后才动态插入 <video>。这里把这些"视频线索"也算作检测到视频，
  // 让左上角开关在视频未播放时就显示。
  const VIDEO_ATTRS = ['href', 'src', 'data-src', 'data-url', 'data-video', 'data-media', 'data-source', 'poster'];
  function hasVideoSignal(videoList) {
    if (videoList && videoList.length > 0) return true;
    // 0) 曾经检测到过 → 锁定常驻，后续扫描漏检也不隐藏
    if (lockedHasVideo) return true;
    // 1) <source> 标签里的视频地址
    try {
      const sources = document.querySelectorAll('source[src]');
      for (const s of sources) {
        if (isVideoUrl(s.getAttribute('src'))) { lockedHasVideo = true; return true; }
      }
    } catch (_) {}
    // 2) 元素常见属性里的视频直链
    try {
      const els = document.querySelectorAll(
        'a[href], iframe[src], [data-src], [data-url], [data-video], [data-media], [data-source], [poster]'
      );
      for (const el of els) {
        for (const attr of VIDEO_ATTRS) {
          let v = null;
          try { v = el.getAttribute(attr); } catch (_) { continue; }
          if (v && isVideoUrl(v)) { lockedHasVideo = true; return true; }
        }
      }
    } catch (_) {}
    // 3) 播放器/视频容器（封面卡片常见：class/id 含 video/player/play 且有实际尺寸）
    try {
      const holders = document.querySelectorAll(
        '[class*="video" i], [id*="video" i], [class*="player" i], [id*="player" i], ' +
        '[class*="jwplayer" i], [class*="dplayer" i], [class*="prism" i], .vjs-video'
      );
      for (const el of holders) {
        const r = el.getBoundingClientRect();
        if (r.width >= 120 && r.height >= 80) { lockedHasVideo = true; return true; }
      }
    } catch (_) {}
    // 4) 页面内嵌脚本/JSON 里的视频地址（只采样前 200KB，避免大页面卡顿）
    try {
      const html = document.body ? document.body.innerHTML.slice(0, 200000) : '';
      if (VIDEO_EXT.test(html)) { lockedHasVideo = true; return true; }
    } catch (_) {}
    return false;
  }

  // ---------------- 取猫抓该页全部资源 ----------------
  function getCaughtList() {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };
      const timer = setTimeout(() => finish([]), 2500);
      try {
        chrome.runtime.sendMessage({ Message: 'getData' }, (list) => {
          clearTimeout(timer);
          if (chrome.runtime.lastError || !Array.isArray(list)) { finish([]); return; }
          finish(list);
        });
      } catch (_) { finish([]); }
    });
  }

  // ---------------- 候选选择浮层（多视频页避免下错） ----------------
  function escapeHtml(s) {
    return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }
  function closeChoices() {
    const b = document.getElementById('catcatch-choices');
    if (b) b.remove();
  }
  function showChoices(items) {
    closeChoices();
    const box = document.createElement('div');
    box.id = 'catcatch-choices';
    box.style.cssText =
      'position:fixed;z-index:2147483647;right:12px;top:12px;background:#fff;color:#222;' +
      'border:1px solid #e3e3e3;border-radius:10px;box-shadow:0 8px 30px rgba(0,0,0,.25);' +
      'font:13px/1.4 system-ui,sans-serif;width:300px;max-height:72vh;overflow:auto;padding:12px;';
    const title = document.createElement('div');
    title.textContent = '检测到多个视频，请选择要下载的：';
    title.style.cssText = 'font-weight:600;margin-bottom:8px;color:#ff5a5f;';
    box.appendChild(title);
    items.forEach((it, i) => {
      const u = it.url || '';
      const nm = nameFromUrl(u);
      const sz = it.size ? (Number(it.size) / 1048576).toFixed(1) + ' MB' : '未知大小';
      const row = document.createElement('button');
      row.type = 'button';
      row.style.cssText =
        'display:block;width:100%;text-align:left;margin:5px 0;padding:8px 10px;' +
        'border:1px solid #eee;border-radius:8px;background:#fafafa;cursor:pointer;' +
        'font:12px/1.4 system-ui,sans-serif;color:#222';
      row.innerHTML = '<b>#' + (i + 1) + '</b> ' + escapeHtml(nm) +
        '<br><span style="color:#888">' + sz + '</span>';
      row.onclick = (e) => {
        e.preventDefault(); e.stopPropagation();
        closeChoices();
        requestDownload(u, nm).then((r) => {
          toast(r && r.ok ? ('已触发下载：' + nm) : ('下载失败：' + ((r && r.error) || '未知')));
        });
      };
      box.appendChild(row);
    });
    const close = document.createElement('div');
    close.textContent = '✕ 关闭';
    close.style.cssText = 'margin-top:8px;text-align:center;color:#999;cursor:pointer;font:12px system-ui;';
    close.onclick = (e) => { e.preventDefault(); e.stopPropagation(); closeChoices(); };
    box.appendChild(close);
    (document.body || document.documentElement).appendChild(box);
  }

  // ---------------- 交给 background 下载 ----------------
  function requestDownload(url, name) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };
      const timer = setTimeout(() => finish({ ok: false, error: '后台无响应' }), 6000);
      try {
        chrome.runtime.sendMessage(
          { type: DL_TYPE, url: url, filename: name, saveAs: CFG.saveAs },
          (resp) => {
            clearTimeout(timer);
            if (chrome.runtime.lastError) { finish({ ok: false, error: chrome.runtime.lastError.message }); return; }
            if (typeof resp === 'string') { finish({ ok: false, error: resp }); return; }
            finish(resp || { ok: false, error: '无响应' });
          }
        );
      } catch (e) {
        clearTimeout(timer);
        finish({ ok: false, error: String((e && e.message) || e) });
      }
    });
  }

  // ---------------- 下载主流程 ----------------
  async function download(video) {
    try {
      // 1) 优先：被点击 video 自身能拿到的真实直链（点哪个下哪个，最精确）
      const direct = extractVideoUrls(video).filter(
        (u) => /^https?:/i.test(u) && !/\.(m3u8|mpd)(\?|#|$)/i.test(u)
      );
      for (const u of direct) {
        const nm = nameFromUrl(u);
        const r = await requestDownload(u, nm);
        if (r && r.ok) { toast('已触发下载：' + nm); return; }
      }

      // 2) 退回：猫抓已捕获的资源
      const list = await getCaughtList();
      const vids = (list || []).filter((it) => {
        const u = it && (it.url || it.src || '');
        if (!u || /^blob:/i.test(u)) return false;
        return isVideoUrl(u);
      });
      if (!vids.length) {
        toast('未找到可下载的视频资源，请用猫抓图标下载');
        return;
      }
      if (vids.length === 1) {
        const it = vids[0];
        const nm = nameFromUrl(it.url);
        const r = await requestDownload(it.url, nm);
        if (r && r.ok) { toast('已触发下载：' + nm); return; }
        toast('下载失败：' + ((r && r.error) || '未知'));
        return;
      }
      // 3) 多候选：弹面板让用户精确选择，避免下错
      toast('检测到 ' + vids.length + ' 个视频，请在右上角面板选择');
      showChoices(vids);
    } catch (e) {
      toast('下载出错：' + ((e && e.message) || e));
    }
  }

  // ---------------- 左上角总开关（默认关闭，检测到视频才显示） ----------------
  function updateToggleUI() {
    if (!toggleEl) return;
    toggleEl.textContent = enabled ? '⬇' : '⇩';
    toggleEl.title = (enabled ? '关闭' : '开启') + '一键下载（当前：' + (enabled ? '开启' : '关闭') + '）· v6';
    toggleEl.style.background = enabled ? '#ff5a5f' : 'rgba(60,60,64,.72)';
    toggleEl.style.opacity = enabled ? '1' : '.7';
  }

  function ensureToggle() {
    if (toggleEl) return;
    toggleEl = document.createElement('button');
    toggleEl.type = 'button';
    toggleEl.style.cssText =
      'position:fixed;left:8px;top:8px;z-index:2147483646;' +
      'width:30px;height:30px;padding:0;border-radius:8px;' +
      'border:1px solid rgba(255,255,255,.35);color:#fff;' +
      'font:15px/28px system-ui,sans-serif;text-align:center;' +
      'cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.3);' +
      'display:none;user-select:none';
    // 只拦按下，避免触发页面拖拽/选中。
    // click 不在按钮自身拦截，改由 document 捕获阶段统一处理（最早拿到事件，
    // 不会被页面复杂的事件代理层抢先 stop 掉导致"点了没反应"）。
    ['mousedown', 'pointerdown'].forEach((t) => {
      toggleEl.addEventListener(t, (e) => e.stopPropagation(), true);
    });
    document.addEventListener('click', function (e) {
      if (!toggleEl || e.target !== toggleEl) return;
      e.preventDefault();
      e.stopPropagation();
      enabled = !enabled;
      updateToggleUI();
      place();
      toast(enabled ? '一键下载已开启' : '一键下载已关闭', 1800);
    }, true);
    updateToggleUI();
    (document.body || document.documentElement).appendChild(toggleEl);
  }

  // ---------------- 按钮 ----------------
  const BTN_LABEL = '下载';

  function makeBtn(video) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = BTN_LABEL;
    btn.title = '下载当前视频（优先使用猫抓已抓到的资源）· v6';
    btn.style.cssText =
      'position:fixed;z-index:2147483647;background:#ff5a5f;color:#fff;border:none;' +
      'border-radius:6px;padding:4px 8px;font:12px/1.4 system-ui,sans-serif;' +
      'cursor:pointer;opacity:.85;box-shadow:0 2px 8px rgba(0,0,0,.3);display:none;' +
      'user-select:none';
    btn.addEventListener('mouseenter', () => { btn.style.opacity = '1'; });
    btn.addEventListener('mouseleave', () => { btn.style.opacity = '.85'; });
    // 只拦按下，避免触发视频拖拽/选中；click 用 onclick 直接绑，最稳
    btn.addEventListener('mousedown', (e) => e.stopPropagation(), true);
    btn.addEventListener('pointerdown', (e) => e.stopPropagation(), true);
    btn.onclick = function (e) {
      e.preventDefault();
      e.stopPropagation();
      btn.textContent = '处理中…';
      Promise.resolve(download(video)).finally(() => {
        setTimeout(() => { btn.textContent = BTN_LABEL; }, 800);
      });
    };
    (document.body || document.documentElement).appendChild(btn);
    return btn;
  }

  function place() {
    const vw = window.innerWidth, vh = window.innerHeight;
    buttons.forEach((btn, video) => {
      if (!video.isConnected) { btn.remove(); buttons.delete(video); return; }
      const r = video.getBoundingClientRect();
      const visible = r.width >= 80 && r.height >= 50 &&
        r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw &&
        getComputedStyle(video).visibility !== 'hidden';
      if (!visible) { btn.style.display = 'none'; return; }
      const w = btn.offsetWidth || 64;
      const left = Math.max(4, Math.min(vw - w - 4, r.right - w - CFG.offset));
      const top = Math.max(4, Math.min(vh - 28, r.top + CFG.offset));
      btn.style.display = enabled ? 'block' : 'none';
      btn.style.left = left + 'px';
      btn.style.top = top + 'px';
    });
  }

  function loop(ts) {
    if (buttons.size === 0) { raf = 0; return; }
    if (ts - lastTick >= CFG.throttle) { lastTick = ts; place(); }
    raf = requestAnimationFrame(loop);
  }
  function ensureLoop() { if (!raf) raf = requestAnimationFrame(loop); }

  // ---------------- 扫描 ----------------
  function collect(root, out, deep) {
    if (!root || !root.querySelectorAll) return;
    root.querySelectorAll('video').forEach((v) => out.push(v));
    if (deep) {
      root.querySelectorAll('*').forEach((el) => {
        if (el.shadowRoot) collect(el.shadowRoot, out, true);
      });
    }
  }

  function scan(deep) {
    const list = [];
    collect(document, list, deep);
    list.forEach((v) => { if (!buttons.has(v)) buttons.set(v, makeBtn(v)); });
    buttons.forEach((btn, v) => {
      if (!v.isConnected) { btn.remove(); buttons.delete(v); }
    });
    // 左上角总开关：一旦确认页面有视频就锁定常驻，后续漏检不再隐藏
    if (list.length > 0) lockedHasVideo = true;
    if (hasVideoSignal(list)) {
      ensureToggle();
      toggleEl.style.display = 'block';
    } else if (toggleEl) {
      toggleEl.style.display = 'none';
      // 未确认有视频时才复位开启状态；锁定后不再复位
      if (!lockedHasVideo && enabled) { enabled = false; updateToggleUI(); }
    }
    place();
    ensureLoop();
  }

  // 用猫抓的捕获结果做二次确认：DOM 检测不到但猫抓抓到视频时，也锁定显示开关
  function confirmByCaught() {
    if (lockedHasVideo) return;
    getCaughtList().then((list) => {
      const has = (list || []).some((it) => {
        const u = it && (it.url || it.src || '');
        return u && !/^blob:/i.test(u) && isVideoUrl(u);
      });
      if (has) {
        lockedHasVideo = true;
        if (toggleEl) toggleEl.style.display = 'block';
      }
    });
  }

  function scheduleScan() {
    if (scanTimer) return;
    scanTimer = setTimeout(() => { scanTimer = 0; scan(true); }, 200);
  }

  // ---------------- 启动 ----------------
  function init() {
    const obs = new MutationObserver(scheduleScan);
    obs.observe(document.documentElement || document.body, { childList: true, subtree: true });
    scan(true);
    confirmByCaught();
    setInterval(() => { scan(true); confirmByCaught(); }, 2000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
