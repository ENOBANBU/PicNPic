const DEFAULTS = { autoPip: false, controls: true, width: 480, height: 270 };
const statusEl = document.getElementById('status');

const REASONS = {
  'no-video': 'No playable video found on this page.',
  'no-document-pip': 'This Chrome build has no Document PiP (needs 116+).',
  'no-element': 'That element went away.',
  'pick-something-smaller': 'Pick a smaller region than the whole page.',
  'not-top': 'Only works in the top frame.',
  'no-tab': 'No active tab.'
};

function say(text, bad) {
  statusEl.textContent = text || '';
  statusEl.style.color = bad ? '#ff8095' : '';
}

function ask(action) {
  return chrome.runtime.sendMessage({ scope: 'picnpic-bg', action });
}

/* ------------------------------------------------------------------ actions */

for (const btn of document.querySelectorAll('.act')) {
  btn.addEventListener('click', async () => {
    say('Working…');
    let res;
    try {
      res = await ask(btn.dataset.action);
    } catch (e) {
      say('Cannot run here (try a normal web page).', true);
      return;
    }
    if (res && res.ok) {
      if (res.action === 'picking') { window.close(); return; }
      if (res.deferred) { say('Click the blue button on the page.'); return; }
      window.close();
    } else {
      const r = (res && res.reason) || 'unknown';
      say(REASONS[r] || r, true);
    }
  });
}

/* ----------------------------------------------------------------- settings */

const autoPip = document.getElementById('autoPip');
const controls = document.getElementById('controls');
const allSites = document.getElementById('allSites');

chrome.storage.sync.get(DEFAULTS).then(s => {
  autoPip.checked = !!s.autoPip;
  controls.checked = !!s.controls;
});

chrome.permissions.contains({ origins: ['<all_urls>'] })
  .then(granted => { allSites.checked = !!granted; })
  .catch(() => {});

autoPip.addEventListener('change', async () => {
  await chrome.storage.sync.set({ autoPip: autoPip.checked });
  if (autoPip.checked && !allSites.checked) {
    say('Tip: turn on "Run on all sites" so this works automatically.');
  } else {
    say(autoPip.checked ? 'Auto-PiP on.' : 'Auto-PiP off.');
  }
});

controls.addEventListener('change', async () => {
  await chrome.storage.sync.set({ controls: controls.checked });
  say(controls.checked ? 'Controls on.' : 'Controls off.');
});

allSites.addEventListener('change', async () => {
  if (allSites.checked) {
    const granted = await chrome.permissions.request({ origins: ['<all_urls>'] }).catch(() => false);
    allSites.checked = granted;
    say(granted ? 'Enabled everywhere. Reload open tabs.' : 'Permission declined.', !granted);
  } else {
    await chrome.permissions.remove({ origins: ['<all_urls>'] }).catch(() => {});
    allSites.checked = false;
    say('Back to click-to-activate only.');
  }
});

document.getElementById('shortcuts').addEventListener('click', e => {
  e.preventDefault();
  chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
  window.close();
});

/* ---------------------------------------------------------------- key caps */
/* Show whatever the shortcuts are actually bound to right now, including
   anything the user rebound at chrome://extensions/shortcuts. */

const IS_MAC = (navigator.userAgentData?.platform || navigator.platform || '')
  .toLowerCase().includes('mac');

const GLYPH = { command: '\u2318', cmd: '\u2318', ctrl: IS_MAC ? '\u2303' : 'Ctrl',
  macctrl: '\u2303', shift: '\u21e7', alt: IS_MAC ? '\u2325' : 'Alt',
  option: '\u2325', search: '\u2315' };

function pretty(shortcut) {
  if (!shortcut) return '';
  if (!shortcut.includes('+')) return shortcut;      // Chrome already gave glyphs
  const parts = shortcut.split('+').map(k => GLYPH[k.toLowerCase()] || k);
  return IS_MAC ? parts.join('') : parts.join('+');
}

chrome.commands.getAll().then(cmds => {
  for (const c of cmds) {
    const cap = document.querySelector(`kbd[data-command="${c.name}"]`);
    if (!cap) continue;
    const text = pretty(c.shortcut);
    if (text) cap.textContent = text;
    else cap.remove();                                // unbound -> no empty pill
  }
}).catch(() => {});
