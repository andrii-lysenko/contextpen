<p align="center"><img src="brand/contextpen-intro.svg" width="88" alt="ContextPen"></p>

# ContextPen

Mark things up for Claude, and watch Claude draw back.

> ContextPen is an independent open-source plugin for Claude Code. It isn't made, endorsed or sponsored by
> Anthropic. Claude and Claude Code are trademarks of Anthropic, PBC; Excalidraw is a trademark of Excalidraw.

You circle, underline, box and point at things on a page or a video, and type notes on them. Each stroke is
read from the page's own layout into words, so Claude gets what you meant rather than a screenshot:

```
[ContextPen · 2 new marks on "Rhythmery Dance Studio" (…) · board b_4d84ebd0]
① circled the button "Book a free trial" [e1]
   note: "match the nav button"
② underlined the words "$89.00/month" in the card "Regular" [e2]
   note: "why is this one different?"
```

Claude answers on the same page: a pencil flies in and draws by hand, in red, around what it means, with a
short label. On a video it brackets a stretch of the timeline, or seeks to a moment and circles part of the
frame. And on a canvas (Excalidraw) you think things through together: Claude reads the board by id and adds to
it.

## Install

ContextPen is a Claude Code plugin, and this repository is its marketplace (`olai`). In Claude Code:

```
/plugin marketplace add andrii-lysenko/contextpen
/plugin install contextpen@olai
```

`andrii-lysenko/contextpen` is this repository on GitHub (a git URL or a local path works too). The plugin has no
dependencies, so installing it installs nothing else. To try a checkout without installing it:
`claude --plugin-dir /path/to/contextpen/plugin`. It needs:

- Claude Code on the terminal or the desktop app. The band above the prompt, Send and Claude's tools come from
  the plugin's hooks module; where an organization turns those off, marks still go with your messages through
  the plugin's prompt hook, and Claude uses the `contextpen` command its skill describes.
- Node.js 20 or later on the PATH, for the hub. ffmpeg is optional: with it, videos get a filmstrip and sounds
  a waveform.

Claude's tools (`mcp__contextpen__open`, `draw`, `record` and the rest) run under your permission settings, as
any tool does: Claude Code asks before one runs unless your mode or your rules allow it.

The hub starts the first time something is opened, runs on `127.0.0.1:4710` (`CONTEXTPEN_PORT` changes it), and
stops by itself after 30 minutes with no page open and no session (`CONTEXTPEN_IDLE_MINUTES`).

## Where ContextPen keeps things

Everything stays on this machine, in the plugin's data folder: `~/.claude/plugins/data/contextpen-<marketplace>/`
(`/contextpen status` in Claude Code prints it). Claude Code deletes that folder when you uninstall the plugin, and
the hub stops on its own when its folder goes.

- `boards/`: one file per thing opened (a page, a file, a canvas), with its marks and their history. Opening the
  same page or file again in the same project brings its marks back.
- `frames/`: the video frames your marks were made on; `uploads/`: files you dropped on a page;
  `canvases/`: scratch canvases (a canvas Claude names is a file in your project, and stays yours); `cache/`:
  filmstrips.
- A board nobody opens for 90 days is let go with what it kept (`CONTEXTPEN_RETENTION_DAYS`). A scratch canvas
  left empty for a day is let go; other canvases are kept until you forget them. Each board keeps its last
  300 earlier marks.
- `/contextpen forget --board <id> | --project | --all` deletes boards and all they kept now. On a page, the list
  of marks has its earlier marks and a Clear history button, which asks before it clears.
- ContextPen was called Inkwell until version 0.3. What Inkwell kept (its data folder, or `~/.inkwell` from
  before that) moves over by itself the first time the hub starts, and the old folder can then be deleted.

What reaches Claude is what you send: marks go into the conversation as words (and a frame's path, when a mark
is on a video), the same as text you type.

## Privacy

ContextPen has no account, no server of its own and no telemetry. [PRIVACY.md](PRIVACY.md) says what it keeps on
your machine and the few times something leaves it: your marks to Claude when you send them, a visit to a site
you open, Excalidraw's library site when you use it on a canvas, and your browser's speech service when you
speak a note.

## Using it

1. **Open something.** Ask Claude ("let me mark up the pricing page", "open the render", "let's sketch the
   flow on a canvas"), or type `/contextpen canvas`, `/contextpen demo`, `/contextpen open <url or file>` or
   `/contextpen home`; an address or a path works on its own too (`/contextpen localhost:3000`). In the desktop
   app it shows in the Browser pane; in a terminal it opens in your browser, unless a tab has it open already.
   Your dev server (`http://localhost:3000`, or https) opens live, its scripts running, so its motion can be
   recorded; if it isn't running yet, the page says so and loads once it answers. Another site opens without its
   scripts, unless you ask for them (a site you trust): `--scripts`.
2. **Mark it up.** Circle, underline, box, point or write on it. Each mark is read into words, with ids
   Claude can draw on.
3. **Send, or just keep chatting.** Your marks go with your next message. While Claude works, nothing reaches
   it unless you press Send (all your marks, or one).
4. **Claude answers on the page.** It draws back, and when it has done what a mark asked, it resolves it with
   a line of answer: the mark stays, ticked, with that line, until you clear it ("Clear resolved" in the list).

Also:

- When Claude has options to show you (logos, layouts, wording), it makes a page and opens it. Each time
  it changes the page, the page reloads; earlier versions stay a click away (‹ ›, top of the page).
- The list of marks copies as a Markdown checklist (Copy as Markdown), resolved ones ticked with Claude's
  answer: for an issue or a PR.
- Hold ⌥ while typing a note to speak it, where the browser has speech recognition (Chrome does, by sending what
  it hears to Google's speech service).
- The hub's home page, `http://127.0.0.1:4710`, lists every board by project, with search.

## Try it from the command line

From a checkout, the command is `node cli/contextpen.mjs`. Elsewhere in this README, `contextpen …` is short for
the same thing in the installed plugin, `node "<plugin folder>/cli/contextpen.mjs" …`, which is how Claude runs
it where the plugin's tools are off. Installing the plugin doesn't put `contextpen` on your PATH: in Claude Code,
`/contextpen` opens things, and `/contextpen status`, `/contextpen start` and `/contextpen forget` look after the
hub and its boards.

```bash
node cli/contextpen.mjs open demo                      # starts the hub, prints the page to open
node cli/contextpen.mjs open ~/renders/v2.mp4          # a video, sound or picture, in the timeline viewer
node cli/contextpen.mjs open ~/trailer/edit/v2.edl.json # an edit: its render, with the edit's tracks under it
node cli/contextpen.mjs open v3.mp4 --compare v2.mp4   # a cut, with the one before playing in step beside it
node cli/contextpen.mjs open shaders/glow.frag         # a fragment shader, on the timeline, its uniforms as sliders
node cli/contextpen.mjs open models/chair.glb          # a 3D model to turn round, its parts named
node cli/contextpen.mjs open canvas plans/onboarding.excalidraw  # a whiteboard you and Claude both draw on
node cli/contextpen.mjs open ./mockups/logo.html    # a page Claude made, its scripts running
```

Or drop a video, a sound, a picture, a shader or a 3D model (`.glb`) onto any ContextPen page, or onto the hub's
home page at `http://127.0.0.1:4710` (its Open a file card picks one too). It opens as a board of its own, in the
same project.

Open the printed URL (in Claude's Browser pane, or any browser) and use the dock at the bottom:

| Key | What it does |
|---|---|
| V or 1 | Pointer: click and scroll the page |
| P or 2, or hold D | Pen: circle, underline or point. After a stroke a caret waits beside it; type a note, or just carry on |
| A or 3 | Arrow from one thing to another |
| R or 4 (B too) | Box round things; hold Shift for a square |
| drag an edge | Move a box or an arrow; drag its handles to resize it, or an arrow's ends to point it elsewhere |
| T or 5 | Text: click and type right on the page, in ink |
| E or 6 | Eraser: rub out whatever it touches (it stays in hand until Esc) |
| X | Clear the page |
| ⌘↵ | Send your marks to Claude now (the Send button on the dock). On a page that runs its own scripts, click Send instead |
| ⌘Z | Undo: put back what you erased or cleared, take back your last mark, or a change to a note |
| ⌫ | Erase the mark whose number you clicked, or the one you just drew while its note is still empty |
| H | Hide or show the ink |
| ? | The keys, on a card: the viewer's and the 3D view's own too, and a review's while one is open |

The keys work once the page has the keyboard (click it first), and a key the kit answers doesn't also reach
the page. The dock shows each tool's letter. While you're in something of the page's that takes keys itself (a
field, a web component, a grid or a menu, a game's canvas), the keys are the page's: click the page to give them
back to ContextPen.

On a site that changes its page without reloading (a single-page app), a mark stays with the page it was made
on: it leaves the other pages, stays in the list of marks with its page named, and is back when you are. Claude
reads which page each mark is on.

A tool lasts one mark; double-click it to keep it. The note box after a stroke says what Claude will read for the
mark, and so does its number when you hover it; click the number to change its note or erase it. A box or an
arrow is picked up after you draw it, as in Excalidraw: drag a handle and it's read again, so Claude hears what it
boxes or points at now (⌘Z puts it back). In the list of marks, click one to go to it: a video goes to its moment,
and the mark pulses.

Your marks go with your next message to Claude. While Claude is working, nothing you mark reaches it on its
own: press Send when you mean it, on the dock (or ⌘↵) for all your marks, or on one mark in the list or in its
menu. On a page that runs its own scripts (your dev server, a page Claude made) Send takes a click, and ⌘↵ only
points at it: a key pressed there could be the page's doing, not yours. Claude starts on them at once, as a message of their own, or takes them into what it's doing if it's
busy; marks sent as it finishes its answer reach it as a message of their own once it's done. That message shows
you a short line for your marks (`Sent from ContextPen: ① boxed the button "Book" — "bigger"`), and Claude gets
them in full. Only marks Claude hasn't had go, so marks you leave on the page aren't sent twice; a mark whose note
you change goes again. On a page that carries the kit itself, there's no Send on the page: its marks go with your
next message, or with Send in Claude Code. The dot by "Claude" says who's there: green when a Claude session has
this project open, amber when none does (Send then says the marks will wait), grey when the hub is down.

Then, from Claude's side:

```bash
node cli/contextpen.mjs marks                          # your waiting marks, as Claude reads them (--all: every mark)
node cli/contextpen.mjs draw circle e1 --label "This one?"
node cli/contextpen.mjs draw arrow "Book a class" --from "#1" --label "Same style as this"
node cli/contextpen.mjs draw range @18.6-25.1 --label "The narration starts too early"
node cli/contextpen.mjs draw circle @24.81 --region 0.22,0.6,0.3,0.13 --label "Taxes covers the caption"
node cli/contextpen.mjs draw box picture --region 0.1,0.2,0.3,0.4 --label "Crop closer here"   # part of a picture
node cli/contextpen.mjs draw box item:s09 --label "Swap this take"   # an item of an edit, by its id
node cli/contextpen.mjs outline                        # the page in words, with ids to draw on
node cli/contextpen.mjs say "Here's what I'd change"   # a line typed out under the page
node cli/contextpen.mjs clear 2 --answer "Matched the nav button"   # done: the mark stays, resolved, with the answer
node cli/contextpen.mjs clear 2 3                      # rubbed out: the pencil turns over and erases them
node cli/contextpen.mjs clear claude                   # Claude's own ink, a canvas's too, once the conversation moves on
node cli/contextpen.mjs canvas '{"add":[{"id":"api","text":"API"},{"id":"db","shape":"ellipse","text":"Postgres"},{"from":"api","to":"db"}]}'
node cli/contextpen.mjs canvas --mermaid "flowchart LR; A[Lead] --> B{Qualified?}"
node cli/contextpen.mjs outline --picture               # a canvas in words, and a picture of it for sketches
node cli/contextpen.mjs history https://example.com/pricing   # what was marked there before, and what came of it
node cli/contextpen.mjs status                         # whether the hub runs, and where it keeps things
```

## The video viewer

Videos, sounds and pictures open in the viewer: the picture, with your marks listed beside it, and the
timeline under it.

- **One timeline to start with.** A single compact track: the frames, the sound, and on an edit, a line at
  each cut. **Tracks** (or **Expand**, without an edit) opens it up: taller, with the edit's tracks as lanes
  and their names beside them, and zoom (the slider, = and −, a pinch or ⌘ with the wheel; backslash fits it
  all). Zoomed in, the timeline scrolls sideways and turns its page as the playhead reaches the edge.
- **Commenting on a stretch.** Drag along the timeline to select a stretch. Its start and end show above it,
  its length in the middle, and its edges drag to adjust it; they snap to cuts, clips, marks and the playhead
  (hold Alt not to). A comment box opens over it: type what should change and press Enter, or ⌘↵ to send it
  to Claude at once. Play it and Loop it play just the selection. Nothing is a mark until you add the
  comment; Esc lets the selection go. I and O set the selection's start and end at the playhead, and a
  double-click on the compact track selects the shot there.
- **Commenting on a clip.** With the tracks open, click a clip (a shot, a line, an overlay, an effect) to
  select it, and Shift-click to add more; the comment box opens on them. Claude reads the comment with each
  clip's track and id (`[item:s09]`), so it changes that clip, not whatever else plays then. A clip that has
  a comment carries its mark's number.
- **Marks on the timeline** show as an editor shows regions: tinted, with a bar along the top (blue yours,
  red Claude's, green resolved) and the comment on them. Click the comment for its menu (Send, Note,
  Erase); the cards beside the picture have Edit and Delete too.
- **Your marks, beside the picture.** Each mark is a card with the frame it was drawn on, when it is, your
  note, and where it stands: waiting for your next message (with a Send button), sent to Claude, or resolved,
  with Claude's answer. Click a card or its numbered pin above the timeline to go to it; [ and ] go to the
  mark before or after the playhead. Cards light up while the playhead is in them, and All, Open and Resolved
  filter the list.
- **Playing closely.** ‹ and › step a frame at the video's own rate, the speed button goes 1×, 1.5×, 2× and
  ½×, and dragging the ruler or the playhead's head scrubs. Loop plays the selection over and over, or the
  marked stretch under the playhead (on an edit, the shot there).

| Key | What it does |
|---|---|
| Space or K | Play or pause (Space presses a button you reached with Tab) |
| J | Back two seconds |
| L | Play; pressed while playing, double speed |
| , and . (or ← and →) | A frame back or on; Shift with an arrow moves a second |
| I and O | The selection's start or end at the playhead |
| [ and ] | The mark before or after the playhead |
| = and −, backslash | Zoom in and out, and fit it all (with the tracks open) |
| Esc | Let the selection go |
| M | Sound on or off |

- **An edit** also shows "At" over the list: what's under the playhead, track by track (the shot, the line,
  the overlay and the music).
- **Compare** plays another cut in step with this one, side by side or as a wipe you drag across the picture.
  The menu lists the other videos open in the same project, or Claude opens two together
  (`open v3.mp4 --compare v2.mp4`). Play, pause, seeking and speed move both, and the address keeps the
  comparison, so a reload or a shared link opens the same two. A mark drawn on the other cut says so, at that
  cut's own time.
- **A file that's gone** (moved or deleted) says where it was and how to open it again, and Claude's outline
  says so too. A picture the browser can't show says why: it's damaged, or isn't the kind its name says.

## Canvases, shaders and 3D models

**A `<canvas>` on any page.** A mark on a canvas says where on it: "boxed the top right of the canvas "Game"
(x 63%–96%, y 8%–39%)", with a picture of the canvas and the stroke kept for Claude (WebGL included). A page
can say what's in its canvas, and then marks name things instead: "circled the shape Red square [thing:red]".
It sets `window.contextpen`, in the canvas's own CSS pixels:

```js
window.contextpen = {
	describe: (x, y, canvas) => ({ id: "red", name: "Red square", kind: "shape", detail: "fill #e5484d" }), // or null
	locate: (id, canvas) => ({ x: 40, y: 60, width: 120, height: 120 }), // where a thing is now
	things: (canvas) => [{ id: "red", name: "Red square", kind: "shape" }], // for Claude's outline
};
```

Claude adds this to the canvas pages it makes (a three.js scene, a game, a chart), and points back with
`thing:red`, or at a part of any canvas with `css:#game` and `--region x,y,w,h`. A page that needs its letter
keys (a game, a scene you fly through) adds `keys: false`: the kit's single-letter shortcuts stand aside, and the
tools are on the dock.

**Shaders.** `contextpen open glow.frag` plays a fragment shader in the video viewer: its time on the timeline
(10 seconds round and round unless a `// duration: 8` comment at the top says otherwise, at 1280×720 unless
`// size: 1080x1920` does), with the timeline's scrubbing, frame stepping, loops and selections. It takes
Shadertoy's `mainImage(out vec4, in vec2)` with `iTime`, `iResolution` and the rest, or a plain shader with its
own `main()` and `u_time`, `u_resolution`, `u_mouse`. A uniform with a comment after it becomes a control
beside the picture:

```glsl
uniform float u_glow;  // 0, 3, 1.2     a slider from 0 to 3, starting at 1.2
uniform vec3 u_tint;   // color #ff8a3d  a colour
uniform bool u_grain;  // on             a switch
```

A mark says where in the shader's own terms and how it was set: "circled the top right of the frame at
0:01.20 (…; uv x 0.65–0.80, y 0.57–0.83; u_glow 1.2, u_tint #ff8a3d; averages #fbd093 there)". When Claude
changes the file it compiles in place, at the same moment; if it doesn't compile, what the compiler said
shows over the picture, with the line in the file, while the last good version keeps drawing. Each version is
kept, and the bar at the top steps back through them. Textures (`iChannel0`) aren't there.

**3D models.** `contextpen open chair.glb` (or `.gltf`, `.obj`, `.stl`) opens the 3D view: drag to turn,
right-drag to move, scroll to zoom, F to fit it, G for the floor grid. The parts are listed beside it by name,
with their materials; hover over the model to see what's under the pointer.

- Click a part (Shift-click for more) and comment on it: "commented on the mesh Cushion (material Fabric)
  [thing:cushion], from the front-right, above".
- Draw on it with the pen or a box: the stroke reads as the parts it goes round, most covered first, and where
  it touches.
- Each mark keeps the view it was made from: its ink shows from there, its pin stays on the part as the model
  turns, and going to it (its card, its pin) turns the camera back. The parts list shows which have marks.
- Claude reads the parts with their ids in the outline and points at one with `thing:leg-fl`; the camera
  frames it first.
- A model that's exported again loads in place, the camera where it was. While you're writing a comment it
  waits, and a toast offers Load it now; the part you picked and your words carry over. A model whose file is
  gone says where it was. Draco- or meshopt-compressed glTF isn't read yet: export without compression.

## Recording motion

What's wrong with an animation is hard to say in words. Press **Record** on the dock (the circle) and choose:

- **From the start**: the page loads again and is recorded from its start, for what animates as it loads, until you
  press Stop (20 seconds at most). A sign at the top says it's getting ready while the page loads.
- **From now**: do what moves (hover, click, scroll, open the menu), then press Stop (20 seconds at most).

The recording opens under the page: a lane for each element that moved, with a clip for each animation (CSS
animations blue, transitions green, Web Animations purple, motion a script made hatched), then the frames the
browser took too long over (red) and layout shifts (amber). The page itself plays it back: scrub the ruler or play
at 1×, ½× or ¼×, and its elements move as they did.

- Click a clip, or drag across a stretch, and type what should change: Enter adds it, then Send sends it (⌘↵ adds
  and sends on a page without scripts of its own).
- Space or K plays and pauses it, ← and → step a frame (100 ms with Shift), as , and . do, and Home and End go
  to its start and its end; while the comment box is empty, Space, the arrows, Home and End still go to the
  recording. Esc lets go of what's chosen, then closes it.
- Draw on the page while the recording is open, and the mark is at that moment of it.
- A canvas's film has a lane of its own. A comment on its stretch, or a mark drawn on it, carries
  a strip of its frames for Claude to look at: 8 frames, 100 ms apart round the moment, each with its time, the
  one you marked outlined, cut to what your mark covers, with your stroke on each.
- While it's open the page holds still: its own loops (a three.js scene, GSAP, a script's), its CSS animations
  and its videos wait, so what you see is the recording, not the page running on underneath. Close it and the page
  goes on as it is now. A mark on a recording, picked in the tray, opens it again at its place.
- The page scrolls as it did while recording, so it lines up with what you see. Scroll it yourself to look at what
  moved out of sight (the whole page's animations are replayed, not only what was on screen); **Follow the
  recording's scroll** puts it back.
- An animation that follows the scroll (a scroll or view timeline, as Motion's `useScroll` makes) isn't played as
  if in time: it shows "follows scroll" on the timeline and stays as the page is scrolled.

**The easing you want.** A clip, clicked, opens its easing: the curve as it played (dots), as it's made to move
now (dashed), and yours. Drag its two handles, pick one (Gentle, Snappy, Soft bounce, In and out, Linear), or draw
the curve you want on the graph and it's fitted to a `cubic-bezier`. ▶ Yours plays it on the page, on the element
itself; set how long it takes. **Ask Claude** makes a mark with the numbers:

```
① wants the animation "pop" on the card "Regular" to ease as cubic-bezier(0.25, 1, 0.5, 1) over 300 ms
   (now: cubic-bezier(0.34, 1.56, 0.64, 1) over 450 ms, 10% past its end)
```

**Before and after.** Record again (from the start or from now, as the recording you're looking at was made),
and the new recording opens compared with the one before: a line of what changed
(`pop 450 → 300 ms; easing … → …; overshoot 10% → none`), the clips as they were dashed behind, and the curve as
it was in the easing. The menu at the top compares with any earlier recording of the page. When Claude
records after a change, it hears the same: `Since the recording before (r_…): …`.

**Canvases and three.js.** What's drawn in a `<canvas>` isn't in the page's layout, so the recorder can't read it
there: while recording, each canvas in sight (three at most) is filmed by the browser's own encoder, which doesn't
slow the page down. In the review, its recorded frames are painted into the canvas itself, in step with the
timeline, so it keeps its place, its styles and what's drawn over it. Claude gets a sheet of each film's frames, a
picture it can open, with the recording's words.

A three.js scene says more by itself, with nothing added to the page. three.js tells a devtools hook about each
scene, renderer and animation mixer it makes, and ContextPen listens there:

- a mark on the scene names the mesh under it, found by a ray from the camera: "circled the mesh Door (in Car;
  material Paint) [thing:Door]". Claude's outline lists the meshes, and Claude points at one with `thing:Door`;
- a recording says how each object moved, its position, rotation and scale, the way it does an element's
  ("rotation y 0° → 98° at 0.68 s (past where it ends) → 90°"), and which animation clips played ("three.js
  animation clip "Walk" on Character — 1.2 s, repeating").

It works on pages the hub serves (pages Claude makes, folders you open), where `early.js` runs before the page's
scripts; a page of your own carrying the kit loads `early.js` first in its `<head>` for it. Marks read the scene as
it is now, not as it was at that moment of a recording. A skinned or very large mesh is found by its bounding box.

**Checks.** Claude's `record` can hold the motion to rules as it records, each answered ✓ or ✗:

```json
[
	{ "on": ".cta", "animation": "pop", "maxOvershoot": "5%", "maxDuration": 400 },
	{ "on": ".drawer", "easing": "ease-out" },
	{ "maxFrame": 50, "after": 500 }
]
```

`on` is a class, an id, a tag or the element's words; an animation can be held to `maxOvershoot`, `maxDuration`,
`minDuration`, `maxDelay` and an `easing`, and the page to `maxFrame` and `maxSlowFrames` (`after` leaves loading
out) and `maxShift`. Overshoot is worked out from the keyframes and the easing where they say it, so a slow
machine's dropped frames don't hide it; one that can't be measured fails, saying why. From a file of rules (the
list, or `{ "checks": [...] }`): `contextpen record --checks rules.json`, which exits 1 when one fails.

Each comment reaches Claude with what moved then, read from the page itself:

```
① commented on the animation "pop" on the link "Book a free trial" (0.26 s–0.96 s of the recording)
   note: "the button's bounce is way too much, make it feel calm"
   in the recording (all of it: record with recording r_6d766ece, …):
     - 0.26–0.96 s · the link "Book a free trial" (css: body > header > a) — CSS animation "pop": 700 ms,
       after a 250 ms delay, easing cubic-bezier(0.3, 2.4, 0.5, 0.6) (on each keyframe), once
         keyframes: 0% opacity: 0; transform: scale(0.6) | 100% opacity: 1; transform: scale(1)
         as it played: scale 0.67× → 1.11× at 0.51 s (past where it ends) → 1×; opacity 0.18 → 1, …
         set by .cta in /…/site/styles.css; its @keyframes in /…/site/styles.css
```

A recording holds:

- every CSS animation, CSS transition and Web Animation: its element, keyframes, timing and easing, and, for CSS,
  the rule and `@keyframes` that set it, by file;
- how the values actually moved, frame by frame: where they overshot, how they paced, and whether an animation
  was cut short (a transition turned back halfway);
- where in the page's scripts `element.animate()` was called and `requestAnimationFrame` loops run, by file
  and line, and what a script moved by setting its style;
- frames the browser took too long over, with the scripts in them where the browser says, and layout shifts.

Claude records too (the `record` tool, or `contextpen record --reload`): to see the motion you describe before
changing it, and again after, to check what changed. What it reads leads with what started, ended or moved; a busy
page's endless background loops are one line at the end (`contextpen recording r_… --all` says each).

- A page Claude makes knows where its animations start from its very first line: the hub puts a short script at
  the top of its `<head>`, on the same line, so the page's line numbers don't move. A page of your own carrying
  the kit knows for what runs after the kit loads; to know from the start, load
  `<script src="http://127.0.0.1:4710/early.js"></script>` first in its `<head>`.
- Your dev server (`contextpen open http://localhost:3000`) runs live, so all of its motion is there to record. Any
  other site is shown through the hub without its own scripts, so only its CSS motion is, and what its scripts
  would have faded in is shown as it ends. To run a site's own scripts (one you trust), open it with `--scripts`:
  it then runs live too, on a host name of its own (`cp-b-….localhost`).
- Motion a library drives from its own loop (GSAP, Motion) is recorded by how the elements moved; where the
  page's own code is in the call, that's the line given.
- What's drawn inside a `<canvas>` is filmed (and a three.js scene's objects followed), not read as elements;
  videos, shaders and 3D models opened in ContextPen have their own timelines.
- A page out of sight (a background tab, a closed pane) gets no frames from the browser: its animations are still
  recorded from their timing, and the recording says so, asking for the page to be brought into view and recorded
  again.
- A recording keeps 40 elements and 200 animations at most, 40 moving three.js objects, and films of 3 canvases at
  once. A board keeps its last 20 recordings; the last 5 keep their films (the others keep their words and sheets).

## Hover and focus

A hover menu closes as soon as the pointer goes to the pen. Point at it and press **F**: its hover (and the focus,
if it has it) is held. Its `:hover` and `:focus` styles stay on, a menu that a script closes when the pointer leaves
stays open (the page isn't told), and the page's animations pause. Marks made meanwhile say so, with the rules
that style that state:

```
① boxed the card "Shoes Bags", with "Shop" held hovered (styled then by .shop:hover .menu in …/site.css)
```

F again, or Let go, puts the page back as it is.

## Troubleshooting

- **The page says "ContextPen isn't running."** The hub stops after 30 idle minutes, or when the plugin was
  updated. Ask Claude to open the page again, or type `/contextpen start` in Claude Code. Marks you make
  meanwhile stay on the page and go once it's back.
- **The dot by "Claude" is amber.** No Claude session has this project open: your marks wait until one does,
  or until you send a message there.
- **"Port 4710 on this machine is in use by another program."** The hub can't start while something else has
  its port: stop that program, or set `CONTEXTPEN_PORT` (and `CONTEXTPEN_PAGE_PORT` for pages Claude makes, 4711
  by default) in the environment Claude Code starts from. `/contextpen status` says so too.
- **"Node.js 20 or later is needed".** The hub runs on Node.js: install it, or put it on the PATH Claude Code
  sees. When the `node` it finds is older than 20, the message says which one that is.
- **The hub couldn't start for another reason.** The message gives the hub's own reason, and `hub.log` in the
  data folder has the rest.
- **No filmstrip or waveform.** Install ffmpeg (`brew install ffmpeg` on a Mac).
- **No band above the prompt.** Your organization may have turned plugin hooks off: marks still go with your
  messages, and Claude uses the `contextpen` command instead of its tools.
- **A site opened with `--scripts` doesn't load.** It's shown on a host name of its own, `cp-b-….localhost`,
  which Chrome takes to this machine; a browser that doesn't look such names up there can't show it. Open its
  address in Chrome.
- **What happened last** is in `mod-status.json` and `hub.log`, in the data folder (`/contextpen status` says
  where).

## Uninstall

`/plugin uninstall contextpen@olai`. Claude Code deletes the plugin's data folder with it, and the hub stops by
itself when its folder is gone. Canvases you kept in your projects are your files, and stay.

## Developing

See [CONTRIBUTING.md](https://github.com/andrii-lysenko/contextpen/blob/main/CONTRIBUTING.md): running a checkout, the tests (`npm test`, and `npm run test:plugin`
for the hooks module), and rebuilding the canvas's libraries.

## The pieces

The repository's `plugin/` folder is the plugin, and all that an install brings. Paths below are in it, except
`vendor/`, which is beside it with the tests.

- `web/engine.js`: the mark engine, with no DOM in it.
  - What a stroke is by its shape (tap, loop, line, scribble), and what a loop encloses.
  - The hand-drawn shapes Claude draws: a loop that runs on past its start, a line that sags a little as a
    wrist swings, a box whose sides run past its corners.
  - Ink with weight: every stroke, yours and Claude's, is a filled outline whose width follows the pen. It is
    thinner where the pen moves fast, tapered where it lands and lifts, and smoothed as it goes. This is a port
    of perfect-freehand (Steve Ruiz, MIT), the formula tldraw and Excalidraw draw with. A stylus's real
    pressure is used when there is one.
- `web/kit.js`: the layer a page carries. It reads strokes against the DOM into "circled the button …", with
  exact words, ids, selectors and React component names. It also draws Claude's ink inside the page so it
  scrolls with what it marks, and holds the dock, the note chips and the tray. It lives in a shadow root.
- `web/recorder.js`: records a page's motion from `document.getAnimations()`, the frames as they move, and the
  call sites of `element.animate()` and `requestAnimationFrame`; `web/early.js` notes those from before a page's
  own scripts run. `web/recording-words.js` says a recording in words (the hub and the page share it), and
  `web/recording-review.js` is the review under the page, which replays it on the page's own elements;
  `web/easing-editor.js` its curve editor. `web/states.js` holds a hover or focus state (F).
- `web/canvas.html`, `web/canvas.js`: the canvas: Excalidraw, saving through the hub, Send, and Claude's
  changes and ink. `web/canvas-words.js` reads a canvas into words and works out what changed; the hub and
  the page share it. `vendor/` builds Excalidraw (in English), React, the Mermaid import and three.js into `web/vendor`,
  and writes THIRD_PARTY_NOTICES.md (`cd vendor && npm install && npm run build`).
- `web/viewer.html`, `web/viewer.js`: video, audio, pictures and shaders, with a filmstrip and a waveform, the
  marks listed beside the picture, frame stepping and loops, and another cut to compare.
- `web/shader.js`: a fragment shader as a `<canvas>` that plays like a `<video>`, its controls and its filmstrip.
- `web/model.html`, `web/model.js`: the 3D view, on three.js (`web/vendor/three`).
- `web/media.css`: what the viewer and the 3D view share: the header, the panel of marks, the comment box.
  - A stroke on the picture becomes a region of a frame at a moment.
  - A drag on the timeline becomes a stretch of time, with how loud it is.
  - The frame and your stroke are saved for when Claude needs to look.
- `hub/server.mjs`: a local hub on `127.0.0.1:4710`, with no dependencies. It keeps boards, marks and history
  per project in the plugin's data folder (`hub/paths.mjs` finds it), and pushes Claude's commands to the page
  over a WebSocket (server-sent events where one won't open). It serves media with seeking, and the waveform
  and filmstrip, from ffmpeg. A newer plugin version replaces a running older hub, never the other way round.
- `hub/timeline.mjs`: edits as tracks of timed items. It reads ContextPen's `*.timeline.json`, and the video
  kit's edits through an adapter.
- `cli/contextpen.mjs`: Claude's side as a command, the hub's start and stop, plus the `UserPromptSubmit` hook.
- `.claude-plugin`, `hooks/`, `types/`, `skills/contextpen`: this folder is the Claude Code plugin.
  - `hooks/register.tsx`, the hooks module: your waiting marks in a band above the prompt, with Send (one or
    all) and Clear; a Send from a page; Claude's tools (`open`, `marks`, `outline`, `draw`, `canvas`, `record`,
    `say`, `clear`); and `/contextpen`. Marks count as sent only once they're in: a dropped prompt or a failed
    call leaves them waiting.
  - `hooks/hooks.json` also holds a prompt hook, for where the module can't run: it sends your waiting marks
    with your next message, and steps aside when the module runs.
  - The skill tells Claude how to read marks, draw back and work on a canvas.

A page of your own can carry the kit instead of being opened through the hub:

```html
<script type="module" src="http://127.0.0.1:4710/kit.js?cwd=/path/to/your/project"></script>
```

Elements can name themselves for marks with `data-ink-name="Pricing card"`; anything with
`data-ink-card` reads as a card.

## Edits: video with its tracks

A render on its own is pixels and seconds. An edit says what's in it: which shot from which take, which line of
narration, which overlay and which music, and when. With one, a mark on the video reads as what it covers:

```
① marked 0:18.60–0:25.10 (6.50 s; sound averages 41% …)
   in the edit: shots s08 v-dawn9 (0:16.80–0:20.30), s09 v-kitchen9 (0:20.30–0:25.10); narrator n06 "Starting
   a business used to mean a dozen new skills…" (0:20.35–0:25.23); music score-a1-r104 (0:00.00–0:23.48)
② circled the middle of the frame at 0:21.40 (x 20%–80%, y 52%–68% of the frame)
   in the edit: shots s09 v-kitchen9 (v-kitchen9.mp4 at 4.30 s); overlays s09.over swarm (0:20.30–0:25.09); …
```

Claude then changes the shot or the line, not the render. It can point back at an item by id
(`draw box item:s09`), and `outline` lists every item.

The viewer shows the tracks as lanes under the timeline: the clips under the playhead are outlined, and
clicking a clip moves the playhead to it. Over the list of marks, "At" names each track's item under the
playhead.

ContextPen's own format is a `*.timeline.json` beside the render (`hub/timeline.mjs` has the full shape):

```json
{
	"contextpen": "timeline/1",
	"title": "Launch film · v2",
	"media": "v2.mp4",
	"tracks": [
		{ "id": "shots", "label": "Shots", "kind": "video", "items": [
			{ "id": "s09", "start": 20.3, "end": 25.1, "label": "v-kitchen9", "source": "../takes/v-kitchen9.mp4", "in": 3.2 } ] },
		{ "id": "voice", "label": "Narrator", "kind": "speech", "items": [
			{ "id": "n06", "start": 20.35, "end": 25.23, "text": "Starting a business used to mean…" } ] }
	]
}
```

- Times are seconds in the render.
- An item has an id, a start and an end, and any of: `label`, `text` (words spoken or shown), `detail` (such as
  the prompt that made a shot), `source` and `in` (the file it comes from and where in it), `speed` and `gain`.
- Track kinds: `video`, `speech`, `audio`, `graphics`, `captions`, `markers`.

Other formats come in through adapters. The one here reads the video kit's projects
(`<project>/edit/<name>.edl.json`) the way its studio does. It finds:

- shots end to end, with each take's prompt from `jobs/`;
- overlays, with their length from their frames;
- narration, with its words;
- music, take sound and effects.

An importer for OpenTimelineIO (`.otio`, which Premiere, Resolve and Final Cut can export) would be the next
adapter.

## The canvas: thinking it through together

`contextpen open canvas` opens a whiteboard: Excalidraw itself (MIT, bundled in `web/vendor`, no CDN), with
Claude in the corner and a Send button. It's saved as you go to an `.excalidraw` file, in the project when
Claude names one (`open canvas plans/onboarding.excalidraw`, which makes `plans/` if need be, inside the
project only), else a scratch one in the data folder. The hub's home page has a New canvas link too. A scratch
canvas is named for when it was started (`Canvas · 16 Oct 14:05`) unless it's given a title, and a new one
reuses the newest empty scratch canvas no tab has open, so empty ones don't pile up (one opened in the last
minute isn't reused, so two in a row are two). The file opens in excalidraw.com, VS Code or Obsidian as it is.

Claude reads it without a picture. Every thing has a short id by its kind (r3 a box, o1 an ellipse, a2 an
arrow, t1 a text, fr1 a frame, f4 a sketch), kept in the file:

```
Canvas "Onboarding plan": 15 things, spanning x 362–1610, y 360–1010.
Frames:
- [activation] frame "Activation" at (362, 360) 1012×360, holds signup, verify, profile, r2, a3, a4
Shapes and notes:
- [verify] box "Verify email" in activation at (852, 410) 160×70
- [r2] note "Resend after a day?" in activation at (812, 560) 241×120
Connections:
- [a4] arrow verify → profile "verified"
Sketches:
- [f1] loop round verify
```

- What you change waits for your next message as one mark, the way your marks on a page do:
  `changed the canvas: added r5 box "Refunds"; changed verify box "Verify email": moved left 200`, with what you
  have selected. While Claude works, it waits for Send (or ⌘↵), which gives it to Claude with a note if you
  write one. Send works with nothing changed too: with something selected, Claude reads `pointed at r3, r5` and
  what each is; with nothing, your note goes as `sent the canvas as it is`.
- Your unsaved changes stay on top when the file changes outside the page (Claude's Edit tool, git) or another
  tab saves it. What you draw while the hub is away is saved once it's back; the page asks before it closes with
  changes unsaved, and offers them back after a reload.
- Claude works on it as a collaborator. It adds boxes, ellipses, diamonds, notes, text, frames and arrows bound
  to what they join. Each is placed by what it's next to (`near`, `side`) or laid out as a flow, not by guessed
  coordinates. It changes and removes things, and drafts a whole diagram from Mermaid.
- Claude's own changes aren't counted as yours, and aren't in your undo: like a collaborator's in Excalidraw.
- Claude points with its pencil too: `draw circle verify --label "most people drop off here"` is drawn stroke
  by stroke as Excalidraw's own freehand, so you can move or delete it like anything else.
- Sketches don't carry in words. `outline --picture` saves a picture of the canvas for Claude to look at.

## Pages Claude makes

When Claude has something to show you rather than tell you (logo options, a layout, two versions of a screen,
wording side by side), it writes a page and opens it: `contextpen open mockups/logo.html`, or a folder with
an `index.html`. You circle the option you like and write on it, and your marks reach Claude as words, naming
the options by their labels: `circled the card "Orbit"`.

- The page runs as it is, its own scripts and animations included, with the dock on it.
- Claude iterates by changing the page or what it loads (a style, a script, a file in a folder below it): the
  open page reloads by itself once you finish the stroke, the note or the recording you're on (meanwhile, "Claude
  changed the page" offers Reload), and a review you had open comes back after. Your marks stay on the board, and
  the same file opened again is the same board.
- Its links to other pages of its folder open them as boards of their own, with the dock.
- Pages are served on a port of their own, the hub's plus one (`CONTEXTPEN_PAGE_PORT`), so a page's scripts
  never run on the hub's origin.

## The mark

<img src="brand/contextpen-working.svg" width="40" alt="">

ContextPen's mark is Orbit: your arc in blue and Claude's in red, round the point you both mean. It also shows
what's going on: Claude's arc circles while Claude works, both arcs turn while a page connects, and Claude's arc
swings round once when your marks reach it. `web/orbit.js` draws it on the dock, the canvas and the viewer;
`brand/` has it as files.

## How marks stay with the right conversation

- A board belongs to the project folder it was opened from. One started on the hub's home page (New canvas, the
  demo, a dropped file) goes to the project where Claude is listening; when it's listening in several, the home
  page asks which, and a board that has none can be added to one there.
- A session only gets marks from boards in its own project. Inside git, a project is its checkout, and a
  worktree is a project of its own; outside git, a session gets the marks of boards opened in its folder or
  above it, never in the home folder.
- Marks go with one message, and are shown as sent after that. A mark's number is never given twice on a
  board, so `clear 2` can't hit a mark Claude hasn't seen.
- So a range picked in one project never rides along with an unrelated chat. That's the failure that
  prompted this.

## Safety

- The hub listens on 127.0.0.1 only, and answers only to its own names (127.0.0.1, localhost), so another
  site's name pointed at this machine gets nothing.
- Claude's side sends no Origin. Reading marks, taking them, listing boards, opening files and sending
  commands refuse any request from a browser. They can't tell one program from another: any program on this
  machine can use them, as Claude's side does.
- Claude's tools run only once Claude Code has allowed the call (your permission mode, your rules, your hooks):
  the plugin answers them after that check, never ahead of it.
- A page from anywhere but this machine can't post marks. A page on this machine touches only its own board:
  - the hub's own pages (the viewer, the 3D view, the canvas, the demo) by being the hub's origin, which the browser
    vouches for;
  - a page Claude made, through the board's secret, which the hub puts in that page's kit;
  - your own page carrying the kit, through the secret of the board it opened for itself (for its own address,
    never another's).
  Any other page on this machine (a dev server, a script one loads) gets nothing, even knowing a board's id, and
  can't open the demo or a canvas. Pages are never told where a board's files or project are.
- Nothing a page does puts words in Claude's turn on its own. Send is yours to press:
  - on a page that runs scripts of its own (one Claude made, your dev server), the Send you click is the hub's own
    button, a see-through frame of the hub's origin over the one the kit draws. No script of the page can click
    in it, it opens only in that board's own page, and the hub takes a Send from its own pages alone. A key can't
    send there (⌘↵ points at the button), since a page can press keys;
  - a board your own page opened for itself, and a site shown with its scripts, have no Send on the page: their
    marks go with your next message, or when you press Send in Claude Code.
  A page's scripts can still write marks on their own board, which go with what you next send (Claude Code shows
  you what went), and draw over the page to get a click you didn't mean: show a page with its scripts only when
  you'd run its code anyway. A mark weighs 256 KB at most, a board holds 500, and a turn takes 60 at a time.
- The hub's pages can't be put in another site's frame, and another site sending the browser to the demo or the
  canvas opens nothing.
- A site shown through the hub (`contextpen open https://…`) runs without its own scripts: it shares the hub's
  origin, and only the kit may use that.
- Your dev server (an address on this machine, over http or https) runs live, on a port of its own that answers
  only to this machine: its requests and its hot-reload socket go through to it (the socket only from its own
  page), its cookies are its own (they're the host's, whatever the port), and the hub adds the kit and `early.js`
  to its pages, setting aside a content security policy that would stop them. `--static` shows it without its
  scripts instead.
- A site elsewhere runs its scripts only when you ask (`--scripts`, for a site you trust), live as a dev server
  does, on a host name of its own (`cp-b-….localhost`). Browsers keep cookies by host name, not by port, so the
  cookies of your apps on localhost never reach it, and its own stay on its name; only cookies it set itself go
  back to it, and its sockets answer only its own page.
- A page can't open files: only Claude's side names files to show. A dropped file is the one exception: the page
  sends its bytes (2 GB at most, 20 GB for all of them), which are kept in the data folder's `uploads/` until its
  board is gone, and only media is accepted.
- A page Claude makes is served from the page port, and only from its own folder: the page and the files it
  loads (styles, scripts, pictures, fonts, media), never hidden files or anything outside the folder, a link
  out of it included. Its files tell the browser no other site may embed or read them. A 3D model loads its
  textures and buffers the same way, from its own folder only.
- The canvas page's requests and fonts are held to the hub and to Excalidraw's library site (for when you browse
  or publish a library there) by a content security policy: Excalidraw's code can reach nothing else from it.
- The canvas and the demo load their libraries from the plugin (`web/vendor`), never from a CDN, so no
  outside script runs on the hub's origin.
- A recording runs only when you press Record or Claude records, and is kept in the data folder with its board
  (its last 20); only that board's pages and Claude's side read it. It holds what moved and the addresses of the
  page's stylesheets and scripts, never what's typed into the page. A page Claude makes carries a short early
  script at the top of its `<head>` that notes where its animations start.
- Marks quote page text. They reach Claude framed as the person's marks, each on its own line, and so does a
  board's history: text from a page can't start a line of its own there.
- Marks and the outline name a form field by its label and say whether it's filled, never what's typed in it: a
  password, a card number or a one-time code stays on the page.

## Third-party software

The canvas bundles Excalidraw (MIT) with React, Mermaid and their dependencies, and Excalidraw's fonts (SIL
Open Font License, Comic Shanns MIT); the 3D view is three.js (MIT). Every package and font, with its license
text, is in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md), which `vendor/build.mjs` writes when it builds
`web/vendor` (`cd vendor && npm install && npm run build`). ContextPen isn't affiliated with Excalidraw or
Anthropic; their names only say what ContextPen works with.

## License

MIT, © 2026 Andrii Lysenko: see [LICENSE](LICENSE). Third-party software and fonts keep their own licenses:
see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). [SECURITY.md](SECURITY.md) says how to report a security
issue, and [CHANGELOG.md](https://github.com/andrii-lysenko/contextpen/blob/main/CHANGELOG.md) what changed.

## Not done yet

- Pages you don't serve: the hub's proxy (`contextpen open https://…`) is best effort. A Chrome extension
  would carry the kit to any site.
- Native apps and Claude's own UI need a screen overlay (Accessibility and Screen Recording permissions).
- ChatGPT: the viewer as an MCP App, sending marks with `ui/update-model-context`.
- Shaders: textures (`iChannel0`…) and multipass buffers; comparing two versions side by side, as two cuts of a
  video can be.
- 3D models: Draco- and meshopt-compressed glTF, animations, and marks that follow a skinned mesh as it moves.
- A single `requestAnimationFrame` loop drives the pencil, and a hidden page throttles it. When nobody can
  see the page, Claude's ink is drawn at once.
