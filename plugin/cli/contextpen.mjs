#!/usr/bin/env node
/**
 * Claude's side of ContextPen, as a command: open a board, read the person's marks, draw back.
 *
 *   contextpen open demo | <url> | <file>          a board to mark up; prints where to open it. A file is media,
 *                                                  an edit, or a page you made (.html, or its folder)
 *   contextpen open canvas [plans/x.excalidraw]    a canvas to think on together (a scratch one, or a file)
 *   contextpen open http://localhost:3000          your dev server, live: its scripts run, the kit added, on a port
 *                                                  of its own (--static shows it without its scripts, as other sites)
 *   contextpen open https://example.com --scripts  a site you trust with its own scripts running, live as a dev
 *                                                  server is (other sites show without them)
 *   contextpen open <cut.mp4> --compare <old.mp4>  a video, with another cut playing in step beside it
 *   contextpen open glow.frag                      a fragment shader, played on the timeline, its uniforms as sliders
 *   contextpen open chair.glb                      a 3D model (glTF, OBJ, STL) to turn round, its parts named
 *   contextpen canvas '<json>' | --file ops.json | --mermaid "flowchart LR; A-->B"
 *                                                  add, change and remove things on the open canvas
 *   contextpen marks [--all] [--take] [--json]     the person's marks as Claude reads them
 *   contextpen outline [--picture]                 the open page or canvas in words, with ids to draw on
 *   contextpen draw <kind> <target> [--label "…"] [--from <target>] [--region x,y,w,h]
 *                                                  draws on a page, video or picture by hand (kinds and targets below)
 *   contextpen say "…"                             a line typed out under the page
 *   contextpen record [--reload] [--seconds 3] [--checks rules.json] [--compare r_… | --compare none]
 *                                                  the page's motion in words: what animated, how, and where in the
 *                                                  code (--reload: from the page's start), and what changed since
 *                                                  the last recording
 *   contextpen recording r_… [--all]               reads a kept recording in words (--all: each part in full)
 *   contextpen clear <2 3 | claude | person | all> [--answer "…"]
 *                                                  rubs out marks that are done, by number, or Claude's ink, the
 *                                                  person's marks or all; with --answer, the person's marks stay,
 *                                                  resolved with it
 *   contextpen browse <url>                        opens a page in the default browser
 *   contextpen history [<url or file>]             earlier marks: what was marked on a page or file, and what came
 *                                                  of it
 *   contextpen forget <--board b | --project | --all>
 *                                                  forgets boards and all they kept (a canvas file in the project
 *                                                  stays)
 *   contextpen boards [--all]                      this project's boards, and which a page has open (--all: every
 *                                                  project's)
 *   contextpen start | stop | status               the hub: starts it (in place of an older one), stops it, says
 *                                                  where it keeps things
 *   contextpen serve                               runs the hub in the foreground
 *   contextpen hook                                a UserPromptSubmit hook: waiting marks go with the prompt
 *   contextpen help                                this list (also --help or -h)
 *
 * Kinds: circle, underline, box, highlight, arrow, check, cross, point, range.
 * Targets: an id from the outline (e14), exact words ("From $89.00/month"), a mark (#2), a selector
 * (css:.hero h1), on video or sound a moment (@21.4, with --region 0.5,0.1,0.4,0.3) or a stretch (@18.6-25.1),
 * an item of an edit (item:s09), or on a picture all of it (picture) or part of it
 * (picture --region 0.1,0.2,0.3,0.4).
 * Every command works on the newest open board of this project that takes it (canvas changes go to a canvas, record
 * to a page) unless --board says which.
 * In a terminal session (no Browser pane), open also opens the page in the default browser, unless a page has
 * the board open already; --browser opens it all the same, and --no-browser never does.
 * Write mark numbers bare (clear 2 3) or quoted ("#2"): in a script, an unquoted # starts a comment.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { dataHome, DEFAULT_PORT, displayHome, SERVICE, VERSION } from "../hub/paths.mjs";
import { parseTarget as parseNamed } from "../web/engine.js";

// The hub and this command need Node.js 20. Said here, by the one that knows, before an older one trips over
// something it doesn't have and prints a stack instead.
if (Number(process.versions.node.split(".")[0]) < 20) {
	process.stderr.write(`ContextPen needs Node.js 20 or later: this is ${process.version} (${process.execPath}).\n`);
	process.exit(1);
}

const HOME = dataHome();
const HUB = process.env.CONTEXTPEN_URL ?? `http://127.0.0.1:${process.env.CONTEXTPEN_PORT ?? DEFAULT_PORT}`;
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const KINDS = ["circle", "underline", "box", "highlight", "arrow", "check", "cross", "point", "range"];

/** Flags that take no value, so what follows one is never read as its value. */
const SWITCHES = ["all", "take", "json", "picture", "clear", "project", "quiet", "browser", "no-browser", "reload", "static", "scripts", "help"];

const args = process.argv.slice(2);

/**
 * `--name value` and `--flag` out of the arguments (-h is --help); what's left stays positional, and the first of it
 * is the command, wherever the flags are: `contextpen --board b_1 marks` is `marks`.
 */
const options = {};
const positional = [];
for (let index = 0; index < args.length; index += 1) {
	const arg = args[index];
	if (arg === "-h") options.help = true;
	else if (arg.startsWith("--")) {
		const name = arg.slice(2);
		const next = args[index + 1];
		if (next !== undefined && !next.startsWith("--") && !SWITCHES.includes(name)) {
			options[name] = next;
			index += 1;
		} else options[name] = true;
	} else positional.push(arg);
}
const command = positional.shift();

const cwd = resolve(options.cwd ?? process.env.CONTEXTPEN_CWD ?? process.cwd());

const call = async (path, { method = "GET", body, timeoutMs = 20_000 } = {}) => {
	const response = await fetch(`${HUB}${path}`, {
		method,
		headers: body ? { "content-type": "application/json" } : undefined,
		body: body ? JSON.stringify(body) : undefined,
		signal: AbortSignal.timeout(timeoutMs),
	});
	const type = response.headers.get("content-type") ?? "";
	const data = type.includes("json") ? await response.json() : await response.text();
	return { ok: response.ok, status: response.status, data };
};

/** Whether nothing listens where a request went: the connection was refused. */
const refused = (error) => [error?.cause, ...(error?.cause?.errors ?? [])].some((cause) => cause?.code === "ECONNREFUSED");

/**
 * Who answers where the hub should: the hub (with its version and where it keeps things), or another program that
 * has its port. Neither when nobody does (the connection is refused), and when a request ran out of time: that's a
 * busy hub or a silent stranger, so it says nothing either way.
 */
const answering = async () => {
	try {
		const { ok, data } = await call("/api/health", { timeoutMs: 800 });
		return ok && data?.service === SERVICE ? { hub: data } : { other: true };
	} catch (error) {
		return refused(error) || error?.name === "TimeoutError" ? {} : { other: true };
	}
};

/** The hub that answers, if one does. */
const health = async () => (await answering()).hub ?? null;

/** Whether another program has the hub's place: something answers there, and it isn't the hub. */
const takenByAnother = async () => Boolean((await answering()).other);

/** The way out when another program has the hub's port, for the end of a sentence that says so. */
const PORT_ADVICE = "Stop that program, or set CONTEXTPEN_PORT to another port";

const wait = (ms) => new Promise((done) => setTimeout(done, ms));

/** What a hub that left as it started wrote to its log since then: its last line of its own, else the error's. */
const lastWords = (logFile, from) => {
	try {
		const lines = readFileSync(logFile).subarray(from).toString("utf8").split("\n");
		const own = lines.filter((line) => line.startsWith("ContextPen: ")).at(-1);
		const said = own?.slice("ContextPen: ".length) ?? lines.find((line) => /\bError\b/.test(line)) ?? "";
		return said.trim().replace(/\.+$/, "");
	} catch {
		return "";
	}
};

/**
 * Where version a stands against b, as semver orders them: below 0 when a is older, 0 when they're the same, above 0
 * when a is newer. Each part is a number (0.10.0 is newer than 0.9.3), a release is newer than its pre-releases, and
 * what doesn't read as a version is older than any that does.
 */
const compareVersions = (a, b) => {
	const read = (version) => /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(version ?? "").trim());
	const [x, y] = [read(a), read(b)];
	if (!x || !y) return (x ? 1 : 0) - (y ? 1 : 0);
	for (const part of [1, 2, 3]) if (Number(x[part]) !== Number(y[part])) return Number(x[part]) - Number(y[part]);
	if (!x[4] || !y[4]) return (y[4] ? 1 : 0) - (x[4] ? 1 : 0);
	// Two pre-releases of one version go part by part (beta.2 before beta.10), a number before a word.
	const [p, q] = [x[4].split("."), y[4].split(".")];
	for (let index = 0; index < Math.min(p.length, q.length); index += 1) {
		if (p[index] === q[index]) continue;
		const [m, n] = [/^\d+$/.test(p[index]), /^\d+$/.test(q[index])];
		if (m && n) return Number(p[index]) - Number(q[index]);
		return m !== n ? (m ? -1 : 1) : p[index] < q[index] ? -1 : 1;
	}
	return p.length - q.length;
};

/**
 * Starts the hub in the background when it isn't running, so `open` just works from any session; and when an
 * older one is running (the plugin was updated), stops it and starts this one. A newer one (another session's
 * plugin is ahead) is kept: an older copy never takes its place. The log is kept short.
 */
const ensureHub = async () => {
	// The hub starts where this command looks for it: on the port CONTEXTPEN_URL names, when that's this machine, as
	// the plugin's hooks start it too.
	const url = URL.canParse(HUB) ? new URL(HUB) : null;
	const port = url?.protocol === "http:" && /^(127\.0\.0\.1|localhost)$/i.test(url.hostname) ? { CONTEXTPEN_PORT: url.port || "80" } : {};
	const portTaken = () =>
		new Error(`Port ${port.CONTEXTPEN_PORT ?? url?.port ?? DEFAULT_PORT} on this machine is in use by another program, so the hub can't start there. ${PORT_ADVICE}.`);
	const { hub: found, other } = await answering();
	if (found && compareVersions(found.version, VERSION) >= 0) return found;
	if (other) throw portTaken();
	if (found) {
		await call("/api/shutdown", { method: "POST", timeoutMs: 2_000 }).catch(() => {});
		for (let attempt = 0; attempt < 20 && (await health()); attempt += 1) await wait(150);
	}
	mkdirSync(HOME, { recursive: true });
	const logFile = join(HOME, "hub.log");
	try {
		if (existsSync(logFile) && statSync(logFile).size > 1024 * 1024) renameSync(logFile, `${logFile}.1`);
	} catch {
		// Kept as it is.
	}
	const log = openSync(logFile, "a");
	const logged = statSync(logFile).size;
	const child = spawn(process.execPath, [join(ROOT, "hub/server.mjs")], {
		detached: true,
		stdio: ["ignore", log, log],
		env: { ...process.env, CONTEXTPEN_HOME: HOME, ...port },
	});
	// A hub that can't start leaves at once and says why in its log: the wait ends then, with its reason.
	let left = false;
	child.once("exit", () => (left = true));
	child.once("error", () => (left = true));
	child.unref();
	for (let attempt = 0; attempt < 40 && !left; attempt += 1) {
		await wait(150);
		const started = await health();
		if (started) return started;
	}
	if (!left) throw new Error(`The hub was started but didn't answer in six seconds; its log is ${logFile}.`);
	// It left for whoever has the port, mostly. A hub (one that started at the same moment, or an older one that
	// didn't stop): that one answers, now or shortly, and it's the hub there is. Anything else: no hub will, and the
	// person is told whose port it is.
	const why = lastWords(logFile, logged);
	const taken = /something else answers|is taken/.test(why);
	for (const until = Date.now() + (taken ? 2_000 : 0); ; await wait(150)) {
		const now = await answering();
		if (now.hub) return now.hub;
		if (now.other || Date.now() >= until) break;
	}
	if (taken) throw portTaken();
	throw new Error(`The hub stopped as it started${why ? `: ${why}` : ""}. Its log is ${logFile}.`);
};

/** What Claude names to draw on, as the page's kit reads it; --region goes with a moment, picture or a selector. */
const parseTarget = (said) => parseNamed(said, options.region);

const scope = () => (options.board ? { board: options.board } : { cwd });

const print = (text) => process.stdout.write(`${text}\n`);

/** Where a media board's file is, as its marks say it: an edit's own file and the render it shows, or the file. */
const fileOf = (board) => (board.timeline?.path ? `edit ${board.timeline.path}${board.file ? `, render ${board.file}` : ""}` : (board.file ?? ""));

/** An address's host and port (localhost:3000), or the address as it was given when it isn't one. */
const hostOf = (address) => (URL.canParse(String(address)) ? new URL(String(address)).host : String(address));

/** An http(s) address as a browser takes it (spaces and quotes encoded), or null for anything else. */
const webAddress = (value) => {
	try {
		const url = new URL(String(value));
		return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
	} catch {
		return null;
	}
};

/**
 * Opens a page in the default browser: open on macOS, url.dll on Windows (cmd's start would read the & and | of an
 * address as commands), xdg-open elsewhere. Only an http(s) address opens.
 */
const browse = (url) =>
	new Promise((done) => {
		const href = webAddress(url);
		if (!href) return done(false);
		const [program, ...rest] =
			process.platform === "darwin" ? ["open", href] : process.platform === "win32" ? ["rundll32", "url.dll,FileProtocolHandler", href] : ["xdg-open", href];
		const child = spawn(program, rest, { stdio: "ignore", detached: true });
		child.on("error", () => done(false));
		child.on("spawn", () => {
			child.unref();
			done(true);
		});
	});

/** A terminal session has no Browser pane: what Claude opens there goes to the browser. */
const opensInBrowser = () => (options.browser ? true : options["no-browser"] ? false : process.env.CLAUDE_CODE_ENTRYPOINT === "cli");

/** The checks a rules file or an inline list gives. */
const rulesOf = (value) => (Array.isArray(value) ? value : Array.isArray(value?.checks) ? value.checks : undefined);

/** What the command said went wrong, so the last word on it doesn't say the same thing twice. */
let failure = "";

const fail = (message) => {
	failure = message;
	process.stderr.write(`${message}\n`);
	process.exitCode = 1;
};

const commands = {
	async open() {
		const target = positional[0];
		if (!target) return fail("Say what to open: contextpen open demo | canvas [file] | <url> | <page.html> | <media, shader or 3D model>");
		await ensureHub();
		const file = target === "canvas" ? positional[1] : undefined;
		const { ok, data } = await call("/api/boards", { method: "POST", body: { target, file, cwd, title: options.title, compare: options.compare, ...(options.static ? { live: false } : {}), ...(options.scripts ? { scripts: true } : {}) } });
		if (!ok) return fail(data.error ?? String(data));
		if (options.json) return print(JSON.stringify(data, null, 2));
		// A page showing it already is where the person looks: another tab of the same board helps no one, unless
		// --browser asks for one.
		const already = Number(data.pages ?? 0) > 0;
		const opened = data.open && (options.browser === true || (!already && opensInBrowser())) ? await browse(data.open) : false;
		const lines = [`Board ${data.id} (${data.kind}): ${data.title}`, `Open: ${data.open}`];
		if (opened) lines.push("Opened it in the default browser.");
		else if (already) lines.push(`Already open in their browser${data.kind === "page" ? " and reloaded with your change" : ""}.`);
		// A dev server that isn't running yet: the board is there, and its page loads by itself once the server answers.
		if (data.reachable === false) lines.push(`Nothing answers on ${hostOf(data.page)} yet: start the dev server, and the page loads by itself once it does.`);
		if (data.remote) lines.push("Its own scripts run (--scripts): only for a site you trust.");
		if (data.compare) lines.push(`With ${data.compare.title} (board ${data.compare.id}) playing in step beside it, to compare.`);
		// What was marked on it before, cleared or dealt with, and where to read it.
		const earlier = Number(data.history ?? 0);
		if (earlier > 0) lines.push(`${earlier} earlier mark${earlier === 1 ? "" : "s"} on it: read them with contextpen history --board ${data.id}`);
		print(lines.join("\n"));
	},

	async browse() {
		const href = webAddress(positional[0]);
		if (!href) return fail("Say which page: contextpen browse <url>, an http or https address.");
		if (!(await browse(href))) return fail(`Couldn't open a browser. Open ${href} yourself.`);
		print(`Opened ${href}`);
	},

	async marks() {
		if (options.take) {
			const { ok, data } = await call("/api/marks/take", { method: "POST", body: { ...scope(), willAck: true } });
			if (!ok) return fail(data.error ?? "Couldn't take the marks.");
			if (!data.count) return print("No new marks.");
			print(data.text);
			await call("/api/marks/ack", { method: "POST", body: { lease: data.lease, via: "message" } });
			return;
		}
		const query = new URLSearchParams({
			...scope(),
			status: options.all ? "all" : "pending",
			author: options.all ? "all" : "person",
			format: options.json ? "json" : "text",
		});
		const { ok, data } = await call(`/api/marks?${query}`);
		if (!ok) return fail(data.error ?? "Couldn't read the marks.");
		print(typeof data === "string" ? data : JSON.stringify(data, null, 2));
	},

	async outline() {
		const cmd = { type: "outline", ...(options.picture ? { picture: true } : {}) };
		const { ok, data } = await call("/api/command", { method: "POST", body: { ...scope(), cmd }, timeoutMs: 40_000 });
		if (!ok || data.ok === false) return fail(data.error ?? "The page didn't answer.");
		print(`[board ${data.board}]\n${data.text}`);
	},

	async draw() {
		const [kind, ...rest] = positional;
		if (!KINDS.includes(kind)) return fail(`Draw one of: ${KINDS.join(", ")}.`);
		const target = parseTarget(rest.join(" "));
		if (!target) return fail("Say what to draw on: an id (e14), exact words, a mark (#2), css:…, @time, or picture.");
		const cmd = { type: "draw", kind, target };
		if (typeof options.label === "string") cmd.label = options.label;
		if (typeof options.from === "string") cmd.from = parseTarget(options.from);
		const { ok, data } = await call("/api/command", { method: "POST", body: { ...scope(), cmd } });
		if (!ok || data.ok === false) {
			fail(data.error ?? data.text ?? "The hub refused it.");
			if (data.hint) fail(`Close matches: ${data.hint}`);
			return;
		}
		// Ink the page couldn't bring into the person's view is said, so Claude doesn't point them at what they can't see.
		const unseen = data.offscreen === true ? " (drawn, but it's out of sight in their view)" : "";
		print(`Drew on board ${data.board}: ${data.drew}${data.mark ? ` (mark #${data.mark.n})` : ""}${unseen}`);
		// Words said in more than one place: which one was drawn on, and how to name another.
		if (typeof data.note === "string" && data.note.trim()) print(data.note.trim());
	},

	/** Changes to the open canvas, as JSON: { add, change, remove, mermaid, focus, layout }. */
	async canvas() {
		let ops;
		try {
			if (options.clear) ops = { clear: "claude", ...(positional.length ? { on: positional } : {}) };
			else if (typeof options.mermaid === "string") ops = { mermaid: options.mermaid };
			else if (typeof options["mermaid-file"] === "string") ops = { mermaid: readFileSync(resolve(cwd, options["mermaid-file"]), "utf8") };
			else if (typeof options.file === "string") ops = JSON.parse(readFileSync(resolve(cwd, options.file), "utf8"));
			else ops = JSON.parse(positional.join(" ") || "{}");
		} catch (error) {
			return fail(`That isn't JSON: ${error.message}`);
		}
		const { ok, data } = await call("/api/command", { method: "POST", body: { ...scope(), cmd: { type: "canvas", ...ops } }, timeoutMs: 60_000 });
		if (!ok || data.ok === false) return fail(data.error ?? data.text ?? "The canvas didn't take that.");
		print(`[board ${data.board}]\n${data.text}`);
	},

	async say() {
		const text = positional.join(" ").trim();
		if (!text) return fail("Say something: contextpen say \"…\"");
		const { ok, data } = await call("/api/command", { method: "POST", body: { ...scope(), cmd: { type: "say", text } } });
		if (!ok || data.ok === false) return fail(data.error ?? data.text ?? "The hub refused it.");
		print("Said.");
	},

	/** Records the page's motion and prints it in words: from now, or from its start (--reload). */
	async record() {
		const seconds = Number(options.seconds);
		let checks;
		try {
			checks = typeof options.checks === "string" ? rulesOf(JSON.parse(readFileSync(resolve(cwd, options.checks), "utf8"))) : undefined;
		} catch (error) {
			return fail(`Couldn't read the checks: ${error.message}`);
		}
		const compare = options.compare === "none" ? false : typeof options.compare === "string" ? options.compare : undefined;
		const cmd = {
			type: "record",
			reload: options.reload === true,
			...(Number.isFinite(seconds) ? { seconds } : {}),
			...(checks ? { checks } : {}),
			...(compare !== undefined ? { compare } : {}),
		};
		const { ok, data } = await call("/api/command", { method: "POST", body: { ...scope(), cmd }, timeoutMs: 60_000 });
		if (!ok || data.ok === false || data.error) return fail(data.error ?? "Couldn't record.");
		print(`[board ${data.board} · recording ${data.recording}]\n${data.text}`);
		if (data.passed === false) process.exitCode = 1;
	},

	/** A recording kept with a mark, all of it in words. */
	async recording() {
		const id = positional[0];
		if (!/^r_[a-z0-9]+$/.test(id ?? "")) return fail("Say which recording: contextpen recording r_… [--all]");
		const { ok, data } = await call(`/api/recordings/${id}?format=text${options.all ? "&all=1" : ""}`);
		if (!ok) return fail(data?.error ?? "There's no such recording.");
		print(`[recording ${id}]\n${data}`);
	},

	async clear() {
		// Marks by number once they're done (`clear 2 3`), or `clear claude`, `clear person`, `clear all`; `mine`, its
		// old name, still means the person's. A bare `clear` clears nothing: in a script, `clear #2` arrives as
		// `clear`, the rest read as a comment.
		const numbers = [...new Set(positional.filter((word) => /^#?\d+$/.test(word)).map((word) => Number(word.replace("#", ""))))];
		const named = positional.find((word) => !/^#?\d+$/.test(word));
		const whose = { claude: "claude", person: "person", mine: "person", all: "all" };
		const who = named && Object.hasOwn(whose, named.toLowerCase()) ? whose[named.toLowerCase()] : undefined;
		if (named && !who) return fail(`Clear marks by number (clear 2 3), or claude, person or all; not "${named}".`);
		if (!who && numbers.length === 0) return fail("Say what to clear: marks by number (clear 2 3), or claude, person or all.");
		const answer = typeof options.answer === "string" ? options.answer : undefined;
		const body = { ...scope(), ...(numbers.length ? { marks: numbers } : { who }), ...(answer ? { answer } : {}) };
		const { ok, data } = await call("/api/clear", { method: "POST", body });
		if (!ok) return fail(data.error ?? "Couldn't clear.");
		const readings = (data.marks ?? []).map((mark) => `#${mark.n} ${mark.reading}`).join("; ");
		const done = [
			...(data.resolved ? [`Resolved ${data.resolved}: ${readings}`] : []),
			...(data.cleared ? [`Cleared ${data.cleared} mark${data.cleared === 1 ? "" : "s"}: ${readings}`] : []),
			...(data.ink ? [`Cleared your ink from the canvas (${data.ink})`] : []),
		];
		// Numbers the hub left alone, and why: a mark that hasn't reached Claude yet can't be done with.
		const left = Array.isArray(data.skipped) ? data.skipped : [];
		// A number the answer doesn't name at all, an older hub left alone without saying why: there's no such mark (with
		// an answer, none of the person's), or it hasn't reached Claude yet.
		const answered = new Set([...(data.marks ?? []), ...left].map((one) => Number(one.n)));
		const unmatched = numbers
			.filter((n) => !answered.has(n))
			.map((n) => `#${n}: ${answer ? "no mark of the person's to resolve" : "no such mark to clear"}, or it hasn't reached you yet`);
		const skipped = [...left.map((one) => `#${one.n}: ${one.why}`), ...unmatched];
		if (!done.length && !skipped.length) return print("Nothing to clear.");
		if (!done.length) return fail(skipped.join("\n"));
		print([...done, ...skipped].join("\n"));
	},

	async start() {
		const hub = await ensureHub();
		if (options.quiet) return;
		const kept = compareVersions(hub.version, VERSION) > 0 ? ` It's newer than this copy (${VERSION}), so it stays.` : "";
		print(`ContextPen ${hub.version} is running on ${HUB}, keeping ${displayHome(hub.home)}.${kept}`);
	},

	async stop() {
		if (!(await health())) return print("The hub isn't running.");
		await call("/api/shutdown", { method: "POST" });
		print("Stopped the hub.");
	},

	async status() {
		const hub = await health();
		if (hub) return print(`ContextPen ${hub.version} is running on ${HUB} (pid ${hub.pid}) with ${hub.boards} board${hub.boards === 1 ? "" : "s"}, keeping ${displayHome(hub.home)}.`);
		if (await takenByAnother()) return print(`The hub isn't running, and it can't start: another program answers on ${HUB}. ${PORT_ADVICE}. ContextPen ${VERSION} keeps ${displayHome(HOME)}.`);
		print(`The hub isn't running. ContextPen ${VERSION} keeps ${displayHome(HOME)}; it starts by itself when a command needs it, or with \`contextpen start\`.`);
	},

	async history() {
		const target = positional[0];
		const query = new URLSearchParams({ ...scope(), format: "text", ...(target ? { target } : {}) });
		const { ok, data } = await call(`/api/history?${query}`);
		if (!ok) return fail(data.error ?? "Couldn't read the history.");
		print(data);
	},

	async forget() {
		const body = options.all ? { all: true } : options.board ? { board: options.board } : options.project ? { cwd } : null;
		if (!body) return fail("Say what to forget: --board <id>, --project (this project's boards) or --all.");
		const { ok, data } = await call("/api/forget", { method: "POST", body });
		if (!ok) return fail(data.error ?? "Couldn't forget that.");
		print(data.forgotten ? `Forgot ${data.forgotten} board${data.forgotten === 1 ? "" : "s"}: ${data.boards.map((board) => board.title).join(", ")}.` : "Nothing to forget.");
	},

	async boards() {
		const query = new URLSearchParams(options.all ? { all: "1" } : { cwd });
		const { ok, data } = await call(`/api/boards?${query}`);
		if (!ok) return fail(data.error ?? "Couldn't list the boards.");
		if (!data.boards.length) return print(`No boards ${options.all ? "yet" : "for this project"}. Open one: contextpen open demo`);
		// Each kind in a column as wide as the widest ("canvas"), its address under it, and a media board's file above
		// that: what to change or render again.
		for (const board of data.boards) {
			const under = " ".repeat(board.id.length + 2);
			const file = board.kind === "media" ? fileOf(board) : "";
			print(`${board.id}  ${board.kind.padEnd(6)} ${board.connected ? "open " : "     "} ${board.title}${file ? `\n${under}${file}` : ""}\n${under}${board.open}`);
		}
	},

	async serve() {
		await import("../hub/server.mjs");
	},

	/**
	 * A UserPromptSubmit hook: the project's waiting marks ride along with the prompt, once. They count as sent
	 * only after they're printed; if this hook is cut short first, the hub has them wait for the next message.
	 */
	async hook() {
		// The plugin's hooks module takes marks with the prompt itself; this hook is for when it isn't running.
		if (process.env.CONTEXTPEN_MOD === "1") return;
		try {
			const input = JSON.parse(readFileSync(0, "utf8") || "{}");
			const { data } = await call("/api/marks/take", {
				method: "POST",
				body: { cwd: input.cwd ?? cwd, willAck: true },
				timeoutMs: 2_000,
			});
			if (!data?.count) return;
			print(JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: data.text } }));
			await call("/api/marks/ack", { method: "POST", body: { lease: data.lease, via: "message" }, timeoutMs: 1_000 }).catch(() => {});
		} catch {
			// The hub isn't running or didn't answer: the message goes as typed.
		}
	},
};

/** The commands and what they take: this file's first comment, as written. */
const usage = () => readFileSync(fileURLToPath(import.meta.url), "utf8").split("*/")[0].replace(/^#!.*\n\/\*\*?/, "").replace(/^ \* ?/gm, "").trim();

// Only a command of the list runs: `contextpen toString` is unknown, not the object's own.
const run = command && Object.hasOwn(commands, command) ? commands[command] : undefined;
/** What went wrong, in words: a hub that isn't there says how to start it (in the background, as `start` does). */
const reasonOf = (error) => (refused(error) ? `The ContextPen hub isn't running at ${HUB}. Start it: contextpen start` : (error?.message ?? String(error)));
if (!command || command === "help" || options.help) print(usage());
else if (!run) {
	process.stderr.write(`Unknown command: ${command}\n\n${usage()}\n`);
	process.exitCode = 1;
} else {
	run()
		.catch(async (error) => {
			// The hub wasn't running: started, as `open` would, and the command goes once more. Boards are kept on disk,
			// so a new hub knows them. These few only look, or are the hub itself.
			if (!refused(error) || ["stop", "status", "hook", "serve"].includes(command)) return fail(reasonOf(error));
			try {
				await ensureHub();
				process.stderr.write("The hub wasn't running, so it was started.\n");
				await run();
			} catch (again) {
				fail(reasonOf(again));
			}
		})
		.then(async () => {
			// A command that failed against something that isn't the hub: what it said is that program's answer, read as
			// the hub's, so the person is told whose port it is.
			if (process.exitCode !== 1 || failure.includes("another program") || ["status", "hook", "serve", "browse"].includes(command)) return;
			if (await takenByAnother()) process.stderr.write(`What answers on ${HUB} isn't the ContextPen hub: another program is using its port. ${PORT_ADVICE}.\n`);
		});
}
