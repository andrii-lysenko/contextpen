# Security

## Reporting an issue

Please report security issues privately, through this repository's GitHub security advisories ("Report a
vulnerability" on the Security tab), not in a public issue. Say what you found, how to reproduce it, and which
version (`/contextpen status` in Claude Code prints it).

## How ContextPen keeps to your machine

ContextPen runs a small hub on your computer, and has no server of its own to send anything to: your marks reach
Claude only as words in your own Claude Code session. The few times something else leaves your machine (a visit
to a site you open, Excalidraw's library site when you use it, your browser's speech service when you speak a
note) are in [PRIVACY.md](PRIVACY.md).

- **Local only.** The hub listens on 127.0.0.1 (port 4710, and 4711 for pages Claude makes). It answers only
  to its own host names, so another site's name pointed at your machine gets nothing.
- **Claude's side keeps browsers out, not programs.** Reading marks, taking them, listing boards, opening files
  and sending drawing commands refuse any request from a browser. They can't tell one program from another,
  though: any program you run can use them, as Claude's side does, and so can another account on this computer,
  through the hub's port.
- **Claude's tools go through your permission settings.** The plugin answers a tool only once Claude Code has
  allowed its call (your permission mode, your rules, your hooks), never ahead of that check.
- **A board is its own page's.** A page from anywhere but this machine can't post anything. On this machine,
  a board answers to the hub's own pages and to its own page, which carries the board's secret; any other local
  page (a dev server, a script it loads) can't read, change or send its marks, even knowing its id.
- **Nothing goes into Claude's turn on a page's say alone.** Send is yours to press, and a page's scripts can't
  press it for you. On a page that runs scripts of its own beside the kit (one Claude made, your dev server), the
  Send you click is the hub's own button: a see-through frame of the hub's origin, laid over the one the kit
  draws. No script of the page can reach into another origin's frame or click in it, the frame opens only in
  that board's own page, and the hub takes a Send from its own pages alone, whatever secret a request shows. A
  key can't send there either (⌘↵ points at the button), since a page can press keys. A board your own page
  opened for itself, and a site shown with its scripts, have no Send on the page at all: their marks go with your
  next message, or when you press Send in Claude Code. Marks are bounded (256 KB each, 500 a board, 60 a turn),
  and the hub's other pages can't be put in another site's frame.
- **What a page's scripts can still do.** On a page that runs them, they can do what the kit does on that board
  short of sending: write marks of their own, which then go with what you next send (Claude Code shows you what
  went), and draw over the page, the Send button included, or move what you're about to click or tab to, to get a
  click or a key press you didn't mean. Show a page with its scripts only when you'd run its code anyway.
- **What's typed into a page stays there.** Marks and the outline name a form field by its label and say only
  whether it's filled: what's typed in it (a password, a card number, a one-time code) never goes into them.
- **Sites shown through the hub run without their own scripts.** They share the hub's origin, which only
  ContextPen's own scripts may use.
- **Your dev server runs live, on a port of its own.** An address on this machine (`localhost`, `127.0.0.1`, `::1`,
  `*.localhost`, over http or https) is shown with its own scripts, since they're your code: the hub passes its
  requests and sockets through, on a port that answers only to this machine (its sockets only to its own page),
  and adds the kit to its pages (setting aside a content security policy of theirs, which would stop the kit). An
  https dev server's certificate is taken as it is, as one it made for itself. Its scripts can touch that board,
  as the kit can (but not press its Send, as above), and no other. `--static` shows it without its scripts instead.
- **Another site runs its scripts only when you ask.** `contextpen open <url> --scripts` (the `open` tool's
  `scripts`, which Claude is told to use only when you ask, for a site you trust) shows a site elsewhere live, as
  a dev server is, on a port and a host name of its own: `cp-b-<board>.localhost`, which the browser takes to this
  machine. Browsers keep cookies by host name, not by port, so none of the cookies your apps on `localhost` keep
  reach it, and its own are kept to its name. Only cookies it set itself, in its answers or from its own scripts,
  go back to it, on its sockets too, and its sockets answer only its own page. Its requests go through to it (to an
  https site with its certificate checked), and what it says that would stick to `localhost` (HSTS,
  Clear-Site-Data, other protocols) is left out. Its scripts can do what the kit can on that board, writing marks
  among it, and nothing on any other; the page has no Send, so nothing on it sends to Claude (you press Send in
  Claude Code). A page can't ask for this; only Claude's side opens such a board. What it sends is
  held back when it repeats a request too often or keeps failing, so a page in a loop can't flood its site from
  your machine.
- **Pages Claude makes run on a port of their own.** They're served only from their own folder (never hidden
  files or anything outside it, a link out of it included), and other sites can't embed or read their files.
- **Pages can't open files.** Only Claude's side names files to show. A file you drop on a page is the one
  exception: media only, 2 GB at most, kept in the plugin's data folder.
- **No outside scripts, and a canvas that keeps to itself.** The canvas and the demo load their libraries from the
  plugin, never from a CDN. The canvas is Excalidraw's code, so its page is also held by a content security policy:
  its requests and its fonts go to the hub, and to Excalidraw's library site and library publishing when you use
  those, and nowhere else. A font Excalidraw would fetch from a CDN (its CJK one isn't shipped) isn't fetched: such
  text shows in a font of your system. The settings of Excalidraw's own app that its package carries (a Firebase
  project and key, its sharing and AI backends) are emptied when the plugin's copy is built.
- **Recordings stay local, and only when asked.** The page's motion is recorded only when you press Record or
  Claude records. A recording (what moved, how, and the addresses of the page's stylesheets and scripts, never
  what's typed into the page) is kept with its board, the last 20 a board, and read only by that board's pages
  and Claude's side. Films of its canvases are kept beside it on your computer, the last 5 recordings' a board,
  and never sent anywhere.
- **Your data stays local, and goes with the plugin.** It lives in the plugin's data folder, which Claude
  Code deletes on uninstall. `/contextpen forget` deletes it sooner.
