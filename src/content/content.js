/**
 * PicNPic content script.
 *
 * Injected into every frame on demand (toolbar click / keyboard shortcut), or
 * registered persistently once the user grants host permissions.
 *
 * Two mechanisms:
 *   1. Standard video PiP  -> video.requestPictureInPicture()
 *      Works in cross-origin iframes, cheap, native controls only.
 *   2. Document PiP        -> documentPictureInPicture.requestWindow()
 *      Top frame only, but can hold ANY element plus our own HTML controls.
 */
(() => {
  'use strict';
  if (window.__PicNPic) return;

  const IS_TOP = window === window.top;
  const HAS_DOC_PIP = 'documentPictureInPicture' in window;

  const DEFAULTS = {
    autoPip: false,       // pop out when you switch tabs
    controls: true,       // inject custom controls into Document PiP
    width: 480,
    height: 270
  };
  let settings = { ...DEFAULTS };
  chrome.storage.sync.get(DEFAULTS).then(s => { settings = { ...DEFAULTS, ...s }; }).catch(() => {});
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    for (const [k, v] of Object.entries(changes)) settings[k] = v.newValue;
  });

  // Live Document PiP session (top frame only).
  const session = { win: null, el: null, placeholder: null, prevStyle: null, picking: null };

  /* ------------------------------------------------------------------ utils */

  const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

  function isOurs(el) {
    return !!(el && el.closest && el.closest('[data-picnpic]'));
  }

  function isVisible(el) {
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  }

  /* --- colour + inherited-style capture -------------------------------- */

  /* Properties that come from ANCESTORS. Moving an element into the PiP window
     orphans it, so these have to be copied across by hand or the text ends up
     with the new document's defaults (black on black, wrong font, etc). */
  const INHERITED = [
    'color', 'font-family', 'font-size', 'font-weight', 'font-style', 'font-variant',
    'font-stretch', 'line-height', 'letter-spacing', 'word-spacing', 'text-align',
    'text-indent', 'text-transform', 'text-shadow', 'white-space', 'word-break',
    'overflow-wrap', 'hyphens', 'direction', 'list-style', 'tab-size',
    'font-feature-settings', 'text-rendering', '-webkit-font-smoothing'
  ];

  function parseColor(str) {
    const m = /rgba?\(([^)]+)\)/i.exec(str || '');
    if (!m) return null;
    const p = m[1].split(/[,\s/]+/).filter(Boolean).map(Number);
    if (p.length < 3 || p.slice(0, 3).some(Number.isNaN)) return null;
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
  }

  const toCss = c => `rgb(${Math.round(c.r)}, ${Math.round(c.g)}, ${Math.round(c.b)})`;

  const over = (fg, bg) => ({
    r: fg.r * fg.a + bg.r * (1 - fg.a),
    g: fg.g * fg.a + bg.g * (1 - fg.a),
    b: fg.b * fg.a + bg.b * (1 - fg.a),
    a: 1
  });

  function luminance(c) {
    const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
  }

  const contrast = (a, b) => {
    const x = luminance(a), y = luminance(b);
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  };

  /** What colour is actually behind this element? Walk up until something is
      opaque, compositing any translucent layers on the way. */
  function pageBackground(el) {
    const layers = [];
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      const c = parseColor(getComputedStyle(n).backgroundColor);
      if (!c || c.a === 0) continue;
      layers.push(c);
      if (c.a >= 1) break;
    }
    let base = (layers.length && layers[layers.length - 1].a >= 1)
      ? layers.pop()
      : { r: 255, g: 255, b: 255, a: 1 };       // the page's own default
    for (let i = layers.length - 1; i >= 0; i--) base = over(layers[i], base);
    return base;
  }

  /** Snapshot everything the element is about to lose. Call BEFORE moving it. */
  function captureContext(el) {
    const src = el.parentElement || document.body || document.documentElement;
    const cs = getComputedStyle(src);
    const inherited = {};
    for (const prop of INHERITED) {
      const v = cs.getPropertyValue(prop);
      if (v) inherited[prop] = v;
    }

    let bg = pageBackground(el);
    const fg = parseColor(getComputedStyle(el).color)
      || parseColor(inherited.color)
      || { r: 0, g: 0, b: 0, a: 1 };

    // Last resort: if the real background still leaves the text unreadable,
    // fall back to plain white or near-black, whichever the text can sit on.
    if (contrast(fg, bg) < 2.5) {
      bg = luminance(fg) > 0.5 ? { r: 24, g: 24, b: 27, a: 1 } : { r: 255, g: 255, b: 255, a: 1 };
    }

    return { inherited, bg: toCss(bg), dark: luminance(bg) < 0.25 };
  }

  /** Collect videos across the document, descending into open shadow roots. */
  function allVideos(root = document, out = []) {
    for (const v of root.querySelectorAll('video')) out.push(v);
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) allVideos(el.shadowRoot, out);
    }
    return out;
  }

  /** Bigger + actually playing + loaded = more likely the one you meant. */
  function scoreVideo(v) {
    if (!v || !v.isConnected) return -1;
    let r;
    try { r = v.getBoundingClientRect(); } catch { return -1; }
    if (r.width < 80 || r.height < 60) return -1;
    try { if (!isVisible(v)) return -1; } catch { return -1; }
    let s = r.width * r.height;
    if (!v.paused && !v.ended) s *= 5;
    if (v.readyState >= 2) s *= 1.5;
    if (v.currentTime > 0) s *= 1.2;
    if (v.muted && v.paused) s *= 0.5;
    if (document.pictureInPictureElement === v) s *= 0.05;
    return s;
  }

  function bestVideo() {
    let best = null, bestScore = -1;
    for (const v of allVideos()) {
      const s = scoreVideo(v);
      if (s > bestScore) { best = v; bestScore = s; }
    }
    return bestScore > 0 ? best : null;
  }

  /** Strip the attributes/properties sites use to block PiP. */
  function unlock(v) {
    try { v.removeAttribute('disablePictureInPicture'); } catch {}
    try { v.disablePictureInPicture = false; } catch {}
    try {
      // Some players redefine the property on the element itself.
      const d = Object.getOwnPropertyDescriptor(v, 'disablePictureInPicture');
      if (d && !d.set && !d.writable) delete v.disablePictureInPicture;
    } catch {}
    try { v.removeAttribute('controlslist'); } catch {}
    try { v.autoPictureInPicture = true; } catch {}
  }

  /* ------------------------------------------- user-gesture fallback button */

  let launcher = null;
  function showLauncher(text, run) {
    hideLauncher();
    const host = document.createElement('div');
    host.dataset.picnpic = 'launcher';
    host.className = 'picnpic-launcher';
    host.innerHTML =
      '<button type="button" class="picnpic-launcher-btn"></button>' +
      '<button type="button" class="picnpic-launcher-x" aria-label="Dismiss">×</button>';
    host.querySelector('.picnpic-launcher-btn').textContent = text;
    host.querySelector('.picnpic-launcher-btn').addEventListener('click', async () => {
      hideLauncher();
      try { await run(); } catch (e) { toast('PicNPic: ' + (e && e.message || e)); }
    });
    host.querySelector('.picnpic-launcher-x').addEventListener('click', hideLauncher);
    (document.body || document.documentElement).appendChild(host);
    launcher = host;
    setTimeout(() => { if (launcher === host) hideLauncher(); }, 12000);
  }
  function hideLauncher() {
    if (launcher) { launcher.remove(); launcher = null; }
  }

  function toast(msg) {
    const t = document.createElement('div');
    t.dataset.picnpic = 'toast';
    t.className = 'picnpic-toast';
    t.textContent = msg;
    (document.body || document.documentElement).appendChild(t);
    setTimeout(() => t.remove(), 2600);
  }

  /** Chrome requires user activation for PiP. If we lost it, ask for a click. */
  async function withGesture(label, fn) {
    try { return await fn(); }
    catch (e) {
      const msg = String((e && e.message) || e);
      if ((e && e.name === 'NotAllowedError') || /gesture|user activation/i.test(msg)) {
        showLauncher(label, fn);
        return { ok: true, deferred: true };
      }
      throw e;
    }
  }

  /* --------------------------------------------------- 1. standard video PiP */

  async function popVideoNative() {
    if (document.pictureInPictureElement) {
      await document.exitPictureInPicture();
      return { ok: true, action: 'closed' };
    }
    const v = bestVideo();
    if (!v) return { ok: false, reason: 'no-video' };
    unlock(v);
    return withGesture('Pop out video', async () => {
      await v.requestPictureInPicture();
      return { ok: true, action: 'opened' };
    });
  }

  /* ------------------------------------------------------- 2. Document PiP  */

  const PIP_CSS = `
    html, body { margin:0; padding:0; height:100%; background:#000; overflow:hidden;
      font:13px/1.3 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; }
    #picnpic-shell { position:fixed; inset:0; display:flex; flex-direction:column; background:#000; }
    #picnpic-stage { flex:1 1 auto; min-height:0; display:flex; align-items:center;
      justify-content:center; overflow:auto; position:relative; }
    /* Text/markup mode: block layout, because flex centring clips the top of
       anything taller than the window and you can't scroll back up to it. */
    #picnpic-stage.text { display:block; padding:14px 18px; }
    #picnpic-stage.text > .picnpic-popped { width:100% !important; box-sizing:border-box !important;
      max-width:none !important; }
    .picnpic-popped { margin:0 !important; position:static !important; inset:auto !important;
      transform:none !important; max-width:100% !important; z-index:auto !important; float:none !important; }
    .picnpic-fill { width:100% !important; height:100% !important; max-height:100% !important;
      min-width:0 !important; min-height:0 !important; border:0 !important; object-fit:contain !important; }
    #picnpic-bar { flex:0 0 auto; display:flex; align-items:center; gap:2px; padding:4px 6px;
      background:rgba(14,14,16,.96); color:#f2f2f4; border-top:1px solid rgba(255,255,255,.08);
      transition:opacity .18s ease; user-select:none; }
    #picnpic-shell.idle #picnpic-bar { opacity:0; pointer-events:none; }
    #picnpic-bar button { all:unset; display:grid; place-items:center; width:28px; height:28px;
      border-radius:7px; cursor:pointer; color:#f2f2f4; font-size:12px; font-weight:600; }
    #picnpic-bar button:hover { background:rgba(255,255,255,.12); }
    #picnpic-bar button.wide { width:auto; padding:0 7px; font-variant-numeric:tabular-nums; }
    #picnpic-bar svg { width:16px; height:16px; fill:currentColor; }
    #picnpic-seek { flex:1 1 auto; min-width:40px; height:4px; -webkit-appearance:none;
      appearance:none; background:rgba(255,255,255,.22); border-radius:99px; margin:0 6px; cursor:pointer; }
    #picnpic-seek::-webkit-slider-thumb { -webkit-appearance:none; width:11px; height:11px;
      border-radius:50%; background:#fff; }
    #picnpic-time { font-size:11px; opacity:.75; font-variant-numeric:tabular-nums; white-space:nowrap; }
  `;

  function copyStyles(doc) {
    const base = doc.createElement('base');
    base.href = location.href;              // keeps relative url()s resolving
    doc.head.appendChild(base);

    try { doc.adoptedStyleSheets = Array.from(document.adoptedStyleSheets); } catch {}

    for (const sheet of Array.from(document.styleSheets)) {
      try {
        const css = Array.from(sheet.cssRules).map(r => r.cssText).join('\n');
        const s = doc.createElement('style');
        if (sheet.media && sheet.media.mediaText) s.media = sheet.media.mediaText;
        s.textContent = css;
        doc.head.appendChild(s);
      } catch {
        // Cross-origin stylesheet: re-link it instead of reading it.
        if (sheet.href) {
          const l = doc.createElement('link');
          l.rel = 'stylesheet';
          l.href = sheet.href;
          doc.head.appendChild(l);
        }
      }
    }
    const own = doc.createElement('style');
    own.textContent = PIP_CSS;
    doc.head.appendChild(own);
  }

  const fmt = t => {
    if (!isFinite(t)) return '--:--';
    t = Math.max(0, Math.floor(t));
    const h = Math.floor(t / 3600), m = Math.floor(t % 3600 / 60), s = t % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : String(m)) + ':' + String(s).padStart(2, '0');
  };

  const ICON = {
    play: '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>',
    pause: '<svg viewBox="0 0 24 24"><path d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg>',
    back: '<svg viewBox="0 0 24 24"><path d="M12 5V1L7 6l5 5V7a5 5 0 1 1-5 5H5a7 7 0 1 0 7-7z"/></svg>',
    fwd: '<svg viewBox="0 0 24 24"><path d="M12 5V1l5 5-5 5V7a5 5 0 1 0 5 5h2a7 7 0 1 1-7-7z"/></svg>',
    vol: '<svg viewBox="0 0 24 24"><path d="M4 9v6h3l5 4V5L7 9H4zm12.5 3a4.5 4.5 0 0 0-2.5-4v8a4.5 4.5 0 0 0 2.5-4z"/></svg>',
    mute: '<svg viewBox="0 0 24 24"><path d="M4 9v6h3l5 4V5L7 9H4zm15.1-1.5-1.4 1.4L19.2 12l-1.5 1.5 1.4 1.4L20.6 12l-1.5-4.5z"/></svg>',
    home: '<svg viewBox="0 0 24 24"><path d="M3 5h18v14H3V5zm2 2v10h14V7H5zm6 2h6v6h-6V9z"/></svg>'
  };

  function buildControls(pip, video) {
    const d = pip.document;
    const bar = d.createElement('div');
    bar.id = 'picnpic-bar';

    const mk = (html, title, fn, cls) => {
      const b = d.createElement('button');
      b.innerHTML = html;
      b.title = title;
      if (cls) b.className = cls;
      b.addEventListener('click', e => { e.preventDefault(); fn(b); });
      return b;
    };

    const playBtn = mk(video.paused ? ICON.play : ICON.pause, 'Play / pause (space)',
      () => { video.paused ? video.play() : video.pause(); });
    const back = mk(ICON.back, 'Back 10s', () => { video.currentTime -= 10; });
    const fwd = mk(ICON.fwd, 'Forward 10s', () => { video.currentTime += 10; });

    const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
    const speed = mk('1×', 'Playback speed', b => {
      const i = SPEEDS.indexOf(video.playbackRate);
      video.playbackRate = SPEEDS[(i + 1) % SPEEDS.length] ?? 1;
      b.textContent = video.playbackRate + '×';
    }, 'wide');
    speed.textContent = video.playbackRate + '×';

    const vol = mk(video.muted ? ICON.mute : ICON.vol, 'Mute / unmute (m)', b => {
      video.muted = !video.muted;
      b.innerHTML = video.muted ? ICON.mute : ICON.vol;
    });

    const seek = d.createElement('input');
    seek.id = 'picnpic-seek';
    seek.type = 'range';
    seek.min = 0; seek.max = 1000; seek.value = 0;
    let scrubbing = false;
    seek.addEventListener('pointerdown', () => { scrubbing = true; });
    seek.addEventListener('pointerup', () => { scrubbing = false; });
    seek.addEventListener('input', () => {
      if (isFinite(video.duration)) video.currentTime = (seek.value / 1000) * video.duration;
    });

    const time = d.createElement('span');
    time.id = 'picnpic-time';

    const home = mk(ICON.home, 'Send back to the tab', () => restore());

    bar.append(playBtn, back, fwd, seek, time, speed, vol, home);

    const sync = () => {
      playBtn.innerHTML = video.paused ? ICON.play : ICON.pause;
      time.textContent = fmt(video.currentTime) + ' / ' + fmt(video.duration);
      if (!scrubbing && isFinite(video.duration) && video.duration > 0) {
        seek.value = String((video.currentTime / video.duration) * 1000);
      }
    };
    for (const ev of ['timeupdate', 'play', 'pause', 'durationchange', 'loadedmetadata', 'ratechange']) {
      video.addEventListener(ev, sync);
    }
    sync();
    const ticker = pip.setInterval(sync, 500);
    pip.addEventListener('pagehide', () => pip.clearInterval(ticker), { once: true });

    // Keyboard shortcuts inside the floating window.
    d.addEventListener('keydown', e => {
      if (e.target instanceof pip.HTMLInputElement) return;
      const k = e.key.toLowerCase();
      if (k === ' ' || k === 'k') { e.preventDefault(); video.paused ? video.play() : video.pause(); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); video.currentTime += e.shiftKey ? 30 : 5; }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); video.currentTime -= e.shiftKey ? 30 : 5; }
      else if (e.key === 'ArrowUp') { e.preventDefault(); video.volume = clamp(video.volume + .1, 0, 1); }
      else if (e.key === 'ArrowDown') { e.preventDefault(); video.volume = clamp(video.volume - .1, 0, 1); }
      else if (k === 'm') { video.muted = !video.muted; vol.innerHTML = video.muted ? ICON.mute : ICON.vol; }
      else if (k === '>' || k === '.') { video.playbackRate = clamp(video.playbackRate + .25, .25, 4); speed.textContent = video.playbackRate + '×'; }
      else if (k === '<' || k === ',') { video.playbackRate = clamp(video.playbackRate - .25, .25, 4); speed.textContent = video.playbackRate + '×'; }
    });

    return bar;
  }

  /** Move `el` out of the page and into a floating always-on-top window. */
  async function popElement(el, opts = {}) {
    if (!IS_TOP) return { ok: false, reason: 'not-top' };
    if (!HAS_DOC_PIP) return { ok: false, reason: 'no-document-pip' };
    if (!el || !el.isConnected) return { ok: false, reason: 'no-element' };
    if (el === document.body || el === document.documentElement) {
      return { ok: false, reason: 'pick-something-smaller' };
    }

    if (session.win && !session.win.closed) restore();

    const rect = el.getBoundingClientRect();
    const video = el.localName === 'video' ? el : el.querySelector && el.querySelector('video');
    const ratio = video && video.videoWidth ? video.videoHeight / video.videoWidth
      : rect.width ? rect.height / rect.width : 9 / 16;
    const width = clamp(Math.round(rect.width) || settings.width, 240, 1600);
    const height = clamp(Math.round(width * ratio) + (video && settings.controls ? 36 : 0), 160, 1200);

    return withGesture(opts.label || 'Pop out', async () => {
      const pip = await documentPictureInPicture.requestWindow({
        width, height, disallowReturnToOpener: false
      });
      copyStyles(pip.document);

      const shell = pip.document.createElement('div');
      shell.id = 'picnpic-shell';
      const stage = pip.document.createElement('div');
      stage.id = 'picnpic-stage';
      shell.appendChild(stage);
      pip.document.body.appendChild(shell);

      // Media looks best letterboxed on black. Everything else should keep the
      // colours and typography it had on the page, so copy them over now while
      // the element is still sitting in its original ancestors.
      const isMedia = !!video || ['iframe', 'canvas', 'img', 'svg', 'embed'].includes(el.localName);
      if (!isMedia) {
        const ctx = captureContext(el);
        pip.document.documentElement.style.colorScheme = ctx.dark ? 'dark' : 'light';
        pip.document.documentElement.style.background = ctx.bg;
        pip.document.body.style.background = ctx.bg;
        shell.style.background = ctx.bg;
        stage.classList.add('text');
        for (const [prop, val] of Object.entries(ctx.inherited)) stage.style.setProperty(prop, val);
      }

      // Leave a same-size placeholder so the page doesn't reflow.
      const ph = document.createElement('div');
      ph.dataset.picnpic = 'placeholder';
      ph.className = 'picnpic-placeholder';
      ph.style.width = rect.width + 'px';
      ph.style.height = rect.height + 'px';
      ph.innerHTML = '<span>Playing in PicNPic</span>';
      el.parentNode.insertBefore(ph, el);

      session.prevStyle = el.getAttribute('style');
      session.el = el;
      session.placeholder = ph;
      session.win = pip;

      stage.appendChild(el);
      el.classList.add('picnpic-popped');
      if (isMedia) el.classList.add('picnpic-fill');
      else el.style.width = '100%';
      if (video) video.classList.add('picnpic-fill');

      if (video && settings.controls) {
        shell.appendChild(buildControls(pip, video));
        let t;
        const wake = () => {
          shell.classList.remove('idle');
          clearTimeout(t);
          t = pip.setTimeout(() => shell.classList.add('idle'), 2200);
        };
        pip.addEventListener('pointermove', wake);
        pip.addEventListener('keydown', wake);
        wake();
      }

      // "Back to tab" button, window close, or tab navigation all restore it.
      pip.addEventListener('pagehide', () => restore(true), { once: true });
      return { ok: true, action: 'opened' };
    });
  }

  /** Put the popped element back where it came from. */
  function restore(fromPagehide = false) {
    const { el, placeholder, prevStyle, win } = session;
    if (el && placeholder && placeholder.parentNode) {
      el.classList.remove('picnpic-popped', 'picnpic-fill');
      const v = el.localName === 'video' ? el : el.querySelector && el.querySelector('video');
      if (v) v.classList.remove('picnpic-fill');
      if (prevStyle === null) el.removeAttribute('style');
      else el.setAttribute('style', prevStyle);
      placeholder.parentNode.insertBefore(el, placeholder);
      placeholder.remove();
    }
    session.el = session.placeholder = session.prevStyle = null;
    if (win && !win.closed && !fromPagehide) win.close();
    session.win = null;
    return { ok: true, action: 'closed' };
  }

  /* ----------------------------------------------------------- element picker */

  function stopPicker() {
    if (!session.picking) return { ok: true };
    session.picking.teardown();
    session.picking = null;
    return { ok: true, action: 'cancelled' };
  }

  function startPicker() {
    if (!IS_TOP) return { ok: false, reason: 'not-top' };
    if (!HAS_DOC_PIP) return { ok: false, reason: 'no-document-pip' };
    if (session.picking) return stopPicker();

    const root = document.documentElement;
    const hl = document.createElement('div');
    hl.dataset.picnpic = 'highlight';
    hl.className = 'picnpic-hl';
    const label = document.createElement('div');
    label.dataset.picnpic = 'label';
    label.className = 'picnpic-hl-label';
    const hint = document.createElement('div');
    hint.dataset.picnpic = 'hint';
    hint.className = 'picnpic-hint';
    hint.innerHTML = '<b>Click</b> an element to pop it out · ' +
      '<b>↑ ↓</b> grow / shrink selection · <b>Esc</b> cancel';
    root.append(hl, label, hint);
    document.documentElement.classList.add('picnpic-picking');

    let target = null;
    let lastHover = null;

    const paint = () => {
      if (!target || !target.isConnected) { hl.style.display = 'none'; label.style.display = 'none'; return; }
      const r = target.getBoundingClientRect();
      hl.style.display = 'block';
      hl.style.transform = `translate(${r.left}px, ${r.top}px)`;
      hl.style.width = r.width + 'px';
      hl.style.height = r.height + 'px';

      const name = target.localName +
        (target.id ? '#' + target.id : '') +
        (target.classList.length ? '.' + [...target.classList].slice(0, 2).join('.') : '');
      const warn = target.localName === 'iframe' ? '  ⚠ iframe will reload' : '';
      label.textContent = `${name}  ${Math.round(r.width)}×${Math.round(r.height)}${warn}`;
      label.style.display = 'block';
      const top = r.top > 26 ? r.top - 24 : r.bottom + 4;
      label.style.transform = `translate(${Math.max(4, r.left)}px, ${top}px)`;
    };

    const onMove = e => {
      const el = document.elementFromPoint(e.clientX, e.clientY);
      if (!el || isOurs(el) || el === lastHover) return;
      lastHover = el;
      target = el;
      paint();
    };

    const onKey = e => {
      if (e.key === 'Escape') { e.preventDefault(); stopPicker(); return; }
      if (!target) return;
      if (e.key === 'ArrowUp' && target.parentElement && target.parentElement !== document.documentElement) {
        e.preventDefault(); target = target.parentElement; paint();
      } else if (e.key === 'ArrowDown') {
        const kid = [...target.children].find(c => !isOurs(c) && c.getBoundingClientRect().width > 20);
        if (kid) { e.preventDefault(); target = kid; paint(); }
      } else if (e.key === 'Enter') {
        e.preventDefault(); choose();
      }
    };

    const swallow = e => {
      if (isOurs(e.target)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.type === 'click') choose();
    };

    function choose() {
      const el = target;
      stopPicker();
      if (el) popElement(el, { label: 'Pop out this element' })
        .then(r => { if (r && !r.ok) toast('PicNPic: ' + (r.reason || 'could not pop that out')); })
        .catch(err => toast('PicNPic: ' + (err && err.message || err)));
    }

    const opts = { capture: true, passive: false };
    window.addEventListener('mousemove', onMove, { capture: true, passive: true });
    window.addEventListener('scroll', paint, { capture: true, passive: true });
    window.addEventListener('resize', paint, true);
    window.addEventListener('keydown', onKey, opts);
    for (const t of ['click', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'auxclick', 'contextmenu']) {
      window.addEventListener(t, swallow, opts);
    }

    session.picking = {
      teardown() {
        hl.remove(); label.remove(); hint.remove();
        document.documentElement.classList.remove('picnpic-picking');
        window.removeEventListener('mousemove', onMove, true);
        window.removeEventListener('scroll', paint, true);
        window.removeEventListener('resize', paint, true);
        window.removeEventListener('keydown', onKey, opts);
        for (const t of ['click', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'auxclick', 'contextmenu']) {
          window.removeEventListener(t, swallow, opts);
        }
      }
    };
    return { ok: true, action: 'picking' };
  }

  /* ------------------------------------------------------------- auto-PiP     */

  document.addEventListener('visibilitychange', async () => {
    if (!settings.autoPip) return;
    if (document.visibilityState === 'hidden') {
      if (session.win || document.pictureInPictureElement) return;
      const v = bestVideo();
      if (!v || v.paused || v.ended) return;
      unlock(v);
      try { await v.requestPictureInPicture(); } catch {}
    } else if (document.pictureInPictureElement) {
      // Dock it back when you return to the tab.
      try { await document.exitPictureInPicture(); } catch {}
    }
  });

  /* ------------------------------------------------------------- messaging    */

  const handlers = {
    'pop-video': () => popVideoNative(),
    'pop-video-doc': async () => {
      const v = bestVideo();
      if (!v) return { ok: false, reason: 'no-video' };
      unlock(v);
      return popElement(v, { label: 'Pop out video' });
    },
    'pick-element': () => startPicker(),
    'cancel-pick': () => stopPicker(),
    'restore': () => {
      stopPicker();
      if (document.pictureInPictureElement) { document.exitPictureInPicture().catch(() => {}); }
      return restore();
    },
    'probe': () => ({
      ok: true,
      isTop: IS_TOP,
      hasDocPip: HAS_DOC_PIP,
      videoScore: (() => { const v = bestVideo(); return v ? scoreVideo(v) : -1; })(),
      live: !!(session.win && !session.win.closed) || !!document.pictureInPictureElement,
      picking: !!session.picking
    })
  };

  chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
    const fn = handlers[msg && msg.type];
    if (!fn) return false;
    Promise.resolve()
      .then(fn)
      .then(r => respond(r || { ok: true }))
      .catch(e => respond({ ok: false, reason: String((e && e.message) || e) }));
    return true; // async response
  });

  window.__PicNPic = { scoreVideo: () => { const v = bestVideo(); return v ? scoreVideo(v) : -1; } };
})();
