<h1 align="center">PicNPic</h1>

<p align="center">
  <b>Pop any video — or any piece of any page — into an always-on-top floating window.</b><br>
  A dependency-free Chrome extension built on Manifest V3 and the Document Picture-in-Picture API.
</p>

<p align="center">
  <img alt="Manifest V3" src="https://img.shields.io/badge/Manifest-V3-5b8cff">
  <img alt="Chrome 116+" src="https://img.shields.io/badge/Chrome-116%2B-5b8cff">
  <img alt="Dependencies" src="https://img.shields.io/badge/dependencies-0-success">
  <img alt="Build step" src="https://img.shields.io/badge/build%20step-none-success">
  <img alt="License" src="https://img.shields.io/badge/license-MIT-black">
</p>

---

## The problem

Chrome ships Picture-in-Picture, but it's deliberately narrow:

1. **It only understands `<video>`.** A live scoreboard, a Twitch chat panel, a
   lap timer, a docs sidebar, a canvas-rendered player — none of them can float.
2. **Sites switch it off.** One attribute, `disablePictureInPicture`, and the
   browser's own feature disappears from a page you're already allowed to watch.
3. **The controls are Chrome's.** No playback speed, no ±10s, no seek bar.
4. **Finding the right video is on you.** Pages routinely carry five `<video>`
   elements — an autoplay hero, two ad slots, a muted background loop, and the
   one you actually care about, three iframes deep.

PicNPic fixes all four.

## What it does

| | |
|---|---|
| **Forces PiP on hostile sites** | Strips `disablePictureInPicture` — attribute *and* property — before asking |
| **Pops out non-video elements** | Any DOM node becomes a floating always-on-top window |
| **Finds the right video** | Scores every video in every frame, including inside shadow DOM |
| **Real controls** | Play/pause, ±10s, seek bar, 0.5×–2× speed, mute, back-to-tab |
| **Restores perfectly** | The element returns to its exact spot with its original inline styles |
| **Asks for nothing up front** | `activeTab` only — no "read your data on all websites" warning at install |

---

## Install

No build step. Nothing to compile. Clone and load:

```bash
git clone https://github.com/ENOBANBU/PicNPic.git
```

1. Open `chrome://extensions`
2. Enable **Developer mode** (top-right)
3. **Load unpacked** → select the `PicNPic` folder
4. Pin it to the toolbar

Chrome **116+** is required for element popping (Document Picture-in-Picture).
Native video PiP works further back.

## Use

| What | How |
|---|---|
| Pop out the page's main video | `⌘⇧P` / `Ctrl+Shift+P`, or toolbar → *Pop out the video* |
| Pop it out **with custom controls** | toolbar → *Pop out with controls* |
| Pop out **any element** | `⌘⇧E` / `Ctrl+Shift+E`, hover, click |
| Send everything back | toolbar → *Send everything back* |

**While picking:** `↑`/`↓` grow or shrink the selection · `Enter` confirm · `Esc` cancel

**Inside a popped-out video:** `space`/`k` play-pause · `←`/`→` ±5s (`⇧` for ±30s) ·
`↑`/`↓` volume · `m` mute · `,`/`.` speed

Rebind the shortcuts at `chrome://extensions/shortcuts`. The popup reads the live
binding via `chrome.commands.getAll()`, so its key caps never go stale.

---

# How it's built

## Stack: deliberately none

| Layer | Choice | Reasoning |
|---|---|---|
| UI | Plain HTML + CSS | The popup is a 304px panel with six controls. React is ~140 KB to render that. |
| Logic | Vanilla JS (ES2022) | Chrome executes the files as-is. |
| Build | **Nothing** | No npm, no bundler, no `node_modules`, no transpile. Save → reload → test. |
| Platform | Chrome Extensions **Manifest V3** | MV2 is end-of-life. |
| Types | None | 900 lines across 3 files; JSDoc on the non-obvious parts carries the weight. |

Every "feature" below is a **browser API**, not a library. Total dependency count: zero.
The repo you clone is byte-for-byte the extension Chrome runs — which matters for a
security-sensitive thing like an extension, because there's no build output to audit.

## Architecture: three isolated worlds

An extension is not one program. It's three JavaScript contexts that **cannot see
each other's variables** and communicate only by passing JSON.

```
┌─ POPUP ─ src/popup/ ──────────────────────────┐
│  An ordinary web page in a panel.             │
│  Exists only while open; dies on close.       │
│  Can't touch the page. Can't keep state.      │
└───────────────┬───────────────────────────────┘
                │  chrome.runtime.sendMessage({ scope:'picnpic-bg', action })
                ▼
┌─ SERVICE WORKER ─ src/background.js ──────────┐
│  No DOM. No window. Event-driven.             │
│  Chrome KILLS IT after ~30s idle and respawns │
│  it on the next event → holds zero state.     │
│  Owns: injection, frame selection, shortcuts. │
└───────────────┬───────────────────────────────┘
                │  chrome.scripting.executeScript({ allFrames:true })
                │  chrome.tabs.sendMessage(tabId, msg, { frameId })
                ▼
┌─ CONTENT SCRIPT ─ src/content/content.js ─────┐
│  ONE COPY PER FRAME (main page + every iframe)│
│  Runs inside the page, in an "isolated world".│
│  Owns: everything that touches the DOM.       │
└───────────────────────────────────────────────┘
```

### The isolated world is the whole game

A content script shares the page's **DOM** but gets its own **JavaScript globals**.

- ✅ You can grab the site's `<video>` and call methods on it — *it is the same
  object in memory*. Your `video` and their `video` are one node.
- ❌ You cannot call the site's `player.togglePiP()`. Their `window` and yours are
  different objects. Their variables are invisible to you and yours to them.

This asymmetry is precisely why the unlock works:

```js
function unlock(v) {
  v.removeAttribute('disablePictureInPicture');   // same DOM node the site owns
  v.disablePictureInPicture = false;
  // Some players redefine the property directly on the element:
  const d = Object.getOwnPropertyDescriptor(v, 'disablePictureInPicture');
  if (d && !d.set && !d.writable) delete v.disablePictureInPicture;
  v.removeAttribute('controlslist');
}
```

PiP blocking isn't DRM or a protocol-level restriction — it's a **boolean on an
element you share**. Three lines erase it. The third line matters because a
handful of players define a non-writable own-property to resist exactly the
first two.

---

## The two Picture-in-Picture APIs

These are not two flavors of one feature. They are different mechanisms with
opposite strengths, and PicNPic uses both.

| | `video.requestPictureInPicture()` | `documentPictureInPicture.requestWindow()` |
|---|---|---|
| **Since** | Chrome 70 | Chrome 116 |
| **Accepts** | A `<video>` only | **Any HTML you want** |
| **Window content** | Chrome paints it; you can't touch it | A real `document` you fully control |
| **Controls** | Chrome's, fixed | Yours — any HTML/CSS/JS |
| **Cross-origin iframes** | ✅ **Works** | ❌ Top frame only |
| **Used for** | The fast path, embeds | Element popping, custom controls |

The iframe asymmetry drives the whole design. Most embedded players (YouTube,
Vimeo, nearly every news site) live in a cross-origin iframe. The top frame
*cannot see into them* — `iframe.contentDocument` throws. So Document PiP can
never reach that video, but the standard API can, because the content script is
**also injected into the iframe itself** and runs the call from inside.

That's why there are two separate "pop out video" buttons rather than one.

---

## Flow A — `⌘⇧P` → pop out the main video

### The real problem: which frame, and which video?

A news article might have eight frames and twelve videos. Solving this cleanly is
the most reusable idea in the codebase.

**Step 1.** The service worker injects the content script into *every* frame:

```js
await chrome.scripting.insertCSS({ target: { tabId, allFrames: true }, files: CSS });
await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: JS });
```

**Step 2.** It runs a tiny probe in every frame simultaneously:

```js
const results = await chrome.scripting.executeScript({
  target: { tabId, allFrames: true },
  func: () => (window.__PicNPic ? window.__PicNPic.scoreVideo() : -1)
});
```

**The trick worth stealing:** `executeScript` returns an array where each entry
carries both `result` **and `frameId`**. One round trip gets you every frame's
answer *plus the address to reply to*. No message plumbing, no correlation IDs,
no waiting on N separate responses.

**Step 3.** Take the max and message only the winner:

```js
chrome.tabs.sendMessage(tabId, { type: 'pop-video' }, { frameId: best.frameId });
```

(`chrome.tabs.sendMessage` without a `frameId` broadcasts to all frames and keeps
only the *first* reply — useless for a "who has the best video?" question, which
is what pushed the design toward `executeScript`'s return values.)

### Scoring "the video you actually meant"

```js
function scoreVideo(v) {
  if (!v.isConnected) return -1;
  const r = v.getBoundingClientRect();
  if (r.width < 80 || r.height < 60) return -1;   // tracking pixels, sprite loops
  if (!isVisible(v)) return -1;                   // display:none, opacity:0, 0×0

  let s = r.width * r.height;                     // big = probably the main one
  if (!v.paused && !v.ended) s *= 5;              // playing beats paused, decisively
  if (v.readyState >= 2)     s *= 1.5;            // has real frames, not an empty shell
  if (v.currentTime > 0)     s *= 1.2;            // you've been watching it
  if (v.muted && v.paused)   s *= 0.5;            // smells like a background/ad loop
  if (document.pictureInPictureElement === v) s *= 0.05;  // already floating
  return s;
}
```

Multiplicative rather than additive so the signals compound: a large *playing*
video outranks a larger paused one, which is the judgment a human makes instantly
and a naive `max(area)` gets wrong on every site with an autoplay hero banner.

### Finding candidates inside shadow DOM

`document.querySelectorAll('video')` **misses** players built as web components,
which is most modern ones. Shadow roots need explicit recursion:

```js
function allVideos(root = document, out = []) {
  for (const v of root.querySelectorAll('video')) out.push(v);
  for (const el of root.querySelectorAll('*'))
    if (el.shadowRoot) allVideos(el.shadowRoot, out);   // descend
  return out;
}
```

Only `mode: 'open'` shadow roots are reachable. Closed ones are genuinely sealed —
one of the few real dead ends in the project.

---

## Flow B — `⌘⇧E` → pick any element

### The picker overlay

It has to highlight whatever you hover without ever intercepting the mouse itself:

```css
.picnpic-hl {
  position: fixed;
  pointer-events: none;                        /* mouse passes straight through */
  border: 2px solid #5b8cff;
  box-shadow: 0 0 0 9999px rgba(0,0,0,.22);    /* dims the entire rest of the page */
}
```

Two deliberate tricks:

- **`pointer-events: none`** means `document.elementFromPoint(x, y)` returns the
  *page's* element, never the highlight box. Without it the overlay would hover
  itself, forever.
- **A 9999px spread `box-shadow`** turns one element into a full-screen dimmer
  with a perfect cut-out hole. No second overlay element, no SVG mask, no
  four-rectangle "letterbox" hack.

Position updates use `transform: translate()` rather than `top`/`left` — transforms
are compositor-only, so dragging the mouse across the page doesn't trigger layout
on every frame.

### Swallowing the page's events

Clicking a video to *select* it must not also *play* it. Every pointer event is
intercepted in the **capture phase**, which runs top-down from `window` before the
event ever reaches its target:

```js
const swallow = e => {
  if (isOurs(e.target)) return;
  e.preventDefault();
  e.stopImmediatePropagation();    // not stopPropagation — kills same-element listeners too
  if (e.type === 'click') choose();
};

for (const t of ['click','mousedown','mouseup','pointerdown','pointerup','auxclick','contextmenu'])
  window.addEventListener(t, swallow, { capture: true, passive: false });
```

`stopImmediatePropagation` (not plain `stopPropagation`) because some sites attach
several listeners to the *same* node; plain propagation-stopping still lets the
siblings fire. And `passive: false` is mandatory — `preventDefault()` is a silent
no-op inside a passive listener.

Hover tracking walks the tree with `↑`/`↓`, which is what makes the picker usable:
you rarely land on exactly the right node, but its parent is one keypress away.

### Moving the element — node adoption

```js
const pip = await documentPictureInPicture.requestWindow({ width, height });
copyStyles(pip.document);

const ph = document.createElement('div');          // placeholder, identical size
ph.style.width  = rect.width + 'px';
ph.style.height = rect.height + 'px';
el.parentNode.insertBefore(ph, el);                // hold the gap open

session.prevStyle = el.getAttribute('style');      // remember exactly how it looked
stage.appendChild(el);                             // ← teleports into the other document
```

That last line is **cross-document node adoption**: the node is removed from one
`document` and inserted into another. The property everything depends on:

> **A `<video>` keeps playing through adoption.** No reload, no buffer loss, no
> seek back to zero. The media element's internal state survives the move.

An `<iframe>` is the exact opposite — adoption *always* reloads it, because an
iframe's document is torn down the moment it leaves the tree. That's a spec-level
rule, not a bug I can engineer around, so the picker labels iframes with a ⚠ and
the README tells you to target the `<video>` inside instead.

The **placeholder** exists because yanking an element out of a flex or grid
container collapses the layout behind it — the page visibly jumps, and on some
sites the resize handler then tears the player down entirely. A same-size div
holds the hole open. Restoring is the mirror image:

```js
function restore() {
  if (prevStyle === null) el.removeAttribute('style');   // it had no style attr — don't invent one
  else el.setAttribute('style', prevStyle);              // byte-exact, including vendor junk
  placeholder.parentNode.insertBefore(el, placeholder);  // back in the same slot
  placeholder.remove();
}
```

Keeping `prevStyle === null` distinct from `prevStyle === ''` matters: adding an
empty `style=""` attribute changes CSS specificity debugging and trips up sites
that test `el.hasAttribute('style')`.

### Styling a window that inherits nothing

A fresh Document PiP window is a blank `about:blank`. It has **none** of the
page's CSS, so a popped-out element arrives completely unstyled. The fix is to
clone the CSSOM:

```js
function copyStyles(doc) {
  const base = doc.createElement('base');
  base.href = location.href;              // so relative url(../fonts/x.woff) still resolves
  doc.head.appendChild(base);

  for (const sheet of document.styleSheets) {
    try {
      const css = [...sheet.cssRules].map(r => r.cssText).join('\n');
      const s = doc.createElement('style');
      s.textContent = css;
      doc.head.appendChild(s);
    } catch {
      // SecurityError — cross-origin sheet, rules unreadable. Re-link it by URL.
      if (sheet.href) {
        const l = doc.createElement('link');
        l.rel = 'stylesheet';
        l.href = sheet.href;
        doc.head.appendChild(l);
      }
    }
  }
}
```

Reading `.cssRules` on a stylesheet served from another origin **throws a
`SecurityError`**. That `try/catch` isn't defensive padding — it's the actual
control flow for every CDN-hosted stylesheet, which is most of them. The fallback
costs a second network fetch but the file is already in cache.

The `<base href>` is the detail people miss: without it the new document's base
URL is `about:blank`, and every relative font, background image and `@import` in
the copied CSS resolves to nothing.

### The control bar

Because the PiP window is a real document, the controls are just DOM:

```js
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
speed.addEventListener('click', b => {
  const i = SPEEDS.indexOf(video.playbackRate);
  video.playbackRate = SPEEDS[(i + 1) % SPEEDS.length] ?? 1;
  b.textContent = video.playbackRate + '×';
});
```

Kept in sync by both media events *and* a 500 ms interval — `timeupdate` fires at
an unreliable 4–66 Hz and stops entirely while paused, so the clock would freeze
mid-scrub without the poll. Handlers live on `pip.document`, and the ticker uses
`pip.setInterval` so it dies with the window.

The bar auto-hides after 2.2 s of no pointer movement via a single `.idle` class
and a CSS opacity transition.

---

## The one genuinely hard constraint: user activation

Chrome refuses to open any PiP window unless it's responding to a **real user
gesture**. The hop from keyboard shortcut → service worker → `executeScript` →
`sendMessage` → content script sometimes loses that activation flag.

Rather than fail silently (the worst possible UX — the shortcut just appears
broken), the content script catches it and *buys a gesture back*:

```js
async function withGesture(label, fn) {
  try { return await fn(); }
  catch (e) {
    if (e.name === 'NotAllowedError' || /gesture|user activation/i.test(e.message)) {
      showLauncher(label, fn);        // blue button in the page corner
      return { ok: true, deferred: true };   // your click re-runs the exact same fn
    }
    throw e;
  }
}
```

The failed operation is captured as a closure and re-invoked from a genuine
click handler. One extra click, and it always works.

This is also why **auto-PiP on tab switch is off by default and documented as
best-effort**: there is no gesture when you ⌘-Tab away. Google Meet manages it
through a browser allowlist that ordinary extensions don't get.

---

## Permissions: earning trust at install time

```json
"permissions": ["activeTab", "scripting", "storage"],
"optional_host_permissions": ["<all_urls>"]
```

`activeTab` is the good citizen's grant: pressing the shortcut or clicking the
icon gives access to **that one tab, temporarily**, expiring on navigation. The
install dialog shows no "read and change all your data on all websites" warning,
because by default the extension genuinely cannot.

The *Run on all sites* toggle is an informed opt-in. It requests the host
permission at runtime (from a click — same gesture rule) and then registers a
persistent content script:

```js
chrome.scripting.registerContentScripts([{
  id: 'picnpic-auto',
  matches: ['<all_urls>'],
  js: ['src/content/content.js'],
  css: ['src/content/picker.css'],
  allFrames: true,
  runAt: 'document_idle'
}]);
```

Registration is reconciled on `onInstalled`, `onStartup`, `permissions.onAdded`
and `permissions.onRemoved`, so revoking the permission in Chrome's UI
immediately unregisters the script instead of leaving a ghost behind.

---

## Implementation notes

**Idempotent injection.** Pressing the shortcut twice re-runs `content.js` in the
same frame, and re-declaring a top-level `const` throws. The whole file is an IIFE
with a sentinel:

```js
(() => {
  if (window.__PicNPic) return;      // already injected, bail out
  /* ... 570 lines ... */
  window.__PicNPic = { scoreVideo };  // set LAST, so a mid-failure can retry
})();
```

Content scripts also can't be ES modules, so the IIFE does the job `import`/`export`
would otherwise do.

**`return true` is mandatory.** The single most common MV3 bug:

```js
chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  Promise.resolve().then(handler).then(respond);
  return true;   // keeps the port open past the synchronous return
});
```

Without it, `respond()` fires into a closed channel and the caller hangs forever.

**Two separate stylesheets.** `picker.css` is injected into the *page* (overlay,
placeholder, toast). `PIP_CSS`, a template string inside `content.js`, styles the
*floating window's* document. Different documents, different sheets — the PiP
window can't reach a file injected into the page.

**`!important` everywhere in `picker.css`.** Not laziness. The overlay has to win
against arbitrary hostile site CSS, including resets that target `div` directly.

**State lives in one object.** `session = { win, el, placeholder, prevStyle, picking }`
is the single source of truth for "is something popped out", which makes
`restore()` a pure teardown of exactly five fields and leaves an obvious seam for
multi-window support later (turn it into an array).

**The service worker holds nothing.** Chrome kills it after ~30 s idle. Every
handler re-derives what it needs from the tab. Settings go to `chrome.storage.sync`
(which also rides your Google account to other machines), and content scripts
listen on `storage.onChanged` so a toggle applies to open tabs without a reload.

**Icons** were generated by a throwaway Pillow script: draw at 8× and downscale
with LANCZOS for free antialiasing. Not part of the extension.

---

## Repository layout

```
manifest.json                 Permissions, entry points, keyboard shortcuts
src/
  background.js        150 L  Service worker: injection, frame scoring, commands,
                              permission reconciliation
  content/
    content.js         575 L  Video scoring · PiP unlock · Document PiP · element
                              picker · control bar · auto-PiP · restore logic
    picker.css                Page-side overlay, placeholder, toast, fallback button
  popup/
    popup.html                Panel markup
    popup.css                 Dark/light via prefers-color-scheme + CSS custom properties
    popup.js                  Actions, settings, live key caps
icons/                        16 / 32 / 48 / 128 px
```

## Development

```bash
# Edit any file, then:
#   chrome://extensions → PicNPic → ⟳ reload
#   (content script changes also need a page refresh)
```

Debugging each world separately:

| World | Where its console lives |
|---|---|
| Service worker | `chrome://extensions` → PicNPic → **service worker** link |
| Content script | The page's own DevTools console (context dropdown → PicNPic) |
| Popup | Right-click the toolbar icon → **Inspect popup** |
| PiP window | Right-click inside the floating window → **Inspect** |

The service worker going "inactive" in `chrome://extensions` is normal, not a crash.

## Known limitations

- **Popping an `<iframe>` reloads it.** Spec-level, unavoidable. The picker warns
  with a ⚠; target the `<video>` inside instead.
- **Auto-PiP on tab switch is best-effort.** No user gesture exists when you switch
  tabs, so Chrome blocks it on most pages. Off by default.
- **Closed shadow roots are unreachable.** `mode: 'closed'` is a real wall.
- **Constructed stylesheets** (`adoptedStyleSheets`) can't always cross documents,
  so a few heavily web-componentized players look off in the floating window.
- **A handful of sites tear down their player** when it leaves their layout tree.
  Rare; native video PiP is the safe path there.

## Roadmap

- [ ] Per-site memory — "on this site, always pop *this* selector"
- [ ] Multiple simultaneous PiP windows (`session` object → array)
- [ ] Remembered window size and position per site
- [ ] Subtitle rendering into the PiP document from the page's `TextTrack`s
- [ ] Audio-only mini player
- [ ] Firefox port (it has standard PiP; Document PiP support is the blocker)

## License

MIT — see [LICENSE](LICENSE).
