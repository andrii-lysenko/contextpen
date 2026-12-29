# Changelog

## 0.3.0

The first public release, as ContextPen. It was an internal project called Inkwell before.

- **Mark up anything Claude opens:** web pages, pages Claude makes, videos, sounds, pictures, edits with their
  tracks, and a shared Excalidraw canvas. Each mark reaches Claude as words, with ids it can draw on.
- **Claude draws back** with a pencil, changes the canvas as a collaborator, and resolves your marks with a
  line of answer that stays on the page until you clear it.
- **You decide when Claude reads your marks:** they go with your next message, and nothing joins Claude's
  turn while it works unless you press Send (all your marks, or one).
- **Pages Claude makes** (`contextpen open page.html`) run their own scripts on a port of their own, reload
  when Claude changes them, and keep their earlier versions.
- **`/contextpen`** opens a canvas, the demo, a page or the home page. In a terminal, pages open in your
  browser.
- **The video viewer** starts with one compact timeline and expands to every track of an edit, zoomable.
  Drag to select a stretch (its edges adjust and snap to cuts and marks), or click clips to select them, and
  comment in the box that opens: a comment on a clip reaches Claude with the clip's id. Your marks list beside
  the picture, each with its frame, its status and Claude's answer, with numbered pins over the timeline. It
  steps by frames, scrubs, changes speed, loops or plays the selection, takes J K L, I O and [ ], and compares
  another cut in step, side by side or as a wipe (`open v3.mp4 --compare v2.mp4`).
- **Canvases, shaders and 3D models.** A mark on any `<canvas>` says where on it, with a picture; a page that
  names what it draws (`window.contextpen`) gets marks that name things, and Claude points at them by id.
  Fragment shaders play on the timeline with their uniforms as sliders, compile in place as Claude edits them,
  and keep their versions. 3D models (glTF, OBJ, STL) open in a 3D view: parts named, click to comment, marks
  pinned to the model with the view they were made from.
- **Recording motion.** Record on the dock records the page's motion, from its start (it loads again) or from
  now, and opens it under the page: a lane per element, a clip per animation, slow frames and layout shifts,
  played back on the page itself at full, half or quarter speed. A comment on a clip or a stretch, or a mark
  drawn at a moment, reaches Claude with what moved then: keyframes, timing and easing, how the values actually
  moved (overshoot, pace, cut short), the CSS rule and `@keyframes` by file, and the line that called
  `element.animate()` or ran a `requestAnimationFrame` loop. Claude records too (`record`, `contextpen record
  --reload`), before a change and after it.
- **The easing you want.** A clip in a recording opens its easing: as it played, as it is, and yours, to drag,
  pick or draw by hand (fitted to a `cubic-bezier`), played on the page itself, and asked of Claude in numbers.
- **Before and after.** Recording again compares with the recording before: what changed, the clips as they
  were, the curve as it was. Claude's `record` hears it too ("pop 450 → 300 ms; overshoot 10% → none").
- **Motion checks.** Rules the motion must keep to (overshoot, duration, easing, the longest frame, layout
  shift), checked as a recording is made: with the `record` tool's `checks`, or `contextpen record --checks <file>`,
  which exits 1 when a check fails.
- **Hover and focus, held.** F holds the hover and focus under the pointer: menus stay open, styles stay on and
  motion pauses while you draw, and marks say which rules style that state.
- Labels part words where the page does (`Shoes<br>Bags` reads "Shoes Bags").
- **The home page** lists every board by project, with search and filters.
- **Orbit, the mark,** shows what's going on: Claude working, a page connecting, your marks reaching Claude.
- Esc after drawing keeps the mark and skips the note; ⌫ in its still-empty note erases it, and ⌘Z brings it back.
- Copy marks as a Markdown checklist. Speak a note where the browser can. A page says so when the hub isn't
  running.
- **Only a board's own page touches it.** Each board has a secret its own page carries; no other page on this
  machine can read, change or send its marks, and a page you add the kit to can't put words in Claude's turn
  on its own: its Send waits for you. Marks are bounded in size and number, links can't lead out of a page's
  folder, and the hub's pages can't be framed.
- **Data stays on your machine,** in the plugin's data folder, which Claude Code deletes on uninstall. Each
  page and file keeps its history. What Inkwell kept moves over by itself.
- Needs Node.js 20 or later. ffmpeg is optional, for filmstrips and waveforms.

### Changed while 0.3.0 was made

What changed before this first release, for anyone who ran an earlier copy from a checkout.

- **The plugin is a folder of the repository.** An install brings `plugin/` alone: the tests, and what builds the
  canvas's libraries, stay out of it. Excalidraw's other languages, which the canvas never showed, aren't shipped.
  A checkout is loaded with `claude --plugin-dir /path/to/contextpen/plugin`.
- **Installing the plugin installs nothing else.** The plugin has no dependencies, and its folder no lockfile, so
  Claude Code runs no install step for it. What the tests need (a browser driver) has a package file of its own in
  `test/`.
- **When the hub can't start, it says why.** Another program on its port is named as that, at once ("Port 4710 on
  this machine is in use by another program", with the way out), by `start`, by `open`, by `/contextpen status`,
  and after any command that got that program's answer instead of the hub's. A hub that leaves as it starts gives
  its own reason, not "see hub.log" six seconds later. "Node.js 20 or later is needed" is said only when it's true:
  when no `node` runs at all, or by the command itself when the one it runs on is older (it says which). A start
  that ran out of time is said to be that.
- **A mark stays with its page.** On a site that changes its page without reloading, a mark used to be drawn on
  whatever its selector matched on the next page. Now it keeps the page it was made on: it leaves the other pages,
  stays in the list with its page named, and returns when you do. Something the site keeps from page to page (a
  nav bar) keeps its mark. Claude reads which page each mark is on (`made on:`), and the outline says so too.
- **The layer comes back.** A React page that rebuilds its document after a hydration mismatch removes what it
  didn't render, ContextPen's layer included. The dock, the marks and the list are put back as they were, and Send
  keeps working. A page that keeps taking the layer off is tried later and later, and then left alone.
- **The page's own keys stay the page's.** Typing in a web component's field, a grid, a menu or a game's canvas no
  longer sets off ContextPen's shortcuts: X there used to clear your marks.
- **The canvas keeps to your machine.** Its page is held by a content security policy: requests and fonts go to the
  hub, and to Excalidraw's library site when you browse or publish a library there, and nowhere else. A font
  Excalidraw would fetch from a CDN (its CJK one isn't shipped) is no longer fetched. The settings of Excalidraw's
  own app that its package carries (a Firebase project and key, its sharing and AI backends) are emptied when the
  plugin's copy is built, and the build stops if one comes back.
- **A privacy page.** [PRIVACY.md](plugin/PRIVACY.md) says what ContextPen keeps on your machine and the few times
  something leaves it. The plugin's manifest names the hosts it reaches, and carries its icon and its links.
- Comic Shanns' MIT license text is in the notices, beside its copyright line.
- **Send is yours alone to press.** On a page that runs scripts of its own (a page Claude made, your dev server),
  Send is now the hub's own button, in a frame laid over the dock's, a mark's menu and its row in the list: the
  page's scripts can't press it, and the hub turns down a Send asked by anything else on the page. It looks and
  clicks as before. ⌘↵ can't send there (a key is the page's to fake), so it points at Send. A site shown with
  `--scripts` has no Send on the page: press Send in Claude Code, or the marks go with your next message. What a
  page's scripts can still do, such as writing marks on their own board, is in SECURITY.md.
- **Claude's tools run under your permission settings.** The plugin answered its tools ahead of Claude Code's
  permission check; it now answers once the call is allowed, so your mode, rules and hooks decide, and Claude Code
  asks before a tool's first run unless they allow it.
- **A canvas keeps its pictures.** A picture deleted and brought back with undo, or held by one of two open tabs, is
  saved again whenever the hub no longer holds it, so it can't come back as an empty frame.
- **A long three.js recording is kept whole.** The hub's room for a recording now fits the most the recorder can
  make (12 MB), so a busy scene's trace is no longer cut short. One that was kept cut, or arrives damaged, is
  mended as it's read: the review opens with "not whole" in its header, Claude's words say how much is missing,
  and a recording that can't open leaves the page running as it was, with a line saying so.
- **Play works on pages that wrap `requestAnimationFrame`** (an error reporter, zone.js, a test shim): the kit asks
  the browser for its own frames, so a review's Play, its ink and the recorder never wait behind the page's hold.
- A recording's strip of frames reaches Claude as ids and times only: nothing a page writes in one can start a line
  of its own in what Claude reads.
- **Canvases are filmed while recording.** Each `<canvas>` in sight (a three.js scene, a game, a chart) is filmed by
  the browser's encoder as the motion is recorded. The review plays its frames over it; a comment or a mark on it
  carries a strip of frames round the moment, cut to the mark; Claude gets a sheet of each film to open.
- A scene behind a page's words (a hero's heading over a full-page canvas, even one the page made deaf to the
  pointer) is marked as the canvas wherever the words show nothing, and its strip shows the canvases stacked there.
- **three.js scenes read themselves.** With nothing added to the page, a mark names the mesh under it, Claude's
  outline lists the meshes, and a recording says how each object moved and which animation clips played.
- **Your dev server, live.** `contextpen open http://localhost:3000` (or an https address on this machine) shows it
  with its own scripts running, on a port of its own, so its motion, canvases and three.js scenes can be marked and
  recorded. One that isn't running yet gets a page that says so, and loads once it answers. What Claude reads names
  its pages and files by the dev server's own address, never ContextPen's port.
- **A review holds the page still.** Its own loops, animations and videos wait while a recording is open, and a
  canvas shows its recorded frames painted into it, so nothing runs on live underneath.
- **A site you trust, with its scripts.** `contextpen open https://example.com --scripts` (the `open` tool's
  `scripts`) runs another site's own scripts, live as a dev server is, on a port and a host name of its own
  (`cp-b-….localhost`), so its cookies and those of your apps on localhost never meet: only cookies it set itself
  go back to it, and its sockets answer only its own page. A request the page repeats too often, or that keeps
  failing, is held back for a minute, so a page looping can't hammer its site; the page says when, with Let it
  through to clear the hold.
  Without it, a site shown through the hub now shows what its scripts would have faded in (a motion library's
  first frame, AOS).
- A live page's own address is rewritten in its markup only, not inside its scripts (a framework's data there counts
  its own bytes). HTML its scripts fetch (an htmx or Turbo fragment) gets no kit added.
- Animations that follow the scroll (Motion's `useScroll`, scroll and view timelines) are said as that, and aren't
  replayed as if in time.
- **Shorter words for a busy page.** A recording says what started, ended or moved first; the page's endless
  background loops are one line, by what they belong to; alike 3D objects are one line; unlabelled elements are named
  by their CSS module and what they're in, with short selectors. All of it in full: `contextpen recording r_… --all`.
  The review lists its lanes the same way, the background loops last.
- **A review opens at once** when you press Stop (Claude's sheets of the films are made after), and films keep a whole
  frame every half second, so scrubbing is quick. A canvas with nothing see-through is filmed in H.264, which the
  hardware does.
- Recording from the start goes on until you press Stop (it was 4 seconds), with a sign while the page loads.
- A review scrolls the page as it was while recording; scroll it yourself to see what was out of sight.
- Recording from now stops at 20 seconds (it was 30).
- **Plain MIT, and a look of its own.** The license is MIT throughout; Claude's ink is red, with its own palette
  (the home page's dark mode included); the demo is a made-up dance studio; the demo's live map (MapLibre) is gone.
- **`contextpen check` is gone.** Motion rules are checked as a recording is made, with the `record` tool's
  `checks` or `contextpen record --checks <file>`, which exits 1 when one fails; nothing runs in headless Chrome or
  CI any more. An overshoot that can't be measured now fails, saying why, rather than passing.
- **What's typed stays on the page.** Marks and the outline name a form field by its label and say whether it's
  filled, never what's in it: passwords, card numbers and one-time codes don't reach Claude. Controls read with
  their state: `the checkbox "Remember me" (checked)`, `the dropdown "Plan" (Yearly)`.
- On Windows, a page opens in the browser without going through the command shell, so an `&` in its address can't
  run anything. A page's words can't start a line of a board's history, and pages aren't told the paths it keeps.
  A second hub that finds its port taken leaves the data folder alone.
- **Send, said short.** Your message shows a short line for the marks you send (`Sent from ContextPen: ① boxed the
  button "Book" — "bigger"`), and Claude gets them in full beside it. Marks sent while Claude writes its last
  answer reach it as a message of their own once it's done. Two sessions in one folder no longer make Claude's dot
  flicker, a slow hub never holds up your message, and the band's Clear asks for a second press.
- **Boards from the home page find their project.** New canvas, the demo and a dropped file go to the project where
  Claude is listening; with several, the home page asks which, and a board in none can be added to one there (a
  canvas in none says so). Its Open a file card can be clicked and reached from the keyboard.
- **`/contextpen status`, `start` and `forget`.** Status always says the version and where the boards are kept,
  start starts the hub, and forget takes `--board <id>`, `--project` or `--all`. An address or a path on its own
  opens too (`/contextpen localhost:3000`), and a board a tab already shows isn't opened in another.
- **Claude hears what happened.** A refused command says so, never that it worked. Marks Claude has read with
  `marks` can be resolved or cleared at once, and a number it hasn't had is left alone, with why; `marks` with
  nothing new says how many of yours already reached it. `clear claude` takes Claude's ink off canvases too, and
  `clear person` is the new name for `clear mine` (which still works). A drawing says when it's out of the
  person's sight, and which of several places it marked. A command that finds the hub stopped starts it and
  goes on, `contextpen help` lists every command, and an older copy of the plugin never replaces a newer hub.
  Claude's outline of a long page says what it left out, and a quote that matches nothing suggests only words that
  share something. A command with no board named goes to the newest board that can take it: canvas changes to a
  canvas, a recording to a page. `open` says when a dev server isn't answering yet, and `contextpen boards` says where a media
  board's file is.
- **Readings say what shows.** Hidden text (a closed menu or `<details>`, script and `<noscript>` text) stays out
  of readings and the outline, and Claude's quotes go round whole words that show, the nearest first. Words over a
  canvas read as words, a scratch-out reads as `scribbled over`, an arrow that stops just short of a button points
  at it, and a loop round part of a picture says which part, with a picture of it for Claude. Marks keep to the
  element they were drawn on, and drawing on `#2` goes round what mark 2 marked. A note keeps its line breaks, a
  media mark says where its file is, and page titles show `&mdash;` and the like as the characters they are. Long
  pages no longer freeze when Claude names their words. A WebGL canvas's picture is taken in the frame it's drawn
  in (a cleared one is left out), a canvas a review is showing reads as itself, and a large three.js scene is
  searched once per stroke.
- **Ink stays where it belongs.** Claude's ink scrolls into view inside scrolling panels too, and is cut to the
  panel it's in. Marks on a hover menu stay where they were drawn, dimmed while it's closed. Notes on nearby marks
  keep off each other, marks keep up with a page that keeps changing, and Claude's arrow at a wide target stays on
  the screen. The dock fits narrow windows and phones, and its buttons hold still as Send comes and goes; the
  held-hover pill sits just above it, toasts sit below the versions bar, and the drop overlay no longer sticks. A
  second finger or a cancelled touch leaves no stray ink. Notes and numbers never make the page wider, so the dock
  stays on a phone's screen; ink drawn on a wide element keeps its place when the layout narrows; and ink slides
  under a page's sticky header and fixed bars instead of painting over them.
- **A held hover looks like the real one**, nested CSS and cascade layers (Tailwind v4) included; a hover with no
  style to hold says so.
- **Keys and notes.** A tool letter typed right after a stroke picks that tool if you then draw, and stays a letter
  if you go on typing. After a stroke, the note box says what the mark reads as. ⌘Z after a note takes back the
  note, not the mark; Clear resolved is undone in one step; ⌘Z while the hub is away holds; an erased mark comes
  back with its picture. Clear history asks first, and speaking a note says what went wrong. Claude's change to
  its page waits while you draw, write, type in one of its fields or record (Reload loads it now), and a review you
  had open comes back after.
- **Pages say how things stand.** A mark the hub turns down shows dashed, says why, and offers Retry. A page that
  carries the kit itself shows no Send it can't use, and a forgotten board's open page says so. Marks that didn't
  reach Claude show as waiting again, and say so. The offline banner shows as soon as the hub goes, and says to
  type `/contextpen start`. A drawing of Claude's that fails leaves no mark and takes no number. The demo and
  New canvas say what went wrong, with Try again, instead of loading over and over. The list of marks shows only
  the actions that apply.
- **Recordings read true.** Scrolling isn't read as motion, what a recording's limits leave out is said,
  `as it played` describes the animation itself, and the review opens on the page as it was at the start. Marks
  drawn during a review name the recording's elements, and a canvas resized while recording no longer spoils its
  film. After a review or a held hover, the page's CSS animations follow its own styles again. The review fits
  narrow windows, takes Space or K, ← →, Home, End and Esc, and lets you choose and comment on motion a script
  made. Record again records as the reviewed recording was made, from the start or from now. Its header fits down
  to 320 px, shortening its labels step by step, and Follow shows only once you've moved the page. Claude's recordings
  of canvas-heavy pages fit what the hub takes, and one that can't be sent tells Claude why at once.
- **The canvas keeps your work.** Claude waits for a drag to end before it changes anything. Another tab's save,
  or a change to the file from outside (Claude's Edit, git), keeps your unsaved changes; what you draw while the
  hub is away is saved when it's back, and offered back after a reload. Opening a canvas no longer rewrites its
  file. Send works with only a selection (`pointed at r3, r5`) or only a note, fits narrow windows and phones, and
  leaves ⌘↵ to Excalidraw while you write text. Claude's moves keep arrows' bends, what it adds in a frame goes in
  rows inside it, an Alt-drag copy reads as added, and a name already taken is said. Empty scratch canvases are
  reused, let go after a day and named for when they were started; `open canvas plans/x.excalidraw` makes `plans/`
  inside the project.
- **Viewers.** A mark on the compared cut names that cut, at its own time, and the two line up on play, pause and
  seek; Compare is offered for videos only, and never a cut that's gone. A moved or deleted file says where it was
  (Claude's outline too), and a damaged picture says so. Typing a comment never sets off the kit's keys, F fits the 3D model, ? lists the
  viewer's own keys, and Space presses a button you reached with Tab. A model exported again waits while you write
  a comment. An edit opened again with a new render shows that render. Shadertoy shaders that declare `iTime` or
  `iResolution` compile, and Claude can mark a moment of a sound. A picture reads as a picture, with no playhead:
  Claude marks all of it with `picture` or part of it with `picture --region x,y,w,h`, and notes on it stay on the
  picture, off the list of marks.
- **Pages Claude makes** reload when any file they load changes, in folders below them too, and their links to
  other pages of the folder open those as boards of their own. The kit's scripts are cached between loads.
