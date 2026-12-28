import { atom, read, update } from "claude-code";
import type { EngineInterface, HttpInit, Register, Timer } from "claude-code";

import type { PendingMark } from "../types";

/**
 * ContextPen in Claude Code.
 *
 * - The person's marks on a page, a video or a canvas wait in a band above the prompt and go with their next
 *   message. While Claude works, nothing joins its turn on its own: the person sends marks when they mean to,
 *   one at a time or all, from the band or the page.
 * - Claude gets tools to open a board, read it, draw back, change a canvas, and clear what's done.
 * - Marks count as sent only once Claude has them (ack): with a message once it's in, in a running turn once a
 *   later request of that turn carries them. A dropped prompt or a failed call puts them back to waiting.
 *
 * The hub keeps its data in the plugin's data folder, which Claude Code deletes with the plugin. It's started
 * when a tool needs it, and replaced by this version's when it's older (the plugin was updated); a newer one,
 * started by another session's later copy, stays. It's reached over its Unix socket, else over 127.0.0.1 on its
 * port: 4710, or what CONTEXTPEN_URL or CONTEXTPEN_PORT say, or what the hub itself last said. What happened last
 * is written to mod-status.json in the data folder.
 */

const DEFAULT_PORT = 4710;
const POLL_MS = 1_000;
/** How long the hub holds marks sent as a prompt of their own, which waits for Claude to be idle. */
const SEND_LEASE_MS = 120_000;
/**
 * How long the hub holds marks sent while Claude works: they count as sent once the turn's next request carries
 * them, which a long tool run can keep back for minutes. Ten minutes is the longest the hub holds a take.
 */
const TURN_LEASE_MS = 600_000;
/** How long the poll and a person's prompt wait on the hub: a stalled hub never holds either. */
const QUICK_MS = 2_000;
/** How long a tool waits on the hub, which itself waits up to 15 s on a page (twice for a canvas's picture). */
const TOOL_MS = 35_000;
/** How long record waits: the hub gives a recording its seconds and 20 more to arrive. */
const RECORD_MS = 50_000;
/** How long the band's Clear waits for its second press. */
const CLEAR_ARMED_MS = 3_000;
/** How many of the marks sent the person's message lists; the rest are a count. */
const SENT_ROWS = 5;
/**
 * Where a person's own message comes from: Enter at the prompt, the phone, the desktop app, a ping from Slack.
 * Only those take the waiting marks; a schedule, a peer, a notification or a plugin's prompt is not the person.
 */
const PERSON_ORIGINS = ["composer", "bridge", "sdk", "slack-ping"];

const pending = atom({ plugin: "contextpen", key: "pending" } as const, [] as PendingMark[]);
/** Whether the band's Clear was pressed once and waits for the second press. */
const clearArmed = atom({ plugin: "contextpen", key: "clearArmed" } as const, false);

const BADGES = "①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳";
const badge = (n: number) => (n >= 1 && n <= BADGES.length ? BADGES[n - 1] : `(${n})`);
/** A mark as the band shows it, and as the person's message lists it once sent. */
const rowOf = (mark: PendingMark) => `${badge(mark.n)} ${mark.reading}${mark.note ? ` — "${mark.note}"` : ""}`;

const KINDS = ["circle", "underline", "box", "highlight", "arrow", "check", "cross", "point", "range"];

const TOOLS = [
	{
		name: "open",
		description:
			"Opens something for the person to mark up or think through with you: 'canvas' (a whiteboard you both draw on, saved as an .excalidraw file), 'demo' (a sample page), a web address, a page you made (an .html file, or a folder with an index.html: shown with its own scripts running, and reloaded when you change its files), a video, audio or image file, an edit (a *.timeline.json, or a video kit's edit/<name>.edl.json) shown with its tracks, a fragment shader (.frag, .glsl: played on the timeline, its commented uniforms as sliders, compiled again when you change it), or a 3D model (.glb, .gltf, .obj, .stl: turned round, its parts named so marks read as \"the mesh Seat\" and you point back with thing:<id>). Show the person options to choose between (designs, logos, layouts, wording) as a page you made, each option labelled in words, so their marks name it. The same page or file opened again keeps its marks and history. Answers the URL to show them in the Browser pane.",
		inputSchema: {
			type: "object",
			properties: {
				target: { type: "string", description: "canvas, demo, a URL, or a path: an .html page or its folder, media, an edit, a shader or a 3D model" },
				file: {
					type: "string",
					description: "For a canvas: an .excalidraw file in the project to keep it in (made if it isn't there); left out, a scratch canvas",
				},
				title: { type: "string", description: "A name for it, when the file name won't do" },
				compare: { type: "string", description: "With a video: another cut (a file) to play in step beside it, to compare" },
				scripts: {
					type: "boolean",
					description:
						"With a site that isn't on this machine: run its own scripts (shown on a port of its own, as a dev server is), so what it draws with JavaScript, its motion and canvases show. Only when the person asks for it, for a site they trust: its scripts can then do what the kit can on that board, writing marks among it (they go with what the person next sends you). Nothing on such a page sends to you: the person presses Send in Claude Code, or the marks go with their next message. Left out, another site is shown as its server sends it, without its scripts.",
				},
			},
			required: ["target"],
		},
	},
	{
		name: "marks",
		description:
			"The person's marks as words: what they circled, underlined, pointed at or wrote, with ids to draw on and their notes. Their marks reach you with their next message, or when they press Send; call this to see whether new ones are waiting. all: true looks again at every mark on the boards, ones that already reached you and your own included. history: earlier marks, cleared or dealt with, and what came of them (on a target: a page's URL or a file).",
		inputSchema: {
			type: "object",
			properties: {
				all: { type: "boolean", description: "Every mark on the boards, ones already sent and your own included, not only the new ones waiting" },
				history: { type: "boolean", description: "Earlier marks: what was marked before, and what came of it" },
				target: { type: "string", description: "With history: the page's URL or the file" },
			},
		},
	},
	{
		name: "outline",
		description:
			"The open page in words: headings, links, buttons, cards and pictures, each with an id (e12) you can draw on, and the words in view. On an edit, each track's items with their ids (item:s09). On a canvas, everything on it: shapes, notes, text, frames, arrows (r1 → r3), sketches and your own ink, with ids (r3), positions and what the person selected; reading it counts as seeing their changes.",
		inputSchema: {
			type: "object",
			properties: {
				board: { type: "string" },
				picture: { type: "boolean", description: "On a canvas: also save a picture of it and answer its path, for sketches words can't carry" },
			},
		},
	},
	{
		name: "draw",
		description:
			"Draws on the person's page, video or picture by hand, the way you'd point at their screen: a pencil circles, underlines, boxes, highlights, ticks, crosses or points at what you mean, with a short label. Draw to show where something is, to compare two things (an arrow from one to the other), or to ask 'this one?'. One idea per mark, three or four at most, and say the same in your reply.",
		inputSchema: {
			type: "object",
			properties: {
				kind: { type: "string", enum: KINDS },
				target: {
					type: "string",
					description:
						"What to draw on: an id from the outline or a mark line (e14), exact words on the page, one of the person's marks (#2), css:<selector>, on video or sound a moment (@21.4) or a stretch (@18.6-25.1), on a picture all of it (picture) or part of it (picture with region), an item of an edit (item:s09), something a page's canvas names (thing:<id>, from the outline), or on the whiteboard a shape's id (r3) or its words",
				},
				label: { type: "string", description: "A short note beside the mark, in your words" },
				from: { type: "string", description: "For an arrow: where it starts, in the same forms as target" },
				region: {
					type: "string",
					description: "With a moment of video, with picture, or with css:<selector> (a canvas, an image): the part of it as x,y,width,height, each from 0 to 1",
				},
				board: { type: "string", description: "Which board; the project's open one when left out" },
			},
			required: ["kind", "target"],
		},
	},
	{
		name: "canvas",
		description:
			"Changes the open canvas, as a collaborator would. add: things to put on it, each { shape: box|ellipse|diamond|note|text|frame, text, id (your name for it), color, near: <id>, side: right|left|below|above, at: [x, y], in: <frame id>, size: [w, h] }; arrows are { from: <id>, to: <id>, text, style: dashed, both: true, line: true }; a frame is { shape: frame, text, holds: [ids] }. in puts a thing inside a frame, one there or one this change adds: in rows unless placed, the frame growing to hold it. Things with no place go beside what they're joined to (layout: down for a vertical flow), else where the person is looking. change: [{ id, text, color, move: [dx, dy], at, near, side, size, style, in }]. remove: [ids]. mermaid: a Mermaid flowchart for a whole draft at once. focus: [ids] to scroll the person's view there. clear: 'claude' rubs out your own ink (on: [ids] for some). Ids are those outline gives (r3) or ones you named; a name something already has comes back under Problems, with the id the new thing got instead.",
		inputSchema: {
			type: "object",
			properties: {
				add: { type: "array", items: { type: "object" } },
				change: { type: "array", items: { type: "object" } },
				remove: { type: "array", items: { type: "string" } },
				mermaid: { type: "string" },
				focus: { type: "array", items: { type: "string" } },
				layout: { type: "string", enum: ["right", "down"] },
				clear: { type: "string", enum: ["claude"] },
				on: { type: "array", items: { type: "string" } },
				board: { type: "string" },
			},
		},
	},
	{
		name: "record",
		description:
			"Records the open page's motion for a few seconds and answers it in words: each CSS animation, transition and Web Animation (the element, its keyframes, timing and easing), how its values actually moved (where they overshot, how they paced), where it's set in the code (the CSS rule and its @keyframes with their files, the line that called element.animate() or ran a requestAnimationFrame loop), frames the browser took too long over with the scripts in them, and layout shifts. A <canvas> is filmed: the answer gives a sheet of its frames, a picture to open and look at; a three.js scene's objects (how each moved) and animation clips are said in words. reload: true loads the page again and records from its start, for what animates as it loads; otherwise it records from now. Use it to see the motion the person describes before changing it, and record again after your change: the answer then says what changed since the recording before (durations, easings, overshoot, slow frames). checks: rules it must keep to, each answered ✓ or ✗. recording: an id from a mark (r_…) reads that recording whole instead.",
		inputSchema: {
			type: "object",
			properties: {
				reload: { type: "boolean", description: "Load the page again and record from its start" },
				seconds: { type: "number", description: "How long to record: 3 when left out, 10 at most; from the page's start, counted from its load" },
				recording: { type: "string", description: "A recording's id (r_…) from a mark: read it, rather than record" },
				all: { type: "boolean", description: "With recording: every animation in full, the page's background loops too (they're one line otherwise)" },
				checks: {
					type: "array",
					items: { type: "object" },
					description:
						"Rules the motion must keep to, each answered ✓ or ✗: { on: '.cta' (a class, an id, a tag or the element's words), animation: 'pop', maxOvershoot: '5%', maxDuration: 500, minDuration, maxDelay (ms), easing: 'ease-out' }, or for the page { maxFrame: 50, maxSlowFrames: 0, maxShift: 0.01, after: 500 (ms, to leave loading out) }",
				},
				compare: { type: "string", description: "A recording (r_…) to say what changed since; the board's last one made the same way when left out, 'none' for no comparison" },
				board: { type: "string" },
			},
		},
	},
	{
		name: "say",
		description: "Types a short line under the page, like a caption, while you draw.",
		inputSchema: { type: "object", properties: { text: { type: "string" }, board: { type: "string" } }, required: ["text"] },
	},
	{
		name: "clear",
		description:
			"Resolves or rubs out marks. Once you've done what the person's marks asked, resolve them with a one-line answer (marks: '2 3', answer: 'Matched the nav button'): they stay on the page, ticked, with your answer, until the person clears them. Without an answer, marks by number are rubbed out (theirs or yours). who: claude rubs out your own ink, on a canvas too; person rubs out the person's marks, only when they ask you to; all rubs out both. Clear your own ink once the conversation moves on, so the page shows what's still open. What goes stays in the board's history.",
		inputSchema: {
			type: "object",
			properties: {
				marks: { type: "string", description: "Mark numbers, as in '2 3'" },
				answer: { type: "string", description: "What you did about those marks, in a line the person reads by them" },
				who: {
					type: "string",
					enum: ["claude", "person", "all"],
					description: "Whose marks: claude, your own ink; person, the person's marks (only when they ask); all, both",
				},
				board: { type: "string" },
			},
		},
	},
];

type Reply = { ok: boolean; status: number; data: Record<string, unknown>; text: string };
type Taken = { text: string; lease: unknown; count: number };
/**
 * Marks appended to Claude's running turn that no request has carried yet: the request in flight when they
 * were appended was sent without them. `atStep` is the step count once the append was in, Infinity before.
 */
type Unread = { lease: unknown; text: string; count: number; rows: string[]; atStep: number };

/** A hub that took longer than the call waits: it's there but busy, so the call isn't tried again. */
class HubSlow extends Error {
	/** Its answer, should it come after all: a take that does has its marks given back. */
	late?: Promise<Reply>;
}

/**
 * What the module keeps between hooks: where the session runs, where the hub keeps things, how it was reached,
 * whether a turn is running. A reload starts it over, which is fine: it's all read again at session.start.
 */
const live = {
	cwd: "",
	/** Which session polls, so the hub tells two sessions in one project apart: read once, the same for every poll. */
	session: "",
	/** The plugin's data folder, where the hub keeps its boards. */
	home: "",
	/** The hub over TCP, when its socket doesn't answer. */
	hub: `http://127.0.0.1:${DEFAULT_PORT}`,
	socketPath: "",
	version: "",
	via: "none",
	isWorking: false,
	isPolling: false,
	isDelivering: false,
	/** The main loop's model requests so far: marks appended mid-turn count as read once a later one starts. */
	stepCount: 0,
	unread: [] as Unread[],
	/** The band's Clear going back to one press. */
	disarm: undefined as Timer | undefined,
	sendsHandled: [] as string[],
	/** What /contextpen asked Claude to open: a command can't submit a prompt itself, so the next poll does. */
	asks: [] as string[],
	lastPoll: "",
	status: {} as Record<string, unknown>,
};

/** A plugin id as Claude Code turns it into a folder name: anything but letters, digits, _ and - becomes -. */
const folderOf = (id: string) => id.replace(/[^A-Za-z0-9_-]/g, "-");

/**
 * The plugin's data folder, as Claude Code names it: <plugins>/data/<plugin>-<marketplace> for an installed
 * copy (its root is <plugins>/cache/<marketplace>/<plugin>/<version>), <plugins>/data/<name>-inline for one
 * loaded in place. CONTEXTPEN_HOME overrides it.
 */
const dataHomeOf = async ($: EngineInterface) => {
	const set = await $.env.get("CONTEXTPEN_HOME");
	if (set) return set;
	const root = $.plugin.root;
	const sep = root.includes("\\") && !root.includes("/") ? "\\" : "/";
	const parts = root.split(/[\\/]/);
	const cache = parts.lastIndexOf("cache");
	if (cache > 0 && parts.length - cache === 4) {
		return [...parts.slice(0, cache), "data", folderOf(`${parts[cache + 2]}@${parts[cache + 1]}`)].join(sep);
	}
	const plugins = (await $.env.get("CLAUDE_CODE_PLUGIN_CACHE_DIR")) ?? `${(await $.env.get("HOME")) ?? ""}${sep}.claude${sep}plugins`;
	return `${plugins}${sep}data${sep}${folderOf(`${$.plugin.name}@inline`)}`;
};

/** Writes what happened last to mod-status.json in the data folder, for whoever needs to see why marks didn't arrive. */
const report = async ($: EngineInterface, key: string, value: Record<string, unknown>) => {
	live.status[key] = { ...value, at: new Date().toISOString() };
	if (!live.home) return;
	try {
		if (!(await $.fs.exists(live.home))) return;
		await $.fs.write(`${live.home}/mod-status.json`, JSON.stringify({ cwd: live.cwd, via: live.via, socketPath: live.socketPath, ...live.status }, null, 2));
	} catch {
		// Nowhere to write: the band still works.
	}
};

/** One request to the hub: over its socket, else over TCP. */
const fetchHub = async ($: EngineInterface, path: string, body?: unknown): Promise<Reply> => {
	const init: HttpInit =
		body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
	let response;
	try {
		if (!live.socketPath) throw new Error("no socket path");
		response = await $.http.fetch(`http://contextpen${path}`, { ...init, socketPath: live.socketPath });
		live.via = "socket";
	} catch {
		response = await $.http.fetch(`${live.hub}${path}`, init);
		live.via = "tcp";
	}
	let data: Record<string, unknown> = {};
	try {
		data = JSON.parse(response.text) as Record<string, unknown>;
	} catch {
		data = {};
	}
	if (!data || typeof data !== "object" || Array.isArray(data)) data = {};
	return { ok: response.ok, status: response.status, data, text: response.text };
};

/** A request to the hub that gives up after `timeoutMs`, so a stalled hub never holds a poll, a prompt or a tool. */
const call = async ($: EngineInterface, path: string, body?: unknown, timeoutMs = TOOL_MS): Promise<Reply> => {
	const answer = fetchHub($, path, body);
	let timer: Timer | undefined;
	const overdue = new Promise<never>((_, reject) => {
		try {
			timer = $.clock.after(timeoutMs, () => {
				const slow = new HubSlow(`the hub didn't answer in ${Math.round(timeoutMs / 1000)} s`);
				slow.late = answer;
				reject(slow);
			});
		} catch {
			// No timer to be had: the call waits as long as the hub takes, as it did before.
		}
	});
	try {
		return await Promise.race([answer, overdue]);
	} finally {
		timer?.cancel();
	}
};

/** Whether the hub said no: an error status, ok: false, or an error in its answer. */
const failed = (reply: Reply) => !reply.ok || reply.data.ok === false || typeof reply.data.error === "string";

/** What the hub said went wrong. */
const whyNot = (reply: Reply) =>
	typeof reply.data.error === "string" && reply.data.error
		? reply.data.error
		: typeof reply.data.text === "string" && reply.data.text
			? reply.data.text
			: `the hub answered ${reply.status}`;

const word = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);

/**
 * What went wrong, in words the person reads: without the engine's "contextpen: $.http.fetch:" before the reason,
 * which means nothing to them, or a full stop after it; a refused connection is said as what it means.
 */
const reasonOf = (error: unknown) => {
	const said = String((error as Error)?.message ?? error)
		.replace(/^[\w-]+: \$\.[\w.]+: /, "")
		.replace(/\.$/, "");
	return /\bECONNREFUSED\b/.test(said) ? "the hub isn't running" : said;
};

/** Where the hub listens over TCP, before it says: CONTEXTPEN_URL, else CONTEXTPEN_PORT on this machine, else 4710. */
const hubOf = async ($: EngineInterface) => {
	const url = word(await $.env.get("CONTEXTPEN_URL"));
	if (url) return url.replace(/\/+$/, "");
	return `http://127.0.0.1:${word(await $.env.get("CONTEXTPEN_PORT")) ?? DEFAULT_PORT}`;
};

/** The port in the hub's address, when it names one. */
const portOf = (hub: string) => {
	try {
		return new URL(hub).port || undefined;
	} catch {
		return undefined;
	}
};

/** An address's host and port (localhost:3000), or the address as it was given when it isn't one. */
const hostOf = (address: unknown) => {
	try {
		return new URL(String(address)).host;
	} catch {
		return String(address);
	}
};

/** The person's home folder, without a separator at its end; undefined where the environment doesn't say. */
const homeOf = async ($: EngineInterface) => {
	try {
		const home = (word(await $.env.get("HOME")) ?? word(await $.env.get("USERPROFILE")))?.replace(/[\\/]+$/, "");
		return home || undefined;
	} catch {
		return undefined;
	}
};

/** A path as the person reads it: their home folder as ~. */
const shortened = async ($: EngineInterface, path: string) => {
	const home = await homeOf($);
	if (!home || (path !== home && !path.startsWith(`${home}/`) && !path.startsWith(`${home}\\`))) return path;
	return `~${path.slice(home.length)}`;
};

/**
 * The session's id, which the hub keys its listeners by, so two sessions in one project don't take turns saying
 * whether Claude works. Read at the session's start and kept, so a /clear (a new id, no new start) changes nothing;
 * one made up for this load where the engine doesn't say.
 */
const sessionIdOf = async ($: EngineInterface) => {
	try {
		const id = word(await $.session.id());
		if (id) return id;
	} catch {
		// Made up below.
	}
	return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
		? crypto.randomUUID()
		: `s_${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
};

/** The hub that answers, if one does: its version, its data folder, its port and its socket, which are kept. */
const health = async ($: EngineInterface): Promise<Record<string, unknown> | null> => {
	try {
		const { ok, data } = await call($, "/api/health", undefined, QUICK_MS);
		if (!ok || data.service !== "contextpen-hub") return null;
		if (typeof data.port === "number" && Number.isInteger(data.port)) live.hub = `http://127.0.0.1:${data.port}`;
		if (typeof data.socket === "string") live.socketPath = data.socket;
		return data;
	} catch {
		return null;
	}
};

/**
 * Where version a stands against b, as the command line orders them: below 0 when a is older, 0 when they're the
 * same, above 0 when a is newer. Each part is a number (0.10.0 is newer than 0.9.3), a release is newer than its
 * pre-releases, and what doesn't read as a version is older than any that does.
 */
const compareVersions = (a: unknown, b: unknown): number => {
	const parse = (version: unknown) => /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(version ?? "").trim());
	const [x, y] = [parse(a), parse(b)];
	if (!x || !y) return (x ? 1 : 0) - (y ? 1 : 0);
	for (const part of [1, 2, 3]) if (Number(x[part]) !== Number(y[part])) return Number(x[part]) - Number(y[part]);
	const [p, q] = [x[4]?.split("."), y[4]?.split(".")];
	if (!p || !q) return (q ? 1 : 0) - (p ? 1 : 0);
	// Two pre-releases of one version go part by part (beta.2 before beta.10), a number before a word.
	for (let index = 0; index < Math.min(p.length, q.length); index += 1) {
		const [m, n] = [p[index] ?? "", q[index] ?? ""];
		if (m === n) continue;
		const [isNumber, isOtherNumber] = [/^\d+$/.test(m), /^\d+$/.test(n)];
		if (isNumber && isOtherNumber) return Number(m) - Number(n);
		return isNumber !== isOtherNumber ? (isNumber ? -1 : 1) : m < n ? -1 : 1;
	}
	return p.length - q.length;
};

/**
 * Whether the hub that answered is older than this copy, so this copy's takes its place. One of this version, or a
 * newer one (another session's, from a later copy of the plugin), stays; so does any hub while this copy can't
 * read its own version.
 */
const isOlder = (found: Record<string, unknown>) => compareVersions(found.version, live.version) < 0;

/** Whether a `node` runs from the PATH at all, asked of node itself. */
const nodeRuns = async ($: EngineInterface) => {
	try {
		return (await $.process.run(["node", "--version"], { timeoutMs: 5_000 })).exitCode === 0;
	} catch {
		return false;
	}
};

/**
 * Starts the hub (or this version's in place of an older one) through the plugin's own command line, which
 * needs Node.js 20 or later, where this module looks for it. Answers why not, when it couldn't: the command's own
 * reason when it ran (another program on the hub's port, a Node.js too old), and when it didn't run or didn't
 * finish, whether that's for want of Node.js or for something else.
 */
const startHub = async ($: EngineInterface): Promise<string | null> => {
	try {
		const env: Record<string, string> = { CONTEXTPEN_HOME: live.home, CONTEXTPEN_URL: live.hub };
		const port = portOf(live.hub);
		if (port) env.CONTEXTPEN_PORT = port;
		const pagePort = word(await $.env.get("CONTEXTPEN_PAGE_PORT"));
		if (pagePort) env.CONTEXTPEN_PAGE_PORT = pagePort;
		const { exitCode, stderr } = await $.process.run(["node", `${$.plugin.root}/cli/contextpen.mjs`, "start", "--quiet"], {
			env,
			timeoutMs: 20_000,
		});
		// Without its full stop: the reason goes inside a sentence of its own.
		if (exitCode !== 0) return stderr.trim().replace(/\.+$/, "") || `the hub exited with ${exitCode}`;
		return (await health($)) ? null : "the hub didn't answer";
	} catch (error) {
		// The command didn't run or didn't finish in its time. Only the first is for want of Node.js, so node is asked.
		const said = reasonOf(error);
		return (await nodeRuns($)) ? `its start command didn't finish (${said})` : `Node.js 20 or later is needed on the PATH (${said})`;
	}
};

/** Whether the session draws on a terminal only: there's no Browser pane there, so pages open in the browser. */
const terminalOnly = async ($: EngineInterface) => {
	try {
		const surfaces = await $.session.surfaces();
		return surfaces.length > 0 && surfaces.every((surface) => surface === "terminal");
	} catch {
		return false;
	}
};

/** Whether a page has the board open already, as the hub counts them. */
const isShown = (board: Record<string, unknown>) => Number(board.pages ?? 0) > 0;

/** Opens a page in the person's default browser, through the plugin's command line. */
const browse = async ($: EngineInterface, url: string) => {
	try {
		const { exitCode } = await $.process.run(["node", `${$.plugin.root}/cli/contextpen.mjs`, "browse", url], { timeoutMs: 10_000 });
		return exitCode === 0;
	} catch {
		return false;
	}
};

const HELP = [
	"ContextPen: mark things up for Claude, and watch Claude draw back.",
	"",
	"  /contextpen canvas [file]   a whiteboard you and Claude both draw on",
	"  /contextpen demo            a sample page to try marking up",
	"  /contextpen open <what>     a web address, a page, a video, sound or picture, a shader or a 3D model",
	"  /contextpen home            every board, by project",
	"  /contextpen status          its version, where it keeps things, and whether the hub runs",
	"  /contextpen start           starts the hub now (it starts by itself when something opens)",
	"  /contextpen forget <which>  forgets boards and all they kept: --board <id>, --project or --all",
	"",
	"An address or a path on its own opens too: /contextpen localhost:3000, /contextpen site/index.html.",
	"Circle, underline, box or write on it: your marks go with your next message, or now with Send.",
	"On a page, Record (the circle on the dock) records what moves, to comment on the animation itself, and F holds a hover to mark it.",
].join("\n");

const OPEN_USAGE =
	"Say what to open: /contextpen open <what>, where <what> is a web address (localhost:3000), a page you made (site/index.html), or a video, sound or picture, an edit, a shader or a 3D model.";

const FORGET_USAGE =
	"Say what to forget: /contextpen forget --board <id>, --project (this project's boards) or --all (every board). Each goes with its marks and history; a canvas file in your project stays.";

/**
 * An address typed without its scheme, as a dev server prints one: localhost:3000, 127.0.0.1:5173/pricing, or any
 * host with its port (192.168.1.5:5173).
 */
const BARE_ADDRESS = /^((localhost|127\.0\.0\.1|\[::1\]|[a-z0-9-]+\.localhost)(:\d+)?|[a-z0-9.-]+:\d+)([/?#]|$)/i;

/** What the person named, as the hub takes it: an address with its http://, and ~ as their home folder. */
const targetOf = async ($: EngineInterface, said: string) => {
	if (BARE_ADDRESS.test(said)) return `http://${said}`;
	const home = /^~(?=[\\/]|$)/.test(said) ? await homeOf($) : undefined;
	return home ? `${home}${said.slice(1)}` : said;
};

/** Whether what follows /contextpen is, on its own, something to open: a web address, or a file or a folder. */
const isOpenable = async ($: EngineInterface, said: string) => {
	if (/^https?:\/\//i.test(said) || BARE_ADDRESS.test(said)) return true;
	// A path: a folder in it, from . or ~, or a file's extension at its end.
	if (/[\\/]/.test(said) || /^[.~]/.test(said) || /\.[A-Za-z0-9]{1,12}$/.test(said)) return true;
	// A file or a folder of the project's, named alone.
	try {
		return await $.fs.exists(`${live.cwd}/${said}`);
	} catch {
		return false;
	}
};

type Opening = { target?: string; file?: string; home?: boolean };

/** What /contextpen opens: the home page, a canvas, the demo, what `open` names, or an address or a path on its own. */
const openingOf = async ($: EngineInterface, what: string, rest: string, said: string): Promise<Opening | null> => {
	if (what === "home") return { home: true };
	if (what === "canvas") return { target: "canvas", ...(rest ? { file: await targetOf($, rest) } : {}) };
	if (what === "demo") return { target: "demo" };
	if (what === "open") return rest ? { target: await targetOf($, rest) } : null;
	return (await isOpenable($, said)) ? { target: await targetOf($, said) } : null;
};

/** The hub's line in /contextpen status and start, after its lead: where it runs, what it holds, and how it differs from this copy. */
const hubLine = async ($: EngineInterface, found: Record<string, unknown>, lead: string) => {
	const count = typeof found.boards === "number" ? found.boards : undefined;
	const boards = count === undefined ? "" : count === 0 ? " with no boards" : ` with ${count} board${count === 1 ? "" : "s"}`;
	const pages = typeof found.pagePort === "number" ? `, its pages on port ${found.pagePort}` : "";
	const home = word(found.home);
	const elsewhere = home && home !== live.home ? `, keeping its boards in ${await shortened($, home)}` : "";
	const version = word(found.version);
	// A hub of another version says which way it differs: a newer one stays, an older one makes way at /contextpen start.
	const order = version && live.version ? compareVersions(version, live.version) : 0;
	const other =
		order > 0
			? `; it's version ${version}, newer than this copy, so it stays`
			: order < 0
				? `; it's version ${version}, older than this copy: /contextpen start replaces it`
				: "";
	return `${lead} on ${live.hub}${boards}${pages}${elsewhere}${other}.`;
};

/**
 * Whether another program has the hub's port: something answers where the hub should, and it isn't the hub. A
 * refused connection, or no answer in time, is nobody that's known of.
 */
const portTaken = async ($: EngineInterface) => {
	try {
		return (await call($, "/api/health", undefined, QUICK_MS)).data.service !== "contextpen-hub";
	} catch {
		return false;
	}
};

/**
 * What /contextpen status says: this copy's version and data folder, which it knows whether or not the hub runs,
 * then the hub, its line led by `lead` when it answers; and when it can't run for another program on its port, that.
 */
const statusOf = async ($: EngineInterface, found: Record<string, unknown> | null, lead = "The hub is running") => {
	const name = `ContextPen${live.version ? ` ${live.version}` : ""}`;
	const first = live.home ? `${name} keeps its boards in ${await shortened($, live.home)}.` : `${name}.`;
	if (found) return `${first}\n${await hubLine($, found, lead)}`;
	if (await portTaken($)) return `${first}\nThe hub isn't running, and it can't start: another program answers on ${live.hub}. Stop that program, or set CONTEXTPEN_PORT to another port.`;
	return `${first}\nThe hub isn't running: it starts when something opens, or now with /contextpen start.`;
};

/**
 * /contextpen start: the hub started, or this version's put in place of an older one. One of this version, or a
 * newer one (another session's, from a later copy of the plugin), is kept as it is.
 */
const startCommand = async ($: EngineInterface) => {
	const before = await health($);
	if (before && !isOlder(before)) return statusOf($, before, "The hub was already running");
	const why = await startHub($);
	if (why) return `The ContextPen hub couldn't start: ${why}.`;
	const found = await health($);
	const was = word(before?.version) ?? "older";
	// An older hub that didn't stop when asked still answers: it wasn't replaced, whatever the command line said.
	if (before && found && isOlder(found)) return `The ContextPen hub couldn't start: the ${was} hub didn't stop for this version's.`;
	return statusOf($, found, before ? `Replaced the ${was} hub with this version's: it's running` : "Started the hub: it's running");
};

/** What /contextpen forget names: one board (--board b_…, or its id alone), this project's boards, or every board. */
const forgettingOf = (words: string[]) => {
	if (words.includes("--all")) return { all: true };
	if (words.includes("--project")) return { cwd: live.cwd };
	const at = words.indexOf("--board");
	const board = at >= 0 ? words[at + 1] : words.find((one) => /^b_[a-z0-9]+$/i.test(one));
	return board && !board.startsWith("--") ? { board } : null;
};

/** How many titles /contextpen forget lists; the rest are a count. */
const FORGOTTEN_TITLES = 8;

/** /contextpen forget: boards forgotten with all they kept, as `contextpen forget` does; the hub started for it if need be. */
const forget = async ($: EngineInterface, words: string[]) => {
	const body = forgettingOf(words);
	if (!body) return { text: FORGET_USAGE };
	if (!(await health($))) {
		const why = await startHub($);
		if (why) return { text: `The ContextPen hub couldn't start: ${why}.` };
	}
	const reply = await call($, "/api/forget", body);
	if (failed(reply)) return { text: `Couldn't forget that: ${whyNot(reply)}` };
	const gone = Array.isArray(reply.data.boards) ? (reply.data.boards as Record<string, unknown>[]) : [];
	const count = typeof reply.data.forgotten === "number" ? reply.data.forgotten : gone.length;
	if (count === 0) return { text: "Nothing to forget." };
	const titles = gone.slice(0, FORGOTTEN_TITLES).map((board) => String(board.title));
	const more = gone.length - titles.length;
	const named = titles.length ? `: ${titles.join(", ")}${more > 0 ? `, and ${more} more` : ""}` : "";
	const ids = gone.map((board) => String(board.id)).join(", ");
	return {
		text: `Forgot ${count} board${count === 1 ? "" : "s"}${named}.`,
		context: [`The person forgot ${count === 1 ? "a ContextPen board" : `${count} ContextPen boards`} with /contextpen forget${ids ? ` (${ids})` : ""}: they're gone, with their marks and history.`],
	};
};

/**
 * /contextpen: help, the hub's status, starting it, forgetting boards, or something opened. In a terminal it opens
 * in the browser right away; where there's a Browser pane, Claude is asked to open it there.
 */
const runCommand = async ($: EngineInterface, args: string) => {
	const said = args.trim();
	const [first = "", ...words] = said.split(/\s+/).filter(Boolean);
	const what = first.toLowerCase();
	// What follows the first word, its spaces kept: a path may have some.
	const rest = said.slice(first.length).trim();
	if (!what || what === "help") return { text: HELP };
	if (!live.cwd) live.cwd = await $.session.cwd();
	if (what === "status") return { text: await statusOf($, await health($)) };
	if (what === "start") return { text: await startCommand($) };
	if (what === "forget") return forget($, words);
	if (what === "open" && !rest) return { text: OPEN_USAGE };
	const opening = await openingOf($, what, rest, said);
	if (!opening) return { text: `/contextpen doesn't know "${first}".\n\n${HELP}` };
	if (!(await terminalOnly($))) {
		const asked = opening.home
			? `Show me ContextPen's home page (${live.hub}/) in the Browser pane.`
			: opening.target === "canvas"
				? `Open a ContextPen canvas${opening.file ? ` in ${opening.file}` : ""} and show it to me.`
				: opening.target === "demo"
					? "Open the ContextPen demo page and show it to me."
					: `Open ${opening.target ?? ""} with ContextPen and show it to me.`;
		live.asks.push(asked);
		// An address or a path is said back as it goes, so the person sees how it was read: localhost:3000 as http://localhost:3000.
		const named = !opening.home && opening.target !== "canvas" && opening.target !== "demo" ? opening.target : undefined;
		return { text: named ? `Asking Claude to open ${named}.` : "Asking Claude to open it." };
	}
	if (!(await health($))) {
		const why = await startHub($);
		if (why) return { text: `The ContextPen hub couldn't start: ${why}.` };
	}
	if (opening.home) {
		const home = `${live.hub}/`;
		const opened = await browse($, home);
		return { text: opened ? `Opened ContextPen's home in your browser: ${home}` : `ContextPen's home: ${home}` };
	}
	const reply = await call($, "/api/boards", { target: opening.target, file: opening.file, cwd: live.cwd });
	if (failed(reply)) return { text: `Couldn't open it: ${whyNot(reply)}` };
	const { data } = reply;
	const url = String(data.open);
	const context = [`The person opened a ContextPen board with /contextpen: board ${String(data.id)} (${String(data.kind)}), ${String(data.title)}, at ${url}. Their marks on it reach you with their messages.`];
	// A page already showing it is enough: another tab of the same board helps no one.
	if (isShown(data)) return { text: `${String(data.title)} is already open in your browser${data.kind === "page" ? " and reloaded" : ""}: ${url}`, context };
	const opened = await browse($, url);
	return { text: `${opened ? "Opened" : "Open"} ${String(data.title)}${opened ? " in your browser" : ""}: ${url}`, context };
};

/** Once per person, not per session: a word on what ContextPen adds and where to start. */
const welcome = async ($: EngineInterface) => {
	try {
		if (await $.store.get("welcomed")) return;
		await $.store.set("welcomed", true);
		$.ui.toast("ContextPen is on: /contextpen opens a canvas, the demo or a page for you to mark up for Claude");
	} catch {
		// No store: no welcome, nothing else changes.
	}
};

/** Whose marks `clear` names, as the hub takes it: `mine`, the old name for the person's, still means theirs. */
const WHO: Record<string, string> = { claude: "claude", person: "person", mine: "person", all: "all" };

/**
 * What a clear did, in lines Claude reads: the marks resolved or rubbed out, its ink rubbed off a canvas, and each
 * number left alone, with why. "Nothing to clear." only when nothing happened and no number was left alone.
 */
const clearedText = (data: Record<string, unknown>, numbers: number[], answer: string | undefined) => {
	const listed = Array.isArray(data.marks) ? (data.marks as Record<string, unknown>[]) : [];
	const ink = typeof data.ink === "number" && data.ink > 0 ? data.ink : 0;
	// The numbers the hub left alone, each with why; an older hub doesn't say.
	const skipped = Array.isArray(data.skipped) ? (data.skipped as Record<string, unknown>[]) : undefined;
	const answered = new Set([...listed, ...(skipped ?? [])].map((one) => Number(one.n)));
	// Numbers the answer names nowhere: no such mark, or none of the person's (only theirs are resolved). Where the
	// hub doesn't say what it skipped, one may be a mark that hasn't reached Claude yet.
	const unmatched = numbers
		.filter((n) => !answered.has(n))
		.map((n) =>
			skipped
				? `#${n}: ${answer ? "no mark of the person's to resolve" : "no such mark to clear"}`
				: `#${n}: not ${answer ? "resolved" : "cleared"}: there's no such mark, or it hasn't reached you yet`
		);
	const lines = [
		...(listed.length
			? [`${Number(data.resolved) > 0 ? "Resolved" : "Cleared"} ${listed.length}: ${listed.map((mark) => `#${String(mark.n)} ${String(mark.reading)}`).join("; ")}`]
			: []),
		...(ink ? [`Cleared your ink from the canvas (${ink})`] : []),
		...(skipped ?? []).map((one) => `#${String(one.n)}: ${String(one.why)}`),
		...unmatched,
	];
	return lines.length ? lines.join("\n") : "Nothing to clear.";
};

const runTool = async ($: EngineInterface, name: string, args: Record<string, unknown>) => {
	if (!live.cwd) live.cwd = await $.session.cwd();
	const board = word(args.board);
	const scope = board ? { board } : { cwd: live.cwd };
	switch (name) {
		case "open": {
			const reply = await call($, "/api/boards", {
				target: word(args.target),
				file: word(args.file),
				title: word(args.title),
				compare: word(args.compare),
				...(args.scripts === true ? { scripts: true } : {}),
				cwd: live.cwd,
			});
			if (failed(reply)) return `Couldn't open it: ${whyNot(reply)}`;
			const { data } = reply;
			const earlier = Number(data.history ?? 0);
			const url = String(data.open);
			// A page showing it already is where the person looks; a terminal has no Browser pane, so it opens in their browser.
			const already = isShown(data);
			const opened = !already && (await terminalOnly($)) && (await browse($, url));
			const shown = already
				? `It's already open in the person's browser${data.kind === "page" ? " and reloaded with your change" : ""}: ${url}`
				: opened
					? `Opened it in the person's browser: ${url}`
					: `Show the person: ${url}`;
			const compared = data.compare as { id?: string; title?: string } | undefined;
			const beside = compared ? `\nWith ${String(compared.title)} (board ${String(compared.id)}) playing in step beside it, to compare.` : "";
			const running = data.remote ? "\nIts own scripts run, as the person asked: what it marks or sends comes from a site they trust." : "";
			// A dev server that isn't running yet: the board is there, and its page loads by itself once the server answers.
			const unanswered = data.reachable === false ? `\nNothing answers on ${hostOf(data.page)} yet: start the dev server, and the page loads by itself once it does.` : "";
			return `Board ${String(data.id)} (${String(data.kind)}): ${String(data.title)}\n${shown}${unanswered}${running}${beside}${earlier ? `\n${earlier} earlier mark${earlier === 1 ? "" : "s"} on it: read them with marks (history).` : ""}`;
		}
		case "marks": {
			if (args.history === true) {
				const target = word(args.target);
				const query = `cwd=${encodeURIComponent(live.cwd)}&format=text${target ? `&target=${encodeURIComponent(target)}` : ""}`;
				const reply = await call($, `/api/history?${query}`);
				return failed(reply) ? `Couldn't read the history: ${whyNot(reply)}` : reply.text;
			}
			const all = args.all === true;
			const query = `cwd=${encodeURIComponent(live.cwd)}&status=${all ? "all" : "pending"}&author=${all ? "all" : "person"}&format=text`;
			const reply = await call($, `/api/marks?${query}`);
			return failed(reply) ? `Couldn't read the marks: ${whyNot(reply)}` : reply.text;
		}
		case "outline": {
			const reply = await call($, "/api/command", { ...scope, cmd: { type: "outline", ...(args.picture === true ? { picture: true } : {}) } });
			return failed(reply) ? `Couldn't read the page: ${whyNot(reply)}` : `[board ${String(reply.data.board)}]\n${String(reply.data.text)}`;
		}
		case "draw": {
			const cmd = {
				type: "draw",
				kind: word(args.kind),
				target: word(args.target),
				label: word(args.label),
				from: word(args.from),
				region: word(args.region),
			};
			const reply = await call($, "/api/command", { ...scope, cmd });
			const { data } = reply;
			if (failed(reply)) return `Couldn't draw that: ${whyNot(reply)}${data.hint ? `\nClose matches: ${String(data.hint)}` : ""}`;
			const mark = data.mark as Record<string, unknown> | undefined;
			// Ink the page couldn't bring into the person's view is said, so Claude doesn't point them at what they can't see.
			const unseen = data.offscreen === true ? " (drawn, but it's out of sight in their view)" : "";
			// Words said in more than one place: which one was drawn on, and how to name another.
			const places = word(data.note);
			return `Drew on board ${String(data.board)}: ${String(data.drew)}${mark ? ` (mark #${String(mark.n)})` : ""}${unseen}${places ? `\n${places}` : ""}`;
		}
		case "canvas": {
			const keys = ["add", "change", "remove", "mermaid", "focus", "layout", "clear", "on"];
			const cmd: Record<string, unknown> = { type: "canvas" };
			for (const key of keys) if (args[key] !== undefined) cmd[key] = args[key];
			const reply = await call($, "/api/command", { ...scope, cmd });
			const text = typeof reply.data.text === "string" ? reply.data.text : "";
			// Some of it done and some not: the answer says which, led by the fact that it isn't all.
			const didSome = text !== "" && !text.startsWith("Nothing changed.");
			if (didSome && (failed(reply) || /\bProblems: /.test(text))) return `[board ${String(reply.data.board)}]\nCouldn't do all of it: ${text}`;
			if (failed(reply)) return `Couldn't change the canvas: ${whyNot(reply)}`;
			return `[board ${String(reply.data.board)}]\n${text || "Done."}`;
		}
		case "record": {
			const id = word(args.recording);
			if (id) {
				const { ok, data, text } = await call($, `/api/recordings/${encodeURIComponent(id)}?format=text${args.all === true ? "&all=1" : ""}`, undefined, RECORD_MS);
				return ok ? `[recording ${id}]\n${text}` : `Couldn't read that recording: ${String(data.error ?? "there's no such recording")}`;
			}
			const seconds = Number(args.seconds);
			const compare = word(args.compare);
			const cmd = {
				type: "record",
				reload: args.reload === true,
				...(Number.isFinite(seconds) ? { seconds } : {}),
				...(Array.isArray(args.checks) ? { checks: args.checks } : {}),
				...(compare ? { compare: compare === "none" ? false : compare } : {}),
			};
			const reply = await call($, "/api/command", { ...scope, cmd }, RECORD_MS);
			if (failed(reply)) return `Couldn't record: ${whyNot(reply)}`;
			return `[board ${String(reply.data.board)} · recording ${String(reply.data.recording)}]\n${String(reply.data.text)}`;
		}
		case "say": {
			const reply = await call($, "/api/command", { ...scope, cmd: { type: "say", text: word(args.text) ?? "" } });
			return failed(reply) ? `Couldn't say it: ${whyNot(reply)}` : "Said.";
		}
		case "clear": {
			const numbers = [...new Set((word(args.marks) ?? "").match(/\d+/g)?.map(Number) ?? [])];
			const named = word(args.who)?.toLowerCase() ?? "";
			const who = Object.hasOwn(WHO, named) ? WHO[named] : undefined;
			if (numbers.length === 0 && named && !who) return `Clear marks by number (marks: '2 3'), or who: claude, person or all; not "${named}".`;
			if (numbers.length === 0 && !who) return "Say what to clear: marks by number (marks: '2 3'), or who: claude, person or all.";
			const answer = word(args.answer);
			const reply = await call($, "/api/clear", { ...scope, ...(numbers.length ? { marks: numbers } : { who }), ...(answer ? { answer } : {}) });
			if (failed(reply)) return `Couldn't clear: ${whyNot(reply)}`;
			return clearedText(reply.data, numbers, answer);
		}
		default:
			return `No tool ${name}.`;
	}
};

/**
 * A tool call answered through the hub; when the hub isn't running, it's started and the call tried again. A hub
 * that's running but slow isn't asked twice: what it was asked may still happen.
 */
const answerTool = async ($: EngineInterface, name: string, args: Record<string, unknown>) => {
	try {
		return { result: await runTool($, name, args) };
	} catch (error) {
		if (error instanceof HubSlow) {
			return { result: `The ContextPen hub is running but ${error.message}. It may still finish: look with marks or outline before asking again.` };
		}
		const why = await startHub($);
		if (why) return { result: `The ContextPen hub isn't running and couldn't start: ${why}.` };
		try {
			return { result: await runTool($, name, args) };
		} catch (error) {
			return { result: `The ContextPen hub didn't answer: ${String((error as Error)?.message ?? error)}.` };
		}
	}
};

/** Tells the hub the marks it handed over are in, so the page shows them sent. */
const ack = async ($: EngineInterface, lease: unknown, via: string) => {
	if (typeof lease !== "string") return;
	try {
		const reply = await call($, "/api/marks/ack", { lease, via });
		if (failed(reply)) await report($, "ack", { ok: false, via, error: whyNot(reply) });
	} catch (error) {
		await report($, "ack", { ok: false, via, error: String((error as Error)?.message ?? error) });
	}
};

/** Gives the hub back marks it handed over that didn't reach Claude: they wait again at once, not when the lease ends. */
const release = async ($: EngineInterface, lease: unknown) => {
	if (typeof lease !== "string") return;
	try {
		const reply = await call($, "/api/marks/release", { lease });
		// An older hub has no release: its lease runs out instead, and the marks wait again then.
		if (failed(reply) && reply.status !== 404) await report($, "release", { ok: false, error: whyNot(reply) });
	} catch (error) {
		await report($, "release", { ok: false, error: String((error as Error)?.message ?? error) });
	}
};

/** A take the hub answers only after its taker gave up on it: those marks are given back too, to wait at once. */
const releaseLate = ($: EngineInterface, error: unknown) => {
	if (error instanceof HubSlow) void error.late?.then((reply) => release($, reply.data.lease), () => undefined);
};

const marksWord = (count: number) => (count === 1 ? "Your mark" : `Your ${count} marks`);

/** The band's rows for the marks taken, by id, as the person saw them before they went (read before the take). */
const rowsOf = (shown: PendingMark[], ids: unknown) => {
	const wanted = Array.isArray(ids) ? ids.map(String) : [];
	return wanted.flatMap((id) => {
		const mark = shown.find((one) => one.id === id);
		return mark ? [rowOf(mark)] : [];
	});
};

/** The message the person sees for marks they sent: one beside the lead, a few below it, the rest a count. */
const sentLine = (lead: string, rows: string[], count: number) => {
	if (rows.length === 0) return `${lead} ${count} mark${count === 1 ? "" : "s"}`;
	if (count === 1) return `${lead} ${rows[0]}`;
	const listed = rows.slice(0, SENT_ROWS);
	const more = count - listed.length;
	return [lead, ...listed, ...(more > 0 ? [`and ${more} more`] : [])].join("\n");
};

/**
 * Submits marks as the person's message. They see the short line; Claude reads the whole block (ids, notes,
 * recordings, what to do with them) in a row appended just before it, which the person doesn't see. A plugin's
 * own prompt hooks never see its own prompt, so the block can't go as that prompt's context. Where no row can
 * be appended, the block goes in the message, after the short line.
 */
const submitMarks = async ($: EngineInterface, text: string, block: string) => {
	const noted = await $.session
		.append({ message: { type: "user", content: [{ type: "text", text: `The marks the person sent from ContextPen, in full (their message follows):\n\n${block}` }] } })
		.catch((error: unknown) => ({ deny: String((error as Error)?.message ?? error) }));
	return $.prompt.submit({ text: noted.deny ? `${text}\n\n${block}` : text, asUser: true });
};

/**
 * Gives Claude marks the person sent: all that are waiting, or the ones they picked. They go into the running
 * turn when there is one, and otherwise into a turn of their own, read as the person's words: they asked.
 * Marks that joined a turn count as sent once a later request of it carries them (turn.step); when none does,
 * the turn's end sends them as a turn of their own (turn.complete).
 */
const deliver = async ($: EngineInterface, scope: Record<string, unknown>) => {
	if (live.isDelivering) return;
	live.isDelivering = true;
	let lease: unknown;
	try {
		// The band as the person saw it: once the hub holds the marks, a poll takes them off it.
		const shown = await read($, pending);
		// Marks that join a running turn wait for its next request, which may be minutes off.
		const leaseMs = live.isWorking ? TURN_LEASE_MS : SEND_LEASE_MS;
		const reply = await call($, "/api/marks/take", { ...scope, willAck: true, leaseMs });
		if (failed(reply)) throw new Error(whyNot(reply));
		const { data } = reply;
		const count = Number(data.count ?? 0);
		if (count === 0 || typeof data.text !== "string") return;
		lease = data.lease;
		const rows = rowsOf(shown, data.ids);
		// Whether Claude works, read again after the take: a turn that ended meanwhile reads no more rows.
		if (live.isWorking) {
			const unread: Unread = { lease, text: data.text, count, rows, atStep: Number.POSITIVE_INFINITY };
			live.unread = [...live.unread, unread];
			const appended = await $.session
				.append({ message: { type: "user", content: [{ type: "text", text: `While you were working, the person sent:\n\n${data.text}` }] } })
				.catch((error: unknown) => ({ deny: reasonOf(error) }));
			// The turn ended while they were being appended, and sent them as a turn of their own.
			if (!live.unread.includes(unread)) return;
			if (appended.deny) {
				live.unread = live.unread.filter((one) => one !== unread);
				await release($, lease);
				$.ui.toast(`${marksWord(count)} couldn't join Claude's turn: ${appended.deny}`);
				await report($, "send", { ok: false, refused: appended.deny });
				return;
			}
			unread.atStep = live.stepCount;
			$.ui.toast(`${marksWord(count)} will reach Claude in this turn`);
			await report($, "send", { ok: true, count, into: "turn", read: false });
			return;
		}
		const entered = await submitMarks($, sentLine("Sent from ContextPen:", rows, count), data.text);
		if (entered.drop) {
			await release($, lease);
			$.ui.toast(`${marksWord(count)} didn't go to Claude: ${entered.drop}`);
			await report($, "send", { ok: false, dropped: entered.drop });
			return;
		}
		$.ui.toast(count === 1 ? "Your mark went to Claude" : `Your ${count} marks went to Claude`);
		await ack($, lease, "send");
		await report($, "send", { ok: true, count, into: "prompt" });
	} catch (error) {
		await release($, lease);
		releaseLate($, error);
		$.ui.toast(`Couldn't send your marks: ${reasonOf(error)}`);
		await report($, "send", { ok: false, error: String((error as Error)?.message ?? error) });
	} finally {
		live.isDelivering = false;
	}
};

/** A request of Claude's turn is on its way: marks appended before it are in it, so they count as sent now. */
const carry = ($: EngineInterface) => {
	live.stepCount += 1;
	const carried = live.unread.filter((one) => one.atStep < live.stepCount);
	if (carried.length === 0) return;
	// Out of the list before anything else, so the turn's end can't send them a second time.
	live.unread = live.unread.filter((one) => !carried.includes(one));
	for (const one of carried) void ack($, one.lease, "send");
	const count = carried.reduce((sum, one) => sum + one.count, 0);
	$.ui.toast(count === 1 ? "Claude has your mark" : `Claude has your ${count} marks`);
	void report($, "send", { ok: true, count, into: "turn", read: true });
};

/**
 * Claude's turn ended with marks appended that no request carried: nothing read them, so they go as a turn of
 * their own. Not awaited: a plugin's prompt starts once this turn is over, which waiting here would hold up.
 */
const followUp = ($: EngineInterface) => {
	const unread = live.unread;
	live.unread = [];
	const count = unread.reduce((sum, one) => sum + one.count, 0);
	const text = sentLine(
		"Sent from ContextPen while you were finishing:",
		unread.flatMap((one) => one.rows),
		count
	);
	const giveBack = async (why: string) => {
		for (const one of unread) await release($, one.lease);
		$.ui.toast(`${marksWord(count)} didn't reach Claude: ${why}`);
		await report($, "send", { ok: false, into: "follow-up", error: why });
	};
	void submitMarks($, text, unread.map((one) => one.text).join("\n\n")).then(
		async (entered) => {
			if (entered.drop) return giveBack(entered.drop);
			for (const one of unread) await ack($, one.lease, "send");
			$.ui.toast(count === 1 ? "Your mark went to Claude" : `Your ${count} marks went to Claude`);
			await report($, "send", { ok: true, count, into: "follow-up" });
		},
		(error: unknown) => giveBack(reasonOf(error))
	);
};

/** The person's waiting marks, for the band, and a page's Send. Nothing joins Claude's turn unless sent. */
const poll = async ($: EngineInterface) => {
	let list: PendingMark[] = [];
	let sends: Record<string, unknown>[] = [];
	try {
		const { data } = await call($, "/api/inbox", { cwd: live.cwd, ...(live.session ? { session: live.session } : {}), working: live.isWorking }, QUICK_MS);
		const marks = Array.isArray(data.marks) ? (data.marks as Record<string, unknown>[]) : [];
		sends = Array.isArray(data.sends) ? (data.sends as Record<string, unknown>[]) : [];
		list = marks.map((mark) => ({
			id: String(mark.id),
			n: Number(mark.n),
			reading: String(mark.reading ?? ""),
			note: String(mark.kind === "text" ? "" : (mark.note ?? "")),
			updatedAt: Number(mark.updatedAt ?? mark.createdAt ?? 0),
		}));
		if (live.lastPoll !== `ok:${live.via}`) {
			live.lastPoll = `ok:${live.via}`;
			await report($, "poll", { ok: true, via: live.via, waiting: list.length });
		}
	} catch (error) {
		const reason = String((error as Error)?.message ?? error);
		if (live.lastPoll !== `error:${reason}`) {
			live.lastPoll = `error:${reason}`;
			await report($, "poll", { ok: false, error: reason });
		}
		// A slow hub still has the marks: the band keeps showing them, and the next poll asks again.
		if (error instanceof HubSlow) return;
		list = [];
	}
	const shown = await read($, pending);
	if (JSON.stringify(shown) !== JSON.stringify(list)) {
		await update($, pending, () => list);
		$.ui.status(list.length ? `✎ ${list.length} mark${list.length === 1 ? "" : "s"} for Claude` : undefined);
	}
	// A page's Send: those marks go now. Not awaited, so a prompt waiting for Claude to be idle doesn't hold the poll.
	const request = sends.find((one) => !live.sendsHandled.includes(String(one.id)));
	if (request && !live.isDelivering) {
		live.sendsHandled = [...live.sendsHandled.slice(-20), String(request.id)];
		void deliver($, { board: String(request.board), send: String(request.id), ...(Array.isArray(request.ids) ? { ids: request.ids } : {}) });
	}
};

/** One poll at a time: a hub slow to answer gets the next poll after this one, not a pile of them. */
const tick = async ($: EngineInterface) => {
	const ask = live.asks.shift();
	if (ask) void $.prompt.submit({ text: ask, asUser: true });
	if (live.isPolling) return;
	live.isPolling = true;
	try {
		await poll($);
	} finally {
		live.isPolling = false;
	}
};

/** The band's Send: the waiting marks go to Claude now, or just the one picked. */
const sendWaiting = async ($: EngineInterface, ids?: string[]) => {
	if (live.isDelivering) {
		$.ui.toast("Already sending…");
		return;
	}
	await deliver($, { cwd: live.cwd, ...(ids ? { ids } : {}) });
};

/** The band's Clear: the marks it shows, off their pages and out of the band. Marks Claude already has stay. */
const clearWaiting = async ($: EngineInterface) => {
	const ids = (await read($, pending)).map((mark) => mark.id);
	if (ids.length === 0) return;
	try {
		const reply = await call($, "/api/clear", { cwd: live.cwd, ids, by: "person" });
		if (failed(reply)) throw new Error(whyNot(reply));
		const cleared = typeof reply.data.cleared === "number" ? reply.data.cleared : ids.length;
		$.ui.toast(`Cleared ${cleared} mark${cleared === 1 ? "" : "s"}`);
	} catch (error) {
		$.ui.toast(`Couldn't clear the marks: ${reasonOf(error)}`);
		await report($, "clear", { ok: false, error: String((error as Error)?.message ?? error) });
	} finally {
		await update($, pending, () => []);
		$.ui.status(undefined);
	}
};

/** The band's Clear, pressed: the first press asks again for a few seconds, the second clears every mark shown. */
const pressClear = async ($: EngineInterface) => {
	live.disarm?.cancel();
	live.disarm = undefined;
	if (await read($, clearArmed)) {
		await update($, clearArmed, () => false);
		await clearWaiting($);
		return;
	}
	await update($, clearArmed, () => true);
	live.disarm = $.clock.after(CLEAR_ARMED_MS, () => {
		live.disarm = undefined;
		void update($, clearArmed, () => false);
	});
};

/**
 * Ready for the session: where it runs and where the hub keeps things (told to the commands the session runs,
 * so `contextpen` in Bash finds the same), Claude's tools, and the poll for marks. A hub of an older version is
 * replaced by this one's; a newer one, another session's, is left running.
 */
const start = async ($: EngineInterface) => {
	live.cwd = await $.session.cwd();
	live.session = await sessionIdOf($);
	live.home = await dataHomeOf($);
	live.socketPath = `${live.home}/hub.sock`.length < 100 ? `${live.home}/hub.sock` : "";
	live.hub = await hubOf($);
	try {
		const manifest = JSON.parse(await $.fs.read(`${$.plugin.root}/.claude-plugin/plugin.json`)) as { version?: string };
		live.version = manifest.version ?? "";
	} catch {
		live.version = "";
	}
	try {
		await $.env.set("CONTEXTPEN_HOME", live.home);
		// The plugin's prompt hook steps aside: this module takes marks with the person's prompt itself.
		await $.env.set("CONTEXTPEN_MOD", "1");
	} catch {
		// Commands then find the hub by its own reckoning, and the prompt hook takes marks as well: they go once.
	}
	const registered: string[] = [];
	const refused: string[] = [];
	for (const tool of TOOLS) {
		try {
			await $.tool.register(tool);
			registered.push(tool.name);
		} catch (error) {
			refused.push(`${tool.name}: ${String((error as Error)?.message ?? error)}`);
		}
	}
	try {
		await $.command.register({
			name: "contextpen",
			description: "Open a canvas, the demo or a page to mark up for Claude",
			argumentHint: "[canvas | demo | open <what> | home | status | start | forget <which>]",
		});
		registered.push("/contextpen");
	} catch (error) {
		refused.push(`/contextpen: ${String((error as Error)?.message ?? error)}`);
	}
	const running = await health($);
	if (running && isOlder(running)) await startHub($);
	// The session keeps its values over a reload, but not the timer that disarms the band's Clear: it starts disarmed.
	try {
		if (await read($, clearArmed)) await update($, clearArmed, () => false);
	} catch {
		// Left as it was: the next press of Clear asks again or clears, as its label says.
	}
	await welcome($);
	$.clock.every(POLL_MS, () => {
		void tick($);
	});
	await report($, "loaded", { registered, failed: refused, home: live.home, version: live.version });
};

/** The person's own message takes the waiting marks with it, read as words beside what they typed. */
const takeWaiting = async ($: EngineInterface, origin: string): Promise<Taken | null> => {
	try {
		if (!live.cwd) live.cwd = await $.session.cwd();
		const { data } = await call($, "/api/marks/take", { cwd: live.cwd, willAck: true }, QUICK_MS);
		const count = Number(data.count ?? 0);
		await report($, "submit", { origin, via: live.via, taken: count });
		if (count > 0 && typeof data.text === "string") return { text: data.text, lease: data.lease, count };
	} catch (error) {
		await report($, "submit", { origin, ok: false, error: String((error as Error)?.message ?? error) });
		// The message goes now, without them: if the hub takes them after all, they're given back for the next one.
		if (error instanceof HubSlow) {
			releaseLate($, error);
			$.ui.toast("ContextPen was slow to answer: your marks wait for your next message");
		}
	}
	return null;
};

/** Once the message is in, its marks count as sent; a dropped message leaves them waiting for the next. */
const settleTaken = async ($: EngineInterface, taken: Taken, entered: boolean) => {
	if (!entered) return;
	await ack($, taken.lease, "message");
	await update($, pending, () => []);
	$.ui.status(undefined);
	$.ui.toast(`${taken.count} mark${taken.count === 1 ? "" : "s"} went with your message`);
};

export const register: Register = (on) => {
	on("session.start", async ($, e, next) => {
		await start($);
		return next(e);
	});

	// A hub that fails mid-command (gone, or slow) is said in the command's answer, not lost.
	on("command.run", { command: "contextpen" }, async ($, e) => {
		try {
			return await runCommand($, e.args);
		} catch (error) {
			return { text: `ContextPen couldn't do that: ${reasonOf(error)}.` };
		}
	});

	on("tool.run", { tool: "mcp__contextpen__open" }, ($, e) => answerTool($, "open", e as unknown as Record<string, unknown>));
	on("tool.run", { tool: "mcp__contextpen__marks" }, ($, e) => answerTool($, "marks", e as unknown as Record<string, unknown>));
	on("tool.run", { tool: "mcp__contextpen__outline" }, ($, e) => answerTool($, "outline", e as unknown as Record<string, unknown>));
	on("tool.run", { tool: "mcp__contextpen__draw" }, ($, e) => answerTool($, "draw", e as unknown as Record<string, unknown>));
	on("tool.run", { tool: "mcp__contextpen__canvas" }, ($, e) => answerTool($, "canvas", e as unknown as Record<string, unknown>));
	on("tool.run", { tool: "mcp__contextpen__say" }, ($, e) => answerTool($, "say", e as unknown as Record<string, unknown>));
	on("tool.run", { tool: "mcp__contextpen__record" }, ($, e) => answerTool($, "record", e as unknown as Record<string, unknown>));
	on("tool.run", { tool: "mcp__contextpen__clear" }, ($, e) => answerTool($, "clear", e as unknown as Record<string, unknown>));

	on("turn.start", ($, e, next) => {
		live.isWorking = true;
		return next(e);
	});

	// Each request of the main loop carries the rows appended before it: marks appended mid-turn are in it.
	on("turn.step", async function* ($, e, next) {
		if (!e.agentId) carry($);
		return yield* next(e);
	});

	// A subagent's run ends with a turn.complete of its own while the main turn goes on.
	on("turn.complete", ($, e, next) => {
		if (!e.agentId) {
			live.isWorking = false;
			// Interrupted, the turn leaves its rows in the conversation: the person's next message carries them.
			if (live.unread.length && e.reason !== "aborted") followUp($);
		}
		return next(e);
	});

	// The conversation ends (a /clear, an exit): marks appended to it that no request carried are given back for the
	// next message, rather than counted as sent by the first request of a conversation that doesn't hold them.
	on("session.end", ($, e, next) => {
		const unread = live.unread;
		live.unread = [];
		for (const one of unread) void release($, one.lease);
		return next(e);
	});

	on("prompt.submit", async ($, e, next) => {
		const kind = (e.origin as { kind?: string } | undefined)?.kind ?? "none";
		if (!PERSON_ORIGINS.includes(kind)) return next(e);
		const taken = await takeWaiting($, kind);
		if (!taken) return next(e);
		const result = await next({ ...e, context: [...(e.context ?? []), taken.text] });
		await settleTaken($, taken, !result.drop);
		return result;
	});

	on("ui.render", { component: "AbovePrompt" }, async ($, e, next) => {
		const list = await read($, pending);
		if (e.props.hasSurvey || list.length === 0) return next(e);
		const { Box, Text, Button } = $.ui.resolve(e);
		const armed = await read($, clearArmed);
		const shown = list.slice(0, 3);
		const more = list.length - shown.length;
		return (
			<Box flexDirection="column">
				<Box flexDirection="row" gap={1}>
					<Text color="#2563eb" bold>
						{`✎ ${list.length} mark${list.length === 1 ? "" : "s"}`}
					</Text>
					<Text dimColor>{e.props.isWorking ? "wait until you send them" : "go with your next message"}</Text>
					<Button key="send-all" label={list.length === 1 ? "Send now" : "Send all"} plain onPress={() => void sendWaiting($)} />
					{/* Clear sits at the far end, away from Send, and takes a second press. */}
					<Box flexGrow={1} />
					<Button key="clear" label={armed ? `Clear ${list.length}? press again` : "Clear"} plain onPress={() => void pressClear($)} />
				</Box>
				{shown.map((mark) => (
					<Box key={mark.id} flexDirection="row" gap={1}>
						<Box flexGrow={1}>
							<Text wrap="truncate-end">{`  ${rowOf(mark)}`}</Text>
						</Box>
						{list.length > 1 ? <Button key={`send-${mark.id}`} label="Send" plain onPress={() => void sendWaiting($, [mark.id])} /> : null}
					</Box>
				))}
				{more > 0 ? <Text dimColor>{`  and ${more} more`}</Text> : null}
			</Box>
		);
	});
};
