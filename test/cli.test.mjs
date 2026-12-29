import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../plugin");
const { version: VERSION } = JSON.parse(readFileSync(join(ROOT, ".claude-plugin/plugin.json"), "utf8"));

/**
 * A port nobody is using now, and not one of `taken`. Test files run side by side, each with hubs of its own, so a
 * port is tried before it's used. It's below the range macOS hands out for outgoing connections: polling one in that
 * range before a hub listens there can connect a socket to itself, and that request never answers.
 */
const freePort = async (taken = []) => {
	for (let tries = 0; tries < 50; tries += 1) {
		const port = 41_000 + Math.floor(Math.random() * 7_000);
		if (taken.includes(port)) continue;
		const free = await new Promise((done) => {
			const probe = createServer();
			probe.once("error", () => done(false));
			probe.listen(port, "127.0.0.1", () => probe.close(() => done(true)));
		});
		if (free) return port;
	}
	throw new Error("No free port for a hub.");
};
const PORT = await freePort();
const HUB = `http://127.0.0.1:${PORT}`;
/** A port no hub is on until the CLI starts one there. */
const SPARE = await freePort([PORT]);
const TEMP = mkdtempSync(join(tmpdir(), "contextpen-cli-"));
const PROJECT = join(TEMP, "project");
const STUBS = join(TEMP, "stubs");
mkdirSync(PROJECT, { recursive: true });
mkdirSync(STUBS, { recursive: true });

/** A stand-in for Chrome (or `open`): it writes the arguments it was given, one a line, and exits. */
const stub = (name, code = 3) => {
	const path = join(STUBS, name);
	writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' "$@" > "$CONTEXTPEN_TEST_ARGV"\nexit ${code}\n`);
	chmodSync(path, 0o755);
	return path;
};
const argvOf = (file) => readFileSync(file, "utf8").split("\n").slice(0, -1);

/** The environment a command runs in: this test's hub and folders, never the person's. */
const environment = (extra = {}) => {
	const env = {
		...process.env,
		CONTEXTPEN_PORT: String(PORT),
		CONTEXTPEN_PAGE_PORT: "0",
		CONTEXTPEN_HOME: join(TEMP, "data"),
		HOME: join(TEMP, "user"),
		CONTEXTPEN_CWD: PROJECT,
		CLAUDE_CODE_ENTRYPOINT: "test",
	};
	for (const key of ["CONTEXTPEN_URL", "CLAUDE_PLUGIN_DATA", "CONTEXTPEN_MOD"]) delete env[key];
	return { ...env, ...extra };
};

/** Runs the CLI as Claude does in Bash, beside this test: its exit, what it printed, and how long it took. */
const cli = async (args, extra) => {
	const started = Date.now();
	const child = spawn(process.execPath, [join(ROOT, "cli/contextpen.mjs"), ...args], { env: environment(extra), cwd: PROJECT });
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk) => (stdout += chunk));
	child.stderr.on("data", (chunk) => (stderr += chunk));
	const [status] = await once(child, "exit");
	return { status, stdout, stderr, ms: Date.now() - started };
};

const call = async (path, body, base = HUB) => {
	const response = await fetch(`${base}${path}`, {
		method: body ? "POST" : "GET",
		headers: body ? { "content-type": "application/json" } : undefined,
		body: body ? JSON.stringify(body) : undefined,
	});
	return { status: response.status, data: await response.json() };
};

const wait = (ms) => new Promise((done) => setTimeout(done, ms));

const until = async (check, what, ms = 5_000) => {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await check()) return;
		await wait(100);
	}
	throw new Error(`Waited for ${what}.`);
};

/** The ports of hubs a test had the CLI start, stopped after the tests whatever happened. */
const hubPorts = new Set();

/**
 * A stand-in hub on a port of its own: it answers health as a hub of `version` does, and anything else from
 * `answer(path, body)`, as [status, json]; what it was asked is kept, in order.
 */
const fakeHub = async (answer, version = VERSION) => {
	const asked = [];
	const server = createServer((req, res) => {
		let text = "";
		req.on("data", (chunk) => (text += chunk));
		req.on("end", () => {
			const health = { service: "contextpen-hub", version, home: join(TEMP, "fake"), pid: process.pid, boards: 0 };
			const body = text ? JSON.parse(text) : undefined;
			if (req.url !== "/api/health") asked.push({ method: req.method, path: req.url, body });
			const [status, data] = req.url === "/api/health" ? [200, health] : (answer(req.url, body) ?? [404, { error: `Nothing at ${req.url}` }]);
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(data));
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = server.address();
	return {
		port,
		url: `http://127.0.0.1:${port}`,
		asked,
		close: () => {
			server.close();
			server.closeAllConnections();
		},
	};
};

let hub;

before(async () => {
	hub = spawn(process.execPath, [join(ROOT, "hub/server.mjs")], { env: environment(), stdio: "ignore" });
	await until(async () => Boolean(await fetch(`${HUB}/api/health`).catch(() => null)), "the hub", 10_000);
});

after(async () => {
	// The hubs the CLI started for itself go too.
	for (const port of [SPARE, ...hubPorts]) await fetch(`http://127.0.0.1:${port}/api/shutdown`, { method: "POST" }).catch(() => {});
	const exited = once(hub, "exit");
	hub.kill();
	await exited;
	rmSync(TEMP, { recursive: true, force: true });
});

test("browse opens an http(s) address as a browser takes it, and nothing else", { skip: process.platform === "win32" && "no shell stub for rundll32" }, async () => {
	const opener = stub(process.platform === "darwin" ? "open" : "xdg-open", 0);
	const argv = join(TEMP, "argv-browse.txt");
	const env = { PATH: `${dirname(opener)}:${process.env.PATH}`, CONTEXTPEN_TEST_ARGV: argv };
	const run = await cli(["browse", "http://localhost:3000/a b?x=1&y=2"], env);
	assert.equal(run.status, 0, run.stderr);
	assert.equal(run.stdout, "Opened http://localhost:3000/a%20b?x=1&y=2\n");
	await until(() => existsSync(argv), "the opener");
	assert.deepEqual(argvOf(argv), ["http://localhost:3000/a%20b?x=1&y=2"]);
	rmSync(argv);
	for (const url of ["file:///etc/passwd", "javascript:alert(1)", "not an address", "-a Calculator"]) {
		const refused = await cli(["browse", url], env);
		assert.equal(refused.status, 1, url);
		assert.match(refused.stderr, /Say which page: contextpen browse <url>, an http or https address\./);
	}
	assert.equal(existsSync(argv), false, "the opener never ran");
});

test("a command finds the hub stopped, starts it, and goes once more; stop and status only look", async () => {
	const base = `http://127.0.0.1:${SPARE}`;
	const env = { CONTEXTPEN_PORT: String(SPARE), CONTEXTPEN_HOME: join(TEMP, "spare") };
	const status = await cli(["status"], env);
	assert.equal(status.status, 0);
	assert.match(status.stdout, /The hub isn't running/);
	const stop = await cli(["stop"], env);
	assert.match(stop.stdout, /The hub isn't running/);
	assert.equal(await fetch(`${base}/api/health`).then(() => true, () => false), false, "neither starts one");

	const marks = await cli(["marks"], env);
	assert.equal(marks.status, 0, marks.stderr);
	assert.match(marks.stderr, /The hub wasn't running, so it was started\./);
	assert.doesNotMatch(marks.stderr, /contextpen serve/);
	assert.equal((await call("/api/health", undefined, base)).data.home, join(TEMP, "spare"));
	await fetch(`${base}/api/shutdown`, { method: "POST" });
	await until(async () => !(await fetch(`${base}/api/health`).then(() => true, () => false)), "the hub to stop");
});

test("a hub the CLI starts answers where CONTEXTPEN_URL says to look, whatever CONTEXTPEN_PORT says", async () => {
	const port = await freePort([PORT, SPARE]);
	const named = `http://127.0.0.1:${port}`;
	hubPorts.add(port);
	const run = await cli(["marks"], { CONTEXTPEN_URL: named, CONTEXTPEN_PORT: String(SPARE), CONTEXTPEN_HOME: join(TEMP, "named") });
	assert.equal(run.status, 0, run.stderr);
	assert.match(run.stderr, /The hub wasn't running, so it was started\./);
	assert.equal((await call("/api/health", undefined, named)).data.home, join(TEMP, "named"));
	assert.equal(await fetch(`http://127.0.0.1:${SPARE}/api/health`).then(() => true, () => false), false, "none on CONTEXTPEN_PORT's port");
	await fetch(`${named}/api/shutdown`, { method: "POST" });
	await until(async () => !(await fetch(`${named}/api/health`).then(() => true, () => false)), "the hub to stop");
});

test("say, draw and record fail, with the hub's reason, when the hub refuses them", async () => {
	for (const args of [["say", "hello"], ["draw", "circle", "e1"], ["record"]]) {
		const run = await cli([...args, "--board", "b_nowhere"]);
		assert.equal(run.status, 1, args.join(" "));
		assert.match(run.stderr, /No board b_nowhere/, args.join(" "));
		assert.equal(run.stdout, "");
	}
	const { data: board } = await call("/api/boards", { target: "demo", cwd: PROJECT });
	const unseen = await cli(["say", "hello", "--board", board.id]);
	assert.equal(unseen.status, 1);
	assert.match(unseen.stderr, /No page is showing board/);
	assert.doesNotMatch(unseen.stdout, /Said/);
});

test("clear says what it did: marks, Claude's ink on a canvas, and each number it left alone and why", async () => {
	const answers = [];
	const hub = await fakeHub((path) => (path === "/api/clear" ? [200, answers.shift()] : undefined));
	const env = { CONTEXTPEN_URL: hub.url };
	const clear = (args, answer) => {
		answers.push(answer);
		return cli(["clear", ...args], env);
	};
	const asked = () => hub.asked.at(-1).body;
	const why = "hasn't reached you yet: it goes with their next message";
	try {
		const ink = await clear(["claude"], { cleared: 0, marks: [], ink: 3 });
		assert.equal(ink.status, 0);
		assert.equal(ink.stdout, "Cleared your ink from the canvas (3)\n");
		assert.equal(asked().who, "claude");

		const waiting = await clear(["13", "--answer", "done"], { resolved: 0, cleared: 0, marks: [], skipped: [{ n: 13, why }] });
		assert.equal(waiting.status, 1, "nothing was done");
		assert.equal(waiting.stderr, `#13: ${why}\n`);
		assert.doesNotMatch(waiting.stdout, /Nothing to clear/);
		assert.deepEqual(asked().marks, [13]);

		const some = await clear(["2", "13"], { cleared: 1, marks: [{ n: 2, reading: "circled the button" }], skipped: [{ n: 13, why }] });
		assert.equal(some.status, 0);
		assert.equal(some.stdout, `Cleared 1 mark: #2 circled the button\n#13: ${why}\n`);

		const both = await clear(["all"], { cleared: 2, marks: [{ n: 1, reading: "a" }, { n: 2, reading: "b" }], ink: 1 });
		assert.equal(both.stdout, "Cleared 2 marks: #1 a; #2 b\nCleared your ink from the canvas (1)\n");

		const resolved = await clear(["2", "--answer", "made it bigger"], { resolved: 1, cleared: 0, marks: [{ n: 2, reading: "circled the button" }] });
		assert.equal(resolved.stdout, "Resolved 1: #2 circled the button\n");

		const nothing = await clear(["claude"], { cleared: 0, marks: [], ink: 0, skipped: [] });
		assert.equal(nothing.status, 0);
		assert.equal(nothing.stdout, "Nothing to clear.\n");
		const older = await clear(["claude"], { cleared: 0, marks: [] });
		assert.equal(older.stdout, "Nothing to clear.\n", "an older hub's answer");
	} finally {
		hub.close();
	}
});

test("clear names the person's marks `person`, still takes `mine` for them, and names each number that matched nothing", async () => {
	const answers = [];
	const hub = await fakeHub((path) => (path === "/api/clear" ? [200, answers.shift()] : undefined));
	const env = { CONTEXTPEN_URL: hub.url };
	const clear = (args, answer) => {
		if (answer) answers.push(answer);
		return cli(["clear", ...args], env);
	};
	const asked = () => hub.asked.at(-1).body;
	try {
		for (const word of ["person", "mine", "Person"]) {
			const run = await clear([word], { cleared: 1, marks: [{ n: 4, reading: "circled the price" }] });
			assert.equal(run.status, 0, word);
			assert.equal(run.stdout, "Cleared 1 mark: #4 circled the price\n", word);
			assert.equal(asked().who, "person", word);
		}
		const before = hub.asked.length;
		const wrong = await clear(["Theirs"]);
		assert.equal(wrong.status, 1);
		assert.equal(wrong.stderr, 'Clear marks by number (clear 2 3), or claude, person or all; not "Theirs".\n', "the word as it was typed");
		const bare = await clear([]);
		assert.equal(bare.status, 1);
		assert.equal(bare.stderr, "Say what to clear: marks by number (clear 2 3), or claude, person or all.\n");
		assert.equal(hub.asked.length, before, "neither reached the hub");

		// A number the answer doesn't name isn't "Nothing to clear": it's said, and nothing done is a failure. An older
		// hub leaves out both a number on no mark and a mark that hasn't reached Claude, so either may be why.
		const gone = await clear(["99"], { cleared: 0, marks: [] });
		assert.equal(gone.status, 1);
		assert.equal(gone.stderr, "#99: no such mark to clear, or it hasn't reached you yet\n");
		assert.equal(gone.stdout, "");
		const theirs = await clear(["3", "--answer", "done"], { resolved: 0, cleared: 0, marks: [] });
		assert.equal(theirs.status, 1);
		assert.equal(theirs.stderr, "#3: no mark of the person's to resolve, or it hasn't reached you yet\n");
		const partly = await clear(["2", "#2", "99"], { cleared: 1, marks: [{ n: 2, reading: "a" }] });
		assert.equal(partly.status, 0);
		assert.equal(partly.stdout, "Cleared 1 mark: #2 a\n#99: no such mark to clear, or it hasn't reached you yet\n");
		assert.deepEqual(asked().marks, [2, 99], "each number asked once");
		// A hub that says why is taken at its word, and nothing is added to it.
		const said = await clear(["99"], { cleared: 0, marks: [], skipped: [{ n: 99, why: "no such mark on this board" }] });
		assert.equal(said.stderr, "#99: no such mark on this board\n");
	} finally {
		hub.close();
	}
});

test("draw says when its ink is out of the person's sight, and which of several places it drew on", async () => {
	const answers = [];
	const hub = await fakeHub((path) => (path === "/api/command" ? [200, answers.shift()] : undefined));
	const draw = (args, answer) => {
		answers.push(answer);
		return cli(["draw", ...args], { CONTEXTPEN_URL: hub.url });
	};
	const note = '3 places say "Plans"; circled the heading "Plans" [e7]. Others: the link "Plans" [e2]. To mark another, name it by its id from the outline.';
	try {
		const unseen = await draw(["circle", "Plans"], { ok: true, board: "b_1", drew: 'circled the heading "Plans"', mark: { n: 4 }, offscreen: true, note });
		assert.equal(unseen.status, 0, unseen.stderr);
		assert.equal(unseen.stdout, `Drew on board b_1: circled the heading "Plans" (mark #4) (drawn, but it's out of sight in their view)\n${note}\n`);
		assert.equal(hub.asked.at(-1).body.cmd.kind, "circle");

		const seen = await draw(["underline", "e14"], { ok: true, board: "b_1", drew: 'underlined the price "$89.00"', mark: { n: 5 }, offscreen: false });
		assert.equal(seen.stdout, 'Drew on board b_1: underlined the price "$89.00" (mark #5)\n');
		const older = await draw(["point", "e3"], { ok: true, board: "b_1", drew: 'pointed at the button "Book"' });
		assert.equal(older.stdout, 'Drew on board b_1: pointed at the button "Book"\n', "an answer without the new fields");
	} finally {
		hub.close();
	}
});

test("draw names a picture as itself, all of it or the part --region gives, and the help says how", async () => {
	const answers = [];
	const hub = await fakeHub((path) => (path === "/api/command" ? [200, answers.shift()] : undefined));
	const draw = (args, answer) => {
		if (answer) answers.push(answer);
		return cli(["draw", ...args], { CONTEXTPEN_URL: hub.url });
	};
	const asked = () => hub.asked.at(-1).body.cmd;
	const part = "boxed the left of the picture (x 5%–30%, y 30%–70% of the picture)";
	try {
		const boxed = await draw(["box", "picture", "--region", "0.05,0.3,0.25,0.4"], { ok: true, board: "b_1", drew: part, mark: { n: 2 } });
		assert.equal(boxed.status, 0, boxed.stderr);
		assert.equal(boxed.stdout, `Drew on board b_1: ${part} (mark #2)\n`);
		assert.deepEqual(asked().target, { picture: true, region: { x: 0.05, y: 0.3, width: 0.25, height: 0.4 } });
		const ticked = await draw(["check", "Picture", "--label", "This one"], { ok: true, board: "b_1", drew: "ticked the whole picture", mark: { n: 3 } });
		assert.equal(ticked.stdout, "Drew on board b_1: ticked the whole picture (mark #3)\n");
		assert.deepEqual(asked().target, { picture: true });

		// A region that isn't one, or a region with nothing named, is said and never reaches the hub.
		const before = hub.asked.length;
		const unread = await draw(["box", "picture", "--region", "left"]);
		assert.equal(unread.status, 1);
		assert.equal(unread.stderr, "A region is x,y,width,height, each from 0 to 1.\n");
		const unnamed = await draw(["box", "--region", "0.1,0.1,0.2,0.2"]);
		assert.equal(unnamed.status, 1);
		assert.equal(unnamed.stderr, "Say what to draw on: an id (e14), exact words, a mark (#2), css:…, @time, or picture.\n");
		assert.equal(hub.asked.length, before);
	} finally {
		hub.close();
	}
	const help = (await cli(["help"])).stdout;
	assert.match(help, /draws on a page, video or picture by hand/);
	assert.match(help, /on a picture all of it \(picture\) or part of it\s+\(picture --region 0\.1,0\.2,0\.3,0\.4\)/);
});

test("open in a terminal opens no second tab of a board a page has open, and says what the tool says", { skip: process.platform === "win32" && "no shell stub for rundll32" }, async () => {
	const opener = stub(process.platform === "darwin" ? "open" : "xdg-open", 0);
	const argv = join(TEMP, "argv-open.txt");
	let board;
	const hub = await fakeHub((path) => (path === "/api/boards" ? [200, board] : undefined));
	const open = (args = []) => cli(["open", "logo.html", ...args], { CONTEXTPEN_URL: hub.url, CLAUDE_CODE_ENTRYPOINT: "cli", PATH: `${dirname(opener)}:${process.env.PATH}`, CONTEXTPEN_TEST_ARGV: argv });
	const address = "http://127.0.0.1:4711/p/b_1a2b3c4d/logo.html";
	const lines = (...rest) => [`Board b_1a2b3c4d (${board.kind}): ${board.title}`, `Open: ${board.open}`, ...rest, ""].join("\n");
	try {
		board = { id: "b_1a2b3c4d", kind: "page", title: "Logo options", open: address, pages: 1, connected: true, history: 2 };
		const shown = await open();
		assert.equal(shown.status, 0, shown.stderr);
		assert.equal(shown.stdout, lines("Already open in their browser and reloaded with your change.", "2 earlier marks on it: read them with contextpen history --board b_1a2b3c4d"));
		await wait(300);
		assert.equal(existsSync(argv), false, "no second tab");

		board = { ...board, kind: "web", title: "localhost:3000", pages: 2, history: 0 };
		assert.equal((await open()).stdout, lines("Already open in their browser."), "only a page made here reloads");

		// Asked for by name, a tab opens all the same.
		board = { ...board, kind: "page", title: "Logo options", pages: 1, history: 1 };
		const asked = await open(["--browser"]);
		assert.equal(asked.stdout, lines("Opened it in the default browser.", "1 earlier mark on it: read them with contextpen history --board b_1a2b3c4d"));
		await until(() => existsSync(argv), "the opener");
		assert.deepEqual(argvOf(argv), [address]);
		rmSync(argv);

		board = { ...board, kind: "media", title: "v3.mp4", open: `${address}?compare=b_9e8d7c6b`, pages: 0, history: 0, compare: { id: "b_9e8d7c6b", title: "v2.mp4" } };
		const fresh = await open();
		assert.equal(fresh.stdout, lines("Opened it in the default browser.", "With v2.mp4 (board b_9e8d7c6b) playing in step beside it, to compare."));
		await until(() => existsSync(argv), "the opener");
		rmSync(argv);
		const quiet = await open(["--no-browser"]);
		assert.equal(quiet.stdout, lines("With v2.mp4 (board b_9e8d7c6b) playing in step beside it, to compare."));
		await wait(300);
		assert.equal(existsSync(argv), false);

		// A dev server that isn't running yet is said, as the tool says it: its page loads once it answers.
		board = { id: "b_1a2b3c4d", kind: "web", title: "localhost:3000", page: "http://localhost:3000/", open: address, pages: 0, history: 0, reachable: false };
		const waiting = await open(["--no-browser"]);
		assert.equal(waiting.stdout, lines("Nothing answers on localhost:3000 yet: start the dev server, and the page loads by itself once it does."));
	} finally {
		hub.close();
	}
});

test("open again of a page a browser has open says so, and that page reloads with the change", async () => {
	writeFileSync(join(PROJECT, "options.html"), "<!doctype html><title>Logo options</title><h1>Logo options</h1>");
	const first = await cli(["open", "options.html"]);
	assert.equal(first.status, 0, first.stderr);
	const id = /^Board (b_[a-z0-9]+) \(page\): Logo options\nOpen: http:\/\/127\.0\.0\.1:\d+\/\S+\n$/.exec(first.stdout)?.[1];
	assert.ok(id, first.stdout);
	// A page joins the board as the kit does, on the hub's WebSocket.
	const events = [];
	const socket = new WebSocket(`ws://127.0.0.1:${PORT}/ws?board=${id}`);
	socket.addEventListener("message", (event) => events.push(JSON.parse(event.data).event));
	try {
		await until(() => events.includes("hello"), "the page to join");
		const again = await cli(["open", "options.html"]);
		assert.equal(again.status, 0, again.stderr);
		assert.match(again.stdout, new RegExp(`^Board ${id} \\(page\\): Logo options\\nOpen: \\S+\\nAlready open in their browser and reloaded with your change\\.\\n$`));
		await until(() => events.includes("reload"), "the page to reload");
	} finally {
		socket.close();
	}
});

test("help, --help and -h list every command in one column and exit 0; an unknown command is named and exits 1", async () => {
	const help = await cli(["help"]);
	assert.equal(help.status, 0);
	assert.equal(help.stderr, "");
	assert.match(help.stdout, /^Claude's side of ContextPen, as a command/);
	for (const args of [["--help"], ["-h"], [], ["open", "--help"], ["--help", "open"]]) {
		const run = await cli(args);
		assert.equal(run.status, 0, args.join(" "));
		assert.equal(run.stdout, help.stdout, args.join(" "));
	}
	assert.match(help.stdout, /^ {2}contextpen recording r_… \[--all\] +\S/m);
	assert.match(help.stdout, /^ {2}contextpen clear <2 3 \| claude \| person \| all> \[--answer "…"\]$/m);
	assert.doesNotMatch(help.stdout, /\bmine\b/, "an alias, not something to learn");
	// Each description starts in the same column, beside its command or on the lines under it.
	const starts = new Set();
	for (const line of help.stdout.split("\n")) {
		const beside = /^( {2}contextpen \S.*?)( {2,})\S/.exec(line);
		if (beside) starts.add(beside[1].length + beside[2].length);
		else if (/^ {3,}\S/.test(line)) starts.add(line.search(/\S/));
	}
	assert.equal(starts.size, 1, `descriptions start at ${[...starts].join(", ")}`);
	assert.ok(help.stdout.split("\n").every((line) => line.length <= 117), "no line wider than the source's");

	const unknown = await cli(["opne", "demo"]);
	assert.equal(unknown.status, 1);
	assert.equal(unknown.stdout, "");
	assert.equal(unknown.stderr, `Unknown command: opne\n\n${help.stdout}`);
	const inherited = await cli(["toString"]);
	assert.equal(inherited.status, 1);
	assert.match(inherited.stderr, /^Unknown command: toString\n/);
});

test("the command is the first argument that isn't a flag", async () => {
	const flagged = await cli(["--board", "b_nowhere", "say", "hello"]);
	assert.equal(flagged.status, 1);
	assert.match(flagged.stderr, /No board b_nowhere/);
	const status = await cli(["--no-browser", "status"]);
	assert.equal(status.status, 0, status.stderr);
	assert.match(status.stdout, new RegExp(`^ContextPen ${VERSION.replace(/\./g, "\\.")} is running on ${HUB.replace(/\./g, "\\.")} `));
});

test("boards line up whatever their kind, and say when there are none, here or anywhere", async () => {
	let listed = [];
	const hub = await fakeHub((path) => (path.startsWith("/api/boards") ? [200, { boards: listed }] : undefined));
	const env = { CONTEXTPEN_URL: hub.url };
	try {
		assert.equal((await cli(["boards"], env)).stdout, "No boards for this project. Open one: contextpen open demo\n");
		assert.equal((await cli(["boards", "--all"], env)).stdout, "No boards yet. Open one: contextpen open demo\n");
		assert.equal(hub.asked.at(-1).path, "/api/boards?all=1");
		listed = [
			{ id: "b_1a2b3c4d", kind: "canvas", connected: true, title: "Onboarding", open: "http://127.0.0.1:4710/canvas/b_1a2b3c4d" },
			{ id: "b_5e6f7a8b", kind: "web", connected: false, title: "localhost:3000", open: "http://127.0.0.1:4711/live/b_5e6f7a8b/" },
			{ id: "b_9c0d1e2f", kind: "media", connected: false, title: "v2.mp4", file: "/p/renders/v2.mp4", open: "http://127.0.0.1:4710/view?board=b_9c0d1e2f" },
			{ id: "b_3a4b5c6d", kind: "media", connected: true, title: "Cut 3", file: "/p/renders/cut3.mp4", timeline: { path: "/p/edit/cut3.edl.json" }, open: "http://127.0.0.1:4710/view?board=b_3a4b5c6d" },
		];
		const rows = (await cli(["boards"], env)).stdout.split("\n");
		assert.equal(rows[0], "b_1a2b3c4d  canvas open  Onboarding");
		assert.equal(rows[2], "b_5e6f7a8b  web          localhost:3000");
		assert.equal(rows[1], "            http://127.0.0.1:4710/canvas/b_1a2b3c4d", "the address under the kind");
		// A media board says where its file is, and an edit its own file and its render, above the address.
		assert.deepEqual(rows.slice(4, 7), ["b_9c0d1e2f  media        v2.mp4", "            /p/renders/v2.mp4", "            http://127.0.0.1:4710/view?board=b_9c0d1e2f"]);
		assert.equal(rows[8], "            edit /p/edit/cut3.edl.json, render /p/renders/cut3.mp4");
	} finally {
		hub.close();
	}
});

test("start keeps a hub newer than this copy, and puts this one in place of an older one", async () => {
	const [major, minor] = VERSION.split(/[.-]/).map(Number);
	// Newer by number, though as text it sorts first ("0.10.0" before "0.3.0").
	const newer = minor < 10 ? `${major}.10.0` : `${major + 1}.0.0`;
	// A pre-release of this very version is older than it.
	const older = VERSION.includes("-") ? "0.0.0-older" : `${VERSION}-beta.1`;
	const env = (port) => ({ CONTEXTPEN_PORT: String(port), CONTEXTPEN_HOME: join(TEMP, "versions") });
	const stops = (hub) => hub.asked.filter(({ path }) => path === "/api/shutdown").length;

	for (const [version, says] of [[newer, ` It's newer than this copy (${VERSION}), so it stays.`], [VERSION, ""]]) {
		const hub = await fakeHub(() => [200, { ok: true }], version);
		try {
			const run = await cli(["start"], env(hub.port));
			assert.equal(run.status, 0, run.stderr);
			assert.equal(run.stdout, `ContextPen ${version} is running on ${hub.url}, keeping ${join(TEMP, "fake")}.${says}\n`);
			assert.equal(stops(hub), 0, `a hub of ${version} is kept`);
		} finally {
			hub.close();
		}
	}

	// The older hub is asked to stop; once it has, this version's starts on its port.
	let old = null;
	old = await fakeHub((path) => {
		if (path !== "/api/shutdown") return undefined;
		setTimeout(() => old.close(), 20);
		return [200, { ok: true }];
	}, older);
	hubPorts.add(old.port);
	try {
		const run = await cli(["start"], env(old.port));
		assert.equal(run.status, 0, run.stderr);
		assert.equal(stops(old), 1);
		assert.equal(run.stdout, `ContextPen ${VERSION} is running on ${old.url}, keeping ${join(TEMP, "versions")}.\n`);
		const { data } = await call("/api/health", undefined, old.url);
		assert.equal(data.version, VERSION);
		await fetch(`${old.url}/api/shutdown`, { method: "POST" });
		await until(async () => !(await fetch(`${old.url}/api/health`).then(() => true, () => false)), "the hub to stop");
	} finally {
		old.close();
	}
});

test("with another program on the hub's port, start, status and a command say whose port it is, at once", async () => {
	// Something that answers HTTP and isn't the hub: a dev server, say.
	const stranger = createServer((_req, res) => {
		res.writeHead(404, { "content-type": "text/html" });
		res.end("<h1>Not found</h1>");
	});
	stranger.listen(0, "127.0.0.1");
	await once(stranger, "listening");
	const port = stranger.address().port;
	const env = { CONTEXTPEN_PORT: String(port), CONTEXTPEN_HOME: join(TEMP, "stranger") };
	const advice = /Stop that program, or set CONTEXTPEN_PORT to another port\./;
	try {
		const start = await cli(["start"], env);
		assert.equal(start.status, 1);
		assert.match(start.stderr, new RegExp(`^Port ${port} on this machine is in use by another program, so the hub can't start there\\. `));
		assert.match(start.stderr, advice);
		assert.equal(start.stderr.trim().split("\n").length, 1, "said once");
		assert.ok(start.ms < 3_000, `no six-second wait for a hub that can't come (${start.ms} ms)`);
		assert.equal(existsSync(join(TEMP, "stranger", "hub.log")), false, "no hub was started to find that out");

		const open = await cli(["open", "demo"], env);
		assert.equal(open.status, 1);
		assert.match(open.stderr, /in use by another program/);

		const status = await cli(["status"], env);
		assert.equal(status.status, 0);
		assert.match(status.stdout, new RegExp(`^The hub isn't running, and it can't start: another program answers on http://127\\.0\\.0\\.1:${port}\\. `));
		assert.match(status.stdout, advice);

		// A command that only asks: the stranger's 404 isn't the hub's answer, and the person is told so.
		const marks = await cli(["marks"], env);
		assert.equal(marks.status, 1);
		assert.match(marks.stderr, new RegExp(`What answers on http://127\\.0\\.0\\.1:${port} isn't the ContextPen hub: another program is using its port\\. `));
	} finally {
		stranger.close();
		stranger.closeAllConnections();
	}
});

test("a port held by a program that never answers is still said to be another program's, with the hub's own reason read from its log", async () => {
	// It accepts connections and says nothing: no health answer, and the hub's listen finds the port taken.
	const { createServer: createSocketServer } = await import("node:net");
	const silent = createSocketServer(() => {});
	silent.listen(0, "127.0.0.1");
	await once(silent, "listening");
	const port = silent.address().port;
	const home = join(TEMP, "silent");
	try {
		const start = await cli(["start"], { CONTEXTPEN_PORT: String(port), CONTEXTPEN_HOME: home });
		assert.equal(start.status, 1);
		assert.match(start.stderr, new RegExp(`^Port ${port} on this machine is in use by another program, so the hub can't start there\\. Stop that program, or set CONTEXTPEN_PORT to another port\\.\n$`));
		assert.match(readFileSync(join(home, "hub.log"), "utf8"), new RegExp(`ContextPen: port ${port} is taken`));
		assert.ok(start.ms < 8_000, `ended with the hub's leaving, not after every wait (${start.ms} ms)`);
	} finally {
		silent.close();
	}
});
