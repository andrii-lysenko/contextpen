#!/usr/bin/env node
/**
 * The ContextPen hub: boards (a page or a piece of media someone is marking), the marks on them, and the line
 * between the page and Claude. A page holds a WebSocket to its board (server-sent events where it can't) and
 * posts what the person marks; Claude's side (the CLI, the prompt hook, the plugin) reads and takes marks over
 * HTTP and sends drawing commands, which the page carries out and answers. Local only, no dependencies; ffmpeg,
 * when it's there, gives media a waveform and a filmstrip.
 *
 * Who may do what:
 * - Claude's side sends no Origin and no fetch metadata. It alone reads and takes marks, opens files and sends
 *   commands.
 * - A page on this machine posts its own marks, answers commands, and asks for its marks to be sent.
 * - Anything else is refused, and so is a request for a host other than this one (DNS rebinding).
 * - A site shown through the hub runs without its own scripts: it shares the hub's origin, which only the kit
 *   may use.
 *
 * What it keeps lives in the plugin's data folder (see paths.mjs), which Claude Code deletes with the plugin:
 * a file per board under boards/ (what's being marked, its marks, and their history), and the frames, dropped
 * files, scratch canvases and media cache beside it. Boards are kept per thing opened: open the same page or
 * file again in the same project, and its marks and history are there.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
	cpSync,
	createReadStream,
	createWriteStream,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	unwatchFile,
	watch,
	watchFile,
	writeFileSync,
} from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect, isIP } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream";
import { connect as tlsConnect } from "node:tls";
import { fileURLToPath } from "node:url";

import { describeCanvas, diffCanvas, diffSummary, penData, refOf, snapshotOf } from "../web/canvas-words.js";
import { checkTrace, diffTraces, soundTrace, traceText } from "../web/recording-words.js";
import { ORBIT_CSS, orbitSvg } from "../web/orbit.js";
import { parseTarget } from "../web/engine.js";
import { flat, renderMarks } from "./context.mjs";
import { dataHome, DEFAULT_PORT, displayHome, earlierHomeOf, isInside, LEGACY_HOME, SERVICE, socketPathFor, VERSION } from "./paths.mjs";
import { isVideoKitEdit, loadTimeline, timelineMedia } from "./timeline.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WEB = join(ROOT, "web");
const HOME = dataHome();
const PORT = Number(process.env.CONTEXTPEN_PORT ?? DEFAULT_PORT);
const HOST = "127.0.0.1";
const ORIGIN = `http://${HOST}:${PORT}`;
/**
 * Pages Claude makes are served on a port of their own, so their scripts never run on the hub's origin: the port
 * after the hub's, or any free one when that's taken.
 */
const PAGE_PORT = Number(process.env.CONTEXTPEN_PAGE_PORT ?? PORT + 1);
let pagePort = null;
const pageOrigin = () => `http://${HOST}:${pagePort ?? PAGE_PORT}`;
/** How long a drawing command waits on the page: long enough for a scroll, a pencil's trip and a label. */
const COMMAND_TIMEOUT_MS = 15_000;
/** A page's answer after the wait still counts for this long: the ink is on the page either way. */
const LATE_ANSWER_MS = 120_000;
/** Taken marks wait this long for the taker to say they reached Claude, then they're waiting again. */
const LEASE_MS = 30_000;
/** A session that polled this recently is listening for its project. */
const LISTENING_MS = 5_000;
/** How long a page's Send waits for its project's session to take the marks. */
const SEND_WAIT_MS = 20_000;
const FFMPEG_TIMEOUT_MS = 300_000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** How long a board nobody opens is kept, with its history; a canvas is kept until it's forgotten. */
const RETENTION_DAYS = Math.max(1, Number(process.env.CONTEXTPEN_RETENTION_DAYS) || 90);
/** The most boards kept, the canvases apart; the ones seen least lately go first. */
const MAX_BOARDS = 500;
/** The earlier marks a board keeps in its history. */
const HISTORY_PER_BOARD = 300;
/** The most one mark may weigh, and how many a board may hold: a page can't fill the disk or Claude's context. */
const MAX_MARK_BYTES = 256 * 1024;
const MARKS_PER_BOARD = 500;
const MARKS_PER_TAKE = 60;
/**
 * A page's recordings: how many each board keeps, and the most one's words may weigh. That's sized from the
 * recorder's own limits, so a recording within them is always kept: a three.js scene's 40 moving objects at 900
 * frames each come to some 3 MB, the page's elements at their 12,000 frames to 1 MB more, and 200 animations with
 * every keyframe and value at its longest to under 6 MB (most recordings are a small part of that).
 */
const RECORDINGS_PER_BOARD = 20;
const MAX_RECORDING = 12 * 1024 * 1024;
/**
 * The values a recording may hold: as many as its bytes could spell at their shortest (a digit and its comma), so a
 * recording that fits MAX_RECORDING is never cut part-way through for how many it has.
 */
const RECORDING_VALUES = MAX_RECORDING / 2;
/** A recording's sheets (a picture of each canvas's film, sent with it): how many, and the most each may weigh. */
const SHEETS_PER_RECORDING = 3;
const MAX_SHEET = 8 * 1024 * 1024;
const megabytes = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
/** A canvas's film: the most one may weigh, and how many recordings (the latest) keep theirs. */
const MAX_FILM = 128 * 1024 * 1024;
const FILMS_PER_BOARD = 5;
/** A film's id: a canvas's (c1, c2…). */
const FILM_ID = /^c\d{1,2}$/;
/**
 * Claude's `record`, waiting for the page to send what it recorded: token → { board, done }. `done` takes the recording,
 * { error } when the page couldn't send it (or the board went), or null when the wait ran out.
 */
const recordingWaits = new Map();
/** Recordings read lately, by id. */
const recordingCache = new Map();

const recordingFile = (id) => join(dirOf("recordings"), `${id}.json`);
const readRecording = (id) => {
	if (!/^r_[a-z0-9]{6,24}$/.test(String(id))) return null;
	if (recordingCache.has(id)) return recordingCache.get(id);
	try {
		const kept = JSON.parse(readFileSync(recordingFile(id), "utf8"));
		// One kept before recordings were kept whole (cut for its size, with gaps in it) reads as what's left of it.
		kept.trace = soundTrace(kept.trace);
		if (!kept.trace) return null;
		recordingCache.set(id, kept);
		if (recordingCache.size > 20) recordingCache.delete(recordingCache.keys().next().value);
		return kept;
	} catch {
		return null;
	}
};

/** A recording's files: the recording, its canvases' films and their sheets (r_x.json, r_x-c1.webm, r_x-c1-sheet.jpg). */
const filesOfRecording = (id, { films = true, rest = true } = {}) => {
	const dir = join(HOME, "recordings");
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((file) => file.startsWith(`${id}-`) || file === `${id}.json`)
		.filter((file) => (/\.(webm|mp4)$/.test(file) ? films : rest))
		.map((file) => join(dir, file));
};

/** A recording gone: its files, and the copy read lately. */
const dropRecording = (id) => {
	recordingCache.delete(id);
	for (const file of filesOfRecording(id)) removeQuietly(file);
};

/** The films of a board's older recordings go (they weigh the most); their words and sheets stay. */
const dropOldFilms = (board) => {
	for (const old of (board.recordings ?? []).slice(0, -FILMS_PER_BOARD)) {
		const files = filesOfRecording(old.id, { rest: false });
		if (!files.length) continue;
		for (const file of files) removeQuietly(file);
		const kept = readRecording(old.id);
		if (!kept) continue;
		for (const film of kept.trace.films ?? []) delete film.film;
		writeFileSync(recordingFile(old.id), JSON.stringify(kept));
	}
};

/** A page's address as a file Claude can open, where the hub knows it: a page Claude made is served from its folder. */
const fileOfFor = (board) => (url) => {
	const plain = String(url ?? "").replace(/\?[^#]*$/, "");
	if (board?.kind !== "page") return plain;
	for (const origin of originsOf(board)) {
		const prefix = `${origin}/p/${board.id}/`;
		if (plain.toLowerCase().startsWith(prefix)) {
			try {
				return join(folderOf(board), decodeURIComponent(plain.slice(prefix.length)));
			} catch {
				return plain;
			}
		}
	}
	return plain;
};

/**
 * A recording for Claude: in words, then what changed since the recording before it (the one named, or the board's
 * last made the same way), then how it did against the checks asked for. A live board's addresses are said as its dev
 * server's (see ownAddressesFor), the files' among them.
 */
const recordingAnswer = (board, kept, { compare, checks } = {}) => {
	const parts = [traceText(kept.trace, { fileOf: fileOfFor(board), id: kept.id })];
	const earlier = (board?.recordings ?? []).filter((one) => one.id !== kept.id);
	const named = typeof compare === "string" ? readRecording(compare) : null;
	const before =
		named ??
		earlier
			.slice()
			.reverse()
			.map((one) => readRecording(one.id))
			.find((one) => one && one.trace.fromStart === kept.trace.fromStart && one.trace.url === kept.trace.url);
	if (before && compare !== false) {
		const changed = diffTraces(before.trace, kept.trace);
		const when = new Date(before.at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
		parts.push(
			changed.length
				? `Since the recording before (${before.id}, ${when}):\n${changed.join("\n")}`
				: `Nothing in the motion changed since the recording before (${before.id}, ${when}).`
		);
	}
	let passed;
	if (Array.isArray(checks) && checks.length) {
		const checked = checkTrace(kept.trace, checks);
		passed = checked.ok;
		parts.push(`Checks: ${checked.ok ? "all held" : "some failed"}\n${checked.lines.join("\n")}`);
	}
	return { text: ownAddressesFor(board)(parts.join("\n\n")), ...(passed === undefined ? {} : { passed }), ...(kept.trace.hidden ? { hidden: true } : {}) };
};

/** What a mark on a recording covers there, in words: its stretch, or one element's part of it, in the page's own terms. */
const recordingWordsFor = (mark) => {
	const at = mark.recording;
	const kept = at ? readRecording(at.id) : null;
	if (!kept) return undefined;
	const board = boards.get(kept.board);
	const moment = Number.isFinite(at.at);
	const from = moment ? at.at - 60 : Number(at.from) || 0;
	const to = moment ? at.at + 60 : Number.isFinite(at.to) ? at.to : kept.trace.duration;
	const selector = typeof at.selector === "string" ? at.selector : moment ? mark.targets?.[0]?.selector : undefined;
	return wholeLines(ownAddressesFor(board)(traceText(kept.trace, { from, to, selector, fileOf: fileOfFor(board), heading: false })), 4000);
};

/** Words cut to a length where a line ends, never inside one (a file's path is there whole or not at all), "…" for the rest. */
const wholeLines = (text, max) => {
	if (text.length <= max) return text;
	const at = text.lastIndexOf("\n", max - 2);
	return `${at > 0 ? text.slice(0, at) : text.slice(0, max - 2)}\n…`;
};
/** With no page open and no session asking for this long, the hub stops; the next `open` starts it again. */
const IDLE_MS = Math.max(1, Number(process.env.CONTEXTPEN_IDLE_MINUTES) || 30) * 60 * 1000;
/** The most a dropped file may weigh, and all of them together. */
const MAX_UPLOAD = 2 * 1024 ** 3;
const MAX_UPLOADS = 20 * 1024 ** 3;
/** What the dropped files weigh now. */
const uploadsSize = () => {
	let total = 0;
	try {
		for (const name of readdirSync(join(HOME, "uploads"))) total += statSync(join(HOME, "uploads", name)).size;
	} catch {
		// No uploads yet.
	}
	return total;
};
/** The names this hub answers to; anything else is another site's name pointed here. */
const LOCAL_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`, `[::1]:${PORT}`]);
/** Pages that may talk to the hub at all: this machine's, on any port. What each may touch is narrower (pageMay). */
const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|[a-z0-9-]+\.localhost)(:\d+)?$/i;
/** The hub's own pages: the viewer, the 3D view, the canvas, the demo and the proxy. */
const HUB_ORIGINS = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`, `http://[::1]:${PORT}`]);
const HOME_DIR = homedir();

/**
 * The data folder holds a marker. When the folder goes (Claude Code removes it with the plugin), the marker
 * goes with it, and the hub stops rather than making the folder again.
 */
const MARKER = join(HOME, ".contextpen-home");
const homeAlive = () => existsSync(MARKER);
const leave = (why) => {
	console.error(`ContextPen: ${why}; the hub stops.`);
	// Its line for the session goes with it: nothing of the hub is left behind in the temporary folder.
	try {
		unlinkSync(SOCKET);
	} catch {
		// Not made yet, or gone already.
	}
	process.exit(0);
};

/** A folder under the data folder; the hub leaves if the data folder itself was removed. */
const dirOf = (name) => {
	if (!homeAlive()) leave(`${HOME} was removed`);
	const dir = join(HOME, name);
	mkdirSync(dir, { recursive: true });
	return dir;
};
/** The most a canvas may weigh, pictures pasted into it included. */
const MAX_CANVAS = 64 * 1024 * 1024;

/** @type {Map<string, any>} */
const boards = new Map();
/** @type {Map<string, any>} */
const marks = new Map();
/** Each board's open pages, newest last: the newest one carries out Claude's commands. */
const clients = new Map();
/** Commands sent to a page, waiting on its answer. */
const waiting = new Map();
/** Commands whose wait ran out: a page that draws late still has its mark kept. */
const late = new Map();
/** Marks erased or cleared lately, so Undo puts one back under its own number. */
const trash = new Map();
/**
 * Sessions that polled lately, one entry each (by folder and session, see listenerKey): who'd take a page's Send, and
 * whether Claude is working. Two sessions in one folder are two entries, so neither's poll says the other's state.
 */
const listeners = new Map();
/** Pages' Send presses, waiting for their project's session to take the marks. */
const sends = new Map();
/** Waveforms and media facts, worked out once per board. */
const mediaCache = new Map();
/** Media work under way, so ten requests for one waveform run ffmpeg once. */
const inflight = new Map();

const newId = (prefix) => `${prefix}_${randomBytes(4).toString("hex")}`;
/** What a board's id looks like: an address with anything else in its place names no board. */
const BOARD_ID = /^b_[a-z0-9]+$/;

const removeQuietly = (file) => {
	try {
		unlinkSync(file);
	} catch {
		// Already gone.
	}
};

class HttpError extends Error {
	constructor(status, message) {
		super(message);
		this.status = status;
	}
}

// --- Marks: whether one still waits for Claude ----------------------------------------------------------------

const STATUSES = ["pending", "sent", "drawn", "resolved"];

/** A person's mark Claude hasn't had yet: new, or taken by a hook that never said it arrived. */
const isWaiting = (mark, now = Date.now()) =>
	mark.author === "person" && (mark.status === "pending" || (mark.status === "leased" && !(mark.leaseUntil > now)));

// --- State on disk: a file per board, with its marks and their history ----------------------------------------

const isConnected = (boardId) => (clients.get(boardId)?.size ?? 0) > 0;
const BOARDS_DIR = join(HOME, "boards");
const boardFile = (id) => join(BOARDS_DIR, `${id}.json`);

/** Writes a file whole or not at all: beside it first, then over it. */
const writeWhole = (file, text) => {
	const temp = `${file}.${process.pid}.tmp`;
	writeFileSync(temp, text);
	renameSync(temp, file);
};

/** A damaged file is put aside, never written over. */
const putAside = (file, error) => {
	const aside = `${file}.damaged-${Date.now()}`;
	try {
		renameSync(file, aside);
	} catch {
		// It went away meanwhile.
	}
	console.error(`ContextPen: couldn't read ${file} (${error.message}); kept it as ${aside}.`);
};

const keepBoard = (board, boardMarks = [], history = []) => {
	delete board.watching;
	board.key = boardKey(board);
	board.history = Array.isArray(history) ? history.slice(-HISTORY_PER_BOARD) : [];
	boards.set(board.id, board);
	for (const mark of boardMarks) if (mark?.id) marks.set(mark.id, { ...mark, board: board.id });
};

/** Moves a folder of the earlier data folder into this one's folder of the same name, keeping what's already here. */
const moveInto = (from, to) => {
	if (!existsSync(from)) return;
	try {
		if (existsSync(to)) cpSync(from, to, { recursive: true, force: false });
		else renameSync(from, to);
	} catch {
		cpSync(from, to, { recursive: true, force: false });
	}
};

/** A path that pointed into an earlier data folder, pointing here instead. */
const movedFrom = (from) => (path) => (typeof path === "string" && path.startsWith(`${from}${sep}`) ? join(HOME, path.slice(from.length + 1)) : path);

const MOVED_NOTE = `ContextPen keeps its data in ${HOME} now, and Claude Code removes it with the plugin.\nThis folder can be deleted.\n`;

/** The data folder from when the plugin was called Inkwell: a file per board. */
const moveBoardsFrom = (from) => {
	const boardsFrom = join(from, "boards");
	const files = readdirSync(boardsFrom).filter((name) => /^b_[a-z0-9]+\.json$/.test(name));
	if (files.length === 0) return;
	const moved = movedFrom(from);
	for (const name of ["frames", "uploads", "canvases", "cache"]) moveInto(join(from, name), join(HOME, name));
	for (const name of files) {
		try {
			const saved = JSON.parse(readFileSync(join(boardsFrom, name), "utf8"));
			if (!saved?.board?.id) continue;
			const { board } = saved;
			keepBoard(
				{ ...board, file: moved(board.file), page: moved(board.page) },
				(saved.marks ?? []).map((mark) => ({ ...mark, frame: moved(mark.frame) })),
				(saved.history ?? []).map((entry) => ({ ...entry, frame: moved(entry.frame) }))
			);
			dirty.add(board.id);
		} catch {
			// A damaged file stays behind, with the folder it was in.
		}
	}
	renameSync(boardsFrom, `${boardsFrom}.moved`);
	writeFileSync(join(from, "MOVED.txt"), MOVED_NOTE);
	console.log(`ContextPen: moved what was kept in ${from} to ${HOME}.`);
};

/** ~/.inkwell, from before the plugin had a data folder: one state.json with every board and mark. */
const moveStateFrom = (from) => {
	const state = join(from, "state.json");
	let saved;
	try {
		saved = JSON.parse(readFileSync(state, "utf8"));
	} catch {
		return;
	}
	const moved = movedFrom(from);
	for (const name of ["frames", "uploads", "canvases", "cache"]) moveInto(join(from, name), join(HOME, name));
	const byBoard = new Map();
	for (const mark of saved.marks ?? []) {
		if (!byBoard.has(mark.board)) byBoard.set(mark.board, []);
		byBoard.get(mark.board).push({ ...mark, frame: moved(mark.frame) });
	}
	for (const board of saved.boards ?? []) {
		keepBoard({ ...board, file: moved(board.file), page: moved(board.page) }, byBoard.get(board.id) ?? []);
		dirty.add(board.id);
	}
	renameSync(state, `${state}.moved`);
	writeFileSync(join(from, "MOVED.txt"), MOVED_NOTE);
	console.log(`ContextPen: moved what was kept in ${from} to ${HOME}.`);
};

/**
 * What the plugin kept under its earlier name, Inkwell, moves here once, while this data folder has no boards:
 * its data folder from then, else ~/.inkwell from before it had one. The frames, dropped files, scratch canvases
 * and cache move too, and the paths that pointed at them follow.
 */
const migrateEarlier = () => {
	const hasBoards = existsSync(BOARDS_DIR) && readdirSync(BOARDS_DIR).some((name) => name.endsWith(".json"));
	if (hasBoards) return;
	const earlier = earlierHomeOf(HOME);
	if (earlier && earlier !== HOME && existsSync(join(earlier, "boards"))) return moveBoardsFrom(earlier);
	if (HOME !== LEGACY_HOME && existsSync(join(LEGACY_HOME, "state.json"))) moveStateFrom(LEGACY_HOME);
};

const load = () => {
	mkdirSync(BOARDS_DIR, { recursive: true });
	if (!homeAlive()) writeFileSync(MARKER, `ContextPen's data folder. Claude Code removes it when the plugin is uninstalled.\n`);
	migrateEarlier();
	for (const name of readdirSync(BOARDS_DIR)) {
		if (!/^b_[a-z0-9]+\.json$/.test(name)) continue;
		const file = join(BOARDS_DIR, name);
		try {
			const saved = JSON.parse(readFileSync(file, "utf8"));
			if (!saved?.board?.id) throw new Error("no board in it");
			keepBoard(saved.board, saved.marks, saved.history);
		} catch (error) {
			putAside(file, error);
		}
	}
	// Scratch canvases from before they were named for when they were started: a list of "Canvas" rows tells nothing apart.
	for (const board of boards.values()) {
		if (board.kind !== "canvas" || !board.scratch || board.title !== "Canvas") continue;
		board.title = scratchTitle(board.createdAt ?? board.lastSeenAt ?? Date.now());
		dirty.add(board.id);
	}
	prune();
	flush();
};

/** Boards changed since the last write, by id; a board deleted is written as its file removed. */
const dirty = new Set();
let saveTimer = null;

/** Writes the boards that changed, each to its own file. */
const flush = () => {
	clearTimeout(saveTimer);
	saveTimer = null;
	if (dirty.size === 0) return;
	if (!homeAlive()) leave(`${HOME} was removed`);
	mkdirSync(BOARDS_DIR, { recursive: true });
	const ids = [...dirty];
	dirty.clear();
	for (const id of ids) {
		const board = boards.get(id);
		try {
			if (!board) {
				removeQuietly(boardFile(id));
				continue;
			}
			const { history = [], ...rest } = board;
			const boardMarks = [...marks.values()].filter((mark) => mark.board === id);
			writeWhole(boardFile(id), JSON.stringify({ v: 2, board: rest, marks: boardMarks, history }, null, "\t"));
		} catch (error) {
			console.error(`ContextPen: couldn't save board ${id}: ${error.message}`);
		}
	}
};

/** A write soon of what changed: a board, a mark's board, a list of them, or every board when it isn't said. */
const save = (what) => {
	const add = (one) => {
		if (!one) return;
		if (typeof one === "string") dirty.add(one);
		else if (one.board && typeof one.board === "string") dirty.add(one.board);
		else if (one.id) dirty.add(one.id);
	};
	if (what === undefined) for (const id of boards.keys()) dirty.add(id);
	else if (Array.isArray(what)) what.forEach(add);
	else add(what);
	saveTimer ??= setTimeout(flush, 200);
};

/**
 * A board's open pages let go of it: told it's forgotten (they stop trying to reach it, and say so), their lines
 * closed, and what Claude waited on from them answered at once rather than when the wait runs out.
 */
const letPagesGo = (board) => {
	// Answered first: a page's line closing answers what waits on it as the page having closed.
	const gone = "The board was forgotten.";
	for (const wait of [...waiting.values()]) if (wait.board === board.id) wait.done({ ok: false, error: gone });
	for (const wait of [...recordingWaits.values()]) if (wait.board === board.id) wait.done({ error: gone });
	for (const [id, request] of sends) if (request.board === board.id) sends.delete(id);
	for (const [id, answer] of late) if (answer.board === board.id) late.delete(id);
	const open = [...(clients.get(board.id) ?? [])];
	clients.delete(board.id);
	shownClaude.delete(board.id);
	for (const client of open) {
		client.send("forgotten", {});
		client.close();
	}
};

/** Deletes a board and everything kept for it alone: its marks, its frames, a file dropped on it, a scratch canvas. */
const dropBoard = (board) => {
	letPagesGo(board);
	for (const mark of [...marks.values()]) {
		if (mark.board !== board.id) continue;
		marks.delete(mark.id);
		if (mark.frame) removeQuietly(mark.frame);
	}
	for (const entry of board.history ?? []) if (entry.frame) removeQuietly(entry.frame);
	if (board.uploaded && board.file) removeQuietly(board.file);
	if (board.kind === "canvas" && board.scratch && board.file) removeQuietly(board.file);
	for (const version of board.versions ?? []) removeQuietly(version.file);
	for (const recording of board.recordings ?? []) dropRecording(recording.id);
	removeQuietly(join(HOME, "cache", `${board.id}-strip.jpg`));
	unwatchPage(board);
	unwatchCanvas(board);
	stopLive(board);
	for (const cache of [mediaCache, canvasCache, diffStamps, lastScene, guards, served]) cache.delete(board.id);
	boards.delete(board.id);
	dirty.add(board.id);
};

/**
 * What's kept: boards seen in the last RETENTION_DAYS, at most MAX_BOARDS of them, and always those open or with
 * marks waiting; canvases until they're forgotten, but for a scratch one left empty a day. Then the frames and cache
 * nothing points at any more.
 */
const prune = () => {
	const now = Date.now();
	const holding = new Set([...marks.values()].filter((mark) => isWaiting(mark, now)).map((mark) => mark.board));
	// A scratch canvas nobody drew on goes after a day: it holds nothing, and another is a click away.
	const marked = new Set([...marks.values()].map((mark) => mark.board));
	for (const board of [...boards.values()]) if (now - (board.lastSeenAt ?? 0) > DAY_MS && isEmptyScratch(board, marked)) dropBoard(board);
	const keep = (board) => board.kind === "canvas" || holding.has(board.id) || isConnected(board.id);
	const old = [...boards.values()].filter((board) => !keep(board) && now - (board.lastSeenAt ?? 0) > RETENTION_DAYS * DAY_MS);
	for (const board of old) dropBoard(board);
	const rest = [...boards.values()].filter((board) => board.kind !== "canvas").sort((a, b) => b.lastSeenAt - a.lastSeenAt);
	for (const board of rest.slice(MAX_BOARDS)) if (!keep(board)) dropBoard(board);
	const frames = new Set([
		...[...marks.values()].map((mark) => mark.frame).filter(Boolean),
		...[...boards.values()].flatMap((board) => (board.history ?? []).map((entry) => entry.frame)).filter(Boolean),
	]);
	const sweep = (name, kept) => {
		const dir = join(HOME, name);
		if (!existsSync(dir)) return;
		for (const file of readdirSync(dir)) {
			const path = join(dir, file);
			if (!kept(path, file)) removeQuietly(path);
		}
	};
	sweep("frames", (path, file) => frames.has(path) || !/\.(jpg|png)$/.test(file) || /^b_/.test(file) && now - statSync(path).mtimeMs < 7 * DAY_MS);
	sweep("cache", (_path, file) => boards.has(file.split("-strip")[0]));
	const recorded = new Set([...boards.values()].flatMap((board) => (board.recordings ?? []).map((recording) => recording.id)));
	sweep("recordings", (_path, file) => recorded.has(file.split(/[-.]/)[0]));
	sweep("uploads", (path) => [...boards.values()].some((board) => board.file === path));
	sweep("pages", (path) => [...boards.values()].some((board) => board.versions?.some((version) => version.file === path)));
};

/**
 * What changed is written on the way out. Taken up once the hub owns its port: one that never did (another hub has
 * it) leaves without writing to the data folder they'd share.
 */
const flushOnExit = () => {
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
		process.on(signal, () => {
			if (homeAlive()) {
				seenOpen();
				flush();
			}
			process.exit(0);
		});
	}
	process.on("exit", () => {
		if (saveTimer && homeAlive()) flush();
	});
};

/**
 * Boards a page has open as the hub stops were seen then: the next hub prunes before its pages are back, and a page
 * left open (an empty canvas, say) isn't one nobody opens.
 */
const seenOpen = () => {
	const now = Date.now();
	for (const [id, open] of clients) {
		const board = boards.get(id);
		if (!board || !open.size) continue;
		board.lastSeenAt = now;
		dirty.add(id);
	}
};

// --- History: the marks a board had, kept in words once they're cleared --------------------------------------

/** A mark as its history keeps it: what it said and when, not where the ink was. */
const archive = (mark, by) => {
	const board = boards.get(mark.board);
	if (!board) return;
	board.history ??= [];
	board.history.push({
		id: mark.id,
		n: mark.n,
		author: mark.author,
		kind: mark.kind,
		reading: mark.reading,
		context: mark.context,
		note: mark.note || undefined,
		details: mark.details,
		covers: mark.covers,
		time: mark.time,
		frame: mark.frame,
		// A strip of a recording's frames is how its picture reads: Undo puts the two back together.
		strip: mark.frame ? mark.strip : undefined,
		status: mark.status,
		createdAt: mark.createdAt,
		sentAt: mark.sentAt,
		readAt: mark.readAt,
		answer: mark.answer || undefined,
		clearedAt: Date.now(),
		clearedBy: by,
	});
	if (board.history.length > HISTORY_PER_BOARD) {
		for (const gone of board.history.splice(0, board.history.length - HISTORY_PER_BOARD)) if (gone.frame) removeQuietly(gone.frame);
	}
	save(board);
};

/**
 * A mark put back (Undo) leaves its history. Answers the entry it left, which holds what the hub kept of it (its
 * picture, when it went to Claude), or null when it had none.
 */
const unarchive = (board, id) => {
	const entry = board.history?.find((one) => one.id === id);
	if (!entry) return null;
	board.history = board.history.filter((one) => one.id !== id);
	save(board);
	return entry;
};

const ago = (time) => {
	const minutes = Math.round((Date.now() - time) / 60_000);
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes} min ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 48) return `${hours} h ago`;
	return new Date(time).toISOString().slice(0, 10);
};

/**
 * A board's history in words, newest first, for Claude: what was marked, what came of it, and when. The page's
 * words are each on one line of their own entry, so none can pass for another entry, and in the page's own terms (see
 * markForClaude).
 */
const historyText = (board, { limit = 40 } = {}) => {
	const entries = [...(board.history ?? [])].reverse().slice(0, limit);
	const title = flat(board.title, 140);
	if (!entries.length) return `No earlier marks on ${title}.`;
	const lines = [`Earlier marks on "${title}" (${flat(board.page ?? board.file ?? board.id, 300)}), newest first:`];
	for (const kept of entries) {
		const entry = markForClaude(kept, board);
		const who = entry.author === "claude" ? "Claude " : "";
		const fates = { claude: "cleared by Claude", person: "cleared by the person", sent: null };
		const fate = entry.answer ? `resolved by Claude: "${flat(entry.answer, 200)}"` : entry.clearedBy in fates ? fates[entry.clearedBy] : "let go";
		// A mark Claude read with marks reached it as surely as one sent with a message.
		const went = entry.author === "person" ? (entry.sentAt || entry.readAt ? "went to Claude" : "never sent") : "drawn";
		const said = entry.note ? ` — "${flat(entry.note, 200)}"` : "";
		lines.push(`- ${ago(entry.clearedAt)}: ${who}${flat(entry.reading, 600)}${said} (${[went, fate].filter(Boolean).join(", ")})`);
	}
	if ((board.history?.length ?? 0) > limit) lines.push(`- and ${board.history.length - limit} older`);
	return lines.join("\n");
};

// --- Projects: which session a board's marks go to ----------------------------------------------------------

const rootCache = new Map();
/** The git checkout a folder is in (a worktree is one of its own), or null outside git. */
const gitRoot = (dir) => {
	if (rootCache.has(dir)) return rootCache.get(dir);
	let root = null;
	for (let current = dir; ; current = dirname(current)) {
		if (existsSync(join(current, ".git"))) {
			root = current;
			break;
		}
		if (dirname(current) === current) break;
	}
	rootCache.set(dir, root);
	return root;
};

/**
 * Whether a board belongs to the project a session runs in.
 * - Inside git a project is its checkout: a session anywhere in it gets the marks of boards opened anywhere in
 *   it, and a worktree is a project of its own.
 * - Outside git, a session gets the marks of boards opened in its folder or one above it, but never in the
 *   home folder or the root, which hold every project.
 */
const sameProject = (boardCwd, cwd) => {
	if (!boardCwd || !cwd) return false;
	if (boardCwd === cwd) return true;
	const boardRoot = gitRoot(boardCwd);
	const sessionRoot = gitRoot(cwd);
	if (boardRoot || sessionRoot) return boardRoot === sessionRoot;
	return cwd.startsWith(boardCwd + sep) && boardCwd !== HOME_DIR && boardCwd !== sep;
};

const boardsFor = (cwd) => (cwd ? [...boards.values()].filter((board) => sameProject(board.cwd, cwd)) : []);

/** A listener's entry, by its folder and its session (none from a client that doesn't say which it is). */
const listenerKey = (cwd, session) => `${cwd}\u0000${session}`;

/** The sessions polling now: each one's folder, whether Claude works there, and since when it has listened. */
const listeningNow = () => [...listeners.values()].filter((seen) => Date.now() - seen.at < LISTENING_MS);

const listenersFor = (board) => listeningNow().filter((seen) => sameProject(board.cwd, seen.cwd));

/**
 * What a board's page shows of Claude: whether a session is listening for its project, and working, and whether the
 * board is in a project at all (one that isn't reaches no session until it is). A project works while any of its
 * sessions does, and listens while any of them does.
 */
const claudeOf = (board) => {
	const seen = listenersFor(board);
	return { listening: seen.length > 0, working: seen.some((one) => one.working), noProject: !board.cwd };
};

/** What each board's pages were last told of Claude, so they hear when it changes, and when a session goes. */
const shownClaude = new Map();
const syncClaude = (boardIds = [...clients.keys()]) => {
	for (const boardId of boardIds) {
		const board = boards.get(boardId);
		if (!board || !isConnected(boardId)) continue;
		const state = claudeOf(board);
		const key = JSON.stringify(state);
		if (shownClaude.get(boardId) === key) continue;
		shownClaude.set(boardId, key);
		emit(boardId, "claude", state);
	}
};
setInterval(() => syncClaude(), 2_000).unref();

/** The project a page means when it names none: the one with a session listening, when there's only one. */
const activeCwd = () => {
	const recent = listeningNow().map((seen) => seen.cwd);
	const projects = new Set(recent.map((cwd) => gitRoot(cwd) ?? cwd));
	return projects.size === 1 ? recent[0] : null;
};

/**
 * The projects a session listens in now, one each (a checkout, or a folder outside git), by name: what the home page
 * offers a board it starts. Two of one name are told apart by the folder they're in.
 */
const liveProjects = () => {
	const found = new Map();
	for (const { cwd } of listeningNow()) {
		const root = gitRoot(cwd) ?? cwd;
		if (!found.has(root)) found.set(root, { cwd, root, base: basename(root) || root });
	}
	const projects = [...found.values()];
	return projects
		.map(({ cwd, root, base }) => ({ cwd, root, name: projects.filter((other) => other.base === base).length > 1 ? `${basename(dirname(root)) || sep}/${base}` : base }))
		.sort((a, b) => a.name.localeCompare(b.name));
};

/**
 * The project a hub page names for a board (the home page's choice): taken only while a session listens there, in that
 * folder or in the same checkout. Null otherwise.
 */
const listeningCwd = (cwd) => {
	if (typeof cwd !== "string" || !isAbsolute(cwd) || cwd.length > 4096) return null;
	const wanted = resolve(cwd);
	const recent = listeningNow().map((seen) => seen.cwd);
	if (recent.includes(wanted)) return wanted;
	const root = gitRoot(wanted);
	return root && recent.some((one) => gitRoot(one) === root) ? wanted : null;
};

/** A board with no project gets one: its marks go to that project's sessions from now on. */
const giveProject = (board, cwd) => {
	board.cwd = cwd;
	board.key = boardKey(board);
	save(board);
};

/**
 * Boards a page started (the home page's demo, canvas or a dropped file) with no project, because no session or
 * several listened then, join the project that listens once it's the only one, while nothing is marked on them: marks
 * never land in a project the person didn't choose. It has to have listened alone a while: sessions starting together
 * (after a restart, or a laptop waking) poll a moment apart. `seen` is the polling session's entry. Answers the boards
 * that joined.
 */
const adoptOrphans = (seen) => {
	if (!activeCwd() || !seen || Date.now() - (seen.since ?? seen.at) < LISTENING_MS) return [];
	const orphans = [...boards.values()].filter((board) => !board.cwd && board.fromPage && ["demo", "canvas", "media"].includes(board.kind));
	if (!orphans.length) return [];
	const marked = new Set([...marks.values()].map((mark) => mark.board));
	const adopted = orphans.filter((board) => !marked.has(board.id));
	for (const board of adopted) giveProject(board, seen.cwd);
	return adopted;
};

// --- Boards -------------------------------------------------------------------------------------------------

const MEDIA_TYPES = {
	".mp4": "video/mp4",
	".m4v": "video/mp4",
	".mov": "video/quicktime",
	".webm": "video/webm",
	".mp3": "audio/mpeg",
	".m4a": "audio/mp4",
	".wav": "audio/wav",
	".aac": "audio/aac",
	".ogg": "audio/ogg",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
	// A fragment shader: drawn in the viewer, its time on the timeline.
	".frag": "text/x-glsl",
	".glsl": "text/x-glsl",
	".fsh": "text/x-glsl",
	// A 3D model: shown in the 3D view, turned round, its parts named.
	".glb": "model/gltf-binary",
	".gltf": "model/gltf+json",
	".obj": "model/obj",
	".stl": "model/stl",
};
/** What a dropped file may be, in words, said when it's something else: by the hub, and by its home page before sending one. */
const DROP_TYPES = "ContextPen opens video, sound, pictures, shaders and 3D models (.glb).";
const isModel = (board) => String(board?.mediaType ?? "").startsWith("model/");
/** Where a media board's file is, for the end of its outline: an edit's own file and its render, or the file itself. */
const mediaFileLines = (board) => {
	if (board.timeline?.path) return `Edit: ${board.timeline.path}\nRender: ${board.file}`;
	return `File: ${board.file}${board.uploaded ? " (dropped on a page; ContextPen keeps it)" : ""}`;
};
/** The files a model may load from beside it: a glTF's buffers and textures, an OBJ's materials. */
const MODEL_PARTS = {
	".bin": "application/octet-stream",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".ktx2": "image/ktx2",
	".mtl": "text/plain; charset=utf-8",
	".glb": "model/gltf-binary",
	".gltf": "model/gltf+json",
	".obj": "text/plain; charset=utf-8",
	".stl": "model/stl",
};
const SHADER_TYPE = "text/x-glsl";
const MAX_SHADER = 1024 * 1024;
/** A shader's source: read within a megabyte, and empty when the file's gone. */
const readShader = (board) => {
	if (!existsSync(board.file)) return "";
	if (statSync(board.file).size > MAX_SHADER) throw new HttpError(413, "A shader over a megabyte isn't read.");
	return readFileSync(board.file, "utf8");
};
const isShader = (board) => board?.mediaType === SHADER_TYPE;

/**
 * How long a shader runs and how big it draws, from comments at its top: `// duration: 12` (seconds) and
 * `// size: 1080x1920`. Ten seconds at 1280×720 without them.
 */
const shaderInfo = (source) => {
	const head = source.slice(0, 4_000);
	const duration = Number(/\/\/\s*duration:\s*([\d.]+)/i.exec(head)?.[1]);
	const size = /\/\/\s*size:\s*(\d+)\s*[x×]\s*(\d+)/i.exec(head);
	const width = size ? Math.min(4096, Math.max(16, Number(size[1]))) : 1280;
	const height = size ? Math.min(4096, Math.max(16, Number(size[2]))) : 720;
	return {
		duration: Number.isFinite(duration) && duration > 0 ? Math.min(duration, 3600) : 10,
		width,
		height,
		fps: 60,
		video: true,
		audio: false,
		shader: true,
	};
};

/**
 * A file of a folder, as it really is: a link that leads out of the folder, or into a hidden one, isn't the
 * folder's. Null when it isn't; the real path when it is.
 */
const withinFolder = (folder, file) => {
	try {
		const home = realpathSync(folder);
		const real = realpathSync(file);
		if (!real.startsWith(home + sep)) return null;
		if (relative(home, real).split(sep).some((part) => part.startsWith("."))) return null;
		return statSync(real).isFile() ? real : null;
	} catch {
		return null;
	}
};

const isWebAddress = (value) => typeof value === "string" && /^https?:\/\/[^\s]+$/i.test(value);

/** What a page's folder may serve: the page itself and what it loads, and nothing else on the disk. */
const PAGE_TYPES = {
	".html": "text/html; charset=utf-8",
	".htm": "text/html; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".json": "application/json",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".avif": "image/avif",
	".ico": "image/x-icon",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".ttf": "font/ttf",
	".otf": "font/otf",
	".mp4": "video/mp4",
	".webm": "video/webm",
	".mp3": "audio/mpeg",
	".m4a": "audio/mp4",
	".wav": "audio/wav",
	".txt": "text/plain; charset=utf-8",
	".csv": "text/csv; charset=utf-8",
};

const isPageFile = (path) => /\.html?$/i.test(path);

/** A folder's own page, as a static server has it (about/ is about/index.html); null for anything else. */
const folderIndex = (path) => {
	try {
		return statSync(path).isDirectory() && existsSync(join(path, "index.html")) ? join(path, "index.html") : null;
	} catch {
		return null;
	}
};

/** The named characters a page's title is likely to hold; any other name stays as it's written. */
const ENTITIES = {
	amp: "&",
	AMP: "&",
	lt: "<",
	LT: "<",
	gt: ">",
	GT: ">",
	quot: '"',
	QUOT: '"',
	apos: "'",
	nbsp: "\u00a0",
	middot: "·",
	bull: "•",
	ndash: "–",
	mdash: "—",
	hellip: "…",
	lsquo: "‘",
	rsquo: "’",
	sbquo: "‚",
	ldquo: "“",
	rdquo: "”",
	bdquo: "„",
	laquo: "«",
	raquo: "»",
	lsaquo: "‹",
	rsaquo: "›",
	copy: "©",
	reg: "®",
	trade: "™",
	times: "×",
	deg: "°",
	rarr: "→",
	larr: "←",
	euro: "€",
	pound: "£",
	yen: "¥",
	cent: "¢",
	sect: "§",
	para: "¶",
	shy: "",
};

/** A title's character references read once each, as a browser reads them: by name, or by number in decimal or hex. */
const decodeEntities = (text) =>
	text.replace(/&(?:#(\d{1,8})|#[xX]([0-9a-fA-F]{1,7})|([a-zA-Z][a-zA-Z0-9]{1,31}));/g, (entity, decimal, hex, name) => {
		if (name) return Object.hasOwn(ENTITIES, name) ? ENTITIES[name] : entity;
		const code = decimal ? Number(decimal) : parseInt(hex, 16);
		// What no character is (nothing, past Unicode, half of a pair) reads as the replacement character, as it does there.
		return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? "\ufffd" : String.fromCodePoint(code);
	});

/** A page's own title, from its <title>, with its character references read and its spaces (no-break ones too) as one. */
const titleOfPage = (file) => {
	try {
		const found = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(readFileSync(file, "utf8").slice(0, 65_536))?.[1] ?? "";
		return (
			decodeEntities(found.replace(/<[^>]*>/g, ""))
				// Control characters a number may name aren't words: they read as the space they take.
				.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
				.replace(/\s+/g, " ")
				.trim() || null
		);
	} catch {
		return null;
	}
};

const openUrlOf = (board) => {
	if (board.kind === "demo") return `${ORIGIN}/demo?board=${board.id}`;
	if (board.kind === "media") return `${ORIGIN}/${isModel(board) ? "model" : "view"}?board=${board.id}`;
	if (board.kind === "canvas") return `${ORIGIN}/canvas?board=${board.id}`;
	if (board.kind === "web" && board.proxied) return `${ORIGIN}/proxy?board=${board.id}`;
	if (board.kind === "web" && board.live && board.livePort) {
		const page = new URL(board.page);
		return `${liveOrigin(board)}${page.pathname}${page.search}${page.hash}`;
	}
	if (board.kind === "page") return `${pageOrigin()}/p/${board.id}/${pagePathOf(board)}`;
	return isWebAddress(board.page) ? board.page : null;
};

/**
 * The folder a page board serves: its own file's, or, for a page gone to from another page of a folder, that page's
 * folder (`root`), so the links in it and what it loads resolve as they do on the disk.
 */
const folderOf = (board) => board.root ?? dirname(board.file);
/** Where a page board's file is under the folder it serves, as its address says it. */
const pagePathOf = (board) => relative(folderOf(board), board.file).split(sep).map(encodeURIComponent).join("/");

/** A web address as one page: without its #fragment, its host in lower case. */
const pageKey = (address) => {
	try {
		const url = new URL(address);
		url.hash = "";
		return url.toString();
	} catch {
		return address;
	}
};

/** A file as one file, whatever path named it. */
const fileKey = (path) => {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
};

/** What makes a board the same one when it's opened again: its kind, what it shows, and its project. */
const boardKey = (board) => {
	const project = board.cwd ? (gitRoot(board.cwd) ?? board.cwd) : "";
	if (board.kind === "demo") return `demo|${project}`;
	if (board.kind === "web") return `web|${pageKey(board.page)}|${project}|${board.live ? "live" : board.proxied ? "proxy" : "page"}`;
	if (board.kind === "media" && !board.uploaded) return `media|${fileKey(board.timeline?.path ?? board.file)}|${project}`;
	if (board.kind === "page") return `page|${fileKey(board.file)}|${project}`;
	return null;
};

/** A board as pages and Claude's side see it: what it is and where to open it, not its history or snapshots. */
const publicBoard = (board) => {
	const { history, canvas, key: _key, versions, secret: _secret, opener: _opener, cookies: _cookies, fromPage: _fromPage, ...rest } = board;
	return {
		...rest,
		...(versions ? { versions: publicVersions(board) } : {}),
		...(canvas ? { canvas: { view: canvas.view } } : {}),
		history: history?.length ?? 0,
		open: openUrlOf(board),
		connected: isConnected(board.id),
		/** How many pages have it open. */
		pages: clients.get(board.id)?.size ?? 0,
		hasTimeline: Boolean(board.timeline),
	};
};

/**
 * A board as a page sees it: what it shows, without where it lives on this machine, and whether it's in a project at
 * all (with none, its marks reach no session until it's given one).
 */
const pageBoard = (board) => {
	const { cwd: _cwd, file, page, root: _root, ...rest } = publicBoard(board);
	return {
		...rest,
		name: file ? basename(file) : undefined,
		...(isWebAddress(page) ? { page } : {}),
		madeBy: board.opener ? "page" : "claude",
		send: sendWayOf(board),
		noProject: !board.cwd,
	};
};
/** A board for whoever asked: all of it for Claude's side, what it shows for a page. */
const boardFor = (req, board) => (isPageRequest(req) ? pageBoard(board) : publicBoard(board));

/**
 * A board for something to mark: "demo" (the sample page), a web address (shown through the hub with the kit
 * added), a media file (shown in the viewer), or an edit: a `*.timeline.json`, or a video-kit edit
 * (edit/<name>.edl.json), shown in the viewer with its tracks under the timeline. Files can only be named from
 * Claude's side, never by a page, so a page can't have the hub serve a file off the disk.
 */
const createBoard = async ({ target, cwd = null, title = null, fromPage = false, file = null, live = true, scripts = false }) => {
	const now = Date.now();
	const board = { id: newId("b"), cwd, createdAt: now, lastSeenAt: now, seq: 0 };
	if (target === "canvas" || /\.excalidraw$/i.test(String(target))) {
		// A canvas: an Excalidraw file Claude names in the project, or a scratch one the hub keeps.
		const named = target === "canvas" ? file : target;
		if (named && fromPage) throw new HttpError(403, "A page can't open files.");
		const given = typeof title === "string" && title.trim() ? title.replace(/\s+/g, " ").trim().slice(0, 140) : null;
		// A scratch canvas asked for while an empty one of the project's waits unopened: that one, rather than another
		// empty row in the list. It's named for now, unless it was given a name.
		const empty = named ? null : emptyScratchFor(cwd, now);
		if (empty) {
			if (given) empty.title = given;
			else if (isScratchTitle(empty.title)) empty.title = scratchTitle(now);
			if (fromPage) empty.fromPage = true;
			touch(empty);
			return empty;
		}
		const path = named ? resolve(cwd ?? process.cwd(), String(named)) : join(dirOf("canvases"), `${board.id}.excalidraw`);
		if (!/\.excalidraw$/i.test(path)) throw new HttpError(400, "A canvas file ends in .excalidraw.");
		const open = [...boards.values()].find((one) => one.kind === "canvas" && one.file === path);
		if (open) {
			if (given) open.title = given;
			touch(open);
			return open;
		}
		if (!existsSync(path)) {
			if (!existsSync(dirname(path))) makeCanvasFolder(dirname(path), cwd);
			writeCanvas({ file: path }, { elements: [], appState: {}, files: {} });
		}
		const scene = readCanvas({ file: path, id: board.id });
		if (!scene) throw new HttpError(400, `${path} isn't an Excalidraw canvas.`);
		Object.assign(board, {
			kind: "canvas",
			title: given ?? (named ? basename(path, extname(path)).slice(0, 140) : scratchTitle(now)),
			file: path,
			page: path,
			scratch: !named,
			canvas: { counters: {}, seen: snapshotOf(scene), view: null },
			// Started on a page (the home page's New canvas): it may join a project later (adoptOrphans).
			...(fromPage ? { fromPage: true } : {}),
		});
	} else if (target === "demo") {
		Object.assign(board, { kind: "demo", title: title ?? "Rhythmery Dance Studio", page: `${ORIGIN}/demo`, ...(fromPage ? { fromPage: true } : {}) });
	} else if (isWebAddress(target)) {
		let url = new URL(target);
		// An address ContextPen gave out, said back to it (Claude opening what it was shown): the board shown there, or
		// what that board shows, never another proxy stacked on ContextPen's own.
		const shown = fromPage ? null : shownAt(url);
		if (shown?.board) {
			touch(shown.board);
			return shown.board;
		}
		if (shown?.file) return createBoard({ target: shown.file, cwd, title });
		if (shown?.address) {
			url = shown.address;
			// A site elsewhere runs live, as the person asked when it was first opened.
			if (shown.remote) scripts = true;
		} else if (!fromPage && isLoopbackAddress(url) && isOwnPort(portOf(url))) {
			throw new HttpError(404, `${url.origin} is ContextPen's own address, and shows no board there: open the page, file or canvas itself.`);
		}
		// A dev server on this machine runs live, its scripts and all; another site is shown without its scripts,
		// unless the person asked for them (a site they trust): then it runs live too, on a port of its own, from
		// where its address lands.
		const liveDev = live !== false && !fromPage && isLocalDevAddress(url.toString());
		const trusted = scripts === true && !fromPage && !liveDev;
		if (trusted) url = await landingOf(url);
		Object.assign(board, {
			kind: "web",
			title: (title ?? url.host).slice(0, 140),
			page: url.toString(),
			proxied: !fromPage && !liveDev && !trusted,
			...(liveDev || trusted ? { live: true } : {}),
			...(trusted ? { remote: true } : {}),
		});
	} else {
		if (fromPage) throw new HttpError(403, "A page can't open files.");
		let file = resolve(cwd ?? process.cwd(), String(target));
		// A folder with an index.html is that page.
		file = folderIndex(file) ?? file;
		if (!existsSync(file) || !statSync(file).isFile()) throw new HttpError(404, `No file at ${file}`);
		if (isPageFile(file)) {
			// A page Claude made: shown as it is, its scripts running, on the page port, with the kit added.
			Object.assign(board, { kind: "page", title: (title ?? titleOfPage(file) ?? basename(file)).slice(0, 140), file, page: file });
		} else {
			let timeline = null;
			if (file.endsWith(".timeline.json") || isVideoKitEdit(file)) {
				const source = { kind: isVideoKitEdit(file) ? "video-kit" : "contextpen", path: file };
				try {
					const read = await loadTimeline(source);
					file = timelineMedia(source, read);
					timeline = { source, title: read.title };
				} catch (error) {
					throw new HttpError(400, `Couldn't read that edit: ${error.message}`);
				}
				if (!existsSync(file)) throw new HttpError(404, `The edit's media isn't there yet: ${file}`);
			}
			const mediaType = MEDIA_TYPES[extname(file).toLowerCase()];
			if (!mediaType) throw new HttpError(400, `ContextPen opens pages, video, audio, pictures, edits, shaders and 3D models, not ${extname(file)}`);
			Object.assign(board, {
				kind: "media",
				title: String(title ?? timeline?.title ?? basename(file)).slice(0, 140),
				file,
				mediaType,
				page: file,
				...(timeline ? { timeline: timeline.source } : {}),
			});
		}
	}
	// The same thing opened again in the same project is the same board: its marks and history are there.
	board.key = boardKey(board);
	const known = board.key
		? [...boards.values()].filter((one) => one.key === board.key).sort((a, b) => (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0))[0]
		: null;
	if (known) {
		if (title && (board.kind === "web" || board.kind === "page" || board.kind === "media")) known.title = board.title;
		if (board.kind === "web") {
			known.proxied = board.proxied;
			if (board.live) known.live = true;
		}
		if (board.timeline) known.timeline = board.timeline;
		// An edit opened again may name another render: the board shows that one now, under the edit's title unless
		// one was given, its open viewers load it, and nothing of the last one (its length, waveform, filmstrip) stays.
		if (board.kind === "media" && (board.file !== known.file || board.mediaType !== known.mediaType)) {
			Object.assign(known, { file: board.file, mediaType: board.mediaType, page: board.page });
			if (!title) known.title = board.title;
			forgetMedia(known);
			emit(known.id, "reload", {});
		}
		if (known.live) await startLive(known);
		// A page opened again is a page Claude changed: whoever has it open sees the new one.
		if (board.kind === "page") emit(known.id, "reload", {});
		touch(known);
		return known;
	}
	board.history = [];
	boards.set(board.id, board);
	if (board.live) await startLive(board);
	save(board);
	return board;
};

/**
 * Another page of a page board's folder, gone to from one of its pages (about.html, docs/index.html): a board of its
 * own, in the same project and serving the same folder, so its links and what it loads resolve as they do on the disk.
 * The hub makes it on its own say, for a folder Claude opened, but only as the person goes there from the folder's own
 * pages or by its address, never on another site's link: null then.
 */
const folderPage = (parent, file, req) => {
	const key = boardKey({ kind: "page", file, cwd: parent.cwd });
	const known = [...boards.values()].filter((one) => one.key === key).sort((a, b) => (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0))[0];
	if (known) return known;
	if (req.headers["sec-fetch-site"] === "cross-site") return null;
	const now = Date.now();
	const board = {
		id: newId("b"),
		cwd: parent.cwd ?? null,
		createdAt: now,
		lastSeenAt: now,
		seq: 0,
		kind: "page",
		title: (titleOfPage(file) ?? basename(file)).slice(0, 140),
		file,
		page: file,
		root: folderOf(parent),
		history: [],
	};
	board.key = boardKey(board);
	boards.set(board.id, board);
	save(board);
	return board;
};

/** Where a site's address lands after its redirects (example.com → www.…), so the page it shows names its own origin. */
const landingOf = async (url) => {
	const answer = await fetch(url, { headers: { accept: "text/html", "user-agent": "Mozilla/5.0 (ContextPen)" }, signal: AbortSignal.timeout(10_000) }).catch(() => null);
	await answer?.body?.cancel().catch(() => {});
	const landed = answer?.url ? new URL(answer.url) : url;
	// A dev server here, or one of ContextPen's own ports (the hub's, the page port, a live board's).
	if (isLocalDevAddress(landed.toString()) || (isLoopbackAddress(landed) && isOwnPort(portOf(landed)))) throw new HttpError(400, "That address leads back to this machine.");
	return landed;
};

/** A file dropped on a page, kept in the data folder's uploads and opened in the viewer, in the dropping board's project. */
const receiveUpload = (req, { name, cwd }) =>
	new Promise((resolveUpload, reject) => {
		const clean = basename(String(name ?? "dropped")).replace(/[^\w.\- ()]+/g, "_").slice(-120) || "dropped";
		const mediaType = MEDIA_TYPES[extname(clean).toLowerCase()];
		if (!mediaType) return reject(new HttpError(400, DROP_TYPES));
		const declared = Number(req.headers["content-length"] ?? 0);
		if (declared > MAX_UPLOAD) return reject(new HttpError(413, "That file is too big to drop here."));
		// Dropped files share a bound: past it, the oldest go first (forget their boards), or nothing more is taken.
		if (uploadsSize() + declared > MAX_UPLOADS) return reject(new HttpError(507, "ContextPen holds as many dropped files as it can: forget some boards first."));
		const id = newId("b");
		const file = join(dirOf("uploads"), `${id}-${clean}`);
		const out = createWriteStream(file);
		let size = 0;
		let failed = false;
		const fail = (error) => {
			if (failed) return;
			failed = true;
			req.unpipe(out);
			out.destroy();
			removeQuietly(file);
			reject(error);
		};
		req.on("data", (chunk) => {
			size += chunk.length;
			// Too big: stop keeping it, but let the rest arrive, so the page hears why rather than a cut line.
			if (size > MAX_UPLOAD) {
				fail(new HttpError(413, "That file is too big to drop here."));
				req.resume();
			}
		});
		req.on("error", fail);
		req.on("close", () => {
			if (!req.complete) fail(new HttpError(400, "The upload stopped."));
		});
		out.on("error", fail);
		out.on("finish", () => {
			if (failed) return;
			if (size === 0) return fail(new HttpError(400, "That file was empty."));
			const now = Date.now();
			const board = { id, cwd, createdAt: now, lastSeenAt: now, seq: 0, kind: "media", title: clean, file, mediaType, page: file, uploaded: true, fromPage: true, history: [] };
			boards.set(id, board);
			save(board);
			resolveUpload(board);
		});
		req.pipe(out);
	});

// --- Canvases: Excalidraw files, read as words, with what the person changed since Claude looked -----------------

/** A canvas file as the hub last read it, by board, so reading it often costs one stat. */
const canvasCache = new Map();
/** The time of each canvas file's last write by the hub, so its watcher tells the hub's writes from others'. */
const ownWrites = new Map();
/**
 * Each canvas as the hub last knew its file to be, by board (a snapshot of it as written, or as read when its watch
 * began): what a change made outside (Claude's Edit, git, another editor) is told apart by.
 */
const lastScene = new Map();

const readCanvas = (board) => {
	let stamp;
	try {
		stamp = statSync(board.file).mtimeMs;
	} catch {
		return null;
	}
	const cached = board.id ? canvasCache.get(board.id) : null;
	if (cached && cached.stamp === stamp) return cached.scene;
	try {
		const raw = JSON.parse(readFileSync(board.file, "utf8"));
		if (!raw || typeof raw !== "object" || !Array.isArray(raw.elements ?? [])) return null;
		const scene = { elements: raw.elements ?? [], appState: raw.appState ?? {}, files: raw.files ?? {} };
		if (board.id) canvasCache.set(board.id, { stamp, scene });
		return scene;
	} catch {
		return null;
	}
};

/** A canvas as its file keeps it: its live elements, the background and grid, and the pictures still used. */
const keptOf = (scene) => {
	const elements = (scene.elements ?? []).filter((element) => element && !element.isDeleted);
	const used = new Set(elements.map((element) => element.fileId).filter(Boolean));
	return {
		elements,
		appState: {
			gridSize: scene.appState?.gridSize ?? 20,
			viewBackgroundColor: scene.appState?.viewBackgroundColor ?? "#ffffff",
		},
		files: Object.fromEntries(Object.entries(scene.files ?? {}).filter(([id]) => used.has(id))),
	};
};

/**
 * The ids of the pictures a canvas's file holds once it's written: what a page is told with every scene, so it never
 * takes a picture for saved that a save dropped (deleted, then brought back with Undo, it has to come again).
 */
const heldOf = (scene) => Object.keys(keptOf(scene).files);

/** A value as JSON with every record's keys in order: two scenes that say the same thing read the same. */
const canonical = (value) =>
	JSON.stringify(value, (_key, item) => (item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : item));

/** Each element's id and version, in order: a change to a canvas shows here first, at little cost. */
const versionsOf = (elements) => elements.map((element) => `${element.id}:${element.version}`).join(",");

/**
 * Whether a canvas's file already holds a scene as it would be written: then writing it again changes nothing but the
 * file's time. Only a save naming the elements and versions the file has is compared whole.
 */
const holdsScene = (board, scene) => {
	const there = readCanvas(board);
	if (!there) return false;
	const [kept, given] = [keptOf(there), keptOf(scene)];
	return versionsOf(kept.elements) === versionsOf(given.elements) && canonical(kept) === canonical(given);
};

/** Writes a canvas as Excalidraw does: live elements, the background and grid, and the pictures still used. */
const writeCanvas = (board, scene) => {
	const { elements, appState, files } = keptOf(scene);
	const temp = `${board.file}.${process.pid}.tmp`;
	writeFileSync(temp, JSON.stringify({ type: "excalidraw", version: 2, source: "contextpen", elements, appState, files }, null, "\t"));
	renameSync(temp, board.file);
	const stamp = statSync(board.file).mtimeMs;
	ownWrites.set(board.file, stamp);
	if (board.id) {
		canvasCache.set(board.id, { stamp, scene: { elements, appState, files } });
		lastScene.set(board.id, snapshotOf({ elements }));
	}
};

/** A scratch canvas's name until it's given one: when it was started, so a list of them tells them apart. */
const scratchTitle = (time) => {
	const date = new Date(time);
	return `Canvas · ${date.toLocaleDateString("en-GB", { day: "numeric", month: "short" })} ${date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`;
};
/** Whether a canvas still has the name it was started with (a date, or plain "Canvas" from before), not one it was given. */
const isScratchTitle = (title) => title === "Canvas" || /^Canvas · \d{1,2} \S+ \d{1,2}:\d{2}$/.test(String(title ?? ""));

/** How long a scratch canvas just handed out is left alone: `open canvas` twice in a row means two canvases. */
const REUSE_AFTER_MS = 60_000;

/**
 * Whether a scratch canvas holds nothing: no page on it, nothing drawn, and no marks, history or recordings. `marked`,
 * when given, is the boards with marks on them.
 */
const isEmptyScratch = (board, marked = null) => {
	if (board.kind !== "canvas" || !board.scratch || isConnected(board.id)) return false;
	if (board.history?.length || board.recordings?.length) return false;
	if (marked ? marked.has(board.id) : [...marks.values()].some((mark) => mark.board === board.id)) return false;
	try {
		// A big file has something in it: only a small one is read to see.
		if (statSync(board.file).size > 64 * 1024) return false;
	} catch {
		return false;
	}
	const scene = readCanvas(board);
	return Boolean(scene) && scene.elements.every((element) => !element || element.isDeleted);
};

/** The newest empty scratch canvas of a folder no page has open, if there is one and it wasn't just handed out. */
const emptyScratchFor = (cwd, now = Date.now()) =>
	[...boards.values()]
		.filter((one) => one.kind === "canvas" && one.scratch && (one.cwd ?? null) === (cwd ?? null) && now - (one.lastSeenAt ?? 0) >= REUSE_AFTER_MS)
		.filter((one) => isEmptyScratch(one))
		.sort((a, b) => (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0))[0] ?? null;

/**
 * The folder for a canvas Claude names in one that isn't there yet (plans/x.excalidraw), made inside the project: its
 * checkout, else its folder. Anywhere else, or through a link that leads out of the project, it's refused.
 */
const makeCanvasFolder = (folder, cwd) => {
	const refused = new HttpError(404, `No folder ${folder} to keep the canvas in: ContextPen makes one only inside the project.`);
	if (!cwd) throw refused;
	const root = gitRoot(resolve(cwd)) ?? resolve(cwd);
	// The nearest folder that is there, as it really is.
	let there = folder;
	while (!existsSync(there) && dirname(there) !== there) there = dirname(there);
	try {
		if (!isInside(folder, root) || !isInside(realpathSync(there), realpathSync(root))) throw refused;
	} catch {
		throw refused;
	}
	mkdirSync(folder, { recursive: true });
};

const canvasMarkId = (board) => `m_cv${board.id.slice(2)}`;

/** The most of a selection a canvas's mark names, in its reading and in its words for each. */
const SELECTED_NAMED = 12;

/** A list cut to its first few, with how many more there are: "r1, r2 and 3 more". */
const fewOf = (items, count, joiner = ", ") => `${items.slice(0, count).join(joiner)}${items.length > count ? ` and ${items.length - count} more` : ""}`;

/**
 * What the person selected on a canvas (element ids), by the things themselves (a label's words are the shape they're
 * in): each one's ref, and the canvas's words for it as its changes name things (r3 box "Postgres", r5 arrow r1 → r3).
 */
const selectionOf = (ids, scene, snapshot) => {
	if (!ids.length) return { refs: [], words: [] };
	const live = new Map(scene.elements.filter((element) => element && !element.isDeleted).map((element) => [element.id, element]));
	const chosen = new Set();
	for (const id of ids) {
		const element = live.get(id);
		const thing = element?.containerId && live.has(element.containerId) ? live.get(element.containerId) : element;
		if (thing) chosen.add(thing.id);
	}
	// In the canvas's own order, as their words below are.
	const things = [...live.values()].filter((element) => chosen.has(element.id));
	const refs = things.map((element) => refOf(element) ?? element.id.slice(0, 8));
	// The words a diff gives a thing it finds new: the scene without them, against the scene with them.
	const without = Object.fromEntries(Object.entries(snapshot).filter(([id]) => !chosen.has(id)));
	let words = [];
	try {
		words = diffCanvas(without, snapshot).added;
	} catch {
		// Words that can't be worked out: the refs still say what's selected.
	}
	return { refs, words: words.length ? words : refs };
};

/** A canvas's mark done with as a Send (it reached Claude, or Claude resolved it): what the person does next is new. */
const unask = (mark) => {
	delete mark.asked;
	delete mark.pointedAt;
};

/**
 * The person's changes to a canvas since Claude last looked, as one mark that waits like any other: it goes with
 * their next message, or now with Send. What Claude changed itself doesn't count, nor does the board's own ink.
 * A Send (`note` given, if only "") is a mark whether or not anything changed: the person asked Claude to look, at
 * what they selected then (pointedAt) or at the canvas as it is. It stays asked until it reaches Claude, whatever is
 * put back or selected after.
 */
const diffStamps = new Map();
const refreshCanvasMark = (board, { note } = {}) => {
	if (board.kind !== "canvas") return null;
	const scene = readCanvas(board);
	if (!scene) return null;
	const stamp = `${canvasCache.get(board.id)?.stamp}:${board.canvas.seenAt ?? 0}:${board.canvas.view?.selected?.join(",") ?? ""}`;
	if (note === undefined && diffStamps.get(board.id) === stamp) return marks.get(canvasMarkId(board)) ?? null;
	// Claude's own changes are in what it has seen (noteClaudes), so what differs from that is the person's.
	let diff;
	let snapshot;
	try {
		snapshot = snapshotOf(scene);
		diff = diffCanvas(board.canvas.seen, snapshot);
	} catch {
		return marks.get(canvasMarkId(board)) ?? null;
	}
	diffStamps.set(board.id, stamp);
	const id = canvasMarkId(board);
	const existing = marks.get(id);
	const words = typeof note === "string" ? note.slice(0, 1000) : (existing?.note ?? "");
	const asked = note !== undefined || Boolean(existing?.asked);
	if (diff.empty && !words && !asked) {
		// Nothing new: a waiting mark goes (the person put things back); one Claude is being handed stays.
		if (existing && isWaiting(existing)) {
			marks.delete(id);
			emit(board.id, "removed", { ids: [id], by: "person" });
		}
		return null;
	}
	const summary = diffSummary(diff);
	const details = [
		...(diff.added.length ? [["added", diff.added.join("; ")]] : []),
		...(diff.changed.length ? [["changed", diff.changed.join("; ")]] : []),
		...(diff.removed.length ? [["removed", diff.removed.join("; ")]] : []),
	];
	// What a Send pointed at stays so while it waits; changes waiting for the next message go with what's selected then.
	const pointing = note !== undefined ? (board.canvas.view?.selected ?? []).slice(0, 500) : existing?.asked ? (existing.pointedAt ?? []) : (board.canvas.view?.selected ?? []);
	const selected = selectionOf(pointing, scene, snapshot);
	if (selected.refs.length) details.push(["selected", fewOf(selected.words, SELECTED_NAMED, "; ")]);
	const reading = summary ? `changed the canvas: ${summary}` : selected.refs.length ? `pointed at ${fewOf(selected.refs, SELECTED_NAMED)}` : "sent the canvas as it is";
	// A Send asks again, even in the same words: it goes to Claude as new.
	const changedWords = note !== undefined || !existing || existing.reading !== reading || existing.note !== words;
	// New changes go to Claude again; a mark being handed over keeps its lease.
	const status = existing?.status === "leased" ? "leased" : changedWords || !existing ? "pending" : existing.status;
	const { asked: _asked, pointedAt: _pointedAt, answer, resolvedAt, ...before } = existing ?? { id, board: board.id, n: numberFor(id, board), author: "person", kind: "canvas", createdAt: Date.now() };
	const mark = {
		...before,
		reading,
		context: reading,
		details,
		note: words,
		...(asked ? { asked: true, pointedAt: pointing } : {}),
		// Claude's answer was to the changes it resolved: changes after them are new, and wait for one of their own.
		...(status === "resolved" ? { answer, resolvedAt } : {}),
		status,
		updatedAt: changedWords ? changedAt(existing) : (existing?.updatedAt ?? Date.now()),
	};
	marks.set(id, mark);
	if (changedWords) emit(board.id, "mark", mark);
	save(board);
	return mark;
};

/**
 * What Claude changed on a canvas is Claude's: it's seen as Claude left it, so only what the person does to it
 * afterwards counts as theirs. A label's words count with the shape they're in.
 */
const noteClaudes = (board, ids) => {
	const scene = readCanvas(board);
	if (!scene) return;
	const now = snapshotOf(scene);
	const containers = new Map(scene.elements.filter((element) => element.containerId).map((element) => [element.id, element.containerId]));
	for (const raw of ids.filter((one) => typeof one === "string").slice(0, 2000)) {
		const id = containers.get(raw) ?? raw;
		if (now[id]) board.canvas.seen[id] = now[id];
		else delete board.canvas.seen[id];
	}
	board.canvas.seenAt = Date.now();
	save(board);
};

/** Claude has seen the canvas as it is now: the person's changes so far are dealt with. */
const markCanvasSeen = (board, snapshot = null) => {
	const scene = snapshot ? null : readCanvas(board);
	board.canvas.seen = snapshot ?? (scene ? snapshotOf(scene) : board.canvas.seen);
	board.canvas.seenAt = Date.now();
	save(board);
};

/**
 * Claude's ink off canvases: through the page where one is open (it keeps the canvas, and would save the ink back over
 * a file changed under it), else off the file. Answers how many of Claude's marks of ink went: a mark is its group of
 * strokes and its words.
 */
const clearCanvasInk = async (canvases) => {
	const isInk = (element) => !element.isDeleted && Boolean(penData(element)?.ink);
	let count = 0;
	for (const board of canvases) {
		const scene = readCanvas(board);
		if (!scene) continue;
		const markOf = new Map(scene.elements.filter(isInk).map((element) => [element.id, element.groupIds?.[0] ?? element.id]));
		if (isConnected(board.id)) {
			const answer = await ask(board, { type: "clear" });
			if (Array.isArray(answer?.touched)) {
				noteClaudes(board, answer.touched);
				refreshCanvasMark(board);
				count += new Set(answer.touched.map((id) => markOf.get(id) ?? id)).size;
				continue;
			}
			// A page still open keeps the canvas as it has it; one that went while it was asked leaves the file to clear.
			if (isConnected(board.id)) continue;
		}
		const now = readCanvas(board) ?? scene;
		const gone = now.elements.filter(isInk);
		if (!gone.length) continue;
		writeCanvas(board, { ...now, elements: now.elements.filter((element) => !isInk(element)) });
		noteClaudes(board, gone.map((element) => element.id));
		refreshCanvasMark(board);
		count += new Set(gone.map((element) => element.groupIds?.[0] ?? element.id)).size;
	}
	return count;
};

/** What the person is looking at, from the page, in the canvas's coordinates. */
const cleanView = (view) => {
	if (!view || typeof view !== "object") return null;
	const number = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
	return {
		selected: Array.isArray(view.selected) ? view.selected.filter((id) => typeof id === "string").slice(0, 500) : [],
		x: number(view.x),
		y: number(view.y),
		width: number(view.width),
		height: number(view.height),
		zoom: number(view.zoom) || 1,
	};
};

/** The canvas files watched now: this process's own, never saved with the boards. */
const watched = new Set();

/**
 * What changed in a canvas file outside its page (Claude's own Edit, git, another editor) isn't the person's doing:
 * those things are taken as seen, one by one, against the file as the hub last knew it. What the person changed on the
 * page and hasn't sent stays theirs, waiting. Answers whether anything was taken.
 */
const takeOutsideChanges = (board, scene) => {
	const before = lastScene.get(board.id);
	const after = snapshotOf(scene);
	lastScene.set(board.id, after);
	// Nothing to tell its changes by: all of it is taken as seen, as it is (a copy: what's seen changes on its own).
	if (!before) {
		markCanvasSeen(board, { ...after });
		return true;
	}
	let taken = false;
	for (const id of new Set([...Object.keys(before), ...Object.keys(after)])) {
		if (JSON.stringify(before[id]) === JSON.stringify(after[id])) continue;
		taken = true;
		if (after[id]) board.canvas.seen[id] = after[id];
		else delete board.canvas.seen[id];
	}
	if (taken) {
		board.canvas.seenAt = Date.now();
		save(board);
	}
	return taken;
};

/** A canvas file changed by something other than its page (Claude's own edit, git): the pages take it up. */
const watchCanvas = (board) => {
	if (board.kind !== "canvas" || watched.has(board.id)) return;
	watched.add(board.id);
	// What changed while nothing watched (the file edited while no page was open) is taken as it would have been.
	const scene = readCanvas(board);
	if (scene && lastScene.has(board.id)) {
		if (takeOutsideChanges(board, scene)) refreshCanvasMark(board);
	} else if (scene) lastScene.set(board.id, snapshotOf(scene));
	watchFile(board.file, { interval: 1000 }, (now) => {
		if (!now.mtimeMs || ownWrites.get(board.file) === now.mtimeMs) return;
		const changed = readCanvas(board);
		if (!changed) return;
		ownWrites.set(board.file, now.mtimeMs);
		emit(board.id, "scene", { elements: changed.elements, files: changed.files, external: true, held: heldOf(changed) });
		takeOutsideChanges(board, changed);
		refreshCanvasMark(board);
	});
};
const unwatchCanvas = (board) => {
	if (!watched.delete(board.id)) return;
	unwatchFile(board.file);
};

/**
 * The files each board's page has loaded from its folder (its styles, scripts and pictures in any folder below it; a
 * model's buffers and textures), as they really are, for this run of the hub: board id → (watchKey → path). A change
 * to one of them, or to the board's own file, loads the page again; a change to anything else there doesn't. A board
 * with no entry was loaded before the hub last started, so what it loads isn't known: see changedIn.
 */
const served = new Map();
/** The most files a board's page is known to load, and on Linux, the most folders watched for them. */
const MAX_SERVED = 2_000;
const MAX_SERVED_FOLDERS = 64;

/**
 * Whether a folder is watched whole, everything below it included, as macOS and Windows watch one: Linux would watch
 * each folder below it one by one (a page at a project's top would take a watch for every folder in the project), so
 * there only the folders a page loads from are watched. CONTEXTPEN_DEEP_WATCH=0 watches Linux's way anywhere.
 */
const WATCHES_DEEP = process.env.CONTEXTPEN_DEEP_WATCH !== "0" && (process.platform === "darwin" || process.platform === "win32");

/**
 * A path as a watch compares it. macOS and Windows take a name in any case for the same file (a page's href in another
 * case than the disk's still loads it), and macOS an accented letter in either of its forms: their changes are named
 * as the disk has them.
 */
const watchKey = (path) => (process.platform === "darwin" || process.platform === "win32" ? path.normalize("NFC").toLowerCase() : path);

/** The pages being watched, by board: their folders' watchers, the board's own file, and the reload on its way. */
const pageWatchers = new Map();

/**
 * What a board's page loads, known from now: the page itself (or a model's own file) was just served, and each file
 * it loads is noted as it's asked for.
 */
const servedOf = (board) => {
	if (!served.has(board.id)) served.set(board.id, new Map());
	return served.get(board.id);
};

/**
 * A file a board's page loaded from its folder, or asked for before it was there (a script Claude is about to write):
 * a change to it loads the page again, and, on Linux, its folder is watched. A page loaded before the hub last started
 * isn't known yet, and one file it asks for doesn't make it so: what it loads is noted once it loads again.
 */
const noteServed = (board, file) => {
	const files = served.get(board.id);
	const key = watchKey(file);
	if (files?.has(key)) return;
	if (files && files.size < MAX_SERVED) files.set(key, file);
	const watching = pageWatchers.get(board.id);
	if (watching && !watching.deep && !isShader(board)) watchFolder(board, watching, dirname(file));
};

/**
 * Where a file a page asked for will be once it's made, as the disk will name it: the nearest folder of its that is
 * there, as that really is, and the rest of its path.
 */
const wouldBe = (file) => {
	let there = file;
	while (!existsSync(there) && dirname(there) !== there) there = dirname(there);
	return join(fileKey(there), relative(there, file));
};

/** A change in one of a board's watched folders: the page loads again when it's the board's own file, or one it loaded. */
const changedIn = (board, watching, folder, name) => {
	const changed = name ? String(name) : "";
	// No name (some systems don't always say which): it may be the page's own.
	const path = changed ? watchKey(resolve(folder, changed)) : null;
	if (path && path !== watching.own) {
		// A shader is its own file alone, and a hidden file or folder, or a project's packages, is never a page's.
		if (isShader(board) || changed.split(/[\\/]/).some((part) => part.startsWith(".") || part === "node_modules")) return;
		const loaded = served.get(board.id);
		// Loaded before the hub last started, it isn't known what: a file of any kind it could load counts, till it loads again.
		const kinds = isModel(board) ? MODEL_PARTS : PAGE_TYPES;
		if (loaded ? !loaded.has(path) : !kinds[extname(changed).toLowerCase()]) return;
	}
	clearTimeout(watching.timer);
	watching.timer = setTimeout(
		() => {
			if (!boards.has(board.id)) return;
			// A shader: the new source is kept as a version, and the viewer compiles it in place.
			if (isShader(board)) {
				try {
					keepVersion(board, readShader(board), ".frag");
				} catch {
					// Too big to keep: the viewer says so when it reads it.
				}
			}
			// A model's 3D view loads it again keeping the view; a page loads again.
			emit(board.id, "reload", {});
		},
		isModel(board) ? 250 : 150
	);
};

/** Watches one folder for a board's page: the folder alone, or everything below it too (`deep`). */
const watchFolder = (board, watching, folder, deep = false) => {
	if (watching.folders.has(folder) || watching.folders.size >= MAX_SERVED_FOLDERS) return;
	try {
		const watcher = watch(folder, { recursive: deep }, (_event, name) => changedIn(board, watching, folder, name));
		watcher.on("error", () => {
			watcher.close();
			watching.folders.delete(folder);
			// None left: the page isn't watched, and the next page to open it watches it afresh.
			if (!watching.folders.size && pageWatchers.get(board.id) === watching) unwatchPage(board);
		});
		watching.folders.set(folder, watcher);
	} catch {
		// A folder that can't be watched (gone, or this machine out of watches): opening the page again still reloads it.
	}
};

/**
 * A page Claude made, a model or a shader, watched while it's shown: a change to its own file, or to a file it loaded,
 * loads it again. A shader is its own file alone.
 */
const watchPage = (board) => {
	if ((board.kind !== "page" && !isShader(board) && !isModel(board)) || pageWatchers.has(board.id)) return;
	const own = fileKey(board.file);
	const folder = fileKey(board.kind === "page" ? folderOf(board) : dirname(board.file));
	// Never everything below the home folder, or a disk's top: there only the folders a page loads from are watched.
	const broad = isInside(fileKey(HOME_DIR), folder) || dirname(folder) === folder;
	const deep = WATCHES_DEEP && !isShader(board) && !broad;
	const watching = { own: watchKey(own), deep, folders: new Map(), timer: null };
	pageWatchers.set(board.id, watching);
	if (deep) watchFolder(board, watching, folder, true);
	// Its own file's folder, where nothing watches it whole (or the file is a link to somewhere else).
	if (!deep || !isInside(own, folder)) watchFolder(board, watching, dirname(own));
	if (!deep && !isShader(board)) for (const file of served.get(board.id)?.values() ?? []) watchFolder(board, watching, dirname(file));
	if (!watching.folders.size) pageWatchers.delete(board.id);
};
const unwatchPage = (board) => {
	const watching = pageWatchers.get(board.id);
	if (!watching) return;
	pageWatchers.delete(board.id);
	clearTimeout(watching.timer);
	for (const watcher of watching.folders.values()) watcher.close();
};

// --- Marks ----------------------------------------------------------------------------------------------------

/** Plain data within bounds: what a page sends is kept as numbers, words, lists and records, and no more. */
/**
 * A strip of a recording's frames as a page says it, down to what the hub keeps: which recording and canvases as
 * ids, its times as whole milliseconds, whether it's cut to the mark. A page's words aren't kept in it, since what's
 * kept is read out to Claude beside the mark.
 */
const stripOf = (value) => {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const id = (given) => (typeof given === "string" && /^[\w-]{1,40}$/.test(given) ? given : null);
	const whole = (given, most) => (Number.isFinite(given) && given >= 0 && given <= most ? Math.round(given) : null);
	const kept = {
		recording: id(value.recording),
		canvas: id(value.canvas),
		under: Array.isArray(value.under) ? value.under.map(id).filter(Boolean).slice(0, 8) : null,
		from: whole(value.from, 3_600_000),
		to: whole(value.to, 3_600_000),
		every: whole(value.every, 3_600_000),
		count: whole(value.count, 1000),
		cut: typeof value.cut === "boolean" ? value.cut : null,
	};
	const said = Object.fromEntries(Object.entries(kept).filter(([, one]) => one !== null && !(Array.isArray(one) && one.length === 0)));
	return Object.keys(said).length ? said : null;
};

const plain = (value, budget = { left: 40_000 }, depth = 0) => {
	budget.left -= 1;
	if (budget.left < 0 || depth > 8) return undefined;
	if (value === null || typeof value === "boolean") return value;
	if (typeof value === "number") return Number.isFinite(value) ? value : null;
	if (typeof value === "string") return value.slice(0, 2_000);
	if (Array.isArray(value)) return value.slice(0, 5_000).map((item) => plain(item, budget, depth + 1) ?? null);
	if (typeof value === "object") {
		const kept = {};
		for (const [key, item] of Object.entries(value).slice(0, 64)) {
			const one = plain(item, budget, depth + 1);
			if (one !== undefined) kept[key.slice(0, 64)] = one;
		}
		return kept;
	}
	return undefined;
};
/**
 * Where a mark is on a recording: the recording's id, and its stretch or its moment (ms), and an element's selector.
 * Only a recording of the mark's own board: another board's, another project's perhaps, lends it no words.
 */
const recordingPartOf = (value, board) => {
	if (!value || typeof value !== "object" || !/^r_[a-z0-9]{6,24}$/.test(String(value.id))) return {};
	if (readRecording(value.id)?.board !== board.id) return {};
	const number = (one) => (Number.isFinite(Number(one)) ? Math.round(Number(one)) : undefined);
	const recording = { id: value.id, from: number(value.from), to: number(value.to), at: number(value.at), selector: typeof value.selector === "string" ? value.selector.slice(0, 300) : undefined };
	const mark = { recording, targets: [] };
	return { recording, inRecording: recordingWordsFor(mark) };
};

const recordOf = (value) => (value && typeof value === "object" && !Array.isArray(value) ? plain(value) : undefined);

/** A mark's number: its own again when Undo puts it back, else the board's next, so a number is never reused. */
const numberFor = (id, board, restored = null) => {
	const binned = trash.get(id);
	if (binned?.board === board.id) {
		trash.delete(id);
		return binned.n;
	}
	// Put back from its history once the bin is gone (a restart): the number it had, which no other mark was given.
	if (Number.isInteger(restored?.n) && restored.n > 0 && restored.n <= (board.seq ?? 0)) return restored.n;
	board.seq = (board.seq ?? 0) + 1;
	return board.seq;
};

const bin = (mark) => {
	trash.set(mark.id, { board: mark.board, n: mark.n });
	if (trash.size > 400) trash.delete(trash.keys().next().value);
};

/**
 * When a mark changes: never at or before Claude last read it (marks), so a read from before a change never counts as
 * having seen what the mark says now.
 */
const changedAt = (mark) => Math.max(Date.now(), (Number.isFinite(mark?.readAt) ? mark.readAt : 0) + 1);

/**
 * Keeps what a page or Claude's side may set on a mark, and nothing else; an edit keeps what it doesn't change. A mark
 * Undo puts back gets what the hub kept of it from its history entry (`restored`): its picture, if it's still there,
 * when it went to Claude and when Claude read it. Never from what the page sends.
 */
const cleanMark = (input, board, previous, restored = null) => {
	// What the hub keeps itself, from the mark as it is, else as its history kept it.
	const kept = previous ?? (restored ? { ...restored, frame: restored.frame && existsSync(restored.frame) ? restored.frame : undefined } : undefined);
	const pick = (value, max) => (typeof value === "string" ? value.slice(0, max) : undefined);
	// What a mark reads as is one line: a page's line breaks in it could pass for lines of Claude's own.
	const line = (value, max) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : undefined);
	const id = previous?.id ?? (typeof input.id === "string" && /^m_[a-z0-9]{4,24}$/i.test(input.id) ? input.id : newId("m"));
	const author = input.author === "claude" ? "claude" : "person";
	// An edit keeps the mark's state, unless it asks to go to Claude again (a changed note). A mark that's new
	// here, Undo putting one back among them, comes as it was.
	const status = previous
		? input.resend === true && author === "person"
			? "pending"
			: previous.status
		: STATUSES.includes(input.status)
			? input.status
			: author === "claude"
				? "drawn"
				: "pending";
	return {
		id,
		board: board.id,
		n: previous?.n ?? numberFor(id, board, restored),
		author,
		kind: pick(input.kind, 24) ?? "mark",
		reading: line(input.reading, 600) ?? "",
		context: line(input.context, 1200),
		note: pick(input.note, 1000) ?? "",
		targets: Array.isArray(input.targets) ? plain(input.targets.slice(0, 8)) : [],
		time: recordOf(input.time),
		region: recordOf(input.region),
		stroke: recordOf(input.stroke),
		ink: recordOf(input.ink),
		where: recordOf(input.where),
		covers: pick(input.covers, 1500),
		// The page of its site a mark was made on, where a site shows many on one board: a path there, nothing else.
		page: typeof input.page === "string" && /^\/(?!\/)[\x21-\x7e]{0,2047}$/.test(input.page) ? input.page : undefined,
		...recordingPartOf(input.recording ?? previous?.recording, board),
		frame: kept?.frame,
		// A strip stays the mark's when it's changed later (its note typed after the strip was made), or put back.
		...(kept?.frame && kept?.strip ? { strip: kept.strip } : {}),
		...(status === "resolved" ? { answer: pick(previous?.answer ?? input.answer, 300) ?? "", resolvedAt: previous?.resolvedAt ?? (Number(input.resolvedAt) || Date.now()) } : {}),
		status,
		...(status === "leased" && previous ? { lease: previous.lease, leaseUntil: previous.leaseUntil } : {}),
		...(kept?.sentAt ? { sentAt: kept.sentAt } : {}),
		// When Claude last read it is the hub's to know, never the page's to say.
		...(Number.isFinite(kept?.readAt) ? { readAt: kept.readAt } : {}),
		createdAt: previous?.createdAt ?? Date.now(),
		updatedAt: changedAt(kept),
	};
};

/**
 * A mark, or a history entry, as Claude reads it: what it says (its reading and words, the note, its part of a
 * recording) in the page's own terms (see ownAddressesFor). The mark as its page has it stays as it is.
 */
const markForClaude = (mark, board = boards.get(mark.board)) => {
	const said = ownAddressesFor(board);
	const copy = { ...mark };
	for (const key of ["reading", "context", "note", "inRecording"]) if (typeof copy[key] === "string") copy[key] = said(copy[key]);
	return copy;
};

const emit = (boardId, event, data) => {
	for (const client of clients.get(boardId) ?? []) client.send(event, data);
};

const touch = (board) => {
	board.lastSeenAt = Date.now();
	save(board);
};

const scopeOf = ({ board, cwd }) => {
	if (board) {
		const found = boards.get(board);
		return found ? [found] : [];
	}
	return boardsFor(cwd);
};

/** The marks matching a query from Claude's side: by board or by project, by author and by state. */
const queryMarks = ({ board, cwd, status = "pending", author = "person" }) => {
	const allowed = new Set(scopeOf({ board, cwd }).map((one) => one.id));
	const now = Date.now();
	return [...marks.values()].filter(
		(mark) =>
			allowed.has(mark.board) &&
			(author === "all" || mark.author === author) &&
			(status === "all" || (status === "pending" ? isWaiting(mark, now) : mark.status === status))
	);
};

const byTime = (a, b) => a.createdAt - b.createdAt;

/**
 * Whether a mark has reached Claude as it is now: Claude's own, one that went with a message, or one Claude read
 * (marks) since it last changed. Claude resolves or clears only what it has seen.
 */
const hasReached = (mark) =>
	mark.author !== "person" || (!isWaiting(mark) && mark.status !== "leased") || (Number.isFinite(mark.readAt) && mark.readAt >= (mark.updatedAt ?? 0));

/** Why Claude can't be done with a person's mark yet, in words; null once it has reached Claude. */
const notYetWhy = (mark) => {
	if (hasReached(mark)) return null;
	if (mark.status === "leased" && mark.leaseUntil > Date.now()) return "is on its way to you: clear it once it has arrived";
	return mark.readAt ? "changed since you read it: it goes with their next message" : "hasn't reached you yet: it goes with their next message";
};

/** When nothing new waits: how many of the person's marks already reached Claude and are still open, and where. */
const nothingNew = (query) => {
	const now = Date.now();
	const allowed = new Set(scopeOf(query).map((board) => board.id));
	const open = [...marks.values()].filter(
		(mark) => allowed.has(mark.board) && mark.author === "person" && (mark.status === "sent" || (mark.status === "leased" && mark.leaseUntil > now))
	);
	if (!open.length) return "No marks.";
	const ids = [...new Set(open.map((mark) => mark.board))];
	const where = `${ids.length === 1 ? "board" : "boards"} ${ids.slice(0, 5).join(", ")}${ids.length > 5 ? ` and ${ids.length - 5} more` : ""}`;
	return `Nothing new waiting. ${open.length} of the person's marks already reached you (${where}): marks with all lists them.`;
};

/** Marks that reached Claude: shown as sent on their pages, and any Send waiting on their board answered. */
const sent = (arrived, via) => {
	const sentAt = Date.now();
	for (const mark of arrived) {
		Object.assign(mark, { status: "sent", sentAt });
		delete mark.lease;
		delete mark.leaseUntil;
		if (mark.kind === "canvas") {
			const board = boards.get(mark.board);
			if (board?.kind === "canvas") markCanvasSeen(board, mark.handed ?? null);
			delete mark.handed;
			archive({ ...mark, id: `${mark.id}-${sentAt.toString(36)}` }, "sent");
			// Its note and its Send went with it: what the person does next is a mark of its own.
			mark.note = "";
			unask(mark);
		}
	}
	for (const boardId of new Set(arrived.map((mark) => mark.board))) {
		emit(boardId, "sent", { ids: arrived.filter((mark) => mark.board === boardId).map((mark) => mark.id), via });
		for (const [id, request] of sends) if (request.board === boardId) sends.delete(id);
		// Changes made while the marks were on their way wait for the next message.
		const board = boards.get(boardId);
		if (board?.kind === "canvas") refreshCanvasMark(board);
	}
	if (arrived.length) save(arrived);
};

/**
 * The boards a command of Claude's can go to, by its type, and what to open when the project has none of them: a
 * canvas's changes go to a canvas, and a recording to a page with motion of its own (a web page, a page Claude made,
 * the demo), never a canvas or media. Any board takes the rest: draw, say and outline.
 */
const TAKERS = {
	canvas: { takes: (board) => board.kind === "canvas", none: "No canvas is open in this project. Open one: contextpen open canvas" },
	record: {
		takes: (board) => board.kind === "web" || board.kind === "page" || board.kind === "demo",
		none: "No page to record is open in this project (a canvas or media isn't recorded). Open one: contextpen open <url or page.html>",
	},
};

/**
 * Which board a command from Claude's side goes to: the one named, else the project's newest that takes it (see TAKERS),
 * one a page has open before one none has.
 */
const pickBoard = ({ board, cwd }, type) => {
	if (board) {
		const found = boards.get(board);
		if (!found) throw new HttpError(404, `No board ${board}`);
		return found;
	}
	const taker = Object.hasOwn(TAKERS, String(type)) ? TAKERS[type] : null;
	const candidates = boardsFor(cwd)
		.filter((one) => !taker || taker.takes(one))
		.sort((a, b) => b.lastSeenAt - a.lastSeenAt);
	const open = candidates.find((one) => isConnected(one.id));
	const chosen = open ?? candidates[0];
	if (!chosen) throw new HttpError(404, taker?.none ?? "No board for this project yet. Open one first: contextpen open demo");
	return chosen;
};

/** Whether a canvas command asks anything of it: things to add, change, remove or show, a Mermaid draft, or Claude's ink off. */
const asksOfCanvas = (cmd) =>
	["add", "change", "remove", "focus"].some((key) => [].concat(cmd[key] ?? []).length > 0) ||
	(typeof cmd.mermaid === "string" && cmd.mermaid.trim() !== "") ||
	cmd.clear === "claude" ||
	Boolean(cmd.clearInk);

/** Sends a command to a board's newest page and waits on its answer. */
const ask = (board, cmd) =>
	new Promise((resolveAnswer) => {
		const client = [...(clients.get(board.id) ?? [])].at(-1);
		if (!client) {
			resolveAnswer({ ok: false, error: `No page is showing board ${board.id}. Open ${openUrlOf(board)} first.` });
			return;
		}
		const now = Date.now();
		for (const [id, gone] of late) if (gone.until < now) late.delete(id);
		const id = newId("c");
		const timer = setTimeout(() => {
			waiting.delete(id);
			late.set(id, { board: board.id, until: Date.now() + LATE_ANSWER_MS });
			resolveAnswer({
				ok: false,
				error: "The page didn't answer in time. If it draws after all, the mark is kept: check the marks before drawing again.",
			});
		}, COMMAND_TIMEOUT_MS);
		waiting.set(id, {
			board: board.id,
			client,
			done: (answer) => {
				clearTimeout(timer);
				waiting.delete(id);
				resolveAnswer(answer);
			},
		});
		client.send("command", { id, cmd });
	});

/** Keeps a mark a page drew for Claude, numbered by the board, and shows it on every page of the board. */
const keepClaudeMark = (board, drawn) => {
	const previous = marks.get(drawn.id);
	const mark = cleanMark({ ...drawn, author: "claude" }, board, previous?.board === board.id ? previous : undefined);
	marks.set(mark.id, mark);
	touch(board);
	emit(board.id, "mark", mark);
	return mark;
};

/**
 * A page's answer to a command as Claude reads it: its words (what it drew, its outline, why it couldn't) in the page's
 * own terms (see ownAddressesFor), and the mark it drew as markForClaude says it.
 */
const answerForClaude = (board, answer) => {
	const said = ownAddressesFor(board);
	const reply = Object.fromEntries(Object.entries(answer).map(([key, value]) => [key, typeof value === "string" ? said(value) : value]));
	if (answer.mark && typeof answer.mark === "object") reply.mark = markForClaude(answer.mark, board);
	return reply;
};

// --- A page's line to its board -------------------------------------------------------------------------------

/** A page joins its board: it gets the board's marks and whether Claude is there, then every change. */
const attach = (board, client) => {
	// A canvas's file is watched before the page joins: what changed in it meanwhile is reckoned before it hears the marks.
	watchCanvas(board);
	if (!clients.has(board.id)) clients.set(board.id, new Set());
	clients.get(board.id).add(client);
	watchPage(board);
	touch(board);
	const claude = claudeOf(board);
	shownClaude.set(board.id, JSON.stringify(claude));
	client.send("hello", { board: pageBoard(board), marks: [...marks.values()].filter((mark) => mark.board === board.id), claude });
};

const detach = (board, client) => {
	clients.get(board.id)?.delete(client);
	if (!isConnected(board.id)) {
		unwatchCanvas(board);
		unwatchPage(board);
	}
	for (const wait of [...waiting.values()]) if (wait.client === client) wait.done({ ok: false, error: "The page closed." });
};

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** One WebSocket frame from the hub: final and unmasked, as a server sends. */
const frameOf = (opcode, payload) => {
	const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
	let head;
	if (body.length < 126) head = Buffer.from([0x80 | opcode, body.length]);
	else if (body.length < 65_536) {
		head = Buffer.alloc(4);
		head[1] = 126;
		head.writeUInt16BE(body.length, 2);
	} else {
		head = Buffer.alloc(10);
		head[1] = 127;
		head.writeBigUInt64BE(BigInt(body.length), 2);
	}
	head[0] = 0x80 | opcode;
	return Buffer.concat([head, body]);
};

/**
 * A page's line as a WebSocket. Server-sent events each held one of the six connections a browser keeps per
 * host, so a few open pages stalled every post; a WebSocket doesn't count against them.
 */
const upgrade = (req, socket) => {
	const refuse = (status) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
	socket.on("error", () => socket.destroy());
	let url;
	try {
		url = new URL(req.url ?? "/", ORIGIN);
	} catch {
		return refuse("400 Bad Request");
	}
	const origin = req.headers.origin;
	const key = req.headers["sec-websocket-key"];
	if (!LOCAL_HOSTS.has(String(req.headers.host ?? "").toLowerCase())) return refuse("421 Misdirected Request");
	if (origin && !LOCAL_ORIGIN.test(origin)) return refuse("403 Forbidden");
	const board = url.pathname === "/ws" ? boards.get(url.searchParams.get("board") ?? "") : null;
	if (!board || typeof key !== "string") return refuse("404 Not Found");
	try {
		pageMay(req, board, url);
	} catch {
		return refuse("403 Forbidden");
	}
	const accept = createHash("sha1").update(`${key}${WS_GUID}`).digest("base64");
	socket.write(["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${accept}`, "", ""].join("\r\n"));
	socket.setNoDelay(true);
	const client = {
		since: Date.now(),
		page: url.searchParams.get("client") ?? null,
		send: (event, data) => {
			if (socket.writable) socket.write(frameOf(0x1, JSON.stringify({ event, data })));
		},
		// Closed from here (the board forgotten): a close frame, normal closure, then the line, if the page doesn't end it.
		close: () => {
			if (socket.writable) socket.end(frameOf(0x8, Buffer.from([0x03, 0xe8])));
			setTimeout(() => socket.destroy(), 2_000).unref();
		},
	};
	attach(board, client);
	// A ping now and then: the browser answers it, and the line to a page that's gone closes.
	const beat = setInterval(() => {
		if (socket.writable) socket.write(frameOf(0x9, ""));
	}, 20_000);
	let unread = Buffer.alloc(0);
	socket.on("data", (chunk) => {
		lastActivity = Date.now();
		unread = unread.length ? Buffer.concat([unread, chunk]) : chunk;
		// A page only says goodbye or answers a ping here; its marks come over HTTP.
		while (unread.length >= 2) {
			const opcode = unread[0] & 0x0f;
			const masked = (unread[1] & 0x80) !== 0;
			let length = unread[1] & 0x7f;
			let offset = 2;
			if (length === 126) {
				if (unread.length < 4) return;
				length = unread.readUInt16BE(2);
				offset = 4;
			} else if (length === 127) {
				if (unread.length < 10) return;
				length = Number(unread.readBigUInt64BE(2));
				offset = 10;
			}
			if (length > 65_536) return socket.destroy();
			const start = offset + (masked ? 4 : 0);
			if (unread.length < start + length) return;
			const payload = Buffer.from(unread.subarray(start, start + length));
			if (masked) for (let index = 0; index < payload.length; index += 1) payload[index] ^= unread[offset + (index % 4)];
			unread = unread.subarray(start + length);
			if (opcode === 0x8) {
				// Its goodbye, answered; or its answer to the hub's own, which closed the line already.
				if (socket.writable) socket.end(frameOf(0x8, payload.subarray(0, 2)));
				return;
			}
			if (opcode === 0x9 && socket.writable) socket.write(frameOf(0xa, payload));
		}
	});
	socket.on("close", () => {
		clearInterval(beat);
		detach(board, client);
	});
};

// --- Media: facts, a waveform and a filmstrip, from ffmpeg when it's installed ---------------------------------

/**
 * One run of some work at a time per key: whoever asks while it runs waits on the same run. A run let go of (its board
 * names another file now) leaves the next one's place alone when it ends.
 */
const once = (key, work) => {
	if (!inflight.has(key)) {
		const running = work().finally(() => {
			if (inflight.get(key) === running) inflight.delete(key);
		});
		inflight.set(key, running);
	}
	return inflight.get(key);
};

const run = (command, args) =>
	new Promise((resolveRun, reject) => {
		const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
		const timer = setTimeout(() => child.kill("SIGKILL"), FFMPEG_TIMEOUT_MS);
		const out = [];
		const err = [];
		child.stdout.on("data", (chunk) => out.push(chunk));
		child.stderr.on("data", (chunk) => err.push(chunk));
		child.on("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			if (code === 0) resolveRun(Buffer.concat(out));
			else reject(new Error(`${command} exited ${code}: ${Buffer.concat(err).toString().slice(0, 300)}`));
		});
	});

/** What's cached about a media file, for the file as it is: when it's written again, or another is named, the cache starts over. */
const cacheFor = (board) => {
	let stamp = "";
	try {
		const stat = statSync(board.file);
		stamp = `${board.file}:${stat.mtimeMs}:${stat.size}`;
	} catch {
		// Gone: nothing cached counts.
	}
	const cached = mediaCache.get(board.id);
	if (cached?.stamp === stamp) return cached;
	const fresh = { stamp };
	mediaCache.set(board.id, fresh);
	return fresh;
};

const mediaInfo = (board) => {
	// A shader says its own length and size, and they change as it's edited: read each time, never probed.
	if (isShader(board)) {
		try {
			return Promise.resolve(shaderInfo(readShader(board)));
		} catch {
			return Promise.resolve(shaderInfo(""));
		}
	}
	// A model has no time: the 3D view reads the rest from the file.
	if (isModel(board)) return Promise.resolve({ duration: null, width: null, height: null, video: false, audio: false, model: true, bytes: existsSync(board.file) ? statSync(board.file).size : 0 });
	const cached = cacheFor(board).info;
	if (cached) return Promise.resolve(cached);
	return once(`${board.id}:info`, async () => {
		// The file as it was asked about: a board that names another meanwhile keeps nothing of this one.
		const { file } = board;
		const cache = cacheFor(board);
		let info = { duration: null, width: null, height: null, video: board.mediaType.startsWith("video"), audio: false };
		try {
			const probe = JSON.parse(
				(await run("ffprobe", ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file])).toString()
			);
			const video = probe.streams?.find((stream) => stream.codec_type === "video" && stream.disposition?.attached_pic !== 1);
			const [frames, per] = String(video?.avg_frame_rate ?? "").split("/").map(Number);
			info = {
				duration: Number(probe.format?.duration) || null,
				width: video?.width ?? null,
				height: video?.height ?? null,
				fps: frames && per ? Math.round((frames / per) * 1000) / 1000 : null,
				video: Boolean(video) && !board.mediaType.startsWith("audio"),
				audio: Boolean(probe.streams?.some((stream) => stream.codec_type === "audio")),
			};
		} catch {
			// No ffprobe: the viewer reads what it can from the media element.
		}
		cache.info = info;
		if (info.duration && board.file === file) {
			board.duration = info.duration;
			save(board);
		}
		return info;
	});
};

const PEAK_BUCKETS = 900;
const PEAK_RATE = 6_000;

/**
 * The loudest moment of each of 900 slices of the sound. The samples are folded in as ffmpeg streams them, so
 * hours of audio never sit in memory: into small slices first, which fold into the 900 at the end.
 */
const mediaPeaks = (board) => {
	const cached = cacheFor(board).peaks;
	if (cached) return Promise.resolve(cached);
	return once(`${board.id}:peaks`, async () => {
		const { file } = board;
		const cache = cacheFor(board);
		const { duration } = await mediaInfo(board);
		const slice = duration ? Math.max(1, Math.floor((duration * PEAK_RATE) / (PEAK_BUCKETS * 4))) : 60;
		const slices = await new Promise((resolveSlices, reject) => {
			const child = spawn("ffmpeg", ["-v", "error", "-i", file, "-vn", "-ac", "1", "-ar", String(PEAK_RATE), "-f", "s16le", "-"], {
				stdio: ["ignore", "pipe", "pipe"],
			});
			const timer = setTimeout(() => child.kill("SIGKILL"), FFMPEG_TIMEOUT_MS);
			const found = [];
			let loudest = 0;
			let count = 0;
			let odd = null;
			child.stdout.on("data", (chunk) => {
				const data = odd ? Buffer.concat([odd, chunk]) : chunk;
				const even = data.length - (data.length % 2);
				odd = even < data.length ? data.subarray(even) : null;
				for (let offset = 0; offset < even; offset += 2) {
					const value = Math.abs(data.readInt16LE(offset));
					if (value > loudest) loudest = value;
					count += 1;
					if (count === slice) {
						found.push(loudest);
						loudest = 0;
						count = 0;
					}
				}
			});
			const err = [];
			child.stderr.on("data", (chunk) => err.push(chunk));
			child.on("error", (error) => {
				clearTimeout(timer);
				reject(error);
			});
			child.on("close", (code) => {
				clearTimeout(timer);
				if (count) found.push(loudest);
				if (code === 0) resolveSlices(found);
				else reject(new Error(`ffmpeg exited ${code}: ${Buffer.concat(err).toString().slice(0, 300)}`));
			});
		});
		const peaks = [];
		for (let bucket = 0; bucket < PEAK_BUCKETS; bucket += 1) {
			const from = Math.floor((bucket * slices.length) / PEAK_BUCKETS);
			const to = Math.max(from + 1, Math.floor(((bucket + 1) * slices.length) / PEAK_BUCKETS));
			let peak = 0;
			for (let index = from; index < Math.min(to, slices.length); index += 1) peak = Math.max(peak, slices[index]);
			peaks.push(peak);
		}
		const loudest = Math.max(1, ...peaks);
		const result = { peaks: peaks.map((peak) => Math.round((peak / loudest) * 1000) / 1000) };
		cache.peaks = result;
		return result;
	});
};

const FILMSTRIP_FRAMES = 36;

/** A row of frames across the timeline, made once: written beside its place, then moved in, so a run that fails leaves nothing half made. */
const filmstrip = (board) =>
	once(`${board.id}:strip`, async () => {
		const { file } = board;
		const out = join(dirOf("cache"), `${board.id}-strip.jpg`);
		// Made since the media was last written: still its frames.
		if (existsSync(out) && statSync(out).mtimeMs >= statSync(file).mtimeMs) return out;
		const info = await mediaInfo(board);
		if (!info.video || !info.duration) throw new HttpError(404, "No pictures to strip.");
		const temp = join(dirOf("cache"), `${board.id}-strip.${randomBytes(4).toString("hex")}.jpg`);
		try {
			await run("ffmpeg", [
				"-v",
				"error",
				"-y",
				"-i",
				file,
				"-vf",
				`fps=${FILMSTRIP_FRAMES}/${info.duration},scale=-2:80,tile=${FILMSTRIP_FRAMES}x1`,
				"-frames:v",
				"1",
				"-q:v",
				"5",
				temp,
			]);
			// The board names another file now (an edit's new render): these frames aren't its.
			if (board.file !== file) throw new HttpError(409, "The media changed while its filmstrip was made: load it again.");
			renameSync(temp, out);
		} finally {
			removeQuietly(temp);
		}
		return out;
	});

/**
 * What's known of a board's media goes when it names another file (an edit's new render): its length, waveform and
 * filmstrip, the work under way on them, and the watch on the old file's folder.
 */
const forgetMedia = (board) => {
	delete board.duration;
	mediaCache.delete(board.id);
	served.delete(board.id);
	for (const part of ["info", "peaks", "strip"]) inflight.delete(`${board.id}:${part}`);
	removeQuietly(join(HOME, "cache", `${board.id}-strip.jpg`));
	unwatchPage(board);
	if (isConnected(board.id)) watchPage(board);
};

// --- HTTP plumbing -------------------------------------------------------------------------------------------

const corsHeaders = (req) => {
	const origin = req.headers.origin;
	if (!origin || !LOCAL_ORIGIN.test(origin)) return {};
	return { "access-control-allow-origin": origin, vary: "origin" };
};

const send = (req, res, status, body, headers = {}) => {
	const isText = typeof body === "string";
	res.writeHead(status, {
		"content-type": isText ? "text/plain; charset=utf-8" : "application/json; charset=utf-8",
		"cache-control": "no-store",
		...corsHeaders(req),
		...headers,
	});
	res.end(isText ? body : JSON.stringify(body));
};

/** The hub's pages in no other site's frame: clicks on them are the person's own. */
const FRAME_GUARD = { "content-security-policy": "frame-ancestors 'none'", "x-frame-options": "DENY" };

/**
 * What the canvas page may reach besides the hub. The canvas is Excalidraw's code, not ours, and two of its own
 * features talk to Excalidraw's servers when the person uses them: browsing its libraries, and publishing one.
 */
const CANVAS_REACH = ["https://libraries.excalidraw.com", "https://us-central1-excalidraw-room-persistence.cloudfunctions.net"];

/**
 * The canvas page's guard: requests and fonts go to the hub and to CANVAS_REACH, and nowhere else. Excalidraw falls
 * back to a CDN for a font it doesn't find here (its CJK one isn't shipped), and whatever else its code might call,
 * the browser turns down.
 */
const canvasGuard = (req) => {
	const host = /^[\w.:[\]-]+$/.test(req.headers.host ?? "") ? ` ws://${req.headers.host}` : "";
	return {
		...FRAME_GUARD,
		"content-security-policy": ["frame-ancestors 'none'", `connect-src 'self'${host} ${CANVAS_REACH.join(" ")} data: blob:`, "font-src 'self' data: blob:"].join("; "),
	};
};

const sendHtml = (res, html, headers = {}, status = 200) => {
	res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...FRAME_GUARD, ...headers });
	res.end(html);
};

/**
 * Send, as a page of the hub's own for a frame: one see-through button, laid by the kit over the Send it draws on a
 * page that runs scripts of its own (see sendWayOf). The press is the person's, since no script of the page reaches
 * into another origin's frame, and the hub takes it from here alone. It opens in the board's own page and nowhere
 * else, and says nothing the page gave it: which board and which marks are all it's told. What the page hears back
 * is how it went, to say so beside its button.
 */
const sendFramePage = (res, board, ids) => {
	const nonce = randomBytes(16).toString("base64");
	// A CSP source can't name an IPv6 host: a page shown on [::1] has no frame, and says so (see the kit's sendFace).
	const origins = [...originsOf(board)].filter((origin) => !origin.includes("["));
	const label = ids.length === 0 ? "Send your marks to Claude now" : ids.length === 1 ? "Send this mark to Claude now" : `Send these ${ids.length} marks to Claude now`;
	const data = JSON.stringify({ board: board.id, ids, origins }).replace(/</g, "\\u003c");
	const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Send to Claude</title>
<style nonce="${nonce}">
:root { color-scheme: light; }
html, body { margin: 0; height: 100%; overflow: hidden; background: transparent; }
button { all: unset; display: block; box-sizing: border-box; width: 100%; height: 100%; cursor: pointer; -webkit-tap-highlight-color: transparent; }
button:disabled { cursor: default; }
</style>
</head>
<body>
<button type="button" title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}"></button>
<script type="application/json" id="send">${data}</script>
<script nonce="${nonce}">${SEND_FRAME_SCRIPT}</script>
</body>
</html>`;
	res.writeHead(200, {
		"content-type": "text/html; charset=utf-8",
		"cache-control": "no-store",
		"referrer-policy": "no-referrer",
		"x-content-type-options": "nosniff",
		"content-security-policy": [
			"default-src 'none'",
			`script-src 'nonce-${nonce}'`,
			`style-src 'nonce-${nonce}'`,
			"connect-src 'self'",
			"base-uri 'none'",
			"form-action 'none'",
			`frame-ancestors ${origins.length ? origins.join(" ") : "'none'"}`,
		].join("; "),
	});
	res.end(html);
};

/**
 * What the Send frame runs. A press that's the person's own (a script's click isn't) asks the page to get its last
 * marks to the hub, waits a moment for that, and sends. The page is told when the frame is ready, when the button
 * has the keyboard's focus, and how the send went; it can tell the frame only that its marks are in. The send is
 * kept alive: a mark's menu or row may go, and its frame with it, before the hub has answered.
 */
const SEND_FRAME_SCRIPT = `(() => {
	const { board, ids, origins } = JSON.parse(document.getElementById("send").textContent);
	const button = document.querySelector("button");
	if (window.parent === window) {
		button.disabled = true;
		return;
	}
	const tell = (message) => {
		for (const origin of origins) window.parent.postMessage({ contextpen: "send-frame", ...message }, origin);
	};
	let busy = false;
	let flush = null;
	const waiting = new Set();
	const flushed = () =>
		(flush ??= new Promise((resolve) => {
			waiting.add(resolve);
			tell({ flush: true });
			setTimeout(resolve, 1500);
		}));
	addEventListener("message", (event) => {
		if (event.source !== window.parent || !origins.includes(event.origin)) return;
		if (event.data?.contextpen !== "send" || !event.data.flushed) return;
		for (const resolve of waiting) resolve();
		waiting.clear();
	});
	button.addEventListener("pointerdown", () => {
		flush = null;
		void flushed();
	});
	button.addEventListener("click", async (event) => {
		if (!event.isTrusted || busy) return;
		busy = true;
		tell({ sending: true });
		await flushed();
		flush = null;
		let answer;
		try {
			const response = await fetch("/api/send", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ board, ...(ids.length ? { ids } : {}) }),
				keepalive: true,
			});
			answer = { ...(await response.json().catch(() => ({}))), httpStatus: response.status, refused: !response.ok };
		} catch {
			answer = { offline: true };
		}
		busy = false;
		tell({ answer });
	});
	button.addEventListener("focus", () => tell({ focus: button.matches(":focus-visible") }));
	button.addEventListener("blur", () => tell({ focus: false }));
	// The button doesn't keep the focus once the frame has lost it: focus the page pushes back in lands on nothing,
	// so a key the person meant for the page doesn't press Send.
	addEventListener("blur", () => button.blur());
	tell({ ready: true });
})();`;

/** The look of the hub's small pages: a site that isn't answering, a board that isn't there. */
const NOTE_STYLE = `:root{color-scheme:light dark;--bg:#f8f8fa;--panel:#fff;--fg:#1d1d1f;--muted:#6d6d72;--line:#e5e5e7;--you:#2563eb}
@media (prefers-color-scheme:dark){:root{--bg:#1b1b1d;--panel:#232325;--fg:#eaeaec;--muted:#a1a1a6;--line:#333338;--you:#86a8ff}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:15px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;-webkit-font-smoothing:antialiased}
main{max-width:520px;margin:24px 16px;padding:24px 26px;background:var(--panel);border:1px solid var(--line);border-radius:14px}
h1{font-size:19px;line-height:1.3;font-weight:650;margin:0 0 8px;overflow-wrap:anywhere}
p{margin:0 0 18px;color:var(--muted);overflow-wrap:anywhere}
code{font:13px ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--fg)}
.row{display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin:0}
.row a{font:inherit;font-size:14px;border-radius:9px;padding:7px 13px;text-decoration:none;border:1px solid var(--line);color:inherit}
.row a.go{border-color:transparent;background:var(--you);color:var(--bg)}
.row a:focus-visible{outline:2px solid var(--you);outline-offset:2px}
.row span{font-size:13px;color:var(--muted)}`;

/**
 * One of the hub's small pages: what happened, in a heading and a line or two, and what the person can do about it.
 * `lines` and `actions` are markup made here, with their words escaped where they're made; `script` runs on the page.
 */
const notePage = ({ heading, lines = [], actions = [], script = "" }) =>
	`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(heading)} · ContextPen</title><link rel="icon" href="${ORIGIN}/favicon.svg" type="image/svg+xml">
<style>
${NOTE_STYLE}
</style>
<main><h1>${escapeHtml(heading)}</h1>${lines.map((line) => `<p>${line}</p>`).join("")}${actions.length ? `<p class="row">${actions.join("")}</p>` : ""}</main>${script ? `\n<script>\n${script}\n</script>` : ""}`;

/**
 * A page of the hub's for an address that names no board of that kind (forgotten, or cut short), with the way home and
 * any other way on (`more`: links made here).
 */
const noSuchBoard = (res, what, more = []) =>
	sendHtml(
		res,
		notePage({
			heading: `No such ${what}`,
			lines: [`ContextPen has no ${escapeHtml(what)} at this address: it may have been forgotten. Ask Claude to open it again, or start something from ContextPen's home page.`],
			actions: ['<a class="go" href="/">Go to ContextPen</a>', ...more],
		}),
		{},
		404
	);

/** Why a site couldn't be reached, as fetch or a socket said it, in words. */
const UNREACHABLE = {
	ECONNREFUSED: "nothing is listening there",
	ENOTFOUND: "there's no such host",
	EAI_AGAIN: "its name couldn't be looked up: is this machine online?",
	ECONNRESET: "the connection was cut",
	EPIPE: "the connection was cut",
	UND_ERR_SOCKET: "the connection was cut",
	EHOSTUNREACH: "there's no way there from this machine: is it online?",
	ENETUNREACH: "there's no way there from this machine: is it online?",
	ETIMEDOUT: "it didn't answer in time",
	UND_ERR_CONNECT_TIMEOUT: "it didn't answer in time",
	UND_ERR_HEADERS_TIMEOUT: "it didn't answer in time",
};
const codeOf = (error) => String(error?.cause?.code ?? error?.code ?? "");
const unreachableWhy = (error) => {
	const code = codeOf(error);
	if (error?.name === "TimeoutError") return "it didn't answer within 15 s";
	const words =
		UNREACHABLE[code] ??
		(/CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO_VERIFY|ALTNAME/.test(code) ? "its certificate isn't one this machine trusts" : flat(error?.cause?.message ?? error?.message ?? "it didn't answer", 200));
	return code && !words.includes(code) ? `${words} (${code})` : words;
};
/** A page's heading for a site that couldn't be reached: one that isn't answering, or one that can't be reached at all. */
const unreachableHeading = (host, error) =>
	error?.name === "TimeoutError" || ["ECONNREFUSED", "ECONNRESET", "EPIPE", "UND_ERR_SOCKET", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT"].includes(codeOf(error))
		? `${host} isn't answering`
		: `Can't reach ${host}`;

/**
 * On a page waiting for a dev server: it asks again every two seconds, and loads once the answer is the server's own,
 * not ContextPen's saying it isn't answering.
 */
const RETRY_SCRIPT = `const again = async () => {
	try {
		const answer = await fetch(location.href, { method: "HEAD", cache: "no-store" });
		if (answer.headers.get("x-contextpen") !== "unreachable") return location.reload();
	} catch {}
	setTimeout(again, 2000);
};
setTimeout(again, 2000);`;

/**
 * The page a page load gets when what a live board shows doesn't answer: where, and why. A dev server's tries again by
 * itself, and loads the page once the server answers (it's starting, or restarting after a change).
 */
const unreachablePage = (target, error, { retry }) =>
	notePage({
		heading: unreachableHeading(target.host, error),
		lines: [
			`ContextPen asked <code>${escapeHtml(target.origin)}</code> for this page, and ${escapeHtml(unreachableWhy(error))}.`,
			...(retry ? ["Start the dev server, or give it a moment to restart: this page loads as soon as it answers."] : []),
		],
		actions: ['<a class="go" href="">Try again</a>', ...(retry ? ['<span role="status">Checking every 2 s…</span>'] : [])],
		script: retry ? RETRY_SCRIPT : "",
	});

/** Claude's side sends neither an Origin nor fetch metadata, and a browser always sends one of them. */
const claudeOnly = (req) => {
	if (req.headers.origin || req.headers["sec-fetch-site"]) throw new HttpError(403, "That's for Claude's side, not for a page.");
};

/** A request from a page rather than Claude's side: a browser always says where it comes from. */
const isPageRequest = (req) => Boolean(req.headers.origin || req.headers["sec-fetch-site"]);
/** One of the hub's own pages: the browser says it's the same origin, and no page can say that for another. */
const isHubPage = (req) => req.headers["sec-fetch-site"] === "same-origin" || HUB_ORIGINS.has(String(req.headers.origin ?? "").toLowerCase());

/**
 * Who presses Send for a board's marks. A page whose own scripts run beside the kit can't be the one: whatever the
 * kit can do there, they can too. So on a page Claude made and on a dev server's, Send is the hub's own button, in a
 * frame of the hub's origin laid over the kit's ("frame": no script of the page reaches into it, and the hub takes a
 * Send from nowhere else). A site that isn't on this machine, shown with its scripts, and a page that opened its own
 * board have no Send on the page at all ("claude": it's in Claude Code, or the marks go with the next message). The
 * hub's own pages, where only its scripts run, send for themselves ("page").
 */
const sendWayOf = (board) => (board.opener || board.remote ? "claude" : board.kind === "page" || board.live ? "frame" : "page");

/** A board's secret, made the first time it's needed: a page on another origin shows it to touch the board. */
const secretOf = (board) => {
	if (!board.secret) {
		board.secret = randomBytes(18).toString("base64url");
		save(board);
	}
	return board.secret;
};

/** Where a board's own page lives when it isn't one of the hub's: Claude's pages on the page port, or the page that opened it. */
const originsOf = (board) => {
	if (board.kind === "page") return new Set([`http://127.0.0.1:${pagePort}`, `http://localhost:${pagePort}`, `http://[::1]:${pagePort}`]);
	if (board.live && board.livePort) return new Set([...liveHosts(board)].map((host) => `http://${host}`));
	if (board.opener) return new Set([board.opener]);
	return new Set();
};

const sameSecret = (given, secret) => {
	const a = Buffer.from(String(given ?? ""));
	const b = Buffer.from(String(secret ?? ""));
	return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
};

/**
 * Whether a page may touch a board: Claude's side and the hub's own pages may; a page on another origin only when
 * it's the board's own page, from its own origin, showing the board's secret. Any other page on this machine (a dev
 * server, a script one loads) gets nothing, even knowing the board's id.
 */
const pageMay = (req, board, url = null) => {
	if (!isPageRequest(req) || isHubPage(req)) return;
	const origin = String(req.headers.origin ?? "").toLowerCase();
	const given = req.headers["x-contextpen-secret"] ?? url?.searchParams.get("secret");
	if (!board || !originsOf(board).has(origin) || !sameSecret(given, board.secret)) throw new HttpError(403, "That page can't touch this board.");
};

/** A body as it came (a film, a picture), up to `limit` bytes. */
const readRaw = (req, limit) =>
	new Promise((resolveBody, reject) => {
		const chunks = [];
		let size = 0;
		let over = false;
		req.on("data", (chunk) => {
			size += chunk.length;
			if (over) {
				if (size > limit + 64 * 1024 * 1024) req.destroy();
				return;
			}
			if (size > limit) {
				over = true;
				chunks.length = 0;
				reject(new HttpError(413, "Too large."));
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			if (!over) resolveBody(Buffer.concat(chunks));
		});
		req.on("error", reject);
	});

const readBody = (req, limit = 12 * 1024 * 1024) =>
	new Promise((resolveBody, reject) => {
		const chunks = [];
		let size = 0;
		let over = false;
		req.on("data", (chunk) => {
			size += chunk.length;
			if (over) {
				// The rest is read and dropped, so the page hears why; past a bound the line is cut.
				if (size > limit + 64 * 1024 * 1024) req.destroy();
				return;
			}
			if (size > limit) {
				over = true;
				chunks.length = 0;
				reject(new HttpError(413, "Too large."));
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			if (over) return;
			if (size === 0) return resolveBody({});
			try {
				const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
				resolveBody(body && typeof body === "object" ? body : {});
			} catch {
				reject(new HttpError(400, "Send JSON."));
			}
		});
		req.on("error", reject);
	});

const CONTENT_TYPES = { ".js": "text/javascript; charset=utf-8", ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml" };

/** The mark, for the hub's own pages. */
const ICON_LINK = '<link rel="icon" href="/favicon.svg" type="image/svg+xml">';

/**
 * The hub's own files (the kit's modules, the viewers' scripts, their styles and pages), kept in memory once read
 * and read again only when the file changes, so an edit to a checkout shows at the next load. A file that can't be
 * read any more (the plugin's folder replaced under a running hub, which then stops) is served as it was kept: the
 * copy this hub's code goes with.
 */
const webFiles = new Map();
const webFileOf = (path) => {
	const kept = webFiles.get(path);
	try {
		const stat = statSync(path);
		if (!stat.isFile()) return null;
		const stamp = `${stat.size}:${stat.mtimeMs}:${stat.ino}`;
		if (kept?.stamp === stamp) return kept;
		const body = readFileSync(path);
		const file = { stamp, body, etag: `"${createHash("sha1").update(body).digest("base64url")}"` };
		webFiles.set(path, file);
		return file;
	} catch {
		return kept ?? null;
	}
};

/** Whether the copy the browser holds is the one there is: If-None-Match names its ETag (weak or not), or is "*". */
const holdsCurrent = (req, etag) =>
	String(req.headers["if-none-match"] ?? "")
		.split(",")
		.map((tag) => tag.trim().replace(/^W\//, ""))
		.some((tag) => tag === "*" || tag === etag.replace(/^W\//, ""));

/**
 * One of the hub's own files. Its scripts and styles are asked about again at every load (no-cache), and a browser
 * whose copy is current gets a 304, not the kit again: it runs the copy it holds, compiled once. The hub's pages
 * are sent whole and never kept, since a page may be made for the request.
 */
const serveWebFile = (req, res, name, transform) => {
	const path = join(WEB, name);
	const file = path.startsWith(WEB + sep) ? webFileOf(path) : null;
	if (!file) return send(req, res, 404, "Not found.");
	const type = CONTENT_TYPES[extname(name)] ?? "application/octet-stream";
	const isPage = extname(name) === ".html";
	// A page carrying the kit loads the scripts from another origin; the hub's own pages are for no one else to read
	// or frame.
	const access = isPage ? (name === "canvas.html" ? canvasGuard(req) : FRAME_GUARD) : corsHeaders(req);
	if (isPage || transform) {
		const text = file.body.toString("utf8");
		res.writeHead(200, { "content-type": type, "cache-control": "no-store", ...access });
		res.end(transform ? transform(text) : text);
		return;
	}
	// Who may read a script depends on the page asking for it, so the browser keeps a copy for each Origin.
	const headers = { "cache-control": "no-cache", etag: file.etag, vary: "origin", ...access };
	if (holdsCurrent(req, file.etag)) {
		res.writeHead(304, headers);
		res.end();
		return;
	}
	res.writeHead(200, { ...headers, "content-type": type, "content-length": file.body.length });
	res.end(file.body);
};

/**
 * Streams a file with byte ranges, which a video needs to seek; a seek that cancels a read closes the file. A file
 * the browser is to ask about again (no-cache) carries an ETag of its size and time, so a copy still current gets a
 * 304 instead of the whole file.
 */
const serveFile = (req, res, file, type, { cache = "no-store", headers: more = corsHeaders(req) } = {}) => {
	const { size, mtimeMs } = statSync(file);
	const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
	const etag = cache === "no-cache" ? `W/"${size.toString(36)}-${Math.round(mtimeMs * 1000).toString(36)}"` : null;
	const headers = { "content-type": type, "accept-ranges": "bytes", "cache-control": cache, ...(etag ? { etag } : {}), ...more };
	if (etag && holdsCurrent(req, etag)) {
		res.writeHead(304, { etag, "cache-control": cache, ...more });
		res.end();
		return;
	}
	const stream = (options) =>
		pipeline(createReadStream(file, options), res, () => {
			// A reader that went away, or a file that can't be read: the response just ends.
		});
	if (range) {
		const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
		const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
		if (start >= size || start > end) {
			res.writeHead(416, { "content-range": `bytes */${size}` });
			res.end();
			return;
		}
		res.writeHead(206, { ...headers, "content-range": `bytes ${start}-${end}/${size}`, "content-length": end - start + 1 });
		stream({ start, end });
		return;
	}
	res.writeHead(200, { ...headers, "content-length": size });
	stream({});
};

const VENDOR = join(WEB, "vendor");
const VENDOR_TYPES = {
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".woff2": "font/woff2",
	".ttf": "font/ttf",
	".json": "application/json",
	".wasm": "application/wasm",
};

/**
 * The canvas's and the 3D view's libraries, built into web/vendor: chunks and fonts named by their content keep;
 * the rest (excalidraw.js, three.js, the styles, fonts named plainly) are asked about again, and a copy still
 * current gets a 304.
 */
const serveVendor = (req, res, path) => {
	const file = resolve(WEB, `.${decodeURIComponent(path)}`);
	const type = VENDOR_TYPES[extname(file).toLowerCase()];
	if (!file.startsWith(VENDOR + sep) || !type || !existsSync(file) || !statSync(file).isFile()) return send(req, res, 404, "Not found.");
	const named = /[-.][A-Za-z0-9_-]{8,}\.(js|woff2|ttf)$/.test(file) && !/\/(excalidraw|mermaid)\.js$/.test(file);
	return serveFile(req, res, file, type, { cache: named ? "public, max-age=31536000, immutable" : "no-cache" });
};

/** The host the browser used for the hub (localhost or 127.0.0.1), so the kit and the page are one origin. */
const hubHost = (req) => {
	const host = String(req?.headers.host ?? "").toLowerCase();
	return LOCAL_HOSTS.has(host) ? host : `${HOST}:${PORT}`;
};

/**
 * early.js on one line, for the top of a page the hub serves: before the page's own scripts, and without moving their
 * line numbers, so what a recording says about where in them motion starts is where it is in the file.
 */
const EARLY = `<script>${readFileSync(join(WEB, "early.js"), "utf8")
	.replace(/^\/\*\*[\s\S]*?\*\/\s*/, "")
	.replace(/\s*\n\s*/g, " ")
	.trim()}</script>`;
const withEarly = (html, early = EARLY) => {
	const after = /<head(\s[^>]*)?>/i.exec(html) ?? /<html(\s[^>]*)?>/i.exec(html) ?? /^\s*<!doctype[^>]*>/i.exec(html);
	const at = after ? after.index + after[0].length : 0;
	return `${html.slice(0, at)}${early}${html.slice(at)}`;
};

/** The kit's scripts: it and what it imports, the most a proxied page may run. */
const KIT_MODULES = ["kit.js", "engine.js", "orbit.js", "recorder.js", "recording-words.js", "recording-review.js", "easing-editor.js", "states.js", "canvas-film.js", "canvas-paint.js", "three-scene.js"];

const kitTag = (boardId, req, nonce) =>
	`<script type="module"${nonce ? ` nonce="${nonce}"` : ""} src="http://${hubHost(req)}/kit.js?board=${boardId}"></script>`;

const escapeHtml = (text) =>
	String(text).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
/** A value written into a page's script: as JSON, and never able to close the script it's in. */
const inScript = (value) => JSON.stringify(value).replace(/</g, "\\u003c");

/**
 * A page fetched and shown through the hub, with the kit added: best for static pages and dev servers.
 * The site's own scripts don't run: the page is on the hub's origin, where a script could read every project's
 * marks. Its markup and styles show as the server sent them.
 */
const proxyPage = async (req, res, board) => {
	let upstream;
	let html;
	try {
		upstream = await fetch(board.page, {
			headers: { accept: "text/html", "user-agent": "Mozilla/5.0 (ContextPen)" },
			signal: AbortSignal.timeout(15_000),
		});
		const landed = new URL(upstream.url);
		// The hub, its page port or a live board's port: never a copy of ContextPen's own page, its kit and all.
		if (isLoopbackAddress(landed) && isOwnPort(portOf(landed))) {
			await upstream.body?.cancel().catch(() => {});
			return sendHtml(
				res,
				notePage({
					heading: "That address leads back to ContextPen",
					lines: [`<code>${escapeHtml(board.page)}</code> lands on one of ContextPen's own addresses, which shows no page of its own here. Ask Claude to open the page, file or canvas itself.`],
					actions: ['<a class="go" href="/">Go to ContextPen</a>'],
				}),
				{},
				400
			);
		}
		if (!(upstream.headers.get("content-type") ?? "").includes("text/html")) {
			await upstream.body?.cancel().catch(() => {});
			res.writeHead(302, { location: board.page });
			res.end();
			return;
		}
		html = await upstream.text();
	} catch (error) {
		// Not there, not answering, or not to be trusted: the tab says so, and what to do, rather than show an error's JSON.
		return sendHtml(
			res,
			notePage({
				heading: unreachableHeading(new URL(board.page).host, error),
				lines: [`ContextPen asked for <code>${escapeHtml(board.page)}</code> to show it here, and ${escapeHtml(unreachableWhy(error))}.`],
				actions: ['<a class="go" href="">Try again</a>', `<a href="${escapeHtml(board.page)}">Open the site itself</a>`],
			}),
			{},
			error?.name === "TimeoutError" ? 504 : 502
		);
	}
	const landed = new URL(upstream.url);
	const hub = `http://${hubHost(req)}`;
	const nonce = randomBytes(16).toString("base64");
	const base = `<base href="${escapeHtml(upstream.url)}">`;
	html = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (head) => `${head}${base}`) : `${base}${html}`;
	const lastBody = html.toLowerCase().lastIndexOf("</body>");
	const tag = kitTag(board.id, req, nonce);
	html = lastBody >= 0 ? `${html.slice(0, lastBody)}${tag}${html.slice(lastBody)}` : `${html}${tag}`;
	sendHtml(res, html, {
		"content-security-policy": [
			`script-src 'nonce-${nonce}' ${KIT_MODULES.map((name) => `${hub}/${name}`).join(" ")}`,
			"object-src 'none'",
			"form-action 'none'",
			`base-uri ${landed.origin}`,
			"frame-ancestors 'self'",
		].join("; "),
	});
};

// --- A dev server on this machine, live -------------------------------------------------------------------------------

/** An address's port: the one it names, or its scheme's. */
const portOf = (url) => Number(url.port || (url.protocol === "https:" ? 443 : 80));

/** Whether an address names this machine as a browser does: localhost, 127.0.0.1, ::1 or *.localhost. */
const isLoopbackAddress = (address) => {
	try {
		const host = new URL(address).hostname.replace(/^\[|\]$/g, "").toLowerCase();
		return host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".localhost");
	} catch {
		return false;
	}
};

/** The ports ContextPen answers on itself: the hub's, the page port, and each live board's, running or not. */
const isOwnPort = (port) => port === PORT || port === pagePort || [...boards.values()].some((board) => board.livePort === port);

/**
 * Whether an address is a dev server on this machine (localhost, 127.0.0.1, ::1, *.localhost), over http or https, and
 * not one of ContextPen's own ports. Such a page is shown live: its own scripts run, so its motion, its canvases and its
 * three.js scenes are there to mark and record. Any other site is shown without its scripts.
 */
const isLocalDevAddress = (address) => {
	try {
		const url = new URL(address);
		return isLoopbackAddress(url) && (url.protocol === "http:" || url.protocol === "https:") && !isOwnPort(portOf(url));
	} catch {
		return false;
	}
};

/**
 * What an address of ContextPen's own shows, for when Claude opens one it was shown: on a live board's port, what that
 * board shows (its dev server, or its site elsewhere), at the same path; on the page port, the page Claude made; on the
 * hub's port, the board its page names. Null for any other address.
 */
const shownAt = (url) => {
	if (!isLoopbackAddress(url)) return null;
	const port = portOf(url);
	if (port === PORT) {
		const board = boards.get(url.searchParams.get("board") ?? "");
		return board ? { board } : null;
	}
	if (port === pagePort) {
		const board = boards.get(/^\/p\/(b_[a-z0-9]+)\//.exec(url.pathname)?.[1] ?? "");
		return board?.kind === "page" ? { file: board.file } : null;
	}
	const board = [...boards.values()].find((one) => one.kind === "web" && one.livePort === port);
	return board ? { address: new URL(`${url.pathname}${url.search}${url.hash}`, board.page), remote: Boolean(board.remote) } : null;
};

/** Each live board's own port: board id → { server, port }. A page's paths (/_next/…) need an origin of their own. */
const live = new Map();
const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "trailer", "proxy-authorization", "proxy-authenticate"]);

/**
 * A site elsewhere's own host name on this machine, one per board (cp-b-1a2b3c4d.localhost): a browser takes any
 * *.localhost to this machine. Cookies are kept by host, not by port, so this keeps the site's cookies and
 * localhost's apart, both ways.
 */
const remoteHost = (board) => `cp-${board.id.replace(/_/g, "-")}.localhost`;

/**
 * Where a live board is shown, always over plain http (a browser takes http://localhost for a secure origin, so a dev
 * server's https page works there too). A dev server on this machine: on its own host name (its cookies are the
 * host's, not the port's), and on localhost for ::1, as the live port listens on 127.0.0.1, which localhost reaches.
 * A site elsewhere: on its board's own host.
 */
const liveOrigin = (board) => {
	if (board.remote) return `http://${remoteHost(board)}:${board.livePort}`;
	const host = new URL(board.page).hostname;
	return `http://${host === "127.0.0.1" ? host : "localhost"}:${board.livePort}`;
};
/** The Host a live port answers to: this machine's names for a dev server, the board's own host for a site elsewhere. */
const liveHosts = (board) =>
	new Set(board.remote ? [`${remoteHost(board)}:${board.livePort}`] : [`127.0.0.1:${board.livePort}`, `localhost:${board.livePort}`, `[::1]:${board.livePort}`]);
/** An address on the live port, said as the dev server's own: what it sees is itself. */
const toDevServer = (board, value) => {
	const text = String(value ?? "");
	const lower = text.toLowerCase();
	for (const host of liveHosts(board)) {
		const ours = `http://${host}`;
		if (lower.startsWith(ours) && ["", "/", "?", "#"].includes(lower.charAt(ours.length))) return `${new URL(board.page).origin}${text.slice(ours.length)}`;
	}
	return text;
};

/**
 * Words a live board's page made (its outline, a mark, a recording, an answer) in the page's own terms, for Claude: an
 * address on the live port, by any name the port answers to, with its scheme or without (localhost:57957/site.css), is
 * said as the dev server's own, or the site's, as toDevServer says a request's. Claude knows the page and its files by
 * those; the port that shows them is ContextPen's. Any other address, the dev server's own among them, stays as it is.
 * Answers a function of words, which leaves any other board's as they are.
 */
const ownAddressesFor = (board) => {
	if (board?.kind !== "web" || !board.live || !board.livePort) return (words) => words;
	const own = new URL(board.page);
	const names = [...liveHosts(board)].map((host) => host.replace(/[.[\]]/g, "\\$&")).join("|");
	// A whole name and a whole port only: never the end of a longer name, nor the start of a longer port.
	const shown = new RegExp(`(?<![\\w.-])(http://)?(?:${names})(?!\\d)`, "gi");
	return (words) => (typeof words === "string" ? words.replace(shown, (_, scheme) => (scheme ? own.origin : own.host)) : words);
};

/** A site elsewhere's cookie names, as it set them; the most kept per board. */
const MAX_COOKIE_NAMES = 200;
/** The cookie that lists what a site elsewhere's own scripts set on its board's host (see noteScriptCookies). */
const SCRIPT_COOKIES = "__contextpen_js";
const cookieName = (cookie) => String(cookie).split(";")[0].split("=")[0].trim();

/** The names a site elsewhere sets in its answers, kept with its board, so they go back to it, and only they. */
const noteCookies = (board, setCookies) => {
	const names = new Set(board.cookies ?? []);
	const before = names.size;
	for (const cookie of setCookies) {
		const name = cookieName(cookie);
		if (name && name.length <= 256 && name !== SCRIPT_COOKIES) names.add(name);
	}
	if (names.size === before) return;
	board.cookies = [...names].slice(-MAX_COOKIE_NAMES);
	save(board);
};

/**
 * The cookies a request takes to a site elsewhere: the ones it set, in its answers or from its own scripts, and none
 * of another app's on this machine (a dev server's `Domain=localhost` session, say). Null when none are left.
 */
const ownCookies = (board, header) => {
	const pairs = String(header ?? "")
		.split(";")
		.map((one) => one.trim())
		.filter(Boolean);
	const names = new Set(board.cookies ?? []);
	const listed = pairs.find((one) => cookieName(one) === SCRIPT_COOKIES);
	if (listed) {
		try {
			for (const name of decodeURIComponent(listed.slice(listed.indexOf("=") + 1)).split(",").slice(0, 100)) if (name) names.add(name);
		} catch {
			// A list that doesn't read: the names from the site's answers still count.
		}
	}
	const kept = pairs.filter((one) => cookieName(one) !== SCRIPT_COOKIES && names.has(cookieName(one)));
	return kept.length ? kept.join("; ") : null;
};

/**
 * Runs first on a site elsewhere's pages: each cookie its own scripts set is named in one more cookie of its host,
 * as it's set, so the next request carries both and the hub lets that one through (a sign-in kept by a script).
 */
const noteScriptCookies = (mark) => {
	const own = Object.getOwnPropertyDescriptor(Document.prototype, "cookie");
	if (!own?.get || !own.set) return;
	Object.defineProperty(Document.prototype, "cookie", {
		configurable: true,
		enumerable: own.enumerable,
		get() {
			return own.get.call(this);
		},
		set(value) {
			own.set.call(this, value);
			const name = String(value).split(";")[0].split("=")[0].trim();
			if (!name || name === mark) return;
			const listed = own.get.call(this).split(/;\s*/).find((one) => one.startsWith(`${mark}=`)) ?? "";
			let names;
			try {
				names = new Set(decodeURIComponent(listed.slice(mark.length + 1)).split(",").filter(Boolean));
			} catch {
				names = new Set();
			}
			if (names.has(name) || names.size >= 100) return;
			names.add(name);
			own.set.call(this, `${mark}=${encodeURIComponent([...names].join(","))}; path=/; max-age=31536000; samesite=lax`);
		},
	});
};
/** On one line, as early.js is: a page's own lines stay where they are. */
const NOTE_SCRIPT_COOKIES = `(${noteScriptCookies})(${JSON.stringify(SCRIPT_COOKIES)});`.replace(/\s*\n\s*/g, " ");
/** early.js as a site elsewhere has it: the note of its scripts' cookies first. */
const EARLY_REMOTE = EARLY.replace("<script>", () => `<script>${NOTE_SCRIPT_COOKIES}`);

/** Which address a dev server named "localhost" answers on (127.0.0.1 or ::1, as it bound), found once. */
const devHosts = new Map();
const answers = (host, port) =>
	new Promise((done) => {
		const socket = connect({ host, port });
		socket.setTimeout(1500, () => {
			socket.destroy();
			done(false);
		});
		socket.once("connect", () => {
			socket.destroy();
			done(true);
		});
		socket.once("error", () => done(false));
	});
/**
 * Whether anything answers on a dev server's port on this machine now, at either of localhost's addresses. Asked as a
 * board is opened, so a dev server that isn't running yet is said to be so; nothing is kept of a miss.
 */
const devAnswers = async (address) => {
	const target = new URL(address);
	const name = target.hostname.replace(/^\[|\]$/g, "").toLowerCase();
	for (const host of name === "localhost" || name.endsWith(".localhost") ? ["127.0.0.1", "::1"] : [name]) if (await answers(host, portOf(target))) return true;
	return false;
};
const devHostOf = async (board) => {
	const target = new URL(board.page);
	const name = target.hostname.replace(/^\[|\]$/g, "").toLowerCase();
	if (name !== "localhost" && !name.endsWith(".localhost")) return name;
	if (devHosts.has(board.id)) return devHosts.get(board.id);
	const port = Number(target.port || 80);
	for (const host of ["127.0.0.1", "::1"]) {
		if (await answers(host, port)) {
			devHosts.set(board.id, host);
			return host;
		}
	}
	return "127.0.0.1";
};

/**
 * Changes a page's markup outside its <script> elements, leaving what's in them as it is: a framework's data there
 * (React's server payload) counts its own bytes, so an address made longer in it would break what the page reads.
 */
const outsideScripts = (html, change) =>
	html
		.split(/(<script\b[^>]*>[\s\S]*?<\/script\s*>)/i)
		.map((part, index) => (index % 2 ? part : change(part)))
		.join("");

/** What a site elsewhere says that mustn't stick to localhost: HSTS, its other protocols, clearing the origin's data. */
const REMOTE_ONLY = ["strict-transport-security", "alt-svc", "clear-site-data", "report-to", "reporting-endpoints", "nel", "x-frame-options", "public-key-pins"];
/** What a dev server on https says that is for https alone: the live port shows it over http. */
const HTTPS_ONLY = ["strict-transport-security", "alt-svc"];
/**
 * How the live port reaches what it shows: a dev server on this machine, or a site elsewhere (over HTTPS, as it is).
 * `tls` is how it talks TLS there: by the name a server picks its certificate by (never an address), and, for a dev
 * server on this machine, taking the certificate it has, which it made for itself and no one has signed.
 */
const upstreamOf = async (board) => {
	const target = new URL(board.page);
	const secure = target.protocol === "https:";
	const name = target.hostname.replace(/^\[|\]$/g, "");
	return {
		target,
		secure,
		host: board.remote ? name : await devHostOf(board),
		port: Number(target.port || (secure ? 443 : 80)),
		tls: secure ? { ...(isIP(name) === 0 ? { servername: name } : {}), ...(board.remote ? {} : { rejectUnauthorized: false }) } : {},
	};
};

/**
 * A site elsewhere isn't hammered through ContextPen: its site would take a flood for an attack and turn this machine
 * away. So, for a minute at a time:
 * - the same request (its method, address and query, server action, and a small body) sent over and over is held
 *   back, and so is a path asked for more than `ceiling` times whatever its query, as a loop that changes it does;
 * - a request the site keeps refusing (403, 429, 5xx or no answer) is held back, and everything is when much is
 *   refused at once. A 401, a 404 or another answer about the request itself counts for that request alone, and
 *   takes more.
 * The person can let a hold through from the page's notice; a request let through isn't held again for being sent
 * often, for a while.
 */
const HOLD_BACK = { window: 10_000, same: 6, soft: 12, any: 30, pause: 60_000, sent: { GET: 40, other: 10 }, ceiling: 300, allowed: 10 * 60_000 };
/** A request body small enough to tell requests apart by: read whole before it goes, and known by its hash. */
const SMALL_BODY = 16 * 1024;
const guards = new Map();
const guardOf = (board) => {
	if (!guards.has(board.id)) {
		guards.set(board.id, { sent: new Map(), paths: new Map(), fails: new Map(), misses: new Map(), all: [], held: new Map(), allHeld: null, allowed: new Map() });
	}
	const guard = guards.get(board.id);
	/** How often a key came up within the window, this time included. */
	const count = (map, key, now) => {
		const since = now - HOLD_BACK.window;
		if (map.size > 2_000) for (const [one, times] of map) if (times.at(-1) <= since) map.delete(one);
		const times = (map.get(key) ?? []).filter((t) => t > since);
		times.push(now);
		map.set(key, times);
		return times.length;
	};
	/** A hold, as it's kept: what it holds, until when, and why ("sent" or "refused"), with what the words need. */
	const hold = (key, what) => {
		const held = { key, until: Date.now() + HOLD_BACK.pause, ...what };
		if (key === "*") guard.allHeld = held;
		else guard.held.set(key, held);
		return held;
	};
	/** The hold a request is under, if any: everything's, its path's, or its own. */
	const heldOn = ({ one, path }) => {
		const now = Date.now();
		return [guard.allHeld, guard.held.get(path), guard.held.get(one)].find((held) => held && held.until > now) ?? null;
	};
	const allowed = (key) => (guard.allowed.get(key) ?? 0) > Date.now();
	return {
		heldOn,
		/** A request on its way. Answers the hold it starts: it was sent too often, or its path was asked for too often. */
		sent: (keys, method) => {
			const now = Date.now();
			const limit = method === "GET" || method === "HEAD" ? HOLD_BACK.sent.GET : HOLD_BACK.sent.other;
			const times = count(guard.sent, keys.one, now);
			if (times > limit && !allowed(keys.one)) return hold(keys.one, { why: "sent", what: keys.label, times });
			const asked = count(guard.paths, keys.path, now);
			if (asked > HOLD_BACK.ceiling && !allowed(keys.path)) return hold(keys.path, { why: "sent", what: keys.pathLabel, times: asked });
			return null;
		},
		/** A request that failed, by its status or "error" (no answer). Answers the hold it starts, if it starts one. */
		failed: (keys, status) => {
			const now = Date.now();
			const was = heldOn(keys);
			let started = null;
			if (status === "error" || status === 403 || status === 429 || status >= 500) {
				if (count(guard.fails, keys.one, now) >= HOLD_BACK.same) started = hold(keys.one, { why: "refused", what: keys.label, status });
				guard.all = guard.all.filter((t) => t > now - HOLD_BACK.window);
				guard.all.push(now);
				if (guard.all.length >= HOLD_BACK.any) started = hold("*", { why: "refused", what: "this page's requests", status });
			} else if (count(guard.misses, keys.one, now) >= HOLD_BACK.soft) started = hold(keys.one, { why: "refused", what: keys.label, status });
			return was ? null : started;
		},
		/** The person lets a hold through: it's lifted, its counts start again. Answers whether it was on. */
		clear: (key) => {
			const now = Date.now();
			if (key === "*") {
				const was = (guard.allHeld?.until ?? 0) > now;
				guard.allHeld = null;
				guard.all = [];
				return was;
			}
			const was = (guard.held.get(key)?.until ?? 0) > now;
			guard.held.delete(key);
			for (const map of [guard.sent, guard.paths, guard.fails, guard.misses]) map.delete(key);
			guard.allowed.set(key, now + HOLD_BACK.allowed);
			return was;
		},
	};
};

/** What the guard knows a request by: itself (method, address, server action, small body), and its path alone. */
const requestKeys = (req, body = null) => {
	const address = String(req.url ?? "/");
	const path = address.split("?")[0];
	const named = req.headers["next-action"];
	const action = typeof named === "string" && named ? ` (server action ${named.slice(0, 80)})` : "";
	const socket = req.headers.upgrade ? " (WebSocket)" : "";
	const hash = body?.length ? ` #${createHash("sha1").update(body).digest("hex").slice(0, 12)}` : "";
	return {
		one: `${req.method} ${address}${action}${socket}${hash}`,
		path: `* ${path}`,
		label: `${req.method} ${flat(address, 160)}${action}${socket}`,
		pathLabel: `requests for ${flat(path, 160)}`,
	};
};

/** A hold in words: what's held, and why. */
const heldWords = (board, held) => {
	const host = new URL(board.page).host;
	const window = `${HOLD_BACK.window / 1000} s`;
	if (held.key === "*") return { what: `this page's requests to ${host}`, why: "many of them failed at once, and its site may take that for an attack" };
	const what = `${held.what} to ${host}`;
	if (held.why === "sent") {
		const did = held.key.startsWith("* ") ? "asked for it" : "sent it";
		return { what, why: `the page ${did} ${held.times} times in ${window}, and its site may take that for an attack` };
	}
	return { what, why: `the page kept repeating it and the site kept refusing (${held.status === "error" ? "no answer" : held.status})` };
};

/** Tells the person a site's requests are held back, once each time a hold starts, with a way to let it through. */
const heldBack = (board, held) => {
	const { what, why } = heldWords(board, held);
	emit(board.id, "notice", {
		text: `ContextPen is holding back ${what} for a minute: ${why}.`,
		action: { label: "Let it through", path: `/api/boards/${board.id}/hold/clear`, body: { key: held.key } },
	});
};

/**
 * A page load, not one of a page's own requests: what comes back is what the browser shows. A browser says which it is
 * (a page's fetch asking for HTML, as Turbo's and htmx's do, isn't one); one that doesn't, by asking for HTML.
 */
const isNavigation = (req) => {
	const mode = req.headers["sec-fetch-mode"];
	return mode ? mode === "navigate" : String(req.headers.accept ?? "").includes("text/html");
};

/**
 * A document the browser shows, in its tab or in a frame, not what a page's scripts fetch: an HTML fragment for htmx or
 * Turbo, or a partial, is the page's own data, and comes as it is. A request that doesn't say is taken for a document.
 */
const isDocument = (req) => {
	if (req.headers["hx-request"] || req.headers["turbo-frame"] || req.headers["x-requested-with"]) return false;
	const dest = req.headers["sec-fetch-dest"];
	return !dest || dest === "document" || dest === "iframe" || dest === "frame";
};

/** A page the browser shows in its tab (gone to by a link or by its address), not one fetched or framed by a page. */
const isTabDocument = (req) => {
	const dest = req.headers["sec-fetch-dest"];
	return dest ? dest === "document" : isNavigation(req);
};

/** The page a held page load gets: what's held and why, the kit, a way to let it through, and a try again once it's over. */
const heldPage = (board, held, { seconds, what, why }) => {
	return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Held back · ContextPen</title>
<style>
:root{color-scheme:light dark;--bg:#f8f8fa;--panel:#fff;--fg:#1d1d1f;--muted:#6d6d72;--line:#e5e5e7;--you:#2563eb}
@media (prefers-color-scheme:dark){:root{--bg:#1b1b1d;--panel:#232325;--fg:#eaeaec;--muted:#a1a1a6;--line:#333338;--you:#86a8ff}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:15px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;-webkit-font-smoothing:antialiased}
main{max-width:520px;margin:24px 16px;padding:24px 26px;background:var(--panel);border:1px solid var(--line);border-radius:14px}
h1{font-size:19px;line-height:1.3;font-weight:650;margin:0 0 8px}
p{margin:0 0 18px;color:var(--muted)}
.row{display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin:0}
.row button,.row a{font:inherit;font-size:14px;border-radius:9px;padding:7px 13px;cursor:pointer;text-decoration:none}
.row button{border:0;background:var(--you);color:var(--bg)}
.row button:disabled{opacity:.6;cursor:default}
.row a{border:1px solid var(--line);color:inherit}
.row span{font-size:13px}
</style>
<main><h1>ContextPen is holding this page back</h1><p>${escapeHtml(`It's holding back ${what} for a minute: ${why}.`)}</p><p class="row"><button type="button">Let it through</button><a href="">Try again</a><span>Trying again in <b>${seconds}</b> s</span></p></main>
<script>
const left = document.querySelector(".row b");
let seconds = ${seconds};
const tick = setInterval(() => {
	seconds -= 1;
	left.textContent = String(Math.max(0, seconds));
	if (seconds > 0) return;
	clearInterval(tick);
	location.reload();
}, 1000);
document.querySelector(".row button").addEventListener("click", async (event) => {
	event.currentTarget.disabled = true;
	const headers = { "content-type": "application/json", "x-contextpen-secret": ${inScript(secretOf(board))} };
	await fetch(${inScript(`${ORIGIN}/api/boards/${board.id}/hold/clear`)}, { method: "POST", headers, body: JSON.stringify({ key: ${inScript(held.key)} }) }).catch(() => null);
	location.reload();
});
</script>
<script type="module" src="${ORIGIN}/kit.js?board=${board.id}&secret=${secretOf(board)}"></script>`;
};

/** A request held back: a page load gets a page that says why and tries again, any other request a line of text. */
const answerHeld = (req, res, board, held) => {
	req.resume();
	const seconds = Math.max(1, Math.ceil((held.until - Date.now()) / 1000));
	const { what, why } = heldWords(board, held);
	const headers = { "retry-after": String(seconds), "cache-control": "no-store" };
	if (!isNavigation(req)) {
		res.writeHead(429, { ...headers, "content-type": "text/plain; charset=utf-8" });
		res.end(`ContextPen is holding back ${what} for ${seconds} s: ${why}.`);
		return;
	}
	res.writeHead(429, { ...headers, "content-type": "text/html; charset=utf-8" });
	res.end(heldPage(board, held, { seconds, what, why }));
};

/** A small body read whole, or null when the page went before all of it came. */
const wholeBody = (req) =>
	new Promise((done) => {
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => done(Buffer.concat(chunks)));
		req.on("error", () => done(null));
		req.on("close", () => done(req.complete ? Buffer.concat(chunks) : null));
	});

const liveHandler = (board) => async (req, res) => {
	lastActivity = Date.now();
	const named = String(req.headers.host ?? "").toLowerCase();
	if (!liveHosts(board).has(named)) {
		req.resume();
		// A site elsewhere opened at its earlier address (localhost): sent on to its own host, nothing passed to the site.
		const loopback = [`127.0.0.1:${board.livePort}`, `localhost:${board.livePort}`, `[::1]:${board.livePort}`].includes(named);
		if (board.remote && loopback && (req.method === "GET" || req.method === "HEAD")) {
			res.writeHead(307, { location: `${liveOrigin(board)}${req.url ?? "/"}`, "cache-control": "no-store" });
			res.end();
			return;
		}
		res.writeHead(421, { "content-type": "text/plain; charset=utf-8" });
		res.end(board.remote ? `ContextPen shows this site on ${liveOrigin(board)} only.` : "ContextPen answers on 127.0.0.1 and localhost only.");
		return;
	}
	const target = new URL(board.page);
	const ours = liveOrigin(board);
	// Never round to itself, nor through another of ContextPen's ports: the dev server is elsewhere.
	if (isLoopbackAddress(target) && isOwnPort(portOf(target))) {
		req.resume();
		res.writeHead(508, { "content-type": "text/plain; charset=utf-8" });
		res.end(`ContextPen: this board points at ContextPen's own port ${portOf(target)}, not at a dev server. Open the dev server's own address.`);
		return;
	}
	// The page went away (Stop, a reload, a closed tab): its request goes too, so a stream ends where it's made.
	let upstream = null;
	let gone = false;
	res.on("close", () => {
		if (res.writableFinished) return;
		gone = true;
		upstream?.destroy();
	});
	// A site elsewhere: a request sent over and over, or one that keeps failing, is held here, not sent again.
	const guard = board.remote ? guardOf(board) : null;
	const method = req.method ?? "GET";
	const length = Number(req.headers["content-length"]);
	const small = Boolean(guard) && method !== "GET" && method !== "HEAD" && length > 0 && length <= SMALL_BODY;
	const body = small ? await wholeBody(req) : null;
	if (gone || (small && !body)) return;
	const keys = guard ? requestKeys(req, body) : null;
	const held = guard?.heldOn(keys);
	if (held) return answerHeld(req, res, board, held);
	const failed = (status) => {
		const started = guard?.failed(keys, status);
		if (started) heldBack(board, started);
	};
	const starts = guard?.sent(keys, method);
	if (starts) {
		heldBack(board, starts);
		return answerHeld(req, res, board, starts);
	}
	const headers = {};
	for (const [key, value] of Object.entries(req.headers)) if (!HOP_BY_HOP.has(key)) headers[key] = value;
	headers.host = target.host;
	if (headers.origin) headers.origin = toDevServer(board, headers.origin);
	if (headers.referer) headers.referer = toDevServer(board, headers.referer);
	if (board.remote) {
		// The site's own cookies go to it, and no other app's on this machine.
		const cookie = ownCookies(board, headers.cookie);
		if (cookie) headers.cookie = cookie;
		else delete headers.cookie;
	}
	// Plain, so a page can have the kit added.
	headers["accept-encoding"] = "identity";
	const via = await upstreamOf(board);
	if (gone) return;
	upstream = (via.secure ? httpsRequest : httpRequest)(
		{ host: via.host, port: via.port, method, path: req.url, headers, ...via.tls },
		(reply) => {
			if ((reply.statusCode ?? 0) >= 400) failed(reply.statusCode);
			const out = {};
			for (const [key, value] of Object.entries(reply.headers)) if (!HOP_BY_HOP.has(key)) out[key] = value;
			if (out.location) out.location = String(out.location).split(target.origin).join(ours);
			if (board.remote) {
				// Shown on a host of its board's own: nothing of its sticks to localhost, and its cookies are that host's
				// alone (no Domain, so never localhost's nor every *.localhost's).
				for (const key of REMOTE_ONLY) delete out[key];
				if (out["set-cookie"]) {
					const cookies = [].concat(out["set-cookie"]);
					noteCookies(board, cookies);
					out["set-cookie"] = cookies.map((cookie) => cookie.replace(/;\s*domain=[^;]*/gi, ""));
				}
			} else if (via.secure) {
				// A dev server on https, shown over http: its HSTS would hold localhost to https, every port of it.
				for (const key of HTTPS_ONLY) delete out[key];
			}
			const html = method === "GET" && String(reply.headers["content-type"] ?? "").includes("text/html");
			if (!html) {
				res.writeHead(reply.statusCode ?? 502, out);
				// Both ways: an answer cut off closes the page's at once, and a page that goes stops the answer.
				pipeline(reply, res, () => {});
				return;
			}
			// A document the browser shows gets the kit. HTML the page's scripts fetch (a fragment for htmx or Turbo, a
			// partial) is the page's own data: it gets no kit and no early part, only its links to the site kept here.
			const shown = isDocument(req);
			const chunks = [];
			reply.on("data", (chunk) => chunks.push(chunk));
			reply.on("error", () => res.destroy());
			reply.on("end", () => {
				const raw = Buffer.concat(chunks);
				const sent = raw.toString("utf8");
				let text = outsideScripts(sent, (part) => part.split(target.origin).join(ours));
				if (!shown) {
					// Byte for byte as it came, unless it named the site's own address.
					if (text === sent) {
						res.writeHead(reply.statusCode ?? 200, out);
						return res.end(raw);
					}
					for (const key of ["content-length", "etag"]) delete out[key];
					res.writeHead(reply.statusCode ?? 200, out);
					return res.end(text);
				}
				// The page as the dev server made it, with early.js at the top and the kit at the end: the kit's script
				// is the page's own here, so a policy of the page's that would stop it goes.
				const tag = `<script type="module" src="${ORIGIN}/kit.js?board=${board.id}&secret=${secretOf(board)}"></script>`;
				const at = text.search(/<\/body>(?![\s\S]*<\/body>)/i);
				text = at >= 0 ? `${text.slice(0, at)}${tag}${text.slice(at)}` : `${text}${tag}`;
				// early.js last in the <head>, after what the page rendered there: React hydrates the head, and skips a
				// tag it didn't render only after its own (first, it would take it for one of its own). A site elsewhere's
				// has the note of its scripts' cookies first.
				const early = board.remote ? EARLY_REMOTE : EARLY;
				const headEnd = text.search(/<\/head>/i);
				text = headEnd >= 0 ? `${text.slice(0, headEnd)}${early}${text.slice(headEnd)}` : withEarly(text, early);
				for (const key of ["content-length", "content-security-policy", "content-security-policy-report-only", "etag"]) delete out[key];
				res.writeHead(reply.statusCode ?? 200, { ...out, "cache-control": "no-store" });
				res.end(text);
			});
		}
	);
	upstream.on("error", (error) => {
		// The page's own going isn't the site failing: it stays out of the guard.
		if (gone || res.destroyed) return;
		failed("error");
		// It may have moved (restarted on the other address): found again next time.
		devHosts.delete(board.id);
		if (res.headersSent) return res.destroy();
		// Marked as ContextPen's, so a page waiting for the dev server tells this answer from the dev server's own.
		const unanswered = { "cache-control": "no-store", "x-contextpen": "unreachable" };
		// A page load gets a page: a dev server's tries again by itself, so it loads once the server is back.
		if (isNavigation(req)) {
			res.writeHead(502, { ...unanswered, "content-type": "text/html; charset=utf-8" });
			res.end(unreachablePage(target, error, { retry: !board.remote && method === "GET" }));
			return;
		}
		res.writeHead(502, { ...unanswered, "content-type": "text/plain; charset=utf-8" });
		res.end(`ContextPen couldn't reach ${target.origin} (${error.code ?? error.message}).${board.remote ? "" : " Is the dev server running?"}`);
	});
	if (body) upstream.end(body);
	else req.pipe(upstream);
};

/**
 * A WebSocket on the live port (a dev server's hot reload, a site's live updates) goes through to what the board
 * shows: on the board's own host, from its own page, and for a site elsewhere, held back as its requests are.
 */
const liveUpgrade = (board) => async (req, socket, head) => {
	lastActivity = Date.now();
	socket.on("error", () => socket.destroy());
	const refuse = (status, more = []) => socket.end([`HTTP/1.1 ${status}`, ...more, "Connection: close", "", ""].join("\r\n"), () => socket.destroy());
	// A name rebound to this machine, or another site's page: neither reaches the dev server's sockets, nor the site's.
	if (!liveHosts(board).has(String(req.headers.host ?? "").toLowerCase())) return refuse("421 Misdirected Request");
	const origin = req.headers.origin;
	// No Origin is no browser. "null" (a sandboxed frame) only for a dev server: a site elsewhere's sockets carry its cookies.
	const fromOwn = origin === undefined || originsOf(board).has(String(origin).toLowerCase()) || (origin === "null" && !board.remote);
	if (!fromOwn) return refuse("403 Forbidden");
	const shows = new URL(board.page);
	if (isLoopbackAddress(shows) && isOwnPort(portOf(shows))) return refuse("508 Loop Detected");
	const guard = board.remote ? guardOf(board) : null;
	const keys = guard ? requestKeys(req) : null;
	const held = guard?.heldOn(keys);
	if (held) return refuse("429 Too Many Requests", [`Retry-After: ${Math.max(1, Math.ceil((held.until - Date.now()) / 1000))}`]);
	const failed = (status) => {
		const started = guard?.failed(keys, status);
		if (started) heldBack(board, started);
	};
	const { target, secure, host, port, tls } = await upstreamOf(board);
	if (socket.destroyed) return;
	let answered = false;
	const opened = () => {
		const lines = [`${req.method} ${req.url} HTTP/1.1`];
		for (let index = 0; index < req.rawHeaders.length; index += 2) {
			const key = req.rawHeaders[index];
			const lower = key.toLowerCase();
			// A site elsewhere gets its own cookies only, said once below.
			if (lower === "cookie" && board.remote) continue;
			const value = lower === "host" ? target.host : lower === "origin" || lower === "referer" ? toDevServer(board, req.rawHeaders[index + 1]) : req.rawHeaders[index + 1];
			lines.push(`${key}: ${value}`);
		}
		const cookie = board.remote ? ownCookies(board, req.headers.cookie) : null;
		if (cookie) lines.push(`Cookie: ${cookie}`);
		upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
		if (head?.length) upstream.write(head);
		// Its answer to the handshake: a refusal counts as a request's does.
		upstream.once("data", (chunk) => {
			answered = true;
			const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(chunk.toString("latin1", 0, 16))?.[1]);
			if (!status) failed("error");
			else if (status >= 400) failed(status);
		});
		upstream.pipe(socket);
		socket.pipe(upstream);
	};
	const upstream = secure ? tlsConnect({ host, port, ...tls }, opened) : connect(port, host, opened);
	const close = () => {
		socket.destroy();
		upstream.destroy();
	};
	upstream.on("error", () => {
		if (!answered && !socket.destroyed) failed("error");
		close();
	});
	upstream.on("close", close);
	socket.on("close", close);
};

/** A live board's port, listening: the one it had, if it's free, so an open page keeps working. */
const startLive = (board) =>
	new Promise((done) => {
		if (live.has(board.id)) return done(live.get(board.id).port);
		const server = createServer(liveHandler(board));
		server.on("upgrade", liveUpgrade(board));
		const listen = (port) => {
			server.once("error", (error) => {
				if (port !== 0 && error.code === "EADDRINUSE") return listen(0);
				console.error(`ContextPen: no port for ${board.page}: ${error.message}`);
				done(null);
			});
			server.listen(port, HOST, () => {
				const given = server.address().port;
				live.set(board.id, { server, port: given });
				if (board.livePort !== given) {
					board.livePort = given;
					save(board);
				}
				done(given);
			});
		};
		listen(board.livePort ?? 0);
	});

const stopLive = (board) => {
	live.get(board.id)?.server.close();
	live.delete(board.id);
	devHosts.delete(board.id);
};

/** Small outline icons for the home page, by what a board is. */
const ICON = (body) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
const ICONS = {
	canvas: ICON('<rect x="3.5" y="3.5" width="9" height="9" rx="2"/><circle cx="16.5" cy="16.5" r="4"/>'),
	pencil: ICON('<path d="M5 19l3.5-1 9.2-9.2a2.1 2.1 0 0 0-3-3L5.5 15z"/><path d="M13.2 6.8l3 3"/>'),
	upload: ICON('<path d="M12 15.5V4"/><path d="M7 8.5l5-4.5 5 4.5"/><path d="M4 15v3.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V15"/>'),
	page: ICON('<rect x="3.5" y="4" width="17" height="16" rx="2.5"/><path d="M3.5 9h17"/><path d="M8 13h8M8 16h5"/>'),
	web: ICON('<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17"/><path d="M12 3.5c2.4 2.6 3.6 5.4 3.6 8.5s-1.2 5.9-3.6 8.5c-2.4-2.6-3.6-5.4-3.6-8.5s1.2-5.9 3.6-8.5z"/>'),
	video: ICON('<rect x="3.5" y="5" width="17" height="14" rx="2.5"/><path d="M10 9.5v5l4.5-2.5z"/>'),
	audio: ICON('<path d="M4 10v4M8 7v10M12 4v16M16 8v8M20 11v2"/>'),
	image: ICON('<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><circle cx="9" cy="10" r="1.6"/><path d="M20.5 16l-5-5-8.5 8.5"/>'),
	model: ICON('<path d="M12 3.5l7.5 4.2v8.6L12 20.5l-7.5-4.2V7.7z"/><path d="M12 12l7.5-4.3M12 12v8.5M12 12L4.5 7.7"/>'),
	shader: ICON('<circle cx="12" cy="12" r="3.5"/><path d="M12 3v2.5M12 18.5V21M3 12h2.5M18.5 12H21M5.6 5.6l1.8 1.8M16.6 16.6l1.8 1.8M5.6 18.4l1.8-1.8M16.6 7.4l1.8-1.8"/>'),
};

/** What a board is, in a word or two, and its icon. */
const kindOf = (board) => {
	if (board.kind === "page") return { label: "Page Claude made", icon: ICONS.page, filter: "pages" };
	if (board.kind === "web") return { label: "Web page", icon: ICONS.web, filter: "pages" };
	if (board.kind === "canvas") return { label: "Canvas", icon: ICONS.canvas, filter: "canvases" };
	if (board.kind === "demo") return { label: "Demo page", icon: ICONS.pencil, filter: "pages" };
	const type = String(board.mediaType ?? "");
	if (type.startsWith("audio/")) return { label: "Sound", icon: ICONS.audio, filter: "media" };
	if (type.startsWith("image/")) return { label: "Picture", icon: ICONS.image, filter: "media" };
	if (type.startsWith("model/")) return { label: "3D model", icon: ICONS.model, filter: "media" };
	if (type === SHADER_TYPE) return { label: "Shader", icon: ICONS.shader, filter: "media" };
	return { label: board.timeline ? "Edit" : "Video", icon: ICONS.video, filter: "media" };
};

const CHEVRON = ICON('<path d="M9 6l6 6-6 6"/>');

/** The hub's home: start something, and the boards, by project, newest first, with who's there. */
const indexPage = () => {
	const recent = [...boards.values()].sort((a, b) => b.lastSeenAt - a.lastSeenAt).slice(0, 500);
	const groups = new Map();
	for (const board of recent) {
		const project = board.cwd ? (gitRoot(board.cwd) ?? board.cwd) : "";
		if (!groups.has(project)) groups.set(project, []);
		groups.get(project).push(board);
	}
	const projects = liveProjects();
	/** A board with no project can be put in one a session listens in, so its marks reach Claude there. */
	const adopt = (board) => {
		if (board.cwd || projects.length === 0) return "";
		if (projects.length === 1) {
			const [project] = projects;
			const why = `Put it in ${project.name} (${displayHome(project.root)}), so its marks reach Claude there`;
			return `<button type="button" class="adopt" data-adopt="${board.id}" data-cwd="${escapeHtml(project.cwd)}" title="${escapeHtml(why)}">Add to ${escapeHtml(project.name)}</button>`;
		}
		const options = projects.map((project) => `<option value="${escapeHtml(project.cwd)}" title="${escapeHtml(displayHome(project.root))}">${escapeHtml(project.name)}</option>`).join("");
		return `<select class="adopt" data-adopt="${board.id}" aria-label="${escapeHtml(`Put ${board.title} in a project`)}"><option value="">Add to a project…</option>${options}</select>`;
	};
	// Each board's marks, counted in one pass over them all rather than once for every row.
	const counts = new Map();
	for (const mark of marks.values()) counts.set(mark.board, (counts.get(mark.board) ?? 0) + 1);
	const row = (board) => {
		const count = counts.get(board.id) ?? 0;
		const open = openUrlOf(board);
		const title = escapeHtml(board.title);
		const { label, icon, filter } = kindOf(board);
		const meta = [label, `${count} mark${count === 1 ? "" : "s"}`, ago(board.lastSeenAt ?? board.createdAt)].join(" · ");
		const name = open ? `<a href="${escapeHtml(open)}">${title}</a>` : `<b>${title}</b>`;
		const words = [board.title, label, board.page ?? "", board.file ?? ""].join(" ").toLowerCase();
		return `<li data-kind="${filter}" data-words="${escapeHtml(words)}"><span class="kind">${icon}</span><span class="what">${name}<span>${escapeHtml(meta)}</span></span>${adopt(board)}${isConnected(board.id) ? '<span class="live">Open now</span>' : ""}</li>`;
	};
	// What's started here goes to a project: the one a session listens in, or, with several, the person's pick.
	const [only] = projects.length === 1 ? projects : [];
	const startAt = (path) => (only ? `${path}?cwd=${encodeURIComponent(only.cwd)}` : path);
	const chooser = only
		? `<p class="for" data-cwd="${escapeHtml(only.cwd)}"><span>For <b title="${escapeHtml(displayHome(only.root))}">${escapeHtml(only.name)}</b>, where Claude is listening</span></p>`
		: projects.length
			? `<div class="for" role="radiogroup" aria-label="For which project?"><span class="for-ask">For which project?</span>${projects
					.map((project, index) => `<button type="button" role="radio" aria-checked="false" tabindex="${index === 0 ? 0 : -1}" data-cwd="${escapeHtml(project.cwd)}" title="${escapeHtml(displayHome(project.root))}">${escapeHtml(project.name)}</button>`)
					.join("")}</div>`
			: "";
	const sections = [...groups.entries()]
		.map(([project, list], index) => {
			const claude = claudeOf(list[0]);
			const presence = claude.working
				? `<span class="presence">${orbitSvg({ size: 14, state: "working" })}Claude is working</span>`
				: claude.listening
					? '<span class="presence"><i></i>Claude is here</span>'
					: "";
			const name = project ? escapeHtml(basename(project)) : "No project";
			const path = project ? `<code title="${escapeHtml(project)}">${escapeHtml(displayHome(project))}</code>` : "";
			// The newest project and any with a session start open, and the boards in none while there's one to put them
			// in; the rest fold away, as the person last left them.
			const open = index === 0 || claude.listening || (!project && projects.length > 0);
			const words = `${project} ${basename(project)}`.toLowerCase();
			return `<details class="project" data-project="${escapeHtml(project)}" data-words="${escapeHtml(words)}"${open ? " open" : ""}><summary>${CHEVRON}<b>${name}</b><span class="count">${list.length}</span>${path}${presence}</summary><ul>${list.map(row).join("")}</ul></details>`;
		})
		.join("");
	return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ContextPen</title>${ICON_LINK}
<style>
:root{color-scheme:light dark;--bg:#f8f8fa;--panel:#fff;--fg:#1d1d1f;--muted:#6d6d72;--faint:#99999e;--line:#e5e5e7;--soft:#f1f1f3;--you:#2563eb;--claude:#f52a65;--claude-text:#c4234f;--ok:#1f9d63;--cp-you:var(--you);--cp-claude:var(--claude);--cp-point:var(--fg)}
@media (prefers-color-scheme:dark){:root{--bg:#1b1b1d;--panel:#232325;--fg:#eaeaec;--muted:#a1a1a6;--faint:#79797e;--line:#333338;--soft:#2a2a2c;--you:#86a8ff;--claude:#f7768e;--claude-text:#f7768e;--ok:#3cc488}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;-webkit-font-smoothing:antialiased}
main{max-width:760px;margin:0 auto;padding:56px 20px 72px}
.hero{display:flex;align-items:center;gap:14px;margin:0 0 10px}
.hero h1{font-size:32px;line-height:1.1;font-weight:650;letter-spacing:-.02em;margin:0}
.hero h1 span{color:var(--you)}
.lede{color:var(--muted);margin:0 0 22px;max-width:56ch}
.steps{list-style:none;counter-reset:step;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:18px;padding:0;margin:0 0 30px}
.steps li{counter-increment:step;display:flex;flex-direction:column;gap:3px;font-size:13.5px;line-height:1.45}
.steps li::before{content:counter(step);width:22px;height:22px;border-radius:50%;display:grid;place-items:center;margin-bottom:6px;background:color-mix(in srgb,var(--you) 14%,transparent);color:var(--you);font-weight:600;font-size:12px}
.steps b{font-weight:600}
.steps span{color:var(--muted)}
.steps code{font:12px ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--soft);padding:1px 5px;border-radius:5px}
.for{display:flex;flex-wrap:wrap;align-items:center;gap:6px 8px;margin:0 0 12px;font-size:13.5px;color:var(--muted)}
.for b{color:var(--fg);font-weight:600}
.for button{all:unset;cursor:pointer;padding:3px 12px;border-radius:99px;border:1px solid var(--line);background:var(--panel);color:var(--fg);font-size:13px;line-height:1.5}
.for button:hover{border-color:var(--you)}
.for button:focus-visible{outline:2px solid var(--you);outline-offset:2px}
.for button[aria-checked=true]{border-color:var(--you);background:color-mix(in srgb,var(--you) 12%,var(--panel));color:var(--you);font-weight:600}
.for.asking .for-ask{color:var(--claude-text);font-weight:600}
.actions{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin:0 0 40px}
.action{display:flex;flex-direction:column;gap:4px;padding:16px;border-radius:14px;background:var(--panel);border:1px solid var(--line);color:inherit;text-decoration:none;transition:border-color .15s,transform .15s}
a.action:hover,label.action:hover{border-color:var(--you);transform:translateY(-1px)}
a.action:focus-visible,label.action:has(input:focus-visible){outline:2px solid var(--you);outline-offset:2px}
label.action:focus-within{border-color:var(--you)}
.action svg{width:22px;height:22px;color:var(--you);margin-bottom:6px}
.action b{font-weight:600}
.action small{color:var(--muted);font-size:13px;line-height:1.45}
.drop{position:relative;border-style:dashed;cursor:pointer}
.drop-title{overflow-wrap:anywhere}
.drop-done{color:var(--muted);font-weight:500;font-variant-numeric:tabular-nums}
.sr{position:absolute;width:1px;height:1px;margin:-1px;padding:0;border:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap;opacity:0}
body.dragging .drop{border-color:var(--claude);background:color-mix(in srgb,var(--claude) 9%,var(--panel))}
.tools{display:flex;gap:10px;align-items:center;margin:0 0 18px;flex-wrap:wrap}
.search{flex:1;min-width:220px;display:flex;align-items:center;gap:8px;height:38px;padding:0 10px 0 12px;border-radius:11px;background:var(--panel);border:1px solid var(--line);color:var(--muted)}
.search:focus-within{border-color:var(--you)}
.search svg{width:16px;height:16px;flex:none}
.search input{all:unset;flex:1;min-width:0;color:var(--fg);font:inherit;font-size:14px}
.search input::placeholder{color:var(--faint)}
.search kbd{font:11px ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--faint);border:1px solid var(--line);border-radius:5px;padding:1px 5px}
.filters{display:flex;gap:4px;padding:3px;border-radius:11px;background:var(--soft)}
.filters button{all:unset;cursor:pointer;padding:6px 11px;border-radius:8px;font-size:13px;color:var(--muted)}
.filters button.on{background:var(--panel);color:var(--fg);box-shadow:0 1px 2px rgba(0,0,0,.08)}
.project{margin:0 0 14px}
.project summary{list-style:none;display:flex;align-items:center;gap:8px;padding:8px 6px;margin:0 -6px 6px;border-radius:9px;cursor:pointer;min-width:0;user-select:none}
.project summary::-webkit-details-marker{display:none}
.project summary:hover{background:var(--soft)}
.project summary>svg{width:15px;height:15px;color:var(--faint);flex:none;transition:transform .15s}
.project[open] summary>svg{transform:rotate(90deg)}
.project summary b{font-weight:600;white-space:nowrap}
.project summary code{color:var(--faint);font:12px ui-monospace,SFMono-Regular,Menlo,monospace;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.count{font-size:11.5px;color:var(--muted);background:var(--soft);border-radius:99px;padding:1px 8px}
.project:not([open]){margin-bottom:4px}
.presence{margin-left:auto;display:inline-flex;align-items:center;gap:6px;font-size:12.5px;color:var(--muted);white-space:nowrap}
.presence i{width:7px;height:7px;border-radius:50%;background:var(--ok)}
.project ul{list-style:none;margin:0;padding:0;background:var(--panel);border:1px solid var(--line);border-radius:14px;overflow:hidden}
.project li{display:flex;align-items:center;gap:12px;padding:11px 14px;border-top:1px solid var(--line)}
.project li:first-child{border-top:0}
.kind{width:32px;height:32px;border-radius:9px;display:grid;place-items:center;background:var(--soft);color:var(--muted);flex:none}
.kind svg{width:17px;height:17px}
.what{min-width:0;flex:1}
.what a,.what b{display:block;font-weight:560;color:inherit;text-decoration:none;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.what a:hover{color:var(--you)}
.what span{display:block;font-size:12.5px;color:var(--muted)}
.live{font-size:11.5px;font-weight:600;color:var(--ok);background:color-mix(in srgb,var(--ok) 13%,transparent);padding:3px 9px;border-radius:99px;white-space:nowrap}
.adopt{flex:none;max-width:210px;font:inherit;font-size:12.5px;color:var(--you);background:var(--panel);border:1px solid color-mix(in srgb,var(--you) 40%,var(--line));border-radius:99px;padding:3px 10px;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.adopt:hover{background:color-mix(in srgb,var(--you) 9%,var(--panel))}
.adopt:focus-visible{outline:2px solid var(--you);outline-offset:2px}
.adopt:disabled{opacity:.6;cursor:default}
.empty{padding:30px;text-align:center;color:var(--muted);background:var(--panel);border:1px dashed var(--line);border-radius:14px}
[hidden]{display:none!important}
footer{margin-top:44px;color:var(--faint);font-size:12.5px;display:flex;flex-wrap:wrap;gap:6px 18px}
footer code{font:12px ui-monospace,SFMono-Regular,Menlo,monospace}
@media (max-width:640px){main{padding-top:36px}.actions,.steps{grid-template-columns:1fr}}
${ORBIT_CSS}
</style>
<main>
<div class="hero">${orbitSvg({ size: 46, state: "intro", label: "ContextPen" })}<h1>Context<span>Pen</span></h1></div>
<p class="lede">Mark things up for Claude, and watch Claude draw back.</p>
<ol class="steps">
<li><b>Open something</b><span>Ask Claude to open a page, a video, a 3D model or a canvas, type <code>/contextpen</code>, or start one below</span></li>
<li><b>Mark it up</b><span>Circle, underline, box or write on it: each mark reaches Claude as words, not a screenshot</span></li>
<li><b>Send, or just keep chatting</b><span>Your marks go with your next message; Claude draws back and ticks off what it's done</span></li>
</ol>
${chooser}
<div class="actions">
<a class="action" href="${escapeHtml(startAt("/canvas"))}" data-start="/canvas">${ICONS.canvas}<b>New canvas</b><small>Think something through with Claude on a whiteboard</small></a>
<a class="action" href="${escapeHtml(startAt("/demo"))}" data-start="/demo">${ICONS.pencil}<b>Try the demo</b><small>Mark up a sample site and see what Claude reads</small></a>
<label class="action drop">${ICONS.upload}<b class="drop-title"><span class="drop-words" role="status" aria-live="polite">Open a file</span><span class="drop-done" aria-hidden="true"></span></b><small>Drop a video, a sound, a picture, a shader or a 3D model anywhere here, or choose one</small><input type="file" class="sr" accept="${escapeHtml(Object.keys(MEDIA_TYPES).join(","))}"></label>
</div>
${
	sections
		? `<div class="tools"><label class="search">${ICON('<circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4.2-4.2"/>')}<input type="search" placeholder="Search boards and projects" aria-label="Search boards and projects"><kbd>/</kbd></label><div class="filters" role="group" aria-label="Show"><button class="on" data-filter="all">All</button><button data-filter="pages">Pages</button><button data-filter="canvases">Canvases</button><button data-filter="media">Media</button></div></div>${sections}<p class="empty none" hidden>No boards match.</p>`
		: '<p class="empty">Nothing opened yet. Ask Claude to open a page, a video, a 3D model or a canvas, or start one above.</p>'
}
<footer><span>ContextPen ${escapeHtml(VERSION)}</span><span>Keeping <code>${escapeHtml(displayHome(HOME))}</code></span><span>Pages on <code>${escapeHtml(pageOrigin())}</code></span></footer>
</main>
<script>
const projects = [...document.querySelectorAll(".project")];
const search = document.querySelector(".search input");
const none = document.querySelector(".none");
let kind = "all";
/** How the projects were folded before a search opened them, to put back when it's cleared. */
let before = null;
const FOLDED = "contextpen.home.folded";
const folded = (() => { try { return new Set(JSON.parse(localStorage.getItem(FOLDED) || "[]")); } catch { return new Set(); } })();
/** Opens or folds a project for the page itself: its toggle event isn't taken as the person's choice. */
const setOpen = (project, open) => {
	if (project.open === open) return;
	project.dataset.auto = "1";
	project.open = open;
};
for (const project of projects) {
	if (folded.has(project.dataset.project)) setOpen(project, false);
	project.addEventListener("toggle", () => {
		if (project.dataset.auto) return void delete project.dataset.auto;
		if (before) return;
		project.open ? folded.delete(project.dataset.project) : folded.add(project.dataset.project);
		try { localStorage.setItem(FOLDED, JSON.stringify([...folded])); } catch {}
	});
}
const filter = () => {
	const words = (search?.value ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
	const narrowing = words.length > 0 || kind !== "all";
	if (narrowing && !before) before = new Map(projects.map((project) => [project, project.open]));
	let shown = 0;
	for (const project of projects) {
		let left = 0;
		for (const row of project.querySelectorAll("li")) {
			const text = row.dataset.words + " " + project.dataset.words;
			const fits = (kind === "all" || row.dataset.kind === kind) && words.every((word) => text.includes(word));
			row.hidden = !fits;
			if (fits) left += 1;
		}
		project.hidden = left === 0;
		if (narrowing && left) setOpen(project, true);
		shown += left;
	}
	if (!narrowing && before) {
		for (const [project, open] of before) setOpen(project, open);
		before = null;
	}
	if (none) none.hidden = shown > 0;
};
search?.addEventListener("input", filter);
for (const button of document.querySelectorAll(".filters button")) {
	button.addEventListener("click", () => {
		kind = button.dataset.filter;
		for (const other of document.querySelectorAll(".filters button")) other.classList.toggle("on", other === button);
		filter();
	});
}
addEventListener("keydown", (event) => {
	if (event.key === "/" && document.activeElement !== search) { event.preventDefault(); search?.focus(); }
	if (event.key === "Escape" && document.activeElement === search) { search.value = ""; filter(); search.blur(); }
});
const title = document.querySelector(".drop-words");
const done = document.querySelector(".drop-done");
const picker = document.querySelector(".drop input");
/** The card's words: what's happening to a file, or why it didn't open, read out as they change. */
const say = (words, percent = "") => {
	title.textContent = words;
	done.textContent = percent;
};
/** The project what's started here goes to: the one a session listens in, or the person's pick of several. */
const chooser = document.querySelector(".for");
const choices = [...document.querySelectorAll(".for [data-cwd]")];
let chosen = chooser?.dataset.cwd ?? null;
/** A file dropped before a project was picked: it opens once one is. */
let held = null;
const choose = (cwd) => {
	chosen = cwd;
	for (const choice of choices) {
		choice.setAttribute("aria-checked", String(choice.dataset.cwd === cwd));
		choice.tabIndex = choice.dataset.cwd === cwd ? 0 : -1;
	}
	for (const link of document.querySelectorAll("[data-start]")) link.href = link.dataset.start + "?cwd=" + encodeURIComponent(cwd);
	chooser?.classList.remove("asking");
	if (held) {
		const file = held;
		held = null;
		openFile(file);
	}
};
for (const choice of choices) choice.addEventListener("click", () => choose(choice.dataset.cwd));
chooser?.addEventListener("keydown", (event) => {
	const at = choices.indexOf(document.activeElement);
	const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
	if (at < 0 || !step) return;
	event.preventDefault();
	const next = choices[(at + step + choices.length) % choices.length];
	next.focus();
	choose(next.dataset.cwd);
});
// A board with no project, put in one: it moves to that project's group.
for (const control of document.querySelectorAll("[data-adopt]")) {
	const give = async (cwd) => {
		if (!cwd) return;
		control.disabled = true;
		const response = await fetch("/api/boards/" + control.dataset.adopt + "/project", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd }) }).catch(() => null);
		if (response?.ok) return void location.reload();
		const answer = response ? await response.json().catch(() => ({})) : {};
		control.disabled = false;
		const meta = control.closest("li")?.querySelector(".what > span");
		if (meta) meta.textContent = answer.error || "Couldn't reach the ContextPen hub";
	};
	if (control.tagName === "SELECT") control.addEventListener("change", () => give(control.value));
	else control.addEventListener("click", () => give(control.dataset.cwd));
}
const files = (event) => [...(event.dataTransfer?.types ?? [])].includes("Files");
let depth = 0;
addEventListener("dragenter", (event) => { if (files(event)) { depth += 1; document.body.classList.add("dragging"); } });
addEventListener("dragleave", (event) => { if (files(event)) { depth = Math.max(0, depth - 1); if (!depth) document.body.classList.remove("dragging"); } });
addEventListener("dragover", (event) => { if (files(event)) event.preventDefault(); });
/** What the hub opens, and how big a file it takes, as it says itself: a file it would turn down is turned down here, unsent. */
const OPENS = ${inScript(Object.keys(MEDIA_TYPES))};
const MOST = ${MAX_UPLOAD};
/** Why the hub would turn a file down, in its words; null when it would take it. */
const refusal = (file) => {
	const dot = file.name.lastIndexOf(".");
	if (!OPENS.includes(dot > 0 ? file.name.slice(dot).toLowerCase() : "")) return ${inScript(DROP_TYPES)};
	if (file.size > MOST) return "That file is too big to drop here.";
	if (!file.size) return "That file was empty.";
	return null;
};
/** The file on its way, if one is: another chosen meanwhile goes instead. */
let sending = null;
const openFile = (file) => {
	sending?.abort();
	const request = new XMLHttpRequest();
	sending = request;
	const where = chosen ? "&cwd=" + encodeURIComponent(chosen) : "";
	request.open("POST", "/api/upload?name=" + encodeURIComponent(file.name) + where);
	request.setRequestHeader("content-type", file.type || "application/octet-stream");
	request.upload.addEventListener("progress", (event) => {
		if (sending === request && event.lengthComputable) done.textContent = " " + Math.round((event.loaded / event.total) * 100) + "%";
	});
	request.addEventListener("load", () => {
		if (sending !== request) return;
		sending = null;
		let board = {};
		try {
			board = JSON.parse(request.responseText);
		} catch {}
		if (request.status === 200 && board.id) return void (location.href = "/view?board=" + encodeURIComponent(board.id));
		say(board.error || "Couldn't open that file");
	});
	request.addEventListener("error", () => {
		if (sending !== request) return;
		sending = null;
		say("Couldn't reach the ContextPen hub");
	});
	say("Opening " + file.name + "…");
	request.send(file);
};
/**
 * A file dropped or chosen: turned down at once if the hub would, else it opens, or, with several projects listening
 * and none picked yet, waits for the pick.
 */
const take = (file) => {
	// The file before it, waiting for a pick, gives way to this one.
	held = null;
	chooser?.classList.remove("asking");
	const why = refusal(file);
	if (why) return say(why);
	if (choices.length && !chosen) {
		held = file;
		say("Which project is " + file.name + " for? Pick one above");
		chooser.classList.add("asking");
		choices[0].focus();
		return;
	}
	openFile(file);
};
// Emptied once read, so choosing the same file again (after it was turned down, say) still counts.
picker.addEventListener("change", () => {
	const [file] = picker.files ?? [];
	picker.value = "";
	if (file) take(file);
});
addEventListener("drop", (event) => {
	if (!files(event) || event.defaultPrevented) return;
	event.preventDefault();
	depth = 0;
	document.body.classList.remove("dragging");
	const file = event.dataTransfer.files[0];
	if (file) take(file);
});
</script>`;
};

/** What a hub page says when the hub doesn't answer it: why that happens, and how it starts again. */
const HUB_AWAY = "The ContextPen hub isn't answering. It stops when nothing has used it for a while: type /contextpen in Claude Code, or ask Claude to open something, and it starts again.";

/**
 * A demo or a canvas with no board named: the page asks for one (a post, which another site's page can't make), then
 * opens it, in the project its address names (?cwd=, the home page's pick) while a session listens there, else in the
 * only one listening, or in none when none listens. With several and none named, or the one named gone quiet, it asks
 * which. A canvas made this way is a scratch one the hub keeps; Claude's side names project files.
 */
const startPage = (target, path, asked = null) => {
	const projects = liveProjects();
	const chosen = asked ? listeningCwd(asked) : null;
	const now = chosen ? { cwd: chosen } : !asked && projects.length <= 1 ? { cwd: projects[0]?.cwd ?? null } : null;
	const what = target === "demo" ? "the demo" : "a canvas";
	const named = !asked ? "" : isAbsolute(asked) && asked.length <= 4096 ? basename(gitRoot(resolve(asked)) ?? asked) : basename(asked);
	const quiet = asked && !chosen ? `Claude Code isn't listening in ${named || "that project"} now.` : "";
	const goes = target === "demo" ? "The demo's marks go" : "What you draw on the canvas goes";
	const heading = projects.length ? "For which project?" : quiet;
	const lead = projects.length ? `${quiet ? `${quiet} ` : ""}${goes} to Claude in the project you pick.` : `Open ${what} anyway, and give it a project from the home page once a session is listening.`;
	const choices = projects.length
		? projects.map((project) => `<button type="button" data-cwd="${escapeHtml(project.cwd)}" title="${escapeHtml(displayHome(project.root))}">${escapeHtml(project.name)}</button>`).join("")
		: '<button type="button" data-cwd="">Open it anyway</button>';
	return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ContextPen</title>${ICON_LINK}
<style>
:root{color-scheme:light dark;--bg:#f8f8fa;--panel:#fff;--fg:#1d1d1f;--muted:#6d6d72;--line:#e5e5e7;--you:#2563eb}
@media (prefers-color-scheme:dark){:root{--bg:#1b1b1d;--panel:#232325;--fg:#eaeaec;--muted:#a1a1a6;--line:#333338;--you:#86a8ff}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:15px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;-webkit-font-smoothing:antialiased}
main{max-width:520px;margin:24px 16px;padding:24px 26px;background:var(--panel);border:1px solid var(--line);border-radius:14px}
h1{font-size:19px;line-height:1.3;font-weight:650;margin:0 0 8px}
p{margin:0 0 18px;color:var(--muted)}
.row{display:flex;flex-wrap:wrap;gap:8px}
.row button,.row a{font:inherit;font-size:14px;border:1px solid var(--line);background:var(--panel);color:var(--fg);border-radius:9px;padding:7px 13px;cursor:pointer;text-decoration:none}
.row button:hover,.row button:focus-visible,.row a:hover,.row a:focus-visible{border-color:var(--you);color:var(--you);outline:none}
.row button:disabled{opacity:.6;cursor:default}
.row .again{background:var(--you);border-color:transparent;color:var(--bg)}
.row .again:hover,.row .again:focus-visible{color:var(--bg);outline:2px solid var(--you);outline-offset:2px}
.why{overflow-wrap:anywhere}
.failed .row{margin:0}
.back{margin:0;font-size:13px}
.back a{color:var(--muted)}
[hidden]{display:none!important}
</style>
<main class="ask"${now ? " hidden" : ""}><h1>${escapeHtml(heading)}</h1><p>${escapeHtml(lead)}</p><p class="row">${choices}</p><p class="back"><a href="/">Back to ContextPen</a></p></main>
<p class="opening" role="status"${now ? "" : " hidden"}>Opening ${what}…</p>
<main class="failed" hidden><h1>Couldn't open ${what}</h1><p class="why" role="alert"></p><p class="row"><button type="button" class="again">Try again</button><a href="/">Back to ContextPen</a></p></main>
<script>
const ask = document.querySelector(".ask");
const opening = document.querySelector(".opening");
const failed = document.querySelector(".failed");
const again = failed.querySelector(".again");
/** The project last asked for, for Try again. */
let tried = null;
/** Why it didn't open, in the hub's words, with the way to try again or go home: never another try on its own. */
const fail = (why) => {
	opening.hidden = true;
	failed.querySelector(".why").textContent = why;
	failed.hidden = false;
	again.disabled = false;
	again.focus();
};
const openBoard = (cwd) => {
	tried = cwd;
	ask.hidden = true;
	failed.hidden = true;
	opening.hidden = false;
	return fetch("/api/boards", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ target: ${inScript(target)}, ...(cwd ? { cwd } : {}) }) })
		.then(async (response) => ({ ok: response.ok, board: await response.json().catch(() => ({})) }))
		.then(({ ok, board }) => {
			// Only a board the hub made is gone to: a refusal, or an answer with no board in it, is said, not followed.
			if (ok && ${BOARD_ID}.test(String(board.id))) return location.replace(${inScript(path)} + "?board=" + encodeURIComponent(board.id));
			fail(board.error || ${inScript(`ContextPen couldn't open ${what}.`)});
		})
		.catch(() => fail(${inScript(HUB_AWAY)}));
};
const start = ${inScript(now)};
if (start) openBoard(start.cwd);
for (const button of document.querySelectorAll("[data-cwd]")) {
	button.addEventListener("click", () => {
		for (const each of document.querySelectorAll("[data-cwd]")) each.disabled = true;
		openBoard(button.dataset.cwd || null);
	});
}
again.addEventListener("click", () => {
	again.disabled = true;
	openBoard(tried);
});
</script>`;
};

// --- Routes --------------------------------------------------------------------------------------------------

const route = async (req, res) => {
	let url;
	try {
		url = new URL(req.url ?? "/", ORIGIN);
	} catch {
		throw new HttpError(400, "That isn't an address.");
	}
	const path = url.pathname;
	const method = req.method ?? "GET";
	const origin = req.headers.origin;

	if (method === "OPTIONS") {
		res.writeHead(204, {
			...corsHeaders(req),
			"access-control-allow-methods": "GET, POST, PATCH, DELETE, OPTIONS",
			"access-control-allow-headers": "content-type, x-contextpen-secret",
			"access-control-allow-private-network": "true",
			"access-control-max-age": "600",
		});
		res.end();
		return;
	}
	// A page from anywhere but this machine can't change anything: marks reach Claude's context.
	if (method !== "GET" && origin && !LOCAL_ORIGIN.test(origin)) throw new HttpError(403, "Only local pages.");

	if (method === "GET" && path === "/") return sendHtml(res, indexPage());
	if (method === "GET" && ["/kit.js", "/engine.js", "/viewer.js", "/shader.js", "/model.js", "/media.css", "/recorder.js", "/recording-words.js", "/recording-review.js", "/easing-editor.js", "/states.js", "/canvas-film.js", "/canvas-paint.js", "/three-scene.js", "/early.js", "/canvas.js", "/canvas-words.js", "/orbit.js", "/favicon.svg"].includes(path)) {
		return serveWebFile(req, res, path.slice(1));
	}
	if (method === "GET" && path.startsWith("/vendor/")) return serveVendor(req, res, path);

	if (method === "GET" && (path === "/demo" || path === "/canvas") && !url.searchParams.get("board") && req.headers["sec-fetch-site"] === "cross-site") {
		// Another site sent the browser here: nothing opens on its say. The home page shows the way to start.
		res.writeHead(303, { location: "/" });
		return res.end();
	}
	// The demo or a canvas: the board named, or with none named, the page that starts one. An address that names no
	// board at all (cut short, or "undefined") says so, and never starts one, so nothing can go round starting them.
	if (method === "GET" && path === "/demo") {
		const named = url.searchParams.get("board");
		const board = boards.get(named ?? "");
		if (board?.kind === "demo") return serveWebFile(req, res, "demo.html", (html) => html.replace("</body>", `${kitTag(board.id, req)}</body>`));
		if (named && !BOARD_ID.test(named)) return noSuchBoard(res, "demo board", ['<a href="/demo">Open the demo</a>']);
		// A demo forgotten starts again: its page says reloading starts a new one.
		return sendHtml(res, startPage("demo", "/demo", url.searchParams.get("cwd")));
	}
	if (method === "GET" && path === "/canvas") {
		const named = url.searchParams.get("board");
		const board = boards.get(named ?? "");
		if (board?.kind === "canvas") return serveWebFile(req, res, "canvas.html");
		// A canvas forgotten says so, rather than show an empty one where the person's drawing was.
		if (named) return noSuchBoard(res, "canvas", ['<a href="/canvas">New canvas</a>']);
		return sendHtml(res, startPage("canvas", "/canvas", url.searchParams.get("cwd")));
	}
	// Send, for the kit's frame on a page that runs scripts of its own: only in a frame, and only for a board whose
	// Send is the hub's to press (see sendWayOf).
	if (method === "GET" && path === "/send-frame") {
		const board = boards.get(url.searchParams.get("board") ?? "");
		const dest = req.headers["sec-fetch-dest"];
		if (!board || sendWayOf(board) !== "frame" || (dest && dest !== "iframe")) throw new HttpError(404, "No Send here.");
		const ids = (url.searchParams.get("ids") ?? "").split(",").filter((id) => /^[\w-]{1,40}$/.test(id)).slice(0, 200);
		return sendFramePage(res, board, ids);
	}
	// Pages the person opens: one that isn't there says so as a page, with the way home.
	if (method === "GET" && path === "/view") {
		const board = boards.get(url.searchParams.get("board") ?? "");
		if (!board || board.kind !== "media") return noSuchBoard(res, "media board");
		return serveWebFile(req, res, isModel(board) ? "model.html" : "viewer.html");
	}
	if (method === "GET" && path === "/model") {
		const board = boards.get(url.searchParams.get("board") ?? "");
		if (!board || !isModel(board)) return noSuchBoard(res, "3D model");
		return serveWebFile(req, res, "model.html");
	}
	if (method === "GET" && path === "/proxy") {
		const board = boards.get(url.searchParams.get("board") ?? "");
		if (!board || board.kind !== "web" || !board.proxied) return noSuchBoard(res, "web board");
		return proxyPage(req, res, board);
	}

	let match = /^\/media\/(b_[a-z0-9]+)$/.exec(path);
	if (method === "GET" && match) {
		const board = boards.get(match[1]);
		if (!board || board.kind !== "media" || !existsSync(board.file)) return send(req, res, 404, "No such media.");
		pageMay(req, board, url);
		if (isShader(board)) {
			const current = readShader(board);
			keepVersion(board, current, ".frag");
			const asked = Number(url.searchParams.get("v"));
			const older = asked ? board.versions?.find((version) => version.n === asked && existsSync(version.file)) : null;
			res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
			return res.end(older ? readFileSync(older.file, "utf8") : current);
		}
		return serveFile(req, res, board.file, board.mediaType);
	}
	match = /^\/media\/(b_[a-z0-9]+)\/(.+)$/.exec(path);
	if (method === "GET" && match) {
		const board = boards.get(match[1]);
		if (!board || !isModel(board)) return send(req, res, 404, "No such model.");
		pageMay(req, board, url);
		let wanted;
		try {
			wanted = decodeURIComponent(match[2]);
		} catch {
			return send(req, res, 400, "That isn't a path.");
		}
		const folder = dirname(board.file);
		const file = resolve(folder, wanted);
		const type = MODEL_PARTS[extname(file).toLowerCase()];
		const hidden = relative(folder, file).split(sep).some((part) => part.startsWith("."));
		const servable = file.startsWith(folder + sep) && !hidden && type;
		const real = servable ? withinFolder(folder, file) : null;
		if (!real) {
			// A part it names that isn't there yet (a texture still being exported): its making loads the 3D view again.
			if (servable && !existsSync(file)) noteServed(board, wouldBe(file));
			return send(req, res, 404, "Not found.");
		}
		// The model itself, loaded: what it loads is known from here, as for a page.
		if (real === fileKey(board.file)) servedOf(board);
		// One of the model's parts: a change to it loads the 3D view again; other files beside the model don't.
		noteServed(board, real);
		return serveFile(req, res, real, type, { headers: { "x-content-type-options": "nosniff", "cross-origin-resource-policy": "same-origin" } });
	}
	match = /^\/frames\/(m_[a-z0-9]+)\.jpg$/.exec(path);
	if (method === "GET" && match) {
		pageMay(req, boards.get(marks.get(match[1])?.board ?? ""), url);
		match[1] = `${match[1]}.jpg`;
		const file = join(HOME, "frames", match[1]);
		if (!existsSync(file)) return send(req, res, 404, "No such frame.");
		return serveFile(req, res, file, "image/jpeg");
	}
	match = /^\/api\/media\/(b_[a-z0-9]+)(?:\/(peaks|strip|timeline|versions))?$/.exec(path);
	if (method === "GET" && match) {
		const board = boards.get(match[1]);
		if (!board || board.kind !== "media") return send(req, res, 404, { ok: false, error: "No such media board." });
		pageMay(req, board);
		if ((isShader(board) || isModel(board)) && (match[2] === "peaks" || match[2] === "strip")) return send(req, res, 404, { ok: false, error: "The viewer draws this one's pictures itself." });
		if ((match[2] === "peaks" || match[2] === "strip") && !existsSync(board.file)) return send(req, res, 404, { ok: false, error: `${board.title} isn't at ${board.file} any more.` });
		if (match[2] === "peaks") return send(req, res, 200, await mediaPeaks(board));
		if (match[2] === "versions") {
			// The other videos opened in the same project, newest first: the cuts the viewer can compare this with.
			const versions = (board.cwd ? boardsFor(board.cwd) : [...boards.values()].filter((one) => !one.cwd))
				// A cut whose file is gone (moved, deleted) has nothing to play beside this one.
				.filter((one) => one.id !== board.id && one.kind === "media" && String(one.mediaType).startsWith("video") && existsSync(one.file))
				.sort((a, b) => (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0))
				// One entry for a file opened twice (as itself and through its edit), and none for this one's own file.
				.filter((one, index, all) => one.file !== board.file && all.findIndex((first) => first.file === one.file) === index)
				.slice(0, 20)
				.map((one) => ({ id: one.id, title: one.title, duration: one.duration ?? null }));
			return send(req, res, 200, { versions });
		}
		if (match[2] === "timeline") {
			if (!board.timeline) return send(req, res, 404, { ok: false, error: "This board has no timeline." });
			return send(req, res, 200, await loadTimeline(board.timeline));
		}
		if (match[2] === "strip") return serveFile(req, res, await filmstrip(board), "image/jpeg");
		// Whether its file is still where it was, and where that is: the viewer says a file that's gone is gone, rather
		// than blame its format. Only the hub's own pages and Claude's side get here (pageMay).
		return send(req, res, 200, { ...boardFor(req, board), file: board.file, missing: !existsSync(board.file), info: await mediaInfo(board) });
	}

	if (method === "GET" && path === "/events") {
		// The line for a page that can't open a WebSocket: from this machine, and for another origin with the board's secret.
		if (origin && !LOCAL_ORIGIN.test(origin)) throw new HttpError(403, "Only local pages.");
		const board = boards.get(url.searchParams.get("board") ?? "");
		if (!board) return send(req, res, 404, "No such board.");
		pageMay(req, board, url);
		res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", ...corsHeaders(req) });
		res.write("retry: 1500\n\n");
		let beat = null;
		let ended = false;
		const end = () => {
			if (ended) return;
			ended = true;
			clearInterval(beat);
			detach(board, client);
		};
		const client = {
			since: Date.now(),
			page: url.searchParams.get("client") ?? null,
			send: (event, data) => {
				if (!res.writableEnded && !res.destroyed) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
			},
			// Closed from here (the board forgotten): the stream ends, and the page, told why first, doesn't come back.
			close: () => {
				res.end();
				end();
			},
		};
		attach(board, client);
		beat = setInterval(() => {
			if (!res.writableEnded && !res.destroyed) res.write(": beat\n\n");
		}, 15_000);
		req.on("close", end);
		res.on("close", end);
		return;
	}

	// --- Boards
	if (path === "/api/boards" && method === "GET") {
		claudeOnly(req);
		const all = url.searchParams.get("all") === "1";
		const list = (all ? [...boards.values()] : boardsFor(url.searchParams.get("cwd"))).sort((a, b) => b.lastSeenAt - a.lastSeenAt);
		return send(req, res, 200, { boards: list.map(publicBoard) });
	}
	if (path === "/api/boards" && method === "POST") {
		const body = await readBody(req);
		if (isPageRequest(req)) {
			const named = body.target !== undefined && body.target !== "demo" && body.target !== "canvas";
			if (body.file || named) throw new HttpError(403, "A page can't open files.");
			// The demo, or a scratch canvas, opened from the hub's own home page: in the project it picked while a session
			// listens there, else the one session's listening, if there's one. No other page opens them.
			if (body.target === "demo" || body.target === "canvas") {
				if (!isHubPage(req)) throw new HttpError(403, "Only ContextPen's own page opens these.");
				const cwd = listeningCwd(body.cwd) ?? activeCwd();
				return send(req, res, 200, pageBoard(await createBoard({ target: body.target, cwd, fromPage: true })));
			}
			// A page carrying the kit itself: a board for itself only (its own address), one per address and project,
			// kept across reloads. It gets the board's secret, which it shows to touch the board from then on.
			const opener = String(origin ?? "").toLowerCase();
			let address = null;
			try {
				address = isWebAddress(body.url) ? new URL(body.url) : null;
			} catch {
				address = null;
			}
			if (!address || !opener || address.origin.toLowerCase() !== opener) throw new HttpError(403, "A page opens a board for itself only.");
			const cwd = typeof body.cwd === "string" && body.cwd ? body.cwd : null;
			const existing = [...boards.values()].find(
				(board) => board.kind === "web" && board.page === body.url && (board.cwd ?? null) === cwd && board.opener === opener
			);
			const title = typeof body.title === "string" && body.title.trim() ? body.title.trim() : null;
			const board = existing ?? (await createBoard({ target: body.url, cwd, title, fromPage: true }));
			if (!existing) {
				board.opener = opener;
				save(board);
			}
			return send(req, res, 200, { ...pageBoard(board), secret: secretOf(board) });
		}
		if (!body.target) throw new HttpError(400, "Say what to open: demo, canvas, a web address or a file.");
		const cwd = typeof body.cwd === "string" && body.cwd ? body.cwd : null;
		const file = typeof body.file === "string" && body.file ? body.file : null;
		const board = await createBoard({ target: body.target, cwd, title: body.title ?? null, file, live: body.live !== false, scripts: body.scripts === true });
		const shown = publicBoard(board);
		// A dev server on this machine that isn't running yet: the board is made all the same (its page loads once the
		// server answers), and Claude hears that nothing answers there now.
		if (board.kind === "web" && !board.remote && isLoopbackAddress(board.page) && !(await devAnswers(board.page))) shown.reachable = false;
		if (typeof body.compare === "string" && body.compare && board.kind === "media") {
			// Another cut to play in step with this one: opened too, and named in the viewer's address.
			if (!String(MEDIA_TYPES[extname(body.compare).toLowerCase()] ?? "").startsWith("video")) throw new HttpError(400, "Compare takes another video.");
			if (resolve(cwd ?? process.cwd(), body.compare) === board.file) throw new HttpError(400, "Compare it with another cut, not itself.");
			const other = await createBoard({ target: body.compare, cwd });
			if (other.kind !== "media" || !String(other.mediaType).startsWith("video")) throw new HttpError(400, "Compare takes another video.");
			shown.open = `${shown.open}&compare=${other.id}`;
			shown.compare = { id: other.id, title: other.title };
		}
		return send(req, res, 200, shown);
	}
	match = /^\/api\/boards\/(b_[a-z0-9]+)$/.exec(path);
	if (match && method === "PATCH") {
		const board = boards.get(match[1]);
		if (!board) throw new HttpError(404, "No such board.");
		pageMay(req, board);
		const body = await readBody(req);
		// A page shown as itself names its board, and a canvas takes the name the person gives it; the demo and the viewer
		// keep the names they were opened with.
		if (typeof body.title === "string" && body.title.trim() && ["web", "page", "canvas"].includes(board.kind)) board.title = body.title.replace(/\s+/g, " ").trim().slice(0, 140);
		// A page carrying the kit says where it is; a live board's page is the dev server's, whatever port shows it.
		if (isWebAddress(body.page) && board.kind === "web" && !board.proxied && !board.live) board.page = body.page.slice(0, 2048);
		touch(board);
		return send(req, res, 200, boardFor(req, board));
	}
	match = /^\/api\/boards\/(b_[a-z0-9]+)\/project$/.exec(path);
	if (match && method === "POST") {
		// The home page puts a board with no project in one a session listens in: its marks reach Claude there from now on.
		if (isPageRequest(req) && !isHubPage(req)) throw new HttpError(403, "Only ContextPen's own page gives a board its project.");
		const board = boards.get(match[1]);
		if (!board) throw new HttpError(404, "No such board.");
		if (board.cwd) throw new HttpError(409, "That board is in a project already.");
		const cwd = listeningCwd((await readBody(req)).cwd);
		if (!cwd) throw new HttpError(409, "Claude Code isn't listening in that project now: open it there first.");
		giveProject(board, cwd);
		touch(board);
		syncClaude([board.id]);
		return send(req, res, 200, boardFor(req, board));
	}
	match = /^\/api\/canvas\/(b_[a-z0-9]+)(?:\/(view|send|picture))?$/.exec(path);
	if (match) {
		const board = boards.get(match[1]);
		if (!board || board.kind !== "canvas") throw new HttpError(404, "No such canvas.");
		pageMay(req, board);
		const part = match[2];
		if (!part && method === "GET") {
			const scene = readCanvas(board);
			if (!scene) throw new HttpError(500, `Couldn't read ${board.file}.`);
			return send(req, res, 200, { board: boardFor(req, board), scene, counters: board.canvas.counters, held: heldOf(scene) });
		}
		if (!part && method === "PUT") {
			// The page's save: the scene as it stands, written to the board's file, and shown on its other pages.
			const body = await readBody(req, MAX_CANVAS);
			if (!Array.isArray(body.elements) || body.elements.some((element) => !element || typeof element.id !== "string" || typeof element.type !== "string")) {
				throw new HttpError(400, "A canvas is a list of elements.");
			}
			// New pictures come once; the ones the canvas already has stay. The file keeps only those a live element uses,
			// so the answer says which it holds now (`held`), and the page sends again one it needs that isn't among them.
			const kept = readCanvas(board)?.files ?? {};
			const files = { ...kept, ...(body.files && typeof body.files === "object" ? body.files : {}) };
			const scene = { elements: body.elements, appState: body.appState ?? {}, files };
			const held = heldOf(scene);
			// A save of what the file already says (the page just opened it, say) leaves the file as it is, in its own
			// format, and its time: nothing changed, so nothing in the project shows as changed.
			if (!holdsScene(board, scene)) writeCanvas(board, scene);
			if (Array.isArray(body.claude) && body.claude.length) noteClaudes(board, body.claude);
			if (body.counters && typeof body.counters === "object") {
				for (const [letter, number] of Object.entries(body.counters)) {
					if (/^[a-z]{1,3}$/.test(letter) && Number.isInteger(number)) board.canvas.counters[letter] = Math.max(board.canvas.counters[letter] ?? 0, number);
				}
			}
			if (body.view) board.canvas.view = cleanView(body.view);
			for (const client of clients.get(board.id) ?? []) {
				if (client.page !== body.client) client.send("scene", { elements: body.elements, files: body.files ?? {}, from: body.client, held });
			}
			touch(board);
			const mark = refreshCanvasMark(board);
			return send(req, res, 200, { ok: true, held, pending: mark && isWaiting(mark) ? mark.reading : null });
		}
		if (part === "view" && method === "POST") {
			board.canvas.view = cleanView(await readBody(req));
			const mark = marks.get(canvasMarkId(board));
			if (mark && isWaiting(mark)) refreshCanvasMark(board);
			return send(req, res, 200, { ok: true });
		}
		if (part === "send" && method === "POST") {
			// The canvas's Send: what changed, the selection and the person's note go to Claude now. The page says what's
			// selected as it presses Send, so a selection made a moment ago (before its view was saved) goes with it.
			const body = await readBody(req);
			if (body.view && typeof body.view === "object") board.canvas.view = cleanView(body.view);
			const mark = refreshCanvasMark(board, { note: typeof body.note === "string" ? body.note.trim() : "" });
			if (!mark) return send(req, res, 200, { ok: false, count: 0, listening: claudeOf(board).listening });
			if (mark.status !== "leased") mark.status = "pending";
			const { listening } = claudeOf(board);
			if (!listening) return send(req, res, 200, { ok: false, count: 1, listening });
			for (const [id, request] of sends) if (request.board === board.id) sends.delete(id);
			const id = newId("s");
			sends.set(id, { id, board: board.id, at: Date.now() });
			return send(req, res, 200, { ok: true, count: 1, listening, id });
		}
		if (part === "picture" && method === "POST") {
			const body = await readBody(req, 32 * 1024 * 1024);
			const image = /^data:image\/png;base64,([a-z0-9+/=]+)$/i.exec(body.image ?? "");
			if (!image) throw new HttpError(400, "Send a PNG data URL.");
			const file = join(dirOf("frames"), `${board.id}-${Date.now().toString(36)}.png`);
			writeFileSync(file, Buffer.from(image[1], "base64"));
			return send(req, res, 200, { ok: true, path: file });
		}
		throw new HttpError(405, `Nothing at ${method} ${path}.`);
	}
	if (path === "/api/upload" && method === "POST") {
		if (!origin) throw new HttpError(400, "Uploads come from a page; Claude's side opens files by path.");
		const from = boards.get(url.searchParams.get("board") ?? "");
		// Dropped on the hub's own pages, or on a board's own page with its secret.
		if (!isHubPage(req)) pageMay(req, from ?? null);
		// Dropped on a board, it joins the board's project; on the hub's own page, the project it picked while a session
		// listens there, else the one session's listening.
		const cwd = from ? from.cwd : (listeningCwd(url.searchParams.get("cwd")) ?? activeCwd());
		const board = await receiveUpload(req, { name: url.searchParams.get("name"), cwd });
		return send(req, res, 200, pageBoard(board));
	}

	// --- Marks, from Claude's side
	if (path === "/api/marks" && method === "GET") {
		claudeOnly(req);
		const query = {
			board: url.searchParams.get("board") ?? undefined,
			cwd: url.searchParams.get("cwd") ?? undefined,
			status: url.searchParams.get("status") ?? "pending",
			author: url.searchParams.get("author") ?? "person",
		};
		if (!query.board && !query.cwd) throw new HttpError(400, "Say whose marks: a board or a project folder (cwd).");
		// A board named that isn't there is said so, not read as one with nothing on it.
		if (query.board && !boards.has(query.board)) throw new HttpError(404, `No board ${query.board}`);
		for (const board of scopeOf(query)) if (board.kind === "canvas") refreshCanvasMark(board);
		const found = queryMarks(query).sort(byTime);
		// What Claude reads here it has seen, as it is now: it may resolve or clear them by number, though they still
		// go with the person's next message.
		const now = Date.now();
		const read = found.filter((mark) => mark.author === "person" && (mark.status === "pending" || mark.status === "leased"));
		for (const mark of read) mark.readAt = Math.max(now, mark.updatedAt ?? 0);
		if (read.length) save(read);
		if (url.searchParams.get("format") === "text") {
			const text = renderMarks(found.map((mark) => markForClaude(mark)), boards, { fresh: query.status === "pending" });
			return send(req, res, 200, text || (query.status === "pending" && query.author !== "claude" ? nothingNew(query) : "No marks."));
		}
		return send(req, res, 200, { marks: found.map((mark) => markForClaude(mark)) });
	}
	if (path === "/api/marks/take" && method === "POST") {
		// What a prompt hook does: the project's waiting marks, as Claude reads them. A taker that says it will
		// confirm (willAck) has them held: sent once it says they reached Claude (ack), waiting again if it doesn't.
		claudeOnly(req);
		const body = await readBody(req);
		if (!body.board && !body.cwd) throw new HttpError(400, "Say whose marks: a board or a project folder (cwd).");
		if (typeof body.send === "string") sends.delete(body.send);
		for (const board of scopeOf(body)) if (board.kind === "canvas") refreshCanvasMark(board);
		// A Send of one mark (or a few) takes just those.
		const only = Array.isArray(body.ids) && body.ids.length ? new Set(body.ids.map(String)) : null;
		const all = queryMarks({ board: body.board, cwd: body.cwd })
			.filter((mark) => !only || only.has(mark.id))
			.sort(byTime);
		if (all.length === 0) return send(req, res, 200, { count: 0, text: "", ids: [] });
		// So many at once and the rest wait for the next message: a turn gets what it can read.
		const found = all.slice(0, MARKS_PER_TAKE);
		const left = all.length - found.length;
		const text = `${renderMarks(found.map((mark) => markForClaude(mark)), boards)}${left ? `\n(${left} more mark${left === 1 ? "" : "s"} wait for the next message: contextpen marks lists them all.)` : ""}`;
		const ids = found.map((mark) => mark.id);
		if (body.willAck !== true) {
			// A taker that won't say whether they arrived: they count as sent now, as before receipts.
			sent(found, "message");
			return send(req, res, 200, { count: found.length, text, ids });
		}
		const lease = newId("l");
		// A prompt of their own waits for Claude to be idle, so its taker may ask for longer.
		const leaseUntil = Date.now() + Math.min(Math.max(Number(body.leaseMs) || LEASE_MS, 5_000), 600_000);
		for (const mark of found) {
			Object.assign(mark, { status: "leased", lease, leaseUntil });
			// A canvas's changes count as seen once they arrive: as the canvas stood when they were handed over.
			if (mark.kind === "canvas") {
				const scene = readCanvas(boards.get(mark.board) ?? {});
				if (scene) mark.handed = snapshotOf(scene);
			}
		}
		save(found);
		return send(req, res, 200, { count: found.length, text, ids, lease });
	}
	if (path === "/api/marks/ack" && method === "POST") {
		claudeOnly(req);
		const body = await readBody(req);
		const via = ["message", "fold", "send"].includes(body.via) ? body.via : "message";
		const arrived = [...marks.values()].filter((mark) => mark.status === "leased" && typeof body.lease === "string" && mark.lease === body.lease);
		sent(arrived, via);
		return send(req, res, 200, { count: arrived.length });
	}
	if (path === "/api/marks/release" && method === "POST") {
		// A taker whose marks didn't reach Claude after all (the turn refused them, the prompt was dropped) gives them
		// back: they wait again now, for the band and the next message, not once the lease runs out.
		claudeOnly(req);
		const body = await readBody(req);
		if (typeof body.lease !== "string" || !body.lease) throw new HttpError(400, "Say which marks to give back: their lease.");
		const back = [...marks.values()].filter((mark) => mark.status === "leased" && mark.lease === body.lease);
		for (const mark of back) {
			mark.status = "pending";
			delete mark.lease;
			delete mark.leaseUntil;
			// A canvas's changes weren't seen as they were handed over: they're read as the canvas is when they next go.
			delete mark.handed;
			emit(mark.board, "mark", mark);
		}
		// A page whose Send was taken hears its marks didn't go, rather than wait for an answer that won't come.
		for (const boardId of new Set(back.map((mark) => mark.board))) emit(boardId, "released", { ids: back.filter((mark) => mark.board === boardId).map((mark) => mark.id) });
		if (back.length) save(back);
		return send(req, res, 200, { ok: true, count: back.length });
	}
	if (path === "/api/inbox" && method === "POST") {
		// A session's poll: it's listening for its project (and says whether Claude is working), and hears of the
		// marks waiting and of any page's Send.
		claudeOnly(req);
		const body = await readBody(req);
		const cwd = typeof body.cwd === "string" && body.cwd ? body.cwd : null;
		if (!cwd) throw new HttpError(400, "Say which project: cwd.");
		// Which session polls: each has an entry of its own, so two in one folder don't take turns saying whether Claude works.
		const session = typeof body.session === "string" ? body.session.slice(0, 200) : "";
		const now = Date.now();
		const key = listenerKey(cwd, session);
		// Listening since its polls began, again after a gap (a restart, a laptop waking): it isn't yet known to be alone.
		const before = listeners.get(key);
		const seen = { cwd, session, at: now, working: body.working === true, since: before && now - before.at < LISTENING_MS ? before.since : now };
		listeners.set(key, seen);
		for (const [one, entry] of listeners) if (now - entry.at > 60_000) listeners.delete(one);
		for (const [id, request] of sends) if (now - request.at > SEND_WAIT_MS) sends.delete(id);
		// A board the home page started with no project joins this one, when it's the only one listening.
		adoptOrphans(seen);
		const mine = boardsFor(cwd);
		for (const board of mine) if (board.kind === "canvas") refreshCanvasMark(board);
		syncClaude(mine.map((board) => board.id));
		const ids = new Set(mine.map((board) => board.id));
		return send(req, res, 200, {
			marks: queryMarks({ cwd })
				.sort(byTime)
				.map((mark) => markForClaude(mark))
				.map(({ id, board, n, kind, reading, note, createdAt, updatedAt }) => ({ id, board, n, kind, reading, note, createdAt, updatedAt })),
			sends: [...sends.values()].filter((request) => ids.has(request.board)),
		});
	}

	// --- Marks, from the page
	if (path === "/api/marks" && method === "POST") {
		const body = await readBody(req, MAX_MARK_BYTES);
		const board = boards.get(body.board);
		if (!board) throw new HttpError(404, "No such board.");
		pageMay(req, board);
		const previous = typeof body.id === "string" ? marks.get(body.id) : undefined;
		if (previous && previous.board !== board.id) throw new HttpError(409, "That mark is on another board.");
		if (!previous && [...marks.values()].filter((mark) => mark.board === board.id).length >= MARKS_PER_BOARD) {
			throw new HttpError(429, `This board has ${MARKS_PER_BOARD} marks already: clear some first.`);
		}
		// Undo putting a mark back: its history entry goes, and what the hub kept of it comes back with it.
		const restored = !previous && typeof body.id === "string" ? unarchive(board, body.id) : null;
		const mark = cleanMark(body, board, previous, restored);
		marks.set(mark.id, mark);
		touch(board);
		emit(board.id, "mark", mark);
		return send(req, res, 200, mark);
	}
	match = /^\/api\/marks\/(m_[a-z0-9]+)$/.exec(path);
	if (match && (method === "PATCH" || method === "DELETE")) {
		const mark = marks.get(match[1]);
		if (!mark) throw new HttpError(404, "No such mark.");
		pageMay(req, boards.get(mark.board));
		if (method === "DELETE") {
			const by = origin ? "person" : "claude";
			bin(mark);
			archive(mark, by);
			marks.delete(mark.id);
			emit(mark.board, "removed", { ids: [mark.id], by });
			save(mark);
			return send(req, res, 200, { ok: true });
		}
		const body = await readBody(req);
		if (typeof body.note === "string") mark.note = body.note.slice(0, 1000);
		mark.updatedAt = changedAt(mark);
		emit(mark.board, "mark", mark);
		save(mark);
		return send(req, res, 200, mark);
	}
	if (path === "/api/recordings" && method === "POST") {
		// The words and the pictures have budgets of their own: a few canvases' sheets never cost the recording itself.
		const body = await readBody(req, MAX_RECORDING + SHEETS_PER_RECORDING * MAX_SHEET + 64 * 1024).catch((error) => {
			throw error.status === 413 ? new HttpError(413, `The recording is too big to keep: over ${megabytes(MAX_RECORDING + SHEETS_PER_RECORDING * MAX_SHEET)} with its pictures.`) : error;
		});
		const board = boards.get(body.board);
		if (!board) throw new HttpError(404, "No such board.");
		pageMay(req, board);
		const trace = body.trace;
		if (!trace || typeof trace !== "object" || trace.version !== 1 || !Number.isFinite(trace.duration) || !Array.isArray(trace.animations)) {
			throw new HttpError(400, "That isn't a recording.");
		}
		const size = Buffer.byteLength(JSON.stringify(trace));
		if (size > MAX_RECORDING) throw new HttpError(413, `The recording is too big to keep: its words come to ${megabytes(size)}, and a recording keeps up to ${megabytes(MAX_RECORDING)}.`);
		const id = newId("r");
		// Kept whole: its size is under MAX_RECORDING, which bounds how many values it has. What a page sent in the
		// wrong shape is left out, and the recording says so (see soundTrace).
		const kept = { id, board: board.id, at: Date.now(), by: body.token ? "claude" : "person", trace: soundTrace(plain(trace, { left: RECORDING_VALUES })) };
		if (!kept.trace) throw new HttpError(400, "That isn't a recording.");
		// A sheet of each canvas's film, for Claude to look at: kept as a picture beside the recording.
		const films = Array.isArray(kept.trace.films) ? kept.trace.films.filter((film) => film && FILM_ID.test(String(film.id))) : [];
		kept.trace.films = films;
		let sheets = 0;
		for (const film of films) {
			delete film.sheet;
			delete film.film;
			// Past its budget, a sheet isn't kept, and the recording is: its words say what moved, the sheet only shows it.
			const given = body.sheets?.[film.id];
			if (typeof given !== "string" || given.length > MAX_SHEET || sheets >= SHEETS_PER_RECORDING) continue;
			const sheet = /^data:image\/jpeg;base64,([a-z0-9+/=]+)$/i.exec(given);
			if (!sheet) continue;
			const bytes = Buffer.from(sheet[1], "base64");
			if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) continue;
			const file = join(dirOf("recordings"), `${id}-${film.id}-sheet.jpg`);
			writeFileSync(file, bytes);
			film.sheet = file;
			sheets += 1;
		}
		writeFileSync(recordingFile(id), JSON.stringify(kept));
		recordingCache.set(id, kept);
		board.recordings = [...(board.recordings ?? []), { id, at: kept.at, duration: trace.duration, animations: trace.animations.length, by: kept.by }];
		for (const old of board.recordings.splice(0, Math.max(0, board.recordings.length - RECORDINGS_PER_BOARD))) dropRecording(old.id);
		dropOldFilms(board);
		touch(board);
		save(board);
		const waiting = typeof body.token === "string" ? recordingWaits.get(body.token) : null;
		if (waiting?.board === board.id) waiting.done(kept);
		return send(req, res, 200, { id });
	}
	if (path === "/api/recordings/failed" && method === "POST") {
		// A page that couldn't send the recording Claude asked for says why: `record` answers now, with the reason, rather
		// than when its wait runs out. Answered alike whether or not one waits, so a page never takes it for a board gone.
		const body = await readBody(req);
		const board = boards.get(body.board);
		if (!board) throw new HttpError(404, "No such board.");
		pageMay(req, board);
		const wait = typeof body.token === "string" ? recordingWaits.get(body.token) : null;
		if (wait?.board !== board.id) return send(req, res, 200, { ok: true, waiting: false });
		const why = flat(body.error, 300).replace(/[.\s]+$/, "");
		const said = /^[A-Z][a-z]/.test(why) ? `${why.charAt(0).toLowerCase()}${why.slice(1)}` : why;
		wait.done({ error: `The page couldn't send its recording${said ? `: ${said}` : ""}.` });
		return send(req, res, 200, { ok: true, waiting: true });
	}
	if (path === "/api/recordings" && method === "GET") {
		// A board's recordings, newest first: what a review offers to compare with.
		const board = boards.get(url.searchParams.get("board") ?? "");
		if (!board) throw new HttpError(404, "No such board.");
		pageMay(req, board, url);
		return send(req, res, 200, { recordings: [...(board.recordings ?? [])].reverse() });
	}
	match = /^\/api\/recordings\/(r_[a-z0-9]+)\/sheet\/(c\d{1,2})$/.exec(path);
	if (match && method === "POST") {
		// A sheet of a film's frames, made after the person's recording opened: Claude's words name it from then.
		const kept = readRecording(match[1]);
		const film = kept?.trace.films?.find((one) => one.id === match[2]);
		if (!kept || !film) throw new HttpError(404, "No such film.");
		pageMay(req, boards.get(kept.board) ?? null);
		const body = await readBody(req, MAX_SHEET + 1024);
		const sheet = /^data:image\/jpeg;base64,([a-z0-9+/=]+)$/i.exec(String(body.image ?? ""));
		const bytes = sheet ? Buffer.from(sheet[1], "base64") : null;
		if (!bytes || bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new HttpError(400, "Send a JPEG data URL.");
		const file = join(dirOf("recordings"), `${kept.id}-${film.id}-sheet.jpg`);
		writeFileSync(file, bytes);
		film.sheet = file;
		writeFileSync(recordingFile(kept.id), JSON.stringify(kept));
		return send(req, res, 200, { ok: true });
	}
	match = /^\/api\/recordings\/(r_[a-z0-9]+)\/film\/(c\d{1,2})$/.exec(path);
	if (match) {
		// A canvas's film: the page sends it after the recording, and a review reads it back.
		const kept = readRecording(match[1]);
		const canvas = kept?.trace.films?.find((one) => one.id === match[2]);
		if (!kept || !canvas) throw new HttpError(404, "No such film.");
		const board = boards.get(kept.board);
		if (method === "POST") {
			pageMay(req, board ?? null);
			const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
			if (type !== "video/webm" && type !== "video/mp4") throw new HttpError(400, "Send the film as video/webm or video/mp4.");
			const bytes = await readRaw(req, MAX_FILM);
			const file = `${kept.id}-${canvas.id}.${type === "video/mp4" ? "mp4" : "webm"}`;
			writeFileSync(join(dirOf("recordings"), file), bytes);
			canvas.film = file;
			writeFileSync(recordingFile(kept.id), JSON.stringify(kept));
			return send(req, res, 200, { ok: true });
		}
		if (method === "GET") {
			pageMay(req, board ?? null, url);
			const filmPath = canvas.film ? join(HOME, "recordings", canvas.film) : null;
			if (!filmPath || !existsSync(filmPath)) throw new HttpError(404, "That film is gone (only the latest recordings keep theirs).");
			res.writeHead(200, { "content-type": canvas.film.endsWith(".mp4") ? "video/mp4" : "video/webm", "content-length": statSync(filmPath).size, "cache-control": "no-store", ...corsHeaders(req) });
			return createReadStream(filmPath).pipe(res);
		}
		throw new HttpError(405, `Nothing at ${method} ${path}.`);
	}
	match = /^\/api\/recordings\/(r_[a-z0-9]+)$/.exec(path);
	if (match && method === "GET") {
		const kept = readRecording(match[1]);
		if (!kept) throw new HttpError(404, "No such recording.");
		const board = boards.get(kept.board);
		pageMay(req, board ?? null);
		if (url.searchParams.get("format") === "text") {
			const words = traceText(kept.trace, { fileOf: fileOfFor(board), id: kept.id, all: url.searchParams.get("all") === "1" });
			return send(req, res, 200, ownAddressesFor(board)(words));
		}
		return send(req, res, 200, kept);
	}
	if (path === "/api/frames" && method === "POST") {
		const body = await readBody(req);
		const mark = marks.get(body.mark);
		const image = /^data:image\/jpeg;base64,([a-z0-9+/=]+)$/i.exec(body.image ?? "");
		if (!mark || !image) throw new HttpError(400, "Send a mark id and a JPEG data URL.");
		pageMay(req, boards.get(mark.board));
		const bytes = Buffer.from(image[1], "base64");
		// A JPEG, as it says: its first bytes are JPEG's own.
		if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) throw new HttpError(400, "That isn't a JPEG.");
		const file = join(dirOf("frames"), `${mark.id}.jpg`);
		writeFileSync(file, bytes);
		mark.frame = file;
		// A strip of a recording's frames, not one picture: which, how far apart, and whether cut to the mark.
		const strip = stripOf(body.strip);
		if (strip) mark.strip = strip;
		else delete mark.strip;
		emit(mark.board, "mark", mark);
		save(mark);
		return send(req, res, 200, { frame: file, url: `${ORIGIN}/frames/${mark.id}.jpg` });
	}
	if (path === "/api/send" && method === "POST") {
		// The page's Send: its waiting marks go to Claude now (or just the ones named), if a session is listening
		// for its project. Nothing reaches Claude's turn any other way while it works.
		const body = await readBody(req);
		const board = boards.get(body.board);
		if (!board) throw new HttpError(404, "No such board.");
		pageMay(req, board);
		const only = Array.isArray(body.ids) && body.ids.length ? body.ids.map(String).slice(0, 200) : null;
		const count = queryMarks({ board: board.id }).filter((mark) => !only || only.includes(mark.id)).length;
		// A board in no project has no session to send to: the page says so, rather than that the marks will go.
		const { listening, noProject } = claudeOf(board);
		// Only the hub's own pages send, the Send frame among them (see sendFramePage): a page on another origin can't,
		// whatever it shows, since its scripts would press Send for the person. And a board a page opened for itself, or
		// one that shows another site with its scripts, never puts words in Claude's turn from the page at all: its marks
		// go with the person's next message, or when they press Send in Claude Code.
		if (sendWayOf(board) === "claude" || (isPageRequest(req) && !isHubPage(req))) return send(req, res, 200, { ok: false, count, listening, noProject, fromPage: true });
		if (count === 0 || !listening) return send(req, res, 200, { ok: false, count, listening, noProject });
		for (const [id, request] of sends) if (request.board === board.id) sends.delete(id);
		const id = newId("s");
		sends.set(id, { id, board: board.id, at: Date.now(), ...(only ? { ids: only } : {}) });
		return send(req, res, 200, { ok: true, count, listening, noProject, id });
	}
	if (path === "/api/clear" && method === "POST") {
		const body = await readBody(req);
		const ids = new Set(Array.isArray(body.ids) ? body.ids.map(String) : []);
		const numbers = new Set(Array.isArray(body.marks) ? body.marks.map(Number).filter(Number.isInteger) : []);
		// Whose: Claude's own ink, the person's marks ("mine", as they were called once, still means theirs), or both.
		const whose = { claude: "claude", person: "person", mine: "person", all: "all" };
		const who = typeof body.who === "string" && Object.hasOwn(whose, body.who) ? whose[body.who] : null;
		const answer = !origin && typeof body.answer === "string" ? body.answer.replace(/\s+/g, " ").trim().slice(0, 300) : "";
		let scope;
		let by;
		if (origin) {
			// A page clears marks of its own board, by id: its eraser, its tray and its clear button.
			const board = boards.get(body.board);
			if (!board || ids.size === 0) throw new HttpError(400, "A page clears marks of its board by id.");
			pageMay(req, board);
			scope = [board];
			by = "person";
		} else {
			if (!body.board && !body.cwd) throw new HttpError(400, "Say where to clear: a board or a project folder (cwd).");
			if (!who && ids.size === 0 && numbers.size === 0) throw new HttpError(400, "Say what to clear: marks by number, claude, person or all.");
			if (body.board && !boards.has(body.board)) throw new HttpError(404, `No board ${body.board}`);
			scope = scopeOf(body);
			// Numbers belong to one board: the project's open one, as a drawing command picks it.
			if (numbers.size && scope.length > 1 && !body.board) scope = [pickBoard({ cwd: body.cwd })];
			// The band above the prompt clears for the person.
			by = body.by === "person" ? "person" : "claude";
		}
		/** The marks left alone, each with why: a number on no mark, or a mark that hasn't reached Claude as it is now. */
		const skipped = [];
		const leave = (board, n, why) => skipped.push({ n, why: scope.length > 1 ? `${why} (on "${flat(board.title, 60)}")` : why });
		if (numbers.size && scope.length === 0) for (const n of numbers) skipped.push({ n, why: "there's no board in this project" });
		/** The marks of a board a request names: by id, or by a number of one Claude has seen. */
		const named = (board, resolving) => {
			const onBoard = [...marks.values()].filter((mark) => mark.board === board.id);
			for (const n of numbers) if (!onBoard.some((mark) => mark.n === n)) leave(board, n, "no such mark on this board");
			return onBoard.filter((mark) => {
				if (ids.has(mark.id)) return !resolving || mark.author === "person";
				if (!numbers.has(mark.n)) return false;
				if (resolving && mark.author !== "person") {
					leave(board, mark.n, "is your own: clear it without an answer");
					return false;
				}
				// A number Claude names is one it has seen: never a mark that hasn't reached it as it is now.
				const why = notYetWhy(mark);
				if (why) leave(board, mark.n, why);
				return !why;
			});
		};
		const left = () => (skipped.length ? { skipped: skipped.sort((a, b) => a.n - b.n) } : {});
		if (answer && (ids.size || numbers.size)) {
			// Done, and said how: the person's marks stay on the page as resolved, with Claude's answer, until they clear them.
			const resolved = [];
			const now = Date.now();
			for (const board of scope) {
				for (const mark of named(board, true)) {
					if (mark.kind === "canvas" && board.kind === "canvas") {
						// A canvas's changes, done with, as a sent one's are: seen as the canvas stood when they were handed
						// over (or now), and its note kept in the history, so the next change is a mark of its own.
						markCanvasSeen(board, mark.handed ?? null);
						if (mark.note) archive({ ...mark, id: `${mark.id}-${now.toString(36)}`, status: "resolved", answer }, "claude");
						mark.note = "";
						unask(mark);
					}
					Object.assign(mark, { status: "resolved", answer, resolvedAt: now, updatedAt: now });
					// A take of it still under way doesn't turn it back to sent.
					delete mark.lease;
					delete mark.leaseUntil;
					delete mark.handed;
					emit(board.id, "mark", mark);
					resolved.push({ id: mark.id, n: mark.n, author: mark.author, reading: markForClaude(mark, board).reading });
				}
				save(board);
			}
			return send(req, res, 200, { resolved: resolved.length, cleared: 0, marks: resolved, answer, ...left() });
		}
		const cleared = [];
		for (const board of scope) {
			const gone =
				ids.size || numbers.size
					? named(board, false)
					: [...marks.values()].filter((mark) => {
							if (mark.board !== board.id || (who !== "all" && mark.author !== who)) return false;
							// Claude clears what reached it: what the person has marked since stays for their next message.
							const why = by === "claude" ? notYetWhy(mark) : null;
							if (why) leave(board, mark.n, why);
							return !why;
						});
			for (const mark of gone) {
				bin(mark);
				archive(mark, by);
				marks.delete(mark.id);
				if (mark.kind === "canvas") markCanvasSeen(board);
			}
			if (gone.length) emit(board.id, "removed", { ids: gone.map((mark) => mark.id), by });
			cleared.push(...gone.map((mark) => ({ id: mark.id, n: mark.n, author: mark.author, reading: markForClaude(mark, board).reading })));
			save(board);
		}
		// Claude's ink on a canvas is the canvas's own drawing, not marks: clearing Claude's own takes it off too.
		const inkToo = !origin && ids.size === 0 && numbers.size === 0 && (who === "claude" || who === "all");
		const ink = inkToo ? await clearCanvasInk(scope.filter((board) => board.kind === "canvas")) : 0;
		return send(req, res, 200, { cleared: cleared.length, marks: cleared, ...left(), ...(inkToo ? { ink } : {}) });
	}

	// --- Commands to the page, and its answers
	if (path === "/api/command" && method === "POST") {
		claudeOnly(req);
		const body = await readBody(req);
		const cmd = body.cmd ?? {};
		try {
			if (cmd.target !== undefined) cmd.target = parseTarget(cmd.target, cmd.region);
			if (cmd.from !== undefined) cmd.from = parseTarget(cmd.from);
		} catch (error) {
			throw new HttpError(400, error.message);
		}
		if (cmd.type === "canvas" && !asksOfCanvas(cmd)) {
			// Nothing for a canvas to do (`contextpen canvas` with no JSON, or a key misspelled): the answer says what it takes.
			const known = ["type", "add", "change", "remove", "mermaid", "focus", "layout", "clear", "on", "clearInk"];
			const other = Object.keys(cmd).filter((key) => !known.includes(key)).map((key) => flat(key, 40));
			const named = other.length ? ` (${fewOf(other, 3)} ${other.length === 1 ? "isn't" : "aren't"} among them)` : "";
			throw new HttpError(400, `Say what to change on the canvas: add, change, remove, mermaid or focus, or clear: "claude" for your ink${named}. For example: contextpen canvas '{"add":[{"id":"api","text":"API"}]}'`);
		}
		const board = pickBoard(body, cmd.type);
		// A page's answer is put in the page's own terms. With no page showing the board, the hub answers itself, and the
		// address it names is where to open the board.
		const fromPage = isConnected(board.id);
		if (cmd.type === "record") {
			const seconds = Math.min(Math.max(Number(cmd.seconds) || 3, 0.5), 10);
			const token = newId("t");
			const arrived = new Promise((resolveRecording) => {
				const timer = setTimeout(() => {
					recordingWaits.delete(token);
					resolveRecording(null);
				}, (seconds + 20) * 1000);
				recordingWaits.set(token, {
					board: board.id,
					done: (kept) => {
						clearTimeout(timer);
						recordingWaits.delete(token);
						resolveRecording(kept);
					},
				});
			});
			const started = (await ask(board, { type: "record", seconds, reload: cmd.reload === true, token })) ?? { ok: false };
			// Loading again to record from its start, the page may go before its answer: the recording still comes.
			const reloading = cmd.reload === true && started.error === "The page closed.";
			if (started.ok === false && !reloading) {
				recordingWaits.get(token)?.done(null);
				return send(req, res, 409, { board: board.id, ...(fromPage ? answerForClaude(board, started) : started) });
			}
			const kept = await arrived;
			if (!kept) return send(req, res, 409, { board: board.id, ok: false, error: "The page didn't send its recording. Is it still open?" });
			// The page said why it couldn't (too big to send, the hub out of reach a moment), or the board went meanwhile.
			if (kept.error) return send(req, res, 409, { board: board.id, ok: false, error: kept.error });
			touch(board);
			return send(req, res, 200, { ok: true, board: board.id, recording: kept.id, ...recordingAnswer(board, kept, cmd) });
		}
		if (board.kind === "canvas" && cmd.type === "outline") {
			// Read from the file, so it works with no page open; an open page saves what it has first.
			if (isConnected(board.id)) await ask(board, { type: "flush" });
			const scene = readCanvas(board);
			if (!scene) throw new HttpError(500, `Couldn't read ${board.file}.`);
			let picture = null;
			if (cmd.picture && isConnected(board.id)) {
				const shot = await ask(board, { type: "picture", only: Array.isArray(cmd.only) ? cmd.only : null });
				picture = shot?.path ?? null;
			}
			const text = describeCanvas(scene, { title: board.title, view: board.canvas.view });
			// Claude has read it all: what the person changed so far is dealt with. What they sent (a note, a Send) still
			// goes with their next message.
			const mark = marks.get(canvasMarkId(board));
			if (mark && isWaiting(mark) && !mark.note && !mark.asked) {
				marks.delete(mark.id);
				emit(board.id, "removed", { ids: [mark.id], by: "person" });
			}
			markCanvasSeen(board);
			touch(board);
			return send(req, res, 200, {
				ok: true,
				board: board.id,
				text: `${text}\nFile: ${board.file}${picture ? `\nPicture: ${picture}` : ""}`,
			});
		}
		const answer = (await ask(board, cmd)) ?? { ok: false, error: "No answer." };
		// A media board's outline ends with where its file is, as a canvas's does: what Claude edits, or renders again.
		if (board.kind === "media" && cmd.type === "outline" && answer.ok !== false && typeof answer.text === "string") answer.text = `${answer.text}\n${mediaFileLines(board)}`;
		if (board.kind === "canvas" && Array.isArray(answer.touched)) {
			noteClaudes(board, answer.touched);
			delete answer.touched;
			refreshCanvasMark(board);
		}
		// The mark is kept as the page drew it; Claude reads it, and the rest of the answer, in the page's own terms.
		if (answer.mark) answer.mark = keepClaudeMark(board, answer.mark);
		const reply = fromPage ? answerForClaude(board, answer) : answer;
		if (typeof reply.text === "string") reply.text = reply.text.slice(0, 100_000);
		touch(board);
		return send(req, res, reply.ok === false ? 409 : 200, { board: board.id, ...reply });
	}
	if (path === "/api/result" && method === "POST") {
		const body = await readBody(req);
		const result = body.result && typeof body.result === "object" ? body.result : { ok: false, error: "No answer." };
		const pending = waiting.get(body.id);
		pageMay(req, boards.get(pending?.board ?? late.get(body.id)?.board ?? ""));
		if (pending) pending.done(result);
		else {
			// An answer after the wait: the ink is on the page, so the mark is kept where Claude can see and clear it.
			const gone = late.get(body.id);
			late.delete(body.id);
			const board = gone && gone.until > Date.now() ? boards.get(gone.board) : null;
			if (board && result.mark) keepClaudeMark(board, result.mark);
		}
		return send(req, res, 200, { ok: true });
	}

	// --- The hub itself: who it is, and stopping so a newer one can start
	if (path === "/api/health" && method === "GET") {
		claudeOnly(req);
		return send(req, res, 200, { service: SERVICE, version: VERSION, home: HOME, pid: process.pid, port: PORT, pagePort, socket: SOCKET, boards: boards.size });
	}
	if (path === "/api/shutdown" && method === "POST") {
		claudeOnly(req);
		send(req, res, 200, { ok: true });
		setTimeout(() => stop("asked to stop"), 50);
		return;
	}

	// --- History: a board's earlier marks; forgetting a board, or everything
	if (path === "/api/history" && method === "GET") {
		claudeOnly(req);
		const target = url.searchParams.get("target");
		const cwd = url.searchParams.get("cwd") ?? undefined;
		const named = url.searchParams.get("board") ?? undefined;
		if (named && !boards.has(named)) throw new HttpError(404, `No board ${named}`);
		let found = scopeOf({ board: named, cwd });
		if (target) {
			const wanted = isWebAddress(target) ? pageKey(target) : fileKey(resolve(cwd ?? process.cwd(), target));
			found = found.filter((board) => board.page === wanted || pageKey(board.page ?? "") === wanted || fileKey(board.file ?? "") === wanted || board.timeline?.path === wanted);
		}
		found = found.filter((board) => board.history?.length).sort((a, b) => b.lastSeenAt - a.lastSeenAt);
		if (url.searchParams.get("format") === "text") {
			return send(req, res, 200, found.length ? found.slice(0, 10).map((board) => `[board ${board.id}] ${historyText(board)}`).join("\n\n") : "No earlier marks.");
		}
		return send(req, res, 200, { boards: found.map((board) => ({ id: board.id, title: board.title, history: board.history.map((entry) => markForClaude(entry, board)) })) });
	}
	match = /^\/api\/boards\/(b_[a-z0-9]+)\/hold\/clear$/.exec(path);
	if (match && method === "POST") {
		// The notice's Let it through: the person lifts a hold on a site elsewhere's requests.
		const board = boards.get(match[1]);
		if (!board) throw new HttpError(404, "No such board.");
		pageMay(req, board);
		const body = await readBody(req);
		if (typeof body.key !== "string" || !body.key) throw new HttpError(400, "Say which hold: its key.");
		const cleared = guards.has(board.id) ? guardOf(board).clear(body.key) : false;
		return send(req, res, 200, { ok: true, cleared });
	}
	match = /^\/api\/boards\/(b_[a-z0-9]+)\/history(\/clear)?$/.exec(path);
	if (match) {
		const board = boards.get(match[1]);
		if (!board) throw new HttpError(404, "No such board.");
		pageMay(req, board);
		if (!match[2] && method === "GET") {
			// A page reads what was marked, not where its pictures are kept on this machine.
			const history = board.history ?? [];
			return send(req, res, 200, { history: isPageRequest(req) ? history.map(({ frame: _frame, ...entry }) => entry) : history });
		}
		if (match[2] && method === "POST") {
			for (const entry of board.history ?? []) if (entry.frame) removeQuietly(entry.frame);
			board.history = [];
			save(board);
			emit(board.id, "history", { count: 0 });
			return send(req, res, 200, { ok: true });
		}
	}
	if (path === "/api/forget" && method === "POST") {
		// Forgets boards and all they kept: their marks, history, frames, dropped files and scratch canvases.
		// A canvas file in the project stays: it's the person's.
		claudeOnly(req);
		const body = await readBody(req);
		let gone = [];
		if (body.all === true) gone = [...boards.values()];
		else if (body.board) gone = scopeOf({ board: body.board });
		else if (body.cwd) gone = boardsFor(body.cwd);
		else throw new HttpError(400, "Say what to forget: a board, a project folder (cwd), or all.");
		for (const board of gone) {
			emit(board.id, "removed", { ids: [...marks.values()].filter((mark) => mark.board === board.id).map((mark) => mark.id), by: "claude" });
			dropBoard(board);
		}
		flush();
		return send(req, res, 200, { forgotten: gone.length, boards: gone.map((board) => ({ id: board.id, title: board.title })) });
	}

	return send(req, res, 404, { ok: false, error: `Nothing at ${method} ${path}` });
};

/** When anyone last asked the hub something: a page, a session's poll, Claude's side. */
let lastActivity = Date.now();

/** The hub started: its boards read, its page port and live ports open. A request that comes sooner waits for it. */
let started = null;
const ready = new Promise((done) => (started = done));

const handle = (req, res) => {
	lastActivity = Date.now();
	ready.then(() => route(req, res)).catch((error) => {
		const status = error instanceof HttpError ? error.status : 500;
		// A failure reads as one whichever a client checks: ok is false, and error says why.
		if (!res.headersSent) send(req, res, status, { ok: false, error: error?.message ?? String(error) });
		else res.end();
	});
};

const SOCKET = socketPathFor(HOME);
const HUB_FILE = join(HOME, "hub.json");

/** Stops the hub: what changed is written, unless the data folder is gone (the plugin was removed). */
const stop = (why) => {
	console.log(`ContextPen: ${why}; the hub stops.`);
	if (homeAlive()) {
		seenOpen();
		flush();
		removeQuietly(HUB_FILE);
	}
	removeQuietly(SOCKET);
	process.exit(0);
};

// A hub that keeps running beats one that dies on a request nobody foresaw: say what happened and go on.
process.on("uncaughtException", (error) => console.error(`ContextPen: ${error?.stack ?? error}`));
process.on("unhandledRejection", (error) => console.error(`ContextPen: ${error?.stack ?? error}`));

/** How many versions of a page Claude made are kept, for the person to look back at. */
const PAGE_VERSIONS = 12;
const publicVersions = (board) => (board.versions ?? []).map(({ n, at }) => ({ n, at }));

/** A page as it was served, kept when it differs from the last version: Claude changing it makes the next one. */
const keepVersion = (board, html, extension = ".html") => {
	const hash = createHash("sha1").update(html).digest("hex").slice(0, 16);
	board.versions ??= [];
	if (board.versions.at(-1)?.hash === hash) return;
	const n = (board.versions.at(-1)?.n ?? 0) + 1;
	const file = join(dirOf("pages"), `${board.id}-${n}${extension}`);
	writeFileSync(file, html);
	board.versions.push({ n, at: Date.now(), hash, file });
	for (const old of board.versions.splice(0, Math.max(0, board.versions.length - PAGE_VERSIONS))) removeQuietly(old.file);
	save(board);
	if (board.versions.length > 1) emit(board.id, "versions", { versions: publicVersions(board) });
};

/**
 * The page port: a page Claude made, from its own folder, with the kit added to it, and nothing else. Its files
 * are for the page itself: no other site may read or embed them, and the folder's hidden files aren't served.
 */
const handlePage = (req, res) => {
	lastActivity = Date.now();
	const plainly = (status, text) => {
		res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
		res.end(text);
	};
	const hosts = new Set([`127.0.0.1:${pagePort}`, `localhost:${pagePort}`, `[::1]:${pagePort}`]);
	if (!hosts.has(String(req.headers.host ?? "").toLowerCase())) return plainly(421, "ContextPen answers on 127.0.0.1 and localhost only.");
	if (req.method !== "GET" && req.method !== "HEAD") return plainly(405, "Pages are only read here.");
	let url;
	try {
		url = new URL(req.url ?? "/", pageOrigin());
	} catch {
		return plainly(400, "That isn't an address.");
	}
	const match = /^\/p\/(b_[a-z0-9]+)\/(.*)$/.exec(url.pathname);
	const board = match ? boards.get(match[1]) : null;
	if (!board || board.kind !== "page") return plainly(404, "No such page.");
	let wanted;
	try {
		wanted = decodeURIComponent(match[2]);
	} catch {
		return plainly(400, "That isn't a path.");
	}
	const folder = folderOf(board);
	let file = wanted ? resolve(folder, wanted) : board.file;
	// A folder's address is its index.html, as a static server has it: a site's link to about/ is about/index.html.
	if (file !== board.file) file = folderIndex(file) ?? file;
	const hidden = relative(folder, file).split(sep).some((part) => part.startsWith("."));
	const type = PAGE_TYPES[extname(file).toLowerCase()];
	const servable = file.startsWith(folder + sep) && !hidden && type;
	const real = servable ? withinFolder(folder, file) : null;
	if (!real) {
		// Asked for and not there yet (a style or a script Claude is about to write): its making loads the page again.
		if (servable && file !== board.file && !existsSync(file)) noteServed(board, wouldBe(file));
		return plainly(404, "Not found.");
	}
	const own = { "x-content-type-options": "nosniff", "cross-origin-resource-policy": "same-origin" };
	if (file !== board.file) {
		// Another page of the folder, gone to from this one: shown as a board of its own, with the kit, so ContextPen
		// stays with the person through the site, and their marks there name that page.
		const next = isPageFile(file) && isTabDocument(req) ? folderPage(board, file, req) : null;
		if (next) {
			res.writeHead(302, { location: `/p/${next.id}/${pagePathOf(next)}${url.search}`, "cache-control": "no-store" });
			return res.end();
		}
		// What the page loads (a style, a script, a picture, a part fetched by its script): a change to it loads the page again.
		noteServed(board, real);
		return serveFile(req, res, file, type, { headers: own });
	}
	touch(board);
	// Loaded now: what it loads is noted from here, as it asks for it.
	if (req.method === "GET") servedOf(board);
	const current = readFileSync(file, "utf8");
	keepVersion(board, current);
	// ?v=2: an earlier version, as it was; its pictures and styles are the folder's as they are now.
	const asked = Number(url.searchParams.get("v"));
	const older = asked ? board.versions?.find((version) => version.n === asked && existsSync(version.file)) : null;
	const html = older ? readFileSync(older.file, "utf8") : current;
	// The page's kit carries the board's secret: the page port is another origin, and shows it to touch the board.
	const tag = `<script type="module" src="${ORIGIN}/kit.js?board=${board.id}&secret=${secretOf(board)}"></script>`;
	const at = html.search(/<\/body>(?![\s\S]*<\/body>)/i);
	res.writeHead(200, { "content-type": type, "cache-control": "no-store", ...own });
	const page = withEarly(at >= 0 ? `${html.slice(0, at)}${tag}\n${html.slice(at)}` : `${html}\n${tag}\n`);
	res.end(req.method === "HEAD" ? undefined : page);
};

const server = createServer((req, res) => {
	if (!LOCAL_HOSTS.has(String(req.headers.host ?? "").toLowerCase())) {
		res.writeHead(421, { "content-type": "text/plain; charset=utf-8" });
		res.end("ContextPen answers on 127.0.0.1 and localhost only.");
		return;
	}
	handle(req, res);
});
// A page's line waits for the boards too: it joins its board once they're read. One that breaks meanwhile just goes.
server.on("upgrade", (req, socket, head) => {
	socket.on("error", () => socket.destroy());
	ready.then(() => upgrade(req, socket, head));
});

/** The page port, the one asked for or any free one: it listens before the hub answers, so every page board has its address. */
const listenForPages = (port) =>
	new Promise((done) => {
		const pages = createServer(handlePage);
		pages.once("error", (error) => {
			if (port !== 0 && error.code === "EADDRINUSE") return done(listenForPages(0));
			console.error(`ContextPen: no page port: ${error.message}`);
			done(null);
		});
		pages.listen(port, HOST, () => done(pages.address().port));
	});

// --- Starting: the hub's port first, then the data folder -----------------------------------------------------

/** Whether a ContextPen hub already answers on the port: then this one has nothing to do. */
const running = await new Promise((done) => {
	const request = httpRequest({ host: HOST, port: PORT, path: "/api/health", timeout: 800 }, (response) => {
		let text = "";
		response.on("data", (chunk) => (text += chunk));
		response.on("end", () => {
			try {
				done(JSON.parse(text));
			} catch {
				done({});
			}
		});
	});
	request.on("timeout", () => request.destroy());
	request.on("error", () => done(null));
	request.end();
});
if (running?.service === SERVICE) {
	console.log(`ContextPen: a hub (${running.version}) is already running on ${ORIGIN}, keeping ${running.home}.`);
	process.exit(0);
}
if (running) {
	// Something else has the port (or a hub from before health checks): leave its data alone.
	console.error(`ContextPen: something else answers on ${ORIGIN}. Stop it, or set CONTEXTPEN_PORT to use another port.`);
	process.exit(1);
}

// The port before the data folder. A hub too slow to answer that check, or one starting at the same moment, has it:
// then this one leaves without reading, pruning or writing anything the other keeps.
const portError = await new Promise((done) => {
	server.once("error", done);
	server.listen(PORT, HOST, () => {
		server.off("error", done);
		done(null);
	});
});
if (portError) {
	console.error(
		portError.code === "EADDRINUSE"
			? `ContextPen: port ${PORT} is taken; a hub may already be running at ${ORIGIN}, so this one leaves its data alone.`
			: `ContextPen: couldn't listen on ${ORIGIN}: ${portError.message}`
	);
	process.exit(1);
}
server.on("error", (error) => console.error(`ContextPen: ${error.message}`));
flushOnExit();

try {
	load();
	pagePort = await listenForPages(PAGE_PORT);
	// The dev servers shown live keep their ports across a restart, so their open pages carry on.
	for (const board of boards.values()) if (board.live) await startLive(board);
} catch (error) {
	console.error(`ContextPen: couldn't start: ${error?.stack ?? error}`);
	process.exit(1);
}
started();

// Housekeeping, once a minute: stop when the plugin or its data folder is gone, or nobody's used the hub for
// IDLE_MS; and now and then, let go of what's past keeping.
let lastPrune = Date.now();
setInterval(() => {
	if (!homeAlive()) leave(`${HOME} was removed`);
	if (!existsSync(join(ROOT, "hub", "server.mjs"))) stop("the plugin was removed or updated");
	const anyPage = [...clients.values()].some((set) => set.size > 0);
	if (!anyPage && Date.now() - lastActivity > IDLE_MS) stop(`nothing has used it for ${Math.round(IDLE_MS / 60_000)} minutes`);
	if (Date.now() - lastPrune > 6 * 60 * 60 * 1000) {
		lastPrune = Date.now();
		prune();
		flush();
	}
}, 60_000).unref();

console.log(`ContextPen ${VERSION} on ${ORIGIN} · keeping ${HOME}${pagePort ? ` · pages on ${pageOrigin()}` : ""}`);
writeWhole(HUB_FILE, JSON.stringify({ service: SERVICE, version: VERSION, pid: process.pid, port: PORT, pagePort, socket: SOCKET, startedAt: Date.now() }, null, "\t"));
removeQuietly(SOCKET);
// Over the socket, the caller is a process of this user's: Claude's side, whatever host its URL names.
const local = createServer(handle);
local.on("error", (error) => console.error(`ContextPen: no socket at ${SOCKET}: ${error.message}`));
local.listen(SOCKET, () => console.log(`ContextPen hub also on ${SOCKET}`));
