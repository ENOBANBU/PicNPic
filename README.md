# PicNPic

A Chrome extension that lets you put *anything* in picture-in-picture, not just video.

I kept running into the same thing: I'd want something playing in the corner while I worked,
and either the site had turned picture-in-picture off, or the thing I wanted to watch wasn't
a video at all (a live scoreboard, a chat sidebar, a timer). Chrome can technically do all of
this now, it just doesn't expose it. So this is me wiring it up.

## What it does

* Forces PiP on sites that block it
* Pops out any element on the page, not only `<video>`
* Picks the right video when a page has five of them buried in iframes
* Gives you actual controls: playback speed, skip 10s, seek bar, mute
* Puts the element back exactly where it was when you close the window
* Doesn't ask for any permissions at install

## Installing

There's no build step, so you just load the folder:

```bash
git clone https://github.com/ENOBANBU/PicNPic.git
```

1. Go to `chrome://extensions`
2. Turn on Developer mode (top right)
3. Click "Load unpacked" and pick the PicNPic folder

You need Chrome 116 or newer for the element picker. Regular video PiP works on older versions.

## Using it

| | |
|---|---|
| `Cmd+Shift+P` | pop out the main video |
| `Cmd+Shift+E` | pick any element to pop out |
| toolbar icon | same things, plus settings |

(`Ctrl` instead of `Cmd` on Windows and Linux. You can change both at `chrome://extensions/shortcuts`.)

While picking, the arrow keys grow or shrink your selection and Esc backs out. Inside the
floating window: space plays/pauses, arrows seek and change volume, `m` mutes, `,` and `.`
change speed.

## How it works

No frameworks, no npm, no build. It's three plain JS files plus some CSS. Chrome runs the
files directly, so what you clone is exactly what runs.

### The three pieces

An extension isn't one program, it's three separate chunks of JavaScript that can't see each
other's variables and have to pass messages around:

* **popup** (`src/popup/`) is just a small web page. It only exists while the panel is open.
* **service worker** (`src/background.js`) handles shortcuts and injects code into pages.
  Chrome kills it when it's idle, so it can't hold onto anything.
* **content script** (`src/content/content.js`) runs inside the page and does all the real
  work. There's a separate copy in every iframe.

The useful quirk is that a content script shares the page's DOM but not its JavaScript. So I
can grab the site's actual `<video>` element and mess with it, but I can't call any of the
site's own functions.

### Unblocking PiP

This turned out to be almost disappointingly easy. Sites block picture-in-picture by setting
one attribute, and since my script shares the same DOM node, I can just delete it:

```js
v.removeAttribute('disablePictureInPicture');
v.disablePictureInPicture = false;
```

Some players define the property directly on the element to be annoying about it, so there's
a third line that deletes that too.

### Two different PiP APIs

There are actually two, and they're good at opposite things:

`video.requestPictureInPicture()` is the old one. Only works on video, and you get Chrome's
controls, but it works inside cross-origin iframes. That matters because most embedded
players (YouTube, etc.) live in an iframe the top page can't see into.

`documentPictureInPicture.requestWindow()` is new in Chrome 116. It hands you an actual empty
always-on-top window with its own document, so you can put literally anything in it. Downside
is it only works from the top frame.

So the extension uses whichever one fits, which is why there are two "pop out video" buttons.

### Finding the right video

This was the part I spent the most time on. A news article might have eight frames and a dozen
videos, and most of them are ads or muted background loops.

The service worker runs a scoring function in every frame at once and each result comes back
tagged with its frame ID, so one call tells me both the best score and where to send the next
message. The scoring is just a bunch of multipliers on the video's area:

```js
let s = rect.width * rect.height;
if (!v.paused && !v.ended) s *= 5;    // playing beats paused
if (v.readyState >= 2)     s *= 1.5;  // actually has frames loaded
if (v.muted && v.paused)   s *= 0.5;  // probably a background loop
```

Multiplying instead of adding means a big *playing* video beats a bigger paused one, which is
what you'd pick yourself. It also has to search shadow DOM, because a plain
`querySelectorAll('video')` misses most modern players.

### Moving an element into the window

You move a DOM node from one document into another and it just... works. A video keeps playing
through the move, doesn't even reload. An iframe does *not* survive it (it always reloads), so
the picker shows a warning when you hover one.

Two things I had to fix after the first version:

The page would collapse when I pulled the element out, so now it leaves a same-size empty div
behind to hold the gap open. And the new window starts completely blank with none of the page's
CSS, so I copy all the stylesheets over. That part's uglier than it sounds, because reading the
rules of a stylesheet hosted on another domain throws a security error, and you have to catch
it and re-link the file by URL instead.

Copying the stylesheets isn't quite enough either. Anything inherited (text color, font, line
height) comes from the element's parents, and those parents don't come with it, so a page of
black text landed on my black window background and was basically invisible. Now it reads the
computed styles off the parent before the move and reapplies them, and walks up the tree to
find whatever background color was actually behind the element so the window matches the page
instead of defaulting to dark. There's a contrast check at the end that forces white or near
black if the result still isn't readable.

### The gesture thing

Chrome won't open a PiP window unless a real click caused it, and by the time my shortcut has
gone through the service worker and into the page, Chrome sometimes doesn't count it anymore.

Instead of just failing, it catches the error and drops a blue button in the corner of the page.
Clicking that re-runs the same function with a gesture Chrome is happy with. It's a workaround,
but it beats the shortcut looking broken.

## Stuff that doesn't work

* Popping out an iframe reloads it. Nothing I can do, that's how the DOM works. Target the
  video inside it instead.
* Auto-PiP when you switch tabs is off by default and unreliable, because of the gesture rule
  above. There's no click involved in switching tabs.
* Closed shadow roots are genuinely sealed, so a few players are invisible to the picker.
* Some sites destroy their player when it leaves their layout. Rare, but regular video PiP is
  the safer option there.

## Files

```
manifest.json              permissions, shortcuts, entry points
src/background.js          service worker, injection + frame scoring
src/content/content.js     video scoring, unlock, picker, controls, restore
src/content/picker.css     the highlight overlay and placeholder
src/popup/                 toolbar panel
```

To work on it: edit a file, hit reload on `chrome://extensions`, refresh the page. Each piece
logs to a different console. The service worker's is behind the "service worker" link on the
extensions page, the content script's is in the normal page devtools, and you can right-click
inside the floating window to inspect that too.

## TODO

- [ ] Remember a selector per site so it pops the same thing automatically
- [ ] More than one floating window at a time
- [ ] Remember window size/position
- [ ] Subtitles in the PiP window
- [ ] Record a demo gif for this readme

## License

MIT
