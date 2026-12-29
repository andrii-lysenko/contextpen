import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { once } from "node:events";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { snapshotOf } from "../plugin/web/canvas-words.js";
import { dataHome, earlierHomeOf, socketPathFor } from "../plugin/hub/paths.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../plugin");
const TEMP = mkdtempSync(join(tmpdir(), "contextpen-storage-"));
let nextPort = 48_000 + Math.floor(Math.random() * 800);

after(() => rmSync(TEMP, { recursive: true, force: true }));

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const hasExited = (child) => child.exitCode !== null || child.signalCode !== null;

/** A hub's process with its own port and data folder, and a home of its own, so it never sees a real ~/.inkwell. */
const spawnHub = ({ port, home, user }) =>
	spawn(process.execPath, [join(ROOT, "hub/server.mjs")], {
		env: { ...process.env, CONTEXTPEN_PORT: String(port), CONTEXTPEN_PAGE_PORT: "0", CONTEXTPEN_HOME: home, HOME: user },
		stdio: ["ignore", "pipe", "pipe"],
	});

const startHub = async ({ home = mkdtempSync(join(TEMP, "data-")), user = join(TEMP, "user"), port = nextPort++ } = {}) => {
	mkdirSync(user, { recursive: true });
	const child = spawnHub({ port, home, user });
	let output = "";
	child.stdout.on("data", (chunk) => (output += chunk));
	child.stderr.on("data", (chunk) => (output += chunk));
	const base = `http://127.0.0.1:${port}`;
	const call = async (path, body, method = body ? "POST" : "GET", headers = {}) => {
		const response = await fetch(`${base}${path}`, {
			method,
			headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers },
			body: body ? JSON.stringify(body) : undefined,
		});
		const type = response.headers.get("content-type") ?? "";
		return { status: response.status, data: type.includes("json") ? await response.json() : await response.text() };
	};
	const stop = async () => {
		if (hasExited(child)) return;
		const exited = once(child, "exit");
		child.kill();
		await exited;
	};
	for (let attempt = 0; attempt < 60 && !hasExited(child); attempt += 1) {
		try {
			// `page` is a request as the hub's own pages make it: from the hub's origin.
			if ((await fetch(`${base}/api/health`)).ok) return { child, home, user, port, call, stop, page: { origin: `http://localhost:${port}` }, output: () => output };
		} catch {
			// Not listening yet.
		}
		await sleep(100);
	}
	child.kill();
	throw new Error(`The hub didn't start:\n${output}`);
};

test("the data folder: ContextPen's own setting, then Claude Code's, then worked out from where the plugin is installed", () => {
	assert.equal(dataHome({ CONTEXTPEN_HOME: "/tmp/ink", CLAUDE_PLUGIN_DATA: "/elsewhere" }, "/r"), "/tmp/ink");
	assert.equal(dataHome({ CLAUDE_PLUGIN_DATA: "/Users/a/.claude/plugins/data/contextpen-acme" }, "/r"), "/Users/a/.claude/plugins/data/contextpen-acme");
	// A command Claude runs in Bash gets neither: the folder follows the installed copy's place in the cache.
	assert.equal(dataHome({}, "/Users/a/.claude/plugins/cache/acme-tools/contextpen/0.2.0"), "/Users/a/.claude/plugins/data/contextpen-acme-tools");
	assert.equal(dataHome({}, "/Users/a/.claude/plugins/cache/team.repo/contextpen/1.0.0"), "/Users/a/.claude/plugins/data/contextpen-team-repo");
	// A checkout loaded with --plugin-dir is the plugin "contextpen@inline".
	assert.equal(dataHome({ HOME: "/Users/a" }, "/Users/a/src/contextpen"), "/Users/a/.claude/plugins/data/contextpen-inline");

	assert.equal(socketPathFor("/Users/a/.claude/plugins/data/contextpen-inline"), "/Users/a/.claude/plugins/data/contextpen-inline/hub.sock");
	assert.equal(earlierHomeOf("/Users/a/.claude/plugins/data/contextpen-acme"), "/Users/a/.claude/plugins/data/inkwell-acme");
	assert.equal(earlierHomeOf("/tmp/somewhere-else"), null, "a folder named otherwise had no earlier one");
	const deep = socketPathFor(`/${"a-long-folder-name/".repeat(8)}`);
	assert.ok(deep.startsWith(tmpdir()) && deep.endsWith(".sock"), "a path too long for a socket goes under the temp folder");
});

test("a page opened again is the same board, and its cleared marks stay in its history, across restarts", async () => {
	const cwd = "/projects/pricing";
	const hub = await startHub();
	let id;
	try {
		const { data: first } = await hub.call("/api/boards", { target: "https://example.com/pricing#plans", cwd });
		id = first.id;
		assert.equal(first.history, 0);
		const { data: again } = await hub.call("/api/boards", { target: "https://example.com/pricing", cwd });
		assert.equal(again.id, id, "the same page in the same project, whatever its #");
		const { data: elsewhere } = await hub.call("/api/boards", { target: "https://example.com/pricing", cwd: "/projects/other" });
		assert.notEqual(elsewhere.id, id, "another project has a board of its own");

		await hub.call("/api/marks", { board: id, id: "m_hist0001", reading: 'circled the price "$89"', note: "too high?" }, "POST", hub.page);
		assert.equal((await hub.call("/api/marks/take", { cwd })).data.count, 1);
		assert.equal((await hub.call("/api/clear", { board: id, marks: [1] })).data.cleared, 1);
		const { data: listed } = await hub.call(`/api/boards/${id}/history`);
		assert.equal(listed.history.length, 1);
		assert.equal(listed.history[0].clearedBy, "claude");
		const query = `cwd=${encodeURIComponent(cwd)}&target=${encodeURIComponent("https://example.com/pricing")}`;
		const text = await hub.call(`/api/history?${query}&format=text`);
		assert.match(text.data, /circled the price "\$89" — "too high\?" \(went to Claude, cleared by Claude\)/);
		assert.equal((await hub.call(`/api/history?${query}`, undefined, "GET", hub.page)).status, 403, "Claude's side reads it, not a page");

		// The page's eraser, then Undo: the mark comes back and leaves the history.
		await hub.call("/api/marks", { board: id, id: "m_hist0002", reading: "underlined the plan name" }, "POST", hub.page);
		await hub.call("/api/clear", { board: id, ids: ["m_hist0002"] }, "POST", hub.page);
		const both = (await hub.call(`/api/boards/${id}/history`)).data.history;
		assert.deepEqual(both.map((entry) => [entry.id, entry.clearedBy]), [["m_hist0001", "claude"], ["m_hist0002", "person"]]);
		await hub.call("/api/marks", { board: id, id: "m_hist0002", reading: "underlined the plan name" }, "POST", hub.page);
		assert.equal((await hub.call(`/api/boards/${id}/history`)).data.history.length, 1, "Undo takes it out of the history");
	} finally {
		await hub.stop();
	}

	const back = await startHub({ home: hub.home });
	try {
		assert.ok(existsSync(join(hub.home, "boards", `${id}.json`)), "a file per board");
		const { data: reopened } = await back.call("/api/boards", { target: "https://example.com/pricing", cwd });
		assert.equal(reopened.id, id);
		assert.equal(reopened.history, 1);
		const all = await back.call(`/api/marks?board=${id}&status=all`);
		assert.deepEqual(all.data.marks.map((mark) => mark.id), ["m_hist0002"]);
		assert.equal((await back.call(`/api/boards/${id}/history/clear`, {}, "POST", back.page)).status, 200, "the page's Clear history");
		assert.equal((await back.call(`/api/boards/${id}/history`)).data.history.length, 0);
	} finally {
		await back.stop();
	}
});

test("Send on one mark gives Claude that mark alone, and the rest wait for the next message", async () => {
	const hub = await startHub();
	try {
		const cwd = "/projects/one";
		const { data: board } = await hub.call("/api/boards", { target: "demo", cwd });
		for (const id of ["m_one00001", "m_one00002"]) await hub.call("/api/marks", { board: board.id, id, reading: id }, "POST", hub.page);
		// A session listens for the project while Claude works: nothing goes to it unless sent.
		assert.deepEqual((await hub.call("/api/inbox", { cwd, working: true })).data.sends, []);
		const pressed = await hub.call("/api/send", { board: board.id, ids: ["m_one00002"] }, "POST", hub.page);
		assert.equal(pressed.data.ok, true);
		assert.equal(pressed.data.count, 1);
		const { data: inbox } = await hub.call("/api/inbox", { cwd, working: true });
		assert.deepEqual(inbox.sends.map((request) => request.ids), [["m_one00002"]]);
		const taken = await hub.call("/api/marks/take", { board: board.id, send: pressed.data.id, ids: ["m_one00002"], willAck: true });
		assert.deepEqual(taken.data.ids, ["m_one00002"]);
		await hub.call("/api/marks/ack", { lease: taken.data.lease, via: "send" });
		const waiting = await hub.call(`/api/marks?cwd=${encodeURIComponent(cwd)}`);
		assert.deepEqual(waiting.data.marks.map((mark) => mark.id), ["m_one00001"]);
	} finally {
		await hub.stop();
	}
});

test("forget lets a project's boards go with what they kept, and leaves a canvas file in the project alone", async () => {
	const hub = await startHub();
	try {
		const project = mkdtempSync(join(TEMP, "project-"));
		const { data: demo } = await hub.call("/api/boards", { target: "demo", cwd: project });
		const { data: canvas } = await hub.call("/api/boards", { target: "canvas", file: "plan.excalidraw", cwd: project });
		const { data: scratch } = await hub.call("/api/boards", { target: "canvas", cwd: project });
		const { data: kept } = await hub.call("/api/boards", { target: "demo", cwd: "/projects/keep" });
		assert.ok(existsSync(scratch.file));
		assert.equal((await hub.call("/api/forget", { cwd: project }, "POST", hub.page)).status, 403, "only Claude's side forgets");

		const { data: forgotten } = await hub.call("/api/forget", { cwd: project });
		assert.equal(forgotten.forgotten, 3);
		for (const board of [demo, canvas, scratch]) assert.equal(existsSync(join(hub.home, "boards", `${board.id}.json`)), false);
		assert.ok(existsSync(join(project, "plan.excalidraw")), "the project's canvas is the person's");
		assert.equal(existsSync(scratch.file), false, "a scratch canvas goes with its board");
		assert.ok(existsSync(join(hub.home, "boards", `${kept.id}.json`)), "another project's board stays");

		assert.equal((await hub.call("/api/forget", { all: true })).data.forgotten, 1);
		assert.deepEqual((await hub.call("/api/boards?all=1")).data.boards, []);
	} finally {
		await hub.stop();
	}
});

test("the hub says who it is, a second one leaves it be, and it stops when asked", async () => {
	const hub = await startHub();
	const { data: health } = await hub.call("/api/health");
	assert.equal(health.service, "contextpen-hub");
	assert.equal(health.home, hub.home);
	assert.equal(health.version, JSON.parse(readFileSync(join(ROOT, ".claude-plugin/plugin.json"), "utf8")).version);
	assert.equal((await hub.call("/api/health", undefined, "GET", hub.page)).status, 403);
	assert.ok(existsSync(join(hub.home, "hub.json")));

	// Another hub started on the same port finds this one and leaves, without touching its own folder.
	const other = mkdtempSync(join(TEMP, "data-"));
	const second = spawnHub({ port: hub.port, home: other, user: hub.user });
	const [code] = await once(second, "exit");
	assert.equal(code, 0);
	assert.deepEqual(readdirSync(other), []);

	assert.equal((await hub.call("/api/shutdown", {}, "POST", hub.page)).status, 403);
	const exited = once(hub.child, "exit");
	assert.equal((await hub.call("/api/shutdown", {})).status, 200);
	await exited;
	assert.equal(existsSync(join(hub.home, "hub.json")), false);
	assert.ok(existsSync(join(hub.home, "boards")), "what it kept stays");
});

test("when its data folder is removed, as an uninstall does, the hub stops and doesn't make it again", async () => {
	const hub = await startHub();
	const { data: board } = await hub.call("/api/boards", { target: "demo", cwd: "/projects/gone" });
	rmSync(hub.home, { recursive: true, force: true });
	const exited = once(hub.child, "exit");
	await hub.call("/api/marks", { board: board.id, reading: "after the uninstall" }, "POST", hub.page).catch(() => null);
	await exited;
	assert.equal(existsSync(hub.home), false);
});

test("what Inkwell kept in ~/.inkwell, before the plugin had a data folder, moves here once, with the paths into it", async () => {
	const user = mkdtempSync(join(TEMP, "user-"));
	const legacy = join(user, ".inkwell");
	mkdirSync(join(legacy, "frames"), { recursive: true });
	writeFileSync(join(legacy, "frames", "m_old00001.jpg"), "a frame");
	const board = { id: "b_old00001", kind: "demo", title: "Rhythmery Dance Studio", cwd: "/projects/old", page: "http://127.0.0.1:4710/demo", createdAt: 1, lastSeenAt: Date.now(), seq: 1 };
	const mark = {
		id: "m_old00001",
		board: board.id,
		n: 1,
		author: "person",
		kind: "mark",
		reading: "circled the logo",
		status: "pending",
		frame: join(legacy, "frames", "m_old00001.jpg"),
		createdAt: Date.now(),
	};
	writeFileSync(join(legacy, "state.json"), JSON.stringify({ boards: [board], marks: [mark] }));

	const hub = await startHub({ user });
	try {
		const saved = JSON.parse(readFileSync(join(hub.home, "boards", "b_old00001.json"), "utf8"));
		assert.equal(saved.marks[0].frame, join(hub.home, "frames", "m_old00001.jpg"));
		assert.equal(readFileSync(saved.marks[0].frame, "utf8"), "a frame");
		assert.ok(existsSync(join(legacy, "state.json.moved")));
		assert.match(readFileSync(join(legacy, "MOVED.txt"), "utf8"), /can be deleted/);
		assert.match((await hub.call(`/api/marks?cwd=${encodeURIComponent("/projects/old")}&format=text`)).data, /circled the logo/);
		const { data: reopened } = await hub.call("/api/boards", { target: "demo", cwd: "/projects/old" });
		assert.equal(reopened.id, "b_old00001", "and opening it again finds it");
	} finally {
		await hub.stop();
	}
});

test("what the plugin kept as Inkwell, in its data folder from then, moves to its own once, canvases and frames too", async () => {
	const data = join(mkdtempSync(join(TEMP, "plugins-")), "data");
	const earlier = join(data, "inkwell-acme");
	const home = join(data, "contextpen-acme");
	for (const folder of ["boards", "canvases", "frames"]) mkdirSync(join(earlier, folder), { recursive: true });
	mkdirSync(home, { recursive: true });
	const scene = {
		type: "excalidraw",
		version: 2,
		elements: [{ id: "x1", type: "rectangle", x: 0, y: 0, width: 100, height: 50, version: 1, customData: { inkwell: { ref: "r7" } } }],
		appState: {},
		files: {},
	};
	const canvasFile = join(earlier, "canvases", "b_canvas01.excalidraw");
	writeFileSync(canvasFile, JSON.stringify(scene));
	writeFileSync(join(earlier, "frames", "m_frame001.jpg"), "a frame");
	const now = Date.now();
	const board = { id: "b_canvas01", kind: "canvas", title: "Plan", cwd: "/projects/renamed", file: canvasFile, page: canvasFile, scratch: true, createdAt: now, lastSeenAt: now, seq: 1, canvas: { counters: {}, seen: snapshotOf(scene), view: null } };
	const history = [{ id: "m_frame001", n: 1, author: "person", reading: "circled the logo", frame: join(earlier, "frames", "m_frame001.jpg"), clearedAt: now, clearedBy: "claude" }];
	writeFileSync(join(earlier, "boards", "b_canvas01.json"), JSON.stringify({ v: 2, board, marks: [], history }));

	const hub = await startHub({ home });
	try {
		const saved = JSON.parse(readFileSync(join(home, "boards", "b_canvas01.json"), "utf8"));
		assert.equal(saved.board.file, join(home, "canvases", "b_canvas01.excalidraw"));
		assert.equal(saved.history[0].frame, join(home, "frames", "m_frame001.jpg"));
		assert.equal(readFileSync(saved.history[0].frame, "utf8"), "a frame");
		assert.ok(existsSync(saved.board.file));
		assert.ok(existsSync(join(earlier, "boards.moved")), "the earlier boards are put aside, so a forget here stays forgotten");
		assert.match(readFileSync(join(earlier, "MOVED.txt"), "utf8"), /can be deleted/);
		// The canvas keeps the ids it was saved with under the earlier name.
		const outline = await hub.call("/api/command", { board: "b_canvas01", cmd: { type: "outline" } });
		assert.match(outline.data.text, /\[r7\] box/);
	} finally {
		await hub.stop();
	}
});

