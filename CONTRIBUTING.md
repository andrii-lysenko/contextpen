# Working on ContextPen

## Run a checkout

```bash
claude --plugin-dir /path/to/contextpen
```

That loads the plugin for one session: the hooks module (the band above the prompt, Send, Claude's tools,
`/contextpen`), the prompt hook, the skill and the command line. The hub starts the first time something
opens. Data from a checkout goes to `~/.claude/plugins/data/contextpen-inline/`.

To run the hub by itself, in the foreground: `npm start`.

## Tests

```bash
npm install --prefix test   # playwright-core, for the browser tests
npm test                    # the hub, the engine, the canvas, storage, timelines, and pages in a browser
npm run test:plugin         # the hooks module, with Claude Code's plugin test runner
claude plugin validate .
```

- The plugin itself has no dependencies, so the repository's root has no lockfile and installing the plugin
  installs nothing. What the tests need is in `test/package.json`.
- The browser tests drive your installed Chrome, headless. Where there's no Chrome, they skip.
- Every hub test starts its own hub, on its own port, with its own data folder and home folder, so tests
  never touch your real data.
- The plugin tests answer the hub's HTTP calls and the clock from memory, so they need nothing running.

## Where things are

The README's "The pieces" section walks through every part. In short:

- `hub/`: the local server (no dependencies).
- `web/`: what the browser runs (the page layer, the viewer, the canvas, the mark engine, Orbit).
- `cli/`: Claude's side as a command.
- `hooks/`: the hooks module and the prompt hook.
- `skills/`: how Claude uses it.
- `tests/`: the hooks module's tests. `test/`: everything else's.

## The canvas's libraries

`web/vendor` is built, not written by hand: Excalidraw, React, the Mermaid import and three.js.

```bash
cd vendor && npm install && npm run build
```

That rewrites `web/vendor` and `THIRD_PARTY_NOTICES.md`. Commit both.

## Releasing

1. Bump the version in `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json` and `package.json`.
   A running hub of an older version is replaced on its next start; a newer one (another session's) is kept.
2. Add the release to `CHANGELOG.md`.
3. Tag it.
