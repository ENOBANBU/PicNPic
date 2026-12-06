/**
 * PicNPic service worker.
 *
 * Owns injection + frame selection. The content script does the actual work.
 * With only `activeTab` we inject on demand (toolbar click or shortcut); if the
 * user opts in to all-sites access we also register a persistent content script
 * so auto-PiP works without touching the extension first.
 */

const CS_ID = 'picnpic-auto';
const FILES = { js: ['src/content/content.js'], css: ['src/content/picker.css'] };

/* --------------------------------------------------------------- injection */

async function inject(tabId, allFrames) {
  const target = { tabId, allFrames };
  await chrome.scripting.insertCSS({ target, files: FILES.css }).catch(() => {});
  await chrome.scripting.executeScript({ target, files: FILES.js });
}

/** Ask every frame how good its best video is; return the winning frameId. */
async function bestVideoFrame(tabId) {
  const results = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: () => (window.__PicNPic ? window.__PicNPic.scoreVideo() : -1)
  }).catch(() => []);

  let best = null;
  for (const r of results) {
    if (typeof r.result === 'number' && r.result > 0 && (!best || r.result > best.result)) best = r;
  }
  return best ? best.frameId : null;
}

function send(tabId, type, frameId) {
  const opts = frameId === undefined || frameId === null ? {} : { frameId };
  return chrome.tabs.sendMessage(tabId, { type }, opts).catch(e => ({
    ok: false, reason: String((e && e.message) || e)
  }));
}

async function flash(tabId, text) {
  try {
    await chrome.action.setBadgeBackgroundColor({ color: '#d1495b' });
    await chrome.action.setBadgeText({ tabId, text });
    setTimeout(() => chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {}), 2000);
  } catch {}
  console.warn('[PicNPic]', text);
}

/* ------------------------------------------------------------------ actions */

const actions = {
  /** Native video PiP — works inside cross-origin iframes too. */
  async popVideo(tabId) {
    await inject(tabId, true);
    const frameId = await bestVideoFrame(tabId);
    if (frameId === null) {
      // No scoring video anywhere; let the top frame report the failure.
      const r = await send(tabId, 'pop-video', 0);
      if (!r || !r.ok) await flash(tabId, 'no vid');
      return r;
    }
    return send(tabId, 'pop-video', frameId);
  },

  /** Document PiP of the video, so it gets our own controls. Top frame only. */
  async popVideoWithControls(tabId) {
    await inject(tabId, true);
    const r = await send(tabId, 'pop-video-doc', 0);
    if (r && r.ok) return r;
    // Video lives in an iframe (or Document PiP unavailable) -> native PiP.
    return actions.popVideo(tabId);
  },

  async pickElement(tabId) {
    await inject(tabId, false);
    const r = await send(tabId, 'pick-element', 0);
    if (!r || !r.ok) await flash(tabId, 'n/a');
    return r;
  },

  async restore(tabId) {
    await inject(tabId, true);
    return send(tabId, 'restore');
  },

  async probe(tabId) {
    await inject(tabId, true);
    return send(tabId, 'probe', 0);
  }
};

/* ------------------------------------------------------- persistent scripts */

async function syncRegistration() {
  const granted = await chrome.permissions.contains({ origins: ['<all_urls>'] }).catch(() => false);
  const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [CS_ID] }).catch(() => []);

  if (granted && existing.length === 0) {
    await chrome.scripting.registerContentScripts([{
      id: CS_ID,
      matches: ['<all_urls>'],
      js: FILES.js,
      css: FILES.css,
      allFrames: true,
      runAt: 'document_idle'
    }]).catch(e => console.warn('[PicNPic] register failed', e));
  } else if (!granted && existing.length) {
    await chrome.scripting.unregisterContentScripts({ ids: [CS_ID] }).catch(() => {});
  }
}

chrome.runtime.onInstalled.addListener(syncRegistration);
chrome.runtime.onStartup.addListener(syncRegistration);
chrome.permissions.onAdded.addListener(syncRegistration);
chrome.permissions.onRemoved.addListener(syncRegistration);

/* ------------------------------------------------------------------ wiring  */

const COMMANDS = { 'pop-video': 'popVideo', 'pick-element': 'pickElement' };

chrome.commands.onCommand.addListener(async (command, tab) => {
  const action = COMMANDS[command];
  const id = tab && tab.id;
  if (!action || id == null) return;
  try { await actions[action](id); }
  catch (e) { await flash(id, 'err'); console.warn('[PicNPic]', e); }
});

// Requests from the popup.
chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (!msg || msg.scope !== 'picnpic-bg') return false;
  const fn = actions[msg.action];
  if (!fn) { respond({ ok: false, reason: 'unknown-action' }); return true; }

  (async () => {
    let tabId = msg.tabId;
    if (tabId == null) {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      tabId = tab && tab.id;
    }
    if (tabId == null) return { ok: false, reason: 'no-tab' };
    return fn(tabId);
  })()
    .then(r => respond(r || { ok: true }))
    .catch(e => respond({ ok: false, reason: String((e && e.message) || e) }));

  return true;
});
