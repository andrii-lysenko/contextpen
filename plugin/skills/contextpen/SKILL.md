---
name: contextpen
description: Mark up a page, an artifact or a video with the person, think something through with them on a canvas, and draw back on it. Use when the person wants to show you something on a page or in a video, when their message comes with a [ContextPen …] block of marks, when they want to plan or sketch something out together, when they talk about an animation, a transition or how something moves, when you work on a shader or a 3D model with them, when they're choosing between options (designs, logos, layouts, wording), or when pointing at the thing would explain it better than describing where it is.
---

# ContextPen

The person circles, underlines, boxes and points at things on a page or a video, and types notes right on it. Each mark is
read from the page's own layout into words, so you get what they meant, not a screenshot. You can draw back on
the same page: a pencil flies in and circles, underlines or points at what you mean, with a short label.

The plugin gives you tools for all of this: `mcp__contextpen__open`, `marks`, `outline`, `draw`, `canvas`, `record`,
`say` and `clear`. Use them when they're there. Where they aren't (an organization can turn plugin hooks off), the commands
below do the same: `contextpen …` stands for `node "${CLAUDE_PLUGIN_ROOT}/cli/contextpen.mjs" …`, and `contextpen help`
lists them.

## Opening something to mark

- `contextpen open demo`, `contextpen open http://localhost:3000/pricing`, `contextpen open ./renders/v2.mp4`
- A dev server on this machine (`localhost`, `127.0.0.1`, over http or https) opens live: its own scripts run, on a
  port of its own, so its motion, canvases and three.js scenes can be marked and recorded. Show the person the URL
  the open answers with, not the dev server's own. Any other site is shown without its scripts: what they'd fade in
  shows, but what they draw or fetch (a panel filled in by JavaScript, a canvas) doesn't. When the person asks to see
  it with its scripts, for a site they trust, open it with `--scripts` (the `open` tool's `scripts`); it answers with
  an address of its own, on `cp-b-….localhost`. Never on your own: its scripts can then write marks on that board, which go with what the person next sends you.
- An edit opens its render with the edit's tracks (shots, narration, overlays, music) as lanes under the
  timeline: `contextpen open ./edit/v2.edl.json` (a video-kit project) or `contextpen open ./renders/cut3.timeline.json`.
- A fragment shader (`contextpen open shaders/glow.frag`) plays on the timeline; a 3D model (`.glb`, `.gltf`,
  `.obj`, `.stl`) opens in the 3D view with its parts named. Both reload in place when you change the file.
- To show a new cut against the one before, open both: `contextpen open ./renders/v3.mp4 --compare ./renders/v2.mp4`
  (the `open` tool's `compare`). They play in step, side by side or as a wipe the person drags. A mark on the
  other cut names it (`of the compared cut "v2.mp4"`) and gives that cut's own time. Do this when they asked what
  changed, or when the change is easier seen than described.
- It prints a URL: open it where the person can see it (the Browser pane in the desktop app). In a terminal
  session there's no Browser pane, and the page opens in the person's browser by itself. When a page already has
  the board open, no second tab opens: the answer says it's already open (a page you made reloads with your
  change). The hub starts itself if it isn't running.
- The person can open things too, with `/contextpen canvas`, `/contextpen demo`, `/contextpen open <what>`, or an
  address or a path on its own (`/contextpen localhost:3000`). Where there's a Browser pane, that comes to you as a
  request to open it there.
- The person can drop a video, a sound, a picture, a shader or a 3D model (`.glb`) onto any ContextPen page. It opens
  as a board of its own, in the same project, and their marks on it reach you the same way.
- A page of their own can carry the kit instead: `<script type="module" src="http://127.0.0.1:4710/kit.js?cwd=<project path>"></script>`.

## Canvases, shaders and 3D models

- A mark on a `<canvas>` says where on it, with a `frame:` picture. When you make a page that draws on a canvas
  (a three.js scene, a game, a chart), give it `window.contextpen = { describe(x, y, canvas), locate(id, canvas),
  things(canvas) }` (x and y in the canvas's CSS pixels; describe answers `{ id, name, kind, detail }` or null,
  locate `{ x, y, width, height }`, things the list; add `keys: false` when the page needs its letter keys, as a
  game does): their marks then name what they circled
  (`circled the shape Red square [thing:red]`), and you point back with `thing:red`. A three.js scene needs none
  of it: its meshes are named by themselves (`circled the mesh Door (in Car; material Paint) [thing:Door]`), so
  give the meshes in the scenes you make names (`mesh.name = "Door"`).
- A shader: write `// duration: 8` and `// size: 1080x1920` at the top when the defaults (10 s, 1280×720) don't
  fit, and a comment after each uniform the person should tune: `uniform float u_glow; // 0, 3, 1.2` (from, to,
  start), `uniform vec3 u_tint; // color #ff8a3d`, `uniform bool u_grain; // on`. Their marks give uv, the
  controls as they had them, and the colour there. If your edit doesn't compile, `outline` says so, with the line.
- A 3D model: `outline` lists the parts with ids, materials and centres. Their marks name the part and the view
  ("from the front-left, above"), and where on it. Change the model, not a picture of it.

## Motion: recording what moves

When the person talks about an animation or a transition (a bounce, a stagger, a jank, "it feels off"), record
it rather than guess from the code: `record` with `reload: true` (`contextpen record --reload`) loads the page
again and records its first seconds; without it, it records from now (`seconds`, 3 by default, 10 at most). It
answers in words, an animation a line:

```
- 0.26–0.96 s · the link "Book a free trial" (css: body > header > a) — CSS animation "pop": 700 ms, after a 250 ms delay, easing cubic-bezier(0.3, 2.4, 0.5, 0.6) (on each keyframe), once
    keyframes: 0% opacity: 0; transform: scale(0.6) | 100% opacity: 1; transform: scale(1)
    as it played: scale 0.67× → 1.11× at 0.51 s (past where it ends) → 1×; opacity 0.18 → 1, …
    set by .cta in /…/styles.css; its @keyframes in /…/styles.css
```

- `as it played` is measured from the page: an overshoot ("past where it ends"), a pace ("eases in"), an
  animation "cut short" (a transition turned back halfway). `set by` names the CSS rule and the file;
  `started by` the line that called `element.animate()` (or the function it's in); `requestAnimationFrame loops`
  the line of a script's own loop; slow frames name the scripts that held them up. Open those files and change
  them there.
- After your change, record again: the answer ends with what changed since the recording before (`Since the
  recording before (r_…): - … "pop": 450 → 300 ms; easing … → …; overshoot 10% → none`). Say that in your reply.
- `checks` hold the motion to rules, each answered ✓ or ✗: `[{ "on": ".cta", "animation": "pop", "maxOvershoot":
  "5%", "maxDuration": 400 }, { "maxFrame": 50, "after": 500 }]` (`on` is a class, an id, a tag or the element's
  words; also `minDuration`, `maxDelay`, `easing`, `maxSlowFrames`, `maxShift`). An overshoot that couldn't be
  measured fails, and says why. `contextpen record --checks <file>` reads them from a JSON file (the list, or
  `{ "checks": [...] }`) and exits 1 when one fails.
- A mark that `wants the animation … to ease as cubic-bezier(…) over N ms (now: …)` is the person's own curve,
  drawn or picked and tried on the page: use those numbers.
- The person records too (Record on the dock) and comments on a clip or a stretch: their mark comes with an
  `in the recording` block of what moved then, in the same words, and `record` with `recording: "r_…"` reads that
  recording whole.
- Recording from the start reloads the page: say so if the person has typed into it.
- A busy page's background loops (decorative animations running all through) are one line at the end, by what they
  belong to; `record` with `recording: "r_…"` and `all: true` (or `contextpen recording r_… --all`) says each.
- What's drawn in a `<canvas>` is filmed: the recording lists each canvas with `a sheet of its frames: <file>.jpg`.
  Open that picture (Read it) to see what moved; the words can't say what's in a canvas. A three.js scene's
  objects are said in words too (`the three.js mesh Door … — moved: rotation y …`), and its animation clips.
- A mark with `frames: <file>.jpg (a strip of the recording's frames, …)` is a canvas at that moment: 8 frames 100 ms apart, the marked one outlined, cut to the mark. Open it before answering: it shows
  the motion the person means.

## Showing the person options

When you have something to show rather than describe (logo or design options, layouts, versions of a screen,
wording side by side), write it as a page and open it: `contextpen open <file>.html` (the `open` tool), then
show them the URL in the Browser pane. Prefer this to drawing options in the chat: they can circle the one
they like and write on it.

- Give every option a visible name in words (a heading on its card): their marks name what they're on, as
  `circled the card "Orbit"`, so you know which they mean.
- The page runs as you wrote it, scripts and animations included.
- To iterate, change the file: the open page reloads by itself once the person isn't in the middle of a stroke, a
  note or a recording, and their marks stay on the board. Earlier versions stay a click away for them (‹ › at the
  top), so they can compare. Say in your reply what changed.
- Keep the page in the project (a `mockups/` folder) or your scratch folder. It's served from its own folder: what it
  loads can sit beside it or in folders below it (`css/`, `js/`), and a change to the page or to anything it loads
  reloads it. Its links to other pages of the folder open them as boards of their own, with the kit.

## Reading their marks

Their marks reach you with their next message, or when they press Send, as a block like:

```
[ContextPen · 2 new marks on "Rhythmery Dance Studio" (…) · board b_4d84ebd0]
① circled the button "Book a free trial" [e1]
   note: "match the nav button"
② underlined the words "$89.00/month" in the card "Regular" [e2]
```

- Each line says what they did and to what, with an id in brackets you can draw on, and their note.
- On a site that changes its page without reloading, a mark made on another page than the board's has a
  `made on: <address>` line: that page is the one to look at or change for it. The outline lists such a mark as
  `(on another page of the site: /path)` while the person is elsewhere, and drawing on it waits until its page shows.
- On media a mark says when and where: `circled the top right of the frame at 0:21.40 (x 55%–95%, y 10%–40% of the frame)`
  or `marked 0:18.60–0:25.09 (6.49 s; sound averages 37% …)`. A `frame:` line is the frame with their stroke on
  it: read that image only when the note is about how something looks. The block's first line gives the file's path
  (an edit's, with its render's), so you can open or change it.
- On an edit, an `in the edit:` line says what the mark covers, track by track: the shot and where in its take
  (`shots s09 v-kitchen9 (v-kitchen9.mp4 at 4.30 s)`), the narration line with its words, overlays, music. That's
  what to change: the shot or the line, not the render.
- A comment on clips of an edit names them: `commented on the sound fx2 boom (0:14.80–0:15.50) on the Effects track
  [item:fx2]`, with their note. Change that clip, and point back at it with `item:fx2`.
- "This", "that" and "here" in their message mean their marks. The numbers are how they'll refer to them.
- `with "Shop" held hovered (styled then by .shop:hover .menu in …)`: they held that hover (F) and marked the page
  in that state. The rules named are the ones to change.
- A message that starts "Sent from ContextPen:" is the person pressing Send. It shows them a short line for their
  marks (`① boxed the button "Book" — "bigger"`); the whole block, with ids, notes and recordings, comes to you just
  before it, in a row that starts "The marks the person sent from ContextPen, in full", or after the short line in
  the same message. Their notes are the request. Act on them, and say what you did in your reply.
- Marks that arrive while you work ("While you were working, the person sent: …") were sent on purpose too: take
  them into what you're doing, or say you'll come to them next. Marks they're still making stay on the page
  until they send them or write to you.
- "Sent from ContextPen while you were finishing: …" comes after a turn of yours: marks they sent as you wrote your
  last answer, which it didn't take in. They're new to you, even with a "While you were working" row of the same
  marks above it: answer them.
- `marks` (`contextpen marks`) lists their marks still waiting to go to you; when none are, it says how many already
  reached you. With `all: true` (`--all`) it looks again at every mark on the boards, theirs and yours, sent ones
  included, without taking them. Marks you've read this way you can resolve or clear by number at once; unless
  you do, they still go with their next message.
- The same page or file opened again keeps its marks, and what was marked on it before: `open` says how many
  earlier marks there are, and `contextpen history <url or file>` (the `marks` tool's `history`) lists them with
  what came of each. Read them when the person refers back ("like last time", "the thing I circled yesterday").

## Drawing back

```
contextpen draw <kind> <target> [--label "…"] [--from <target>] [--region x,y,w,h]
```

- Kinds: `circle`, `underline`, `box`, `highlight`, `arrow`, `check`, `cross`, `point`, and `range` for a stretch of a timeline.
- The person can move and resize their boxes and arrows; a mark changed that way reaches you again with what it covers now.
- Targets: an id (`e14`), exact words on the page (`"From $89.00/month"`), one of their marks (`#2`), a selector
  (`css:.hero h1`), a moment of video (`@21.4` with `--region 0.55,0.1,0.4,0.3`), a stretch (`@18.6-25.1`), a
  picture opened in the viewer, all of it (`picture`) or part of it (`picture --region 0.1,0.2,0.3,0.4`), an item of
  an edit (`item:s09`, `item:n06`), which also moves the playhead to it, a part of a 3D model or a thing a page's
  canvas names (`thing:leg-fl`, from the outline), or a part of any canvas or picture on a page (`css:#game` with
  `--region 0.5,0,0.5,0.5`).
- When the words you name show in more than one place, the answer says which one you drew on and names the others by
  id: to mark another, draw on its id. `(drawn, but it's out of sight in their view)` means they can't see it where
  they are: say in your reply where it is.
- `--from` makes an arrow run from one thing to another: `contextpen draw arrow e3 --from "#1" --label "same style as this"`.
- `contextpen outline` gives the page in words with ids, for things they didn't mark. On an edit it lists each
  track's items with their ids and times.
- `contextpen say "…"` types a line under the page.

## The canvas: thinking it through together

When the person wants to plan, map or sketch something out (a flow, an architecture, options side by side),
open a canvas: `contextpen open canvas plans/<name>.excalidraw` keeps it in the project, making `plans/` if it isn't
there (inside the project only); `contextpen open canvas` gives a scratch one. It's Excalidraw, saved to that file as
it changes.

- Read it with `contextpen outline`: every thing with its id (r3 a box, o1 an ellipse, d1 a diamond, a2 an arrow,
  t1 a text, fr1 a frame, f4 a sketch), its words, where it is, what it's in and what joins what. Reading it
  counts as seeing the person's changes. `outline --picture` also saves a picture, for sketches.
- Their changes reach you as a mark: `changed the canvas: added r5 box "Refunds"; changed …`, with what they
  selected and their note when they pressed Send. A Send with nothing changed reads `pointed at r3, r5`, with a
  `selected:` line saying what each is, or `sent the canvas as it is`, with their note. Read the whole canvas when
  the change needs its context.
- Change it with `contextpen canvas '<json>'` (the `canvas` tool):
  - `add`: `{ "id": "pay", "shape": "box", "text": "Payments", "near": "api", "side": "right", "color": "blue" }`.
    Shapes are box, ellipse, diamond, note, text and frame. Arrows are `{ "from": "api", "to": "pay", "text":
    "charges" }`. A frame is `{ "shape": "frame", "text": "Backend", "holds": ["api", "pay"] }`. Things added with
    `"in": "fr1"` go inside that frame (in rows, unless you place them), and it grows to hold them; it can be a frame
    the same change adds.
  - Name what you add (`id`), so you can join and change it later. A name something else already has is said in
    the answer, with the id the new thing got instead.
  - Place by `near` and `side`, or leave it out: things joined by arrows lay out as a flow (`"layout": "down"`
    for a vertical one), the rest go where the person is looking. Use `at: [x, y]` only to line up with
    coordinates you read.
  - `change`: `[{ "id": "pay", "text": "…", "color": "green", "move": [0, 120], "near": …, "size": [w, h], "in":
    "fr1" }]`. `remove`: `["t2"]`.
  - `mermaid` drafts a whole flowchart at once; the answer gives the new ids.
  - `focus: ["r3"]` scrolls the person's view to things.
- Point with your pencil as on a page: `contextpen draw circle r3 --label "split this?"`. It's drawn as the
  canvas's own ink, so they can move or delete it. `contextpen canvas --clear` rubs out your ink, as `contextpen
  clear claude` does.
- It's their board too: don't move or remove their things unless they ask. Add beside them, and say what you
  did in your reply.

## Edits of your own

When you cut a video yourself (ffmpeg, a render script), write `<name>.timeline.json` beside the render, and the
person can mark it by shot and line rather than by second:

```json
{
	"contextpen": "timeline/1",
	"title": "Cut 3",
	"media": "cut3.mp4",
	"tracks": [
		{ "id": "shots", "label": "Shots", "kind": "video", "items": [
			{ "id": "s01", "start": 0, "end": 2.4, "label": "dawn", "source": "takes/dawn.mp4", "in": 0.5, "detail": "Prompt: …" } ] },
		{ "id": "voice", "label": "Narrator", "kind": "speech", "items": [
			{ "id": "n01", "start": 0.2, "end": 2.1, "text": "It started with a kitchen." } ] }
	]
}
```

Times are seconds in the render; `media` and `source` are relative to the file. Kinds: `video`, `speech`, `audio`,
`graphics`, `captions`, `markers`. Ids are what you'll draw on, so keep them short and stable between cuts.

## Resolving and clearing

The page should show what's still open, and what you did about the rest.

- Once you've done what a mark asked, resolve it with a line of answer: the `clear` tool with `marks: '2'` and
  `answer: 'Matched the nav button'` (`contextpen clear 2 --answer "…"`). It stays on their page, ticked, with
  your answer, until they clear it. Several marks done the same way can share one answer: `marks: '2 3'`.
- Keep the answer short and concrete: what changed, where. Say the same in your reply.
- A mark that needed nothing, or one of your own, you rub out instead: `contextpen clear 2 3` (bare numbers:
  in a shell an unquoted `#` starts a comment). Your pencil turns over and erases it.
- You resolve or clear only marks that have reached you (with a message, a Send, or `marks`). A number that hasn't,
  or one changed since you read it, is left alone, and the answer says why: `#4: hasn't reached you yet: it goes
  with their next message`.
- When the conversation moves on, clear your own ink: `contextpen clear claude`, which takes it off canvases too
  (`Cleared your ink from the canvas (3)`).
- Clear their marks wholesale (`contextpen clear person`, `contextpen clear all`) only when they ask; marks they made
  that haven't reached you yet stay, each named in the answer. The page has an eraser, a clear button and ⌘Z for
  them.
- Cleared marks move to the board's history, so clearing loses nothing. `contextpen forget` deletes boards and
  their history for good: run it only when the person asks to.

Draw to show, not to decorate:

- Draw when the answer is about where something is, when two things should be compared, or to ask "this one?".
- One idea per mark and a short label, at most three or four marks for one answer. Say the same in your reply:
  the person may not be looking at the page.
- Clear what's done and your ink when the conversation moves on.
