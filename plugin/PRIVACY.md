# Privacy

ContextPen runs on your computer. It has no account, no server of its own, no analytics and no telemetry: its
author receives nothing from it, and can't see what you mark, open or write.

## What it keeps, and where

Everything it keeps is on your machine, in the plugin's data folder (`~/.claude/plugins/data/contextpen-<marketplace>/`;
`/contextpen status` prints it):

- your marks and notes, with what each was made on: the page's address and title, the words or the element you
  marked, and for a video the frame;
- canvases, files you drop on a page, and pages Claude made for you;
- recordings of a page's motion, made only when you press Record or Claude records: what moved and how, the
  addresses of the page's stylesheets and scripts, and films of its canvases.

What's typed into a page's form fields is never read into a mark or a recording: a field is named by its label,
and said to be filled or empty.

A board nobody opens for 90 days is deleted with what it kept; a canvas is kept until you forget it.
`/contextpen forget` deletes boards sooner, and Claude Code deletes the whole folder when you uninstall the
plugin. A canvas Claude names is a file in your own project, and stays yours.

## What leaves your computer, and when

- **To Claude, when you send.** Your marks reach Claude as words (and the path of a frame or picture, which Claude
  may then read as it reads any file) in your own Claude Code session: when you press Send, or with your next
  message. From there they're part of your conversation, handled as everything else you type there is, under your
  agreement with Anthropic. Nothing you mark joins a conversation before you send it.
- **To a site you open.** When you or Claude open an address through ContextPen, the hub on your computer fetches
  that page, as your browser would, and for a site shown with its scripts it passes that page's own requests
  through. The site sees an ordinary visit from your computer. Nothing about your marks goes to it.
- **To Excalidraw, when you use its libraries.** The canvas is Excalidraw, running in your browser from the plugin.
  Two of its features talk to Excalidraw's servers, and only when you use them: browsing its libraries
  (`libraries.excalidraw.com`, where adding one downloads it) and publishing a library of yours (which sends that
  library and what you fill in to Excalidraw). A link you embed on a canvas (a video, say) loads from its own
  site. The canvas page can reach nothing else: its requests and fonts are held to your computer and those two
  hosts by the page's content security policy.
- **To your browser's speech service, when you speak a note.** Holding ⌥ to speak a note uses the browser's own
  speech recognition; Chrome sends what it hears to Google to turn it into text. It listens only while you hold
  the key, and the browser asks for the microphone first. Type the note instead to keep it on your computer.

Nothing else is sent anywhere.

## Other people's software

ContextPen bundles Excalidraw, three.js and their dependencies, listed in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). They run in your browser from the plugin's own files, never from
a CDN.

## Questions and changes

Ask in this repository's issues, or report something private as [SECURITY.md](SECURITY.md) says. Changes to this
page are in its history in this repository.
