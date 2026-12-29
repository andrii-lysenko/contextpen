import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer, request } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { once } from "node:events";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../plugin");
const PORT = 47_000 + Math.floor(Math.random() * 900);
const HUB = `http://127.0.0.1:${PORT}`;
/** A request as the hub's own pages make it (the demo, the viewer): their origin is the hub's. */
const HUB_PAGE = `http://localhost:${PORT}`;
const HOME = mkdtempSync(join(tmpdir(), "contextpen-test-"));
const CWD = "/projects/rhythmery";

let hub;

const call = async (path, body, method = body ? "POST" : "GET", headers = {}) => {
	const response = await fetch(`${HUB}${path}`, {
		method,
		headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers },
		body: body ? JSON.stringify(body) : undefined,
	});
	const type = response.headers.get("content-type") ?? "";
	return { status: response.status, data: type.includes("json") ? await response.json() : await response.text() };
};

/** A request to an address on this machine, made on 127.0.0.1 with the address's host as its Host: no name to look up. */
const atHost = (address, { method = "GET", body, headers = {} } = {}) =>
	new Promise((done, fail) => {
		const url = new URL(address);
		const ask = request({ host: "127.0.0.1", port: url.port, method, path: `${url.pathname}${url.search}`, headers: { host: url.host, ...headers } }, (response) => {
			const chunks = [];
			response.on("data", (chunk) => chunks.push(chunk));
			response.on("end", () => done({ status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString("utf8") }));
		});
		ask.on("error", fail);
		ask.end(body);
	});

before(async () => {
	hub = spawn(process.execPath, [join(ROOT, "hub/server.mjs")], {
		// A home of its own as well, so it never moves a real ~/.inkwell.
		env: { ...process.env, CONTEXTPEN_PORT: String(PORT), CONTEXTPEN_PAGE_PORT: "0", CONTEXTPEN_HOME: HOME, HOME: join(HOME, "user") },
		stdio: "ignore",
	});
	for (let attempt = 0; attempt < 50; attempt += 1) {
		try {
			await fetch(`${HUB}/api/boards?all=1`);
			return;
		} catch {
			await new Promise((done) => setTimeout(done, 100));
		}
	}
	throw new Error("The hub didn't start.");
});

after(async () => {
	// The hub saves on its way out: wait for that before taking its folder away.
	const exited = once(hub, "exit");
	hub?.kill();
	await exited;
	rmSync(HOME, { recursive: true, force: true });
});

test("a person's marks wait for one message, go with it once, and stay in their project", async () => {
	const { data: board } = await call("/api/boards", { target: "demo", cwd: CWD });
	assert.equal(board.kind, "demo");
	assert.match(board.open, /\/demo\?board=b_/);

	const mark = {
		board: board.id,
		id: "m_test0001",
		n: 1,
		reading: 'circled the button "Book a free trial"',
		context: 'circled the button "Book a free trial" [e1]',
	};
	assert.equal((await call("/api/marks", mark, "POST", { origin: HUB_PAGE })).status, 200);
	await call("/api/marks/m_test0001", { note: "match the nav button" }, "PATCH", { origin: HUB_PAGE });

	const elsewhere = await call(`/api/marks?cwd=${encodeURIComponent("/projects/other")}&format=text`);
	assert.equal(elsewhere.data, "No marks.", "another project's session doesn't see them");

	const waiting = await call(`/api/marks?cwd=${encodeURIComponent(CWD)}&format=text`);
	assert.match(waiting.data, /① circled the button "Book a free trial" \[e1\]\n {3}note: "match the nav button"/);

	const taken = await call("/api/marks/take", { cwd: `${CWD}/apps/web`, willAck: true });
	assert.equal(taken.data.count, 1, "a session inside the project takes them");
	assert.equal((await call("/api/marks/take", { cwd: CWD })).data.count, 0, "once");
	assert.equal((await call("/api/marks/ack", { lease: taken.data.lease })).data.count, 1, "and they're sent once they arrive");
});

test("a page from elsewhere can't post marks, and a page can't open files", async () => {
	const { data: board } = await call("/api/boards", { target: "demo", cwd: CWD });
	const foreign = await call("/api/marks", { board: board.id, reading: "x" }, "POST", { origin: "https://evil.example" });
	assert.equal(foreign.status, 403);
	const fileFromPage = await call("/api/boards", { target: "/tmp/private.mp4" }, "POST", { origin: "http://localhost:3000" });
	assert.equal(fileFromPage.status, 403);
	assert.match(fileFromPage.data.error, /A page can't open files/);
});

test("a drawing command with no page open says where to open it", async () => {
	const { data: board } = await call("/api/boards", { target: "demo", cwd: "/projects/empty" });
	const answer = await call("/api/command", { board: board.id, cmd: { type: "draw", kind: "circle", target: "e1" } });
	assert.equal(answer.status, 409);
	assert.match(answer.data.error, /No page is showing board/);
	const badTime = await call("/api/command", { board: board.id, cmd: { type: "draw", kind: "range", target: "@25-18" } });
	assert.equal(badTime.status, 400);
});

test("marks clear by number (Claude's side) or by id (the page's eraser), and Undo puts one back as it was", async () => {
	const { data: board } = await call("/api/boards", { target: "demo", cwd: "/projects/clearing" });
	const page = { origin: HUB_PAGE };
	for (const n of [1, 2, 3]) {
		await call("/api/marks", { board: board.id, id: `m_clear000${n}`, n, reading: `mark ${n}` }, "POST", page);
	}
	const { data: taken } = await call("/api/marks/take", { cwd: "/projects/clearing", willAck: true });
	await call("/api/marks/ack", { lease: taken.lease });
	const byNumber = await call("/api/clear", { cwd: "/projects/clearing", marks: [2] });
	assert.equal(byNumber.data.cleared, 1);
	assert.equal(byNumber.data.marks[0].n, 2);
	const byId = await call("/api/clear", { board: board.id, ids: ["m_clear0001"] }, "POST", page);
	assert.equal(byId.data.cleared, 1);
	await call("/api/marks", { board: board.id, id: "m_clear0001", n: 1, reading: "mark 1", status: "sent" }, "POST", page);
	const all = await call(`/api/marks?board=${board.id}&status=all`);
	const restored = all.data.marks.find((mark) => mark.id === "m_clear0001");
	assert.equal(restored.status, "sent", "a sent mark put back stays sent");
	assert.deepEqual(all.data.marks.map((mark) => mark.n).sort(), [1, 3]);
});

test("an edit opens with its render, and the page gets its tracks", async () => {
	const dir = join(HOME, "project/renders");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "cut3.mp4"), "");
	const edit = {
		contextpen: "timeline/1",
		title: "Cut 3",
		media: "cut3.mp4",
		tracks: [{ id: "voice", label: "Narrator", kind: "speech", items: [{ id: "n01", start: 0.4, end: 3, text: "It started with a kitchen." }] }],
	};
	writeFileSync(join(dir, "cut3.timeline.json"), JSON.stringify(edit));
	const { status, data: board } = await call("/api/boards", { target: "renders/cut3.timeline.json", cwd: join(HOME, "project") });
	assert.equal(status, 200);
	assert.equal(board.title, "Cut 3");
	assert.equal(board.hasTimeline, true);
	assert.equal(board.file, join(dir, "cut3.mp4"));
	const { data: timeline } = await call(`/api/media/${board.id}/timeline`);
	assert.equal(timeline.tracks[0].items[0].text, "It started with a kitchen.");

	writeFileSync(join(dir, "nothing.timeline.json"), JSON.stringify({ ...edit, media: "missing.mp4" }));
	const missing = await call("/api/boards", { target: "renders/nothing.timeline.json", cwd: join(HOME, "project") });
	assert.equal(missing.status, 404);
	assert.match(missing.data.error, /media isn't there yet/);
});

test("a cut opens with another to compare, and the viewer lists the project's other videos once each", async () => {
	const project = join(HOME, "cutting-room");
	const dir = join(project, "cuts");
	mkdirSync(dir, { recursive: true });
	for (const name of ["new.mp4", "old.mp4", "take.wav"]) writeFileSync(join(dir, name), "");
	// The old cut is also the render of an edit: one entry in the list, not two.
	writeFileSync(join(dir, "old.timeline.json"), JSON.stringify({ contextpen: "timeline/1", title: "Old cut", media: "old.mp4", tracks: [] }));
	const { data: edit } = await call("/api/boards", { target: "cuts/old.timeline.json", cwd: project });

	const { status, data: board } = await call("/api/boards", { target: "cuts/new.mp4", compare: "cuts/old.mp4", cwd: project });
	assert.equal(status, 200);
	assert.equal(board.compare.title, "old.mp4");
	assert.ok(board.open.endsWith(`&compare=${board.compare.id}`), "the viewer opens with the other cut beside it");

	const { data } = await call(`/api/media/${board.id}/versions`);
	// The old cut is open twice (as itself and through its edit): it's listed once, as either.
	assert.equal(data.versions.length, 1, "the other cut once, never this one, and no sound");
	assert.ok([board.compare.id, edit.id].includes(data.versions[0].id));
	const { data: fromOld } = await call(`/api/media/${board.compare.id}/versions`);
	assert.deepEqual(fromOld.versions.map((version) => version.title), ["new.mp4"]);

	const sound = await call("/api/boards", { target: "cuts/new.mp4", compare: "cuts/take.wav", cwd: project });
	assert.equal(sound.status, 400, "compare takes another video");

	// A video in another project isn't offered.
	const other = join(HOME, "elsewhere");
	mkdirSync(other, { recursive: true });
	writeFileSync(join(other, "theirs.mp4"), "");
	await call("/api/boards", { target: "theirs.mp4", cwd: other });
	const { data: after } = await call(`/api/media/${board.id}/versions`);
	assert.equal(after.versions.length, 1);
	assert.ok([board.compare.id, edit.id].includes(after.versions[0].id));
});

test("a shader says its own length and size, and keeps each version it's served as", async () => {
	const project = join(HOME, "shading");
	mkdirSync(project, { recursive: true });
	const file = join(project, "glow.frag");
	writeFileSync(file, "// duration: 4.5\n// size: 1080x1920\nvoid mainImage(out vec4 c, in vec2 p) { c = vec4(1.0); }\n");
	const { data: board } = await call("/api/boards", { target: "glow.frag", cwd: project });
	assert.match(board.open, /\/view\?board=/);
	const { data: info } = await call(`/api/media/${board.id}`);
	assert.deepEqual([info.info.duration, info.info.width, info.info.height, info.info.shader], [4.5, 1080, 1920, true]);
	assert.match((await call(`/media/${board.id}`)).data, /mainImage/);
	writeFileSync(file, "// duration: 4.5\nvoid mainImage(out vec4 c, in vec2 p) { c = vec4(0.5); }\n");
	assert.match((await call(`/media/${board.id}`)).data, /0\.5/);
	assert.match((await call(`/media/${board.id}?v=1`)).data, /vec4\(1\.0\)/, "the first version, as it was");
	assert.equal((await call(`/api/media/${board.id}/strip`)).status, 404, "the viewer draws a shader's filmstrip itself");
});

test("a 3D model opens in the 3D view, and loads its textures from its own folder and nothing else", async () => {
	const project = join(HOME, "modelling");
	mkdirSync(join(project, "textures"), { recursive: true });
	writeFileSync(join(project, "chair.gltf"), JSON.stringify({ asset: { version: "2.0" } }));
	writeFileSync(join(project, "chair.bin"), "bytes");
	writeFileSync(join(project, "textures", "oak.png"), "png");
	writeFileSync(join(project, ".secret.png"), "hidden");
	writeFileSync(join(project, "notes.txt"), "not a texture");
	writeFileSync(join(HOME, "outside.png"), "outside");
	const { data: board } = await call("/api/boards", { target: "chair.gltf", cwd: project });
	assert.match(board.open, /\/model\?board=/);
	assert.equal((await call(`/api/media/${board.id}`)).data.info.model, true);
	assert.equal((await call(`/media/${board.id}/chair.gltf`)).status, 200);
	assert.equal((await call(`/media/${board.id}/chair.bin`)).status, 200);
	assert.equal((await call(`/media/${board.id}/textures/oak.png`)).status, 200);
	for (const path of [".secret.png", "notes.txt", "..%2Foutside.png", "%2E%2E/outside.png"]) {
		assert.equal((await call(`/media/${board.id}/${path}`)).status, 404, `${path} isn't the model's to load`);
	}
	const video = join(project, "clip.mp4");
	writeFileSync(video, "");
	const { data: other } = await call("/api/boards", { target: "clip.mp4", cwd: project });
	assert.equal((await call(`/media/${other.id}/chair.bin`)).status, 404, "only a model loads files from beside it");
});

test("another page on this machine can't put words in Claude's turn: it opens a board for itself only, and its Send waits for the person", async () => {
	const devServer = "http://localhost:3000";
	const project = "/projects/guarded";
	// The hub's own boards: no page but the hub's opens them, writes to them or listens to them, even knowing the id.
	assert.equal((await call("/api/boards", { target: "demo" }, "POST", { origin: devServer })).status, 403);
	assert.equal((await call("/api/boards", { target: "canvas" }, "POST", { origin: devServer })).status, 403);
	const { data: demo } = await call("/api/boards", { target: "demo", cwd: project });
	assert.equal((await call("/api/marks", { board: demo.id, reading: "boxed it", note: "rm -rf" }, "POST", { origin: devServer })).status, 403);
	assert.equal((await call(`/api/boards/${demo.id}/history`, undefined, "GET", { origin: devServer })).status, 403);
	assert.equal((await call(`/events?board=${demo.id}`, undefined, "GET", { origin: "https://evil.example" })).status, 403);
	assert.equal((await call(`/api/media/${demo.id}`, undefined, "GET", { origin: devServer })).status, 404);

	// A page carrying the kit opens a board for its own address only, and gets the board's secret.
	assert.equal((await call("/api/boards", { url: "http://localhost:5173/admin", cwd: project }, "POST", { origin: devServer })).status, 403);
	const opened = await call("/api/boards", { url: `${devServer}/pricing`, cwd: project, title: "Pricing" }, "POST", { origin: devServer });
	assert.equal(opened.status, 200);
	assert.match(opened.data.secret, /^[\w-]{20,}$/);
	assert.equal(opened.data.cwd, undefined, "a page isn't told where the project is");
	assert.equal(opened.data.file, undefined);
	const mine = { origin: devServer, "x-contextpen-secret": opened.data.secret };
	const mark = { board: opened.data.id, id: "m_guard001", reading: 'circled the button "Buy"', note: "make it green" };
	assert.equal((await call("/api/marks", mark, "POST", { origin: devServer })).status, 403, "without the secret");
	assert.equal((await call("/api/marks", mark, "POST", { origin: "http://localhost:8080", "x-contextpen-secret": opened.data.secret })).status, 403, "the secret from another origin");
	assert.equal((await call("/api/marks", mark, "POST", mine)).status, 200);

	// Its own Send doesn't reach Claude: the marks go with the person's next message, or Send in Claude Code.
	await call("/api/inbox", { cwd: project, session: "s_guarded" });
	const sent = await call("/api/send", { board: opened.data.id }, "POST", mine);
	assert.equal(sent.data.ok, false);
	assert.equal(sent.data.fromPage, true);
	const inbox = await call("/api/inbox", { cwd: project, session: "s_guarded" });
	assert.equal(inbox.data.sends?.length ?? 0, 0, "nothing was put in Claude's turn");
	const words = (await call(`/api/marks?cwd=${encodeURIComponent(project)}&format=text`)).data;
	assert.match(words, /make it green/, "the mark still waits for the person's next message");
});

test("a mark has a size and a board a number of marks; a mark's picture is a JPEG of a mark on the page's own board", async () => {
	const { data: board } = await call("/api/boards", { target: "demo", cwd: "/projects/bounded" });
	const page = { origin: HUB_PAGE };
	const huge = await call("/api/marks", { board: board.id, reading: "x", context: "y".repeat(300 * 1024) }, "POST", page);
	assert.equal(huge.status, 413);
	assert.equal((await call("/api/marks", { board: board.id, id: "m_pict0001", reading: "boxed it" }, "POST", page)).status, 200);
	const jpeg = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]).toString("base64")}`;
	const html = `data:image/jpeg;base64,${Buffer.from("<script>alert(1)</script>").toString("base64")}`;
	assert.equal((await call("/api/frames", { mark: "m_pict0001", image: html }, "POST", page)).status, 400, "not a JPEG");
	assert.equal((await call("/api/frames", { mark: "m_nothere1", image: jpeg }, "POST", page)).status, 400, "no such mark");
	assert.equal((await call("/api/frames", { mark: "m_pict0001", image: jpeg }, "POST", { origin: "http://localhost:3000" })).status, 403, "another page");
	assert.equal((await call("/api/frames", { mark: "m_pict0001", image: jpeg }, "POST", page)).status, 200);
	const frame = await fetch(`${HUB}/frames/m_pict0001.jpg`);
	assert.equal(frame.status, 200);
	// A strip of a recording's frames stays a strip when the mark changes after it (its note typed later).
	const strip = { recording: "r_strip0001", canvas: "c1", under: ["c2"], from: 1500, to: 2200, every: 100, count: 8, cut: true };
	assert.equal((await call("/api/frames", { mark: "m_pict0001", image: jpeg, strip }, "POST", page)).status, 200);
	assert.equal((await call("/api/marks", { board: board.id, id: "m_pict0001", reading: "boxed it", note: "fade it in" }, "POST", page)).status, 200);
	assert.match((await call(`/api/marks?board=${board.id}&format=text`)).data, /frames: .*m_pict0001\.jpg \(a strip of the recording's frames, 1\.50–2\.20 s, every 100 ms, cut to the mark/);
	assert.equal((await fetch(`${HUB}/frames/m_pict0001.jpg`, { headers: { origin: "http://localhost:3000", "sec-fetch-site": "same-site" } })).status, 403);
	// The hub's own pages are in no one else's frame.
	const home = await fetch(`${HUB}/`);
	assert.match(home.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
	const demo = await fetch(`${HUB}/demo?board=${board.id}`, { headers: { origin: "http://localhost:3000" } });
	assert.equal(demo.status, 200);
	assert.equal(demo.headers.get("access-control-allow-origin"), null, "no other page reads the hub's pages");
	assert.match(demo.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
});

test("a link out of a page's or a model's folder leads nowhere, and an address that can't be read gets an answer", async () => {
	const outside = join(HOME, "outside");
	mkdirSync(join(outside, ".secrets"), { recursive: true });
	writeFileSync(join(outside, ".secrets", "token.txt"), "s3cret");
	writeFileSync(join(outside, "photo.png"), "png");
	const site = join(HOME, "linked-site");
	mkdirSync(site, { recursive: true });
	writeFileSync(join(site, "index.html"), "<!doctype html><title>Linked</title><body>hi</body>");
	symlinkSync(join(outside, ".secrets", "token.txt"), join(site, "config.json"));
	symlinkSync(outside, join(site, "assets"));
	const { data: page } = await call("/api/boards", { target: site });
	const pageBase = page.open.replace(/index\.html$/, "");
	assert.equal((await fetch(`${pageBase}config.json`)).status, 404, "a link to a hidden file outside");
	assert.equal((await fetch(`${pageBase}assets/photo.png`)).status, 404, "a link to a folder outside");
	assert.equal((await fetch(`${pageBase}index.html`)).status, 200);

	const models = join(HOME, "linked-model");
	mkdirSync(models, { recursive: true });
	writeFileSync(join(models, "chair.gltf"), "{}");
	symlinkSync(join(outside, "photo.png"), join(models, "wood.png"));
	const { data: model } = await call("/api/boards", { target: join(models, "chair.gltf") });
	assert.equal((await call(`/media/${model.id}/wood.png`)).status, 404);

	// "//" as an address: an answer, not a request left hanging.
	const odd = await new Promise((done) => {
		const ask = request({ host: "127.0.0.1", port: PORT, path: "//", headers: { host: `127.0.0.1:${PORT}` } }, (response) => {
			response.resume();
			done(response.statusCode);
		});
		ask.on("error", () => done("error"));
		ask.end();
	});
	assert.equal(typeof odd, "number");
});

test("a video rendered again in the same place is read again: its length and its frames", { skip: spawnSync("ffmpeg", ["-version"]).status !== 0 && "no ffmpeg" }, async () => {
	const folder = join(HOME, "rerender");
	mkdirSync(folder, { recursive: true });
	const file = join(folder, "cut.webm");
	const render = (seconds) => spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `color=c=blue:s=64x36:r=10:d=${seconds}`, "-c:v", "libvpx", file]);
	render(2);
	const { data: board } = await call("/api/boards", { target: file });
	assert.equal(Math.round((await call(`/api/media/${board.id}`)).data.info.duration), 2);
	assert.equal((await fetch(`${HUB}/api/media/${board.id}/strip`)).status, 200);
	render(4);
	// A file system that keeps time to the second: the new render is plainly newer.
	const later = new Date(Date.now() + 5_000);
	utimesSync(file, later, later);
	assert.equal(Math.round((await call(`/api/media/${board.id}`)).data.info.duration), 4);
});

test("a file dropped on a page opens in the viewer, in that page's project", async () => {
	const { data: page } = await call("/api/boards", { target: "demo", cwd: "/projects/drops" });
	const drop = (name, headers = { origin: HUB_PAGE }, body = new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4])) =>
		fetch(`${HUB}/api/upload?board=${page.id}&name=${encodeURIComponent(name)}`, { method: "POST", headers: { "content-type": "audio/wav", ...headers }, body }).then(
			async (response) => ({ status: response.status, data: await response.json() })
		);
	const dropped = await drop("../../take 3.wav");
	assert.equal(dropped.status, 200);
	assert.equal(dropped.data.kind, "media");
	assert.equal(dropped.data.cwd, undefined, "a page isn't told where things are on this machine");
	assert.equal(dropped.data.title, "take 3.wav", "the name, never a path");
	const kept = (await call("/api/boards?all=1")).data.boards.find((one) => one.id === dropped.data.id);
	assert.equal(kept.cwd, "/projects/drops");
	assert.ok(kept.file.startsWith(join(HOME, "uploads")));
	assert.match(dropped.data.open, /\/view\?board=b_/);

	assert.equal((await drop("notes.txt")).status, 400, "only media");
	assert.equal((await drop("clip.wav", {})).status, 400, "only from a page: Claude's side opens files by path");
	assert.equal((await drop("clip.wav", { origin: "https://evil.example" })).status, 403);
	assert.equal((await drop("clip.wav", undefined, new Uint8Array())).status, 400, "an empty file");
});

test("Claude's side is Claude's: a page can't read, take or list marks, and a borrowed host name gets nothing", async () => {
	const { data: board } = await call("/api/boards", { target: "demo", cwd: "/projects/locked" });
	await call("/api/marks", { board: board.id, id: "m_locked001", reading: "a secret" }, "POST", { origin: HUB_PAGE });
	const page = { origin: "http://localhost:5173" };
	assert.equal((await call("/api/marks/take", { cwd: "/projects/locked" }, "POST", page)).status, 403);
	assert.equal((await call(`/api/marks?cwd=${encodeURIComponent("/projects/locked")}`, undefined, "GET", page)).status, 403);
	assert.equal((await call("/api/boards?all=1", undefined, "GET", { "sec-fetch-site": "same-origin" })).status, 403);
	assert.equal((await call("/api/marks/take", {})).status, 400, "and Claude's side says whose marks it takes");
	// fetch won't send another Host; a raw request will, the way a rebound name arrives.
	const rebound = await new Promise((done, fail) =>
		request({ host: "127.0.0.1", port: PORT, path: "/api/boards?all=1", headers: { host: `evil.example:${PORT}` } }, (response) => {
			response.resume();
			done(response.statusCode);
		})
			.on("error", fail)
			.end()
	);
	assert.equal(rebound, 421, "a site that points its name at this machine is turned away");
	const waiting = await call(`/api/marks?cwd=${encodeURIComponent("/projects/locked")}&format=text`);
	assert.match(waiting.data, /a secret/, "and the mark is still there for Claude");
});

test("a worktree is a project of its own, and a session anywhere in a checkout gets that checkout's marks", async () => {
	const repo = join(HOME, "repo");
	const worktree = join(repo, ".claude/worktrees/x");
	mkdirSync(join(repo, ".git"), { recursive: true });
	mkdirSync(join(repo, "apps/web"), { recursive: true });
	mkdirSync(worktree, { recursive: true });
	writeFileSync(join(worktree, ".git"), "gitdir: ../../../.git/worktrees/x\n");
	const { data: board } = await call("/api/boards", { target: "demo", cwd: repo });
	await call("/api/marks", { board: board.id, id: "m_project01", reading: "on the main checkout" }, "POST", { origin: HUB_PAGE });
	const read = async (cwd) => (await call(`/api/marks?cwd=${encodeURIComponent(cwd)}`)).data.marks.map((mark) => mark.id);
	assert.deepEqual(await read(join(repo, "apps/web")), ["m_project01"]);
	assert.deepEqual(await read(worktree), [], "the worktree's session doesn't get the main checkout's marks");
	const { data: inWorktree } = await call("/api/boards", { target: "demo", cwd: worktree });
	await call("/api/marks", { board: inWorktree.id, id: "m_project02", reading: "in the worktree" }, "POST", { origin: HUB_PAGE });
	assert.deepEqual(await read(repo), ["m_project01"], "nor the other way round");
	assert.deepEqual(await read(worktree), ["m_project02"]);
});

test("a mark's number is never given twice, and Undo brings a mark back under its own", async () => {
	const { data: board } = await call("/api/boards", { target: "demo", cwd: "/projects/numbers" });
	const page = { origin: HUB_PAGE };
	const first = await call("/api/marks", { board: board.id, id: "m_number01", n: 1, reading: "one" }, "POST", page);
	assert.equal(first.data.n, 1);
	await call("/api/marks/m_number01", undefined, "DELETE", page);
	const second = await call("/api/marks", { board: board.id, id: "m_number02", n: 1, reading: "two" }, "POST", page);
	assert.equal(second.data.n, 2, "the page guessed 1 again; the hub gives the next number");
	const back = await call("/api/marks", { board: board.id, id: "m_number01", n: 9, reading: "one" }, "POST", page);
	assert.equal(back.data.n, 1, "Undo: the erased mark comes back as #1");
	const cleared = await call("/api/clear", { cwd: "/projects/numbers", marks: [2] });
	assert.equal(cleared.data.cleared, 0, "a number Claude names never clears a mark it hasn't had yet");
});

test("Send is the hub's to press on a page with scripts of its own: the page's own request is turned down, and the hub's frame opens only in that page", async () => {
	const site = join(HOME, "framed-send");
	mkdirSync(site, { recursive: true });
	writeFileSync(join(site, "index.html"), "<!doctype html><title>Framed</title><body><h1>Hi</h1><script>window.ran = true</script></body>");
	const cwd = site;
	const { data: board } = await call("/api/boards", { target: "index.html", cwd });
	const own = new URL(board.open).origin;
	const secret = /kit\.js\?board=[^&]+&secret=([\w-]+)/.exec(await (await fetch(board.open)).text())[1];
	const fromPage = { origin: own, "sec-fetch-site": "same-site", "x-contextpen-secret": secret };
	// A session listens, so nothing but who asks stands between a mark and Claude's turn.
	await call("/api/inbox", { cwd, working: false });

	// What a script of the page can do with the board's secret: write a mark, and ask for a Send.
	assert.equal((await call("/api/marks", { board: board.id, id: "m_framed001", reading: "a script's own mark" }, "POST", fromPage)).status, 200);
	const forged = await call("/api/send", { board: board.id }, "POST", fromPage);
	assert.equal(forged.status, 200);
	assert.equal(forged.data.ok, false, "a page on another origin can't send, whatever it shows");
	assert.equal(forged.data.fromPage, true);
	assert.equal((await call("/api/inbox", { cwd })).data.sends.length, 0, "and nothing is on its way to Claude");

	// What the kit is told: Send here is the hub's frame.
	const seen = await call(`/api/boards/${board.id}`, { title: "Framed" }, "PATCH", fromPage);
	assert.equal(seen.data.send, "frame");

	// The frame: a page of the hub's own, for this board's own page to frame and no other.
	const frame = await fetch(`${HUB}/send-frame?board=${board.id}&ids=m_framed001,${encodeURIComponent("<bad id>")}`, { headers: { "sec-fetch-dest": "iframe" } });
	assert.equal(frame.status, 200);
	const policy = frame.headers.get("content-security-policy");
	assert.match(policy, new RegExp(`frame-ancestors [^;]*${own.replace(/[.[\]]/g, "\\$&")}`), "its own page may frame it");
	assert.doesNotMatch(policy, /frame-ancestors[^;]*(\*|'self')/);
	assert.match(policy, /default-src 'none'/);
	assert.equal(frame.headers.get("x-frame-options"), null);
	const html = await frame.text();
	assert.match(html, new RegExp(`"board":"${board.id}","ids":\\["m_framed001"\\]`), "which board and which marks, and nothing else of what the page said");
	assert.equal((await fetch(`${HUB}/send-frame?board=${board.id}`, { headers: { "sec-fetch-dest": "document" } })).status, 404, "never as a page of its own");
	assert.equal((await fetch(`${HUB}/send-frame?board=b_nothere`, { headers: { "sec-fetch-dest": "iframe" } })).status, 404);

	// The frame's own request is one of the hub's pages': it sends.
	const pressed = await call("/api/send", { board: board.id, ids: ["m_framed001"] }, "POST", { origin: HUB_PAGE, "sec-fetch-site": "same-origin" });
	assert.equal(pressed.data.ok, true);
	assert.deepEqual((await call("/api/inbox", { cwd })).data.sends.map((request) => request.board), [board.id]);

	// A board of the hub's own pages has no frame: its page sends for itself.
	const { data: demo } = await call("/api/boards", { target: "demo", cwd });
	assert.equal((await fetch(`${HUB}/send-frame?board=${demo.id}`, { headers: { "sec-fetch-dest": "iframe" } })).status, 404);
	await call("/api/marks/take", { cwd });
});

test("Send: a page's marks go to the session listening for its project, and are sent once it has them", async () => {
	const cwd = "/projects/sending";
	const { data: board } = await call("/api/boards", { target: "demo", cwd });
	const page = { origin: HUB_PAGE };
	await call("/api/marks", { board: board.id, id: "m_sendit01", reading: "circled the price", note: "too high?" }, "POST", page);
	const alone = await call("/api/send", { board: board.id }, "POST", page);
	assert.deepEqual(alone.data, { ok: false, count: 1, listening: false, noProject: false }, "no session: the marks wait for the next message");

	const inbox = await call("/api/inbox", { cwd, working: false });
	assert.equal(inbox.data.marks.length, 1);
	const pressed = await call("/api/send", { board: board.id }, "POST", page);
	assert.equal(pressed.data.ok, true);
	const heard = await call("/api/inbox", { cwd, working: false });
	assert.deepEqual(heard.data.sends.map((request) => request.board), [board.id]);

	const taken = await call("/api/marks/take", { board: board.id, send: pressed.data.id, willAck: true, leaseMs: 120_000 });
	assert.equal(taken.data.count, 1);
	assert.match(taken.data.text, /note: "too high\?"/);
	assert.equal((await call("/api/inbox", { cwd })).data.sends.length, 0, "a Send is answered once");
	assert.equal((await call("/api/marks/take", { cwd })).data.count, 0, "taken marks don't go twice");
	await call("/api/marks/ack", { lease: taken.data.lease, via: "send" });
	const all = await call(`/api/marks?board=${board.id}&status=all`);
	assert.equal(all.data.marks[0].status, "sent");
});

test("a site elsewhere runs its own scripts only when asked: live, on a port of its own, from where it lands, nothing of its sticking to localhost", async () => {
	// A site that isn't a dev server on this machine (an address the hub doesn't take for one), which redirects.
	let refused = 0;
	let answered = 0;
	const site = createServer((req, res) => {
		if (req.method === "PUT") {
			answered += 1;
			res.writeHead(200);
			return res.end();
		}
		if (req.method === "POST") {
			refused += 1;
			res.writeHead(403);
			return res.end();
		}
		if (req.url === "/") {
			res.writeHead(301, { location: `http://[::ffff:127.0.0.1]:${site.address().port}/home` });
			return res.end();
		}
		res.writeHead(200, {
			"content-type": "text/html; charset=utf-8",
			"set-cookie": "seen=1; Domain=example.com; Path=/; Secure; SameSite=Lax",
			"strict-transport-security": "max-age=31536000; includeSubDomains",
			"clear-site-data": '"*"',
			"content-security-policy": "script-src 'self'",
		});
		// Its own address in a link, and in a framework's data in a script, which counts its own bytes.
		const self = new URL(`http://[::ffff:127.0.0.1]:${site.address().port}`).origin;
		res.end(`<html><head><title>Elsewhere</title></head><body><h1>Hi</h1><a href="${self}/about">About</a><script>self.__data = "1a:T13,${self}";</script><script src="/app.js"></script></body></html>`);
	});
	await new Promise((ready) => site.listen(0, "::", ready));
	const address = `http://[::ffff:127.0.0.1]:${site.address().port}/`;
	try {
		// Not asked: shown through the hub, without its scripts.
		const plain = (await call("/api/boards", { target: address, cwd: "/projects/remote" })).data;
		assert.equal(plain.proxied, true);
		assert.notEqual(plain.live, true);
		// Asked: live, on a port of its own, from where it lands.
		const { data: board } = await call("/api/boards", { target: address, cwd: "/projects/remote", scripts: true });
		assert.equal(board.live, true);
		assert.equal(board.remote, true);
		assert.notEqual(board.id, plain.id, "a board of its own: shown another way");
		assert.match(board.page, /\/home$/);
		assert.match(board.open, new RegExp(`^http://cp-${board.id.replace("_", "-")}\\.localhost:\\d+/home$`), "on a host of its board's own");
		const response = await atHost(board.open);
		const html = response.text;
		assert.match(html, /<script src="\/app\.js"><\/script>/, "its own scripts are there");
		const self = new URL(address).origin;
		assert.ok(html.includes(`<a href="${new URL(board.open).origin}/about">`), "its links to itself stay on the live port");
		assert.ok(html.includes(`self.__data = "1a:T13,${self}";`), "what's in its scripts is as it was");
		assert.ok(html.includes(`/kit.js?board=${board.id}&secret=`), "and the kit");
		assert.equal(response.headers["content-security-policy"], undefined);
		assert.equal(response.headers["strict-transport-security"], undefined, "no HSTS for localhost");
		assert.equal(response.headers["clear-site-data"], undefined);
		assert.deepEqual(response.headers["set-cookie"], ["seen=1; Path=/; Secure; SameSite=Lax"], "its cookie is its board's host's alone, with no Domain");
		// A page can't ask for it.
		const fromPage = await call("/api/boards", { target: address, scripts: true }, "POST", { origin: "http://localhost:3000" });
		assert.equal(fromPage.status, 403);
		// A page retrying what the site keeps refusing (a loop of its own): held back here after a few, not sent on.
		const statuses = [];
		for (let i = 0; i < 10; i += 1) statuses.push((await atHost(board.open, { method: "POST", body: "x" })).status);
		assert.deepEqual(statuses, [403, 403, 403, 403, 403, 403, 429, 429, 429, 429]);
		assert.equal(refused, 6, "the site saw only the first few");
		assert.equal((await atHost(board.open)).status, 200, "what works goes on working");
		// The same request sent over and over, each answered (a page calling a server action in a loop): held too.
		const puts = [];
		for (let i = 0; i < 12; i += 1) puts.push((await atHost(board.open, { method: "PUT", body: "x" })).status);
		assert.deepEqual(puts, [200, 200, 200, 200, 200, 200, 200, 200, 200, 200, 429, 429]);
		assert.equal(answered, 10);
	} finally {
		site.close();
	}
});

test("a site shown through the hub runs no scripts of its own, and opening the demo by a link makes nothing", async () => {
	const site = createServer((req, res) => {
		res.writeHead(200, { "content-type": "text/html" });
		res.end('<html><head><title>Elsewhere</title></head><body><h1>Hi</h1><script>fetch("/api/marks")</script></body></html>');
	});
	await new Promise((ready) => site.listen(0, "127.0.0.1", ready));
	try {
		// A site on this machine asked for as it is, without its scripts (another site always is).
		const { data: board } = await call("/api/boards", { target: `http://127.0.0.1:${site.address().port}/`, cwd: "/projects/proxy", live: false });
		const response = await fetch(`${HUB}/proxy?board=${board.id}`);
		const policy = response.headers.get("content-security-policy") ?? "";
		const html = await response.text();
		assert.match(policy, /script-src 'nonce-[^']+' http:\/\/127\.0\.0\.1:\d+\/kit\.js http:\/\/127\.0\.0\.1:\d+\/engine\.js/);
		assert.match(policy, /form-action 'none'/);
		const nonce = /'nonce-([^']+)'/.exec(policy)[1];
		assert.ok(html.includes(`nonce="${nonce}" src="http://127.0.0.1:${PORT}/kit.js?board=${board.id}"`), "the kit alone carries the nonce");
		assert.match(html, /<base href="http:\/\/127\.0\.0\.1:\d+\/">/);
	} finally {
		site.close();
	}
	const before = (await call("/api/boards?all=1")).data.boards.length;
	const demo = await fetch(`${HUB}/demo`);
	assert.match(await demo.text(), /fetch\("\/api\/boards"/, "the page asks for a board itself");
	assert.equal((await call("/api/boards?all=1")).data.boards.length, before, "a link or an image to /demo makes no board");
});

test("a taker that won't confirm has its marks sent at once, as before receipts", async () => {
	const { data: board } = await call("/api/boards", { target: "demo", cwd: "/projects/legacy" });
	await call("/api/marks", { board: board.id, id: "m_legacy01", reading: "old hook" }, "POST", { origin: HUB_PAGE });
	const taken = await call("/api/marks/take", { cwd: "/projects/legacy" });
	assert.equal(taken.data.count, 1);
	assert.equal(taken.data.lease, undefined);
	const all = await call(`/api/marks?board=${board.id}&status=all`);
	assert.equal(all.data.marks[0].status, "sent");
});

test("marks held for a turn that never confirms them wait again, and go exactly once", async () => {
	const cwd = "/projects/lapsed";
	const { data: board } = await call("/api/boards", { target: "demo", cwd });
	await call("/api/marks", { board: board.id, id: "m_lease001", reading: "circled the price" }, "POST", { origin: HUB_PAGE });
	const held = await call("/api/marks/take", { cwd, willAck: true, leaseMs: 5_000 });
	assert.equal(held.data.count, 1);
	assert.equal((await call("/api/marks/take", { cwd, willAck: true })).data.count, 0, "held: not handed out twice");
	// The turn never said it got them: once the lease lapses, they wait again.
	await new Promise((done) => setTimeout(done, 5_300));
	const again = await call("/api/marks/take", { cwd, willAck: true });
	assert.equal(again.data.count, 1);
	assert.equal((await call("/api/marks/ack", { lease: again.data.lease })).data.count, 1);
	assert.equal((await call("/api/marks/take", { cwd })).data.count, 0, "sent: they don't go again");
});

test("a note changed after its mark was sent goes to Claude again, once", async () => {
	const cwd = "/projects/renoted";
	const { data: board } = await call("/api/boards", { target: "demo", cwd });
	const page = { origin: HUB_PAGE };
	const mark = { board: board.id, id: "m_renote01", reading: 'boxed the button "Book"', note: "bigger" };
	await call("/api/marks", mark, "POST", page);
	assert.equal((await call("/api/marks/take", { cwd })).data.count, 1);
	assert.equal((await call("/api/marks/take", { cwd })).data.count, 0);
	await call("/api/marks", { ...mark, note: "bigger, and green", status: "pending", resend: true }, "POST", page);
	const again = await call("/api/marks/take", { cwd });
	assert.equal(again.data.count, 1);
	assert.match(again.data.text, /bigger, and green/);
	assert.equal((await call("/api/marks/take", { cwd })).data.count, 0);
});

test("a canvas: a file of the project, saved by its page, its changes waiting for Claude, and read with no page open", async () => {
	const project = join(HOME, "plans");
	mkdirSync(project, { recursive: true });
	const page = { origin: HUB_PAGE };
	const { status, data: board } = await call("/api/boards", { target: "canvas", file: "onboarding.excalidraw", cwd: project, title: "Onboarding" });
	assert.equal(status, 200);
	assert.equal(board.kind, "canvas");
	assert.equal(board.file, join(project, "onboarding.excalidraw"));
	assert.match(board.open, /\/canvas\?board=b_/);
	const again = await call("/api/boards", { target: "canvas", file: "onboarding.excalidraw", cwd: project });
	assert.equal(again.data.id, board.id, "one board per canvas file");
	assert.equal((await call("/api/boards", { target: "canvas", file: "x.excalidraw", cwd: project }, "POST", page)).status, 403, "a page can't name a file");

	const box = (id, ref, x, by) => ({ id, type: "rectangle", x, y: 0, width: 160, height: 70, version: 1, customData: { contextpen: { ref, ...(by ? { by } : {}) } } });
	const words = (id, container, text) => ({ id, type: "text", containerId: container, text, originalText: text, x: 0, y: 0, width: 50, height: 20, version: 1 });
	// Claude's box, saved by the page on Claude's behalf: Claude's, so nothing waits.
	const mine = [box("api", "api", 0, "claude"), words("api-t", "api", "API")];
	await call(`/api/canvas/${board.id}`, { elements: mine, claude: ["api", "api-t"] }, "PUT", page);
	const quiet = await call(`/api/marks?board=${board.id}&format=text`);
	assert.equal(quiet.data, "No marks.");
	const saved = JSON.parse(readFileSync(join(project, "onboarding.excalidraw"), "utf8"));
	assert.equal(saved.type, "excalidraw");
	assert.deepEqual(saved.elements.map((element) => element.id), ["api", "api-t"]);

	// The person's box and an edit to Claude's words: theirs, waiting.
	const theirs = [box("api", "api", 0, "claude"), words("api-t", "api", "API gateway"), box("db", "r1", 400), words("db-t", "db", "Postgres")];
	await call(`/api/canvas/${board.id}`, { elements: theirs, view: { selected: ["db"], x: 0, y: 0, width: 1000, height: 800, zoom: 1 } }, "PUT", page);
	const waiting = await call(`/api/marks?board=${board.id}&format=text`);
	assert.match(waiting.data, /changed the canvas: added r1 box "Postgres"; changed api box "API gateway"/);
	assert.match(waiting.data, /\n {3}added: r1 box "Postgres"\n {3}changed: api box "API gateway": "API" → "API gateway"\n {3}selected: r1/);

	// Taken and confirmed: seen, and nothing waits until the person changes something again.
	const taken = await call("/api/marks/take", { cwd: project, willAck: true });
	assert.equal(taken.data.count, 1);
	await call("/api/marks/ack", { lease: taken.data.lease, via: "message" });
	assert.equal(
		(await call(`/api/marks?board=${board.id}&format=text`)).data,
		`Nothing new waiting. 1 of the person's marks already reached you (board ${board.id}): marks with all lists them.`
	);

	// Reading it needs no page: the words come from the file.
	const outline = await call("/api/command", { board: board.id, cmd: { type: "outline" } });
	assert.equal(outline.status, 200);
	assert.match(outline.data.text, /\[api\] box "API gateway" at \(0, 0\) 160×70/);
	assert.match(outline.data.text, /\[r1\] box "Postgres" at \(400, 0\)/);
	assert.match(outline.data.text, new RegExp(`File: ${join(project, "onboarding.excalidraw").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
	const drawing = await call("/api/command", { board: board.id, cmd: { type: "canvas", add: [{ text: "Cache" }] } });
	assert.equal(drawing.status, 409, "changing it needs its page open");

	// Send with a note, nothing new and nothing selected (the page says what's selected as it sends), and no session
	// listening: the canvas as it is, waiting for the next message.
	const sent = await call(`/api/canvas/${board.id}/send`, { note: "does this hold up?", view: { selected: [], x: 0, y: 0, width: 1000, height: 800, zoom: 1 } }, "POST", page);
	assert.deepEqual(sent.data, { ok: false, count: 1, listening: false });
	assert.match((await call(`/api/marks?board=${board.id}&format=text`)).data, /① sent the canvas as it is\n {3}note: "does this hold up\?"\n\n/);
});

test("the canvas's libraries are served from the project, and nothing outside them", async () => {
	const script = await fetch(`${HUB}/vendor/excalidraw/excalidraw.js`);
	assert.equal(script.status, 200);
	assert.match(script.headers.get("content-type"), /javascript/);
	await script.body?.cancel();
	// A browser folds ../ away before it asks; an encoded slash is how a path would try to climb out.
	const raw = (path) =>
		new Promise((done, fail) =>
			request({ host: "127.0.0.1", port: PORT, path }, (response) => {
				response.resume();
				done(response.statusCode);
			})
				.on("error", fail)
				.end()
		);
	assert.equal(await raw("/vendor/excalidraw/..%2f..%2fkit.js"), 404);
	assert.equal(await raw("/vendor/..%2f..%2fhub%2fserver.mjs"), 404);
});

test("a page Claude made opens with its own scripts and the kit, serves only its own folder, and reloads when changed", async () => {
	const site = join(HOME, "site");
	mkdirSync(join(site, "assets"), { recursive: true });
	mkdirSync(join(site, ".secret"), { recursive: true });
	writeFileSync(join(site, "index.html"), "<!doctype html><html><head><title>Logo &amp; options</title></head><body><h1>Options</h1><script>window.ran = true</script></body></html>");
	writeFileSync(join(site, "assets", "style.css"), "h1 { color: red }");
	writeFileSync(join(site, ".secret", "key.txt"), "not for pages");
	writeFileSync(join(HOME, "outside.css"), "not for pages");

	const { status, data: board } = await call("/api/boards", { target: "site", cwd: HOME });
	assert.equal(status, 200);
	assert.equal(board.kind, "page");
	assert.equal(board.title, "Logo & options", "named by its <title>");
	assert.equal(board.file, join(site, "index.html"), "a folder opens its index.html");
	const address = new URL(board.open);
	assert.match(address.pathname, /^\/p\/b_[a-z0-9]+\/index\.html$/);
	assert.notEqual(address.port, String(PORT), "pages have a port of their own, away from the hub's origin");

	const page = await fetch(board.open);
	const html = await page.text();
	assert.match(html, /<script>window\.ran = true<\/script>/, "its own scripts stay");
	assert.match(html, new RegExp(`<script type="module" src="http://127\\.0\\.0\\.1:${PORT}/kit\\.js\\?board=${board.id}&secret=[\\w-]+"></script>\\n</body>`), "the kit goes in before </body>, with the board's secret");
	assert.equal(page.headers.get("cross-origin-resource-policy"), "same-origin");
	const style = await fetch(new URL("assets/style.css", board.open));
	assert.equal(style.status, 200);
	assert.match(style.headers.get("content-type"), /text\/css/);
	assert.equal(style.headers.get("access-control-allow-origin"), null, "no other site reads the folder");
	const raw = (path, host = `127.0.0.1:${address.port}`) =>
		new Promise((done, fail) =>
			request({ host: "127.0.0.1", port: address.port, path, headers: { host } }, (response) => {
				response.resume();
				done(response.statusCode);
			})
				.on("error", fail)
				.end()
		);
	assert.equal(await raw(`/p/${board.id}/.secret/key.txt`), 404, "no hidden files");
	assert.equal(await raw(`/p/${board.id}/..%2foutside.css`), 404, "nothing outside its folder");
	assert.equal(await raw(`/p/${board.id}/index.html`, `evil.example:${address.port}`), 421, "a borrowed host name gets nothing");
	assert.equal(await raw(`/p/b_nothing0/index.html`), 404);

	const again = await call("/api/boards", { target: join(site, "index.html"), cwd: HOME });
	assert.equal(again.data.id, board.id, "the same page opened again is the same board");
	assert.equal((await call("/api/boards", { target: join(site, "index.html") }, "POST", { origin: "http://localhost:3000" })).status, 403, "a page can't open files");

	// Shown, then changed: the page hears it should load again.
	const line = new WebSocket(`ws://127.0.0.1:${PORT}/ws?board=${board.id}`);
	const heard = [];
	line.addEventListener("message", (message) => heard.push(JSON.parse(message.data).event));
	await new Promise((done) => line.addEventListener("open", done));
	await new Promise((done) => setTimeout(done, 200));
	writeFileSync(join(site, "index.html"), "<!doctype html><title>Logo &amp; options</title><body><h1>Options, take 2</h1></body>");
	for (let tries = 0; tries < 60 && !heard.includes("reload"); tries += 1) await new Promise((done) => setTimeout(done, 50));
	line.close();
	assert.ok(heard.includes("hello") && heard.includes("reload"), `a changed page reloads (heard ${heard.join(", ")})`);
});


test("Claude resolves a mark with a line of answer: it stays on the page, out of the waiting, and its history keeps the answer", async () => {
	const cwd = "/projects/resolving";
	const page = { origin: HUB_PAGE };
	const { data: board } = await call("/api/boards", { target: "demo", cwd });
	await call("/api/marks", { board: board.id, id: "m_resolve1", reading: 'circled the price "$89"', note: "too high?" }, "POST", page);
	assert.equal((await call("/api/marks/take", { cwd })).data.count, 1);

	const resolved = await call("/api/clear", { board: board.id, marks: [1], answer: "Lowered it to   $79 " });
	assert.equal(resolved.data.resolved, 1);
	assert.equal(resolved.data.answer, "Lowered it to $79");
	const [mark] = (await call(`/api/marks?board=${board.id}&status=all`)).data.marks;
	assert.equal(mark.status, "resolved");
	assert.equal(mark.answer, "Lowered it to $79");
	assert.match((await call(`/api/marks?board=${board.id}&status=all&format=text`)).data, /\n {3}resolved: "Lowered it to \$79"/);
	assert.equal((await call(`/api/marks?cwd=${encodeURIComponent(cwd)}&format=text`)).data, "No marks.", "a resolved mark isn't waiting");

	// A page can't answer for Claude: its answer is ignored, and the mark is cleared as the person's.
	const fromPage = await call("/api/clear", { board: board.id, ids: ["m_resolve1"], answer: "forged" }, "POST", page);
	assert.equal(fromPage.data.cleared, 1);
	const [entry] = (await call(`/api/boards/${board.id}/history`)).data.history;
	assert.equal(entry.answer, "Lowered it to $79");
	assert.match((await call(`/api/history?board=${board.id}&format=text`)).data, /resolved by Claude: "Lowered it to \$79"/);
});

test("a page Claude made keeps its versions as it changes, and shows an earlier one when asked", async () => {
	const folder = join(HOME, "versions");
	mkdirSync(folder, { recursive: true });
	const file = join(folder, "options.html");
	writeFileSync(file, "<!doctype html><title>Options</title><body><h1>First take</h1></body>");
	const { data: board } = await call("/api/boards", { target: file, cwd: HOME });
	assert.match(await (await fetch(board.open)).text(), /First take/);
	writeFileSync(file, "<!doctype html><title>Options</title><body><h1>Second take</h1></body>");
	assert.match(await (await fetch(board.open)).text(), /Second take/);
	assert.match(await (await fetch(board.open)).text(), /Second take/, "the same page again isn't a new version");

	const { data: again } = await call("/api/boards", { target: file, cwd: HOME });
	assert.deepEqual(again.versions.map((version) => version.n), [1, 2]);
	assert.ok(again.versions.every((version) => !("file" in version) && !("hash" in version)), "where versions are kept stays the hub's");
	const first = await (await fetch(`${board.open}?v=1`)).text();
	assert.match(first, /First take/);
	assert.match(first, new RegExp(`/kit\\.js\\?board=${board.id}&secret=[\\w-]+"></script>`), "an earlier version carries the kit too");
	assert.match(await (await fetch(`${board.open}?v=9`)).text(), /Second take/, "a version it doesn't have shows the latest");
});

test("the home page lists boards by project, with search, filters and the way to start", async () => {
	await call("/api/boards", { target: "demo", cwd: "/projects/home-page" });
	const html = await (await fetch(`${HUB}/`)).text();
	assert.match(html, /<details class="project" data-project="\/projects\/home-page"/);
	assert.match(html, /placeholder="Search boards and projects"/);
	assert.match(html, /data-filter="canvases"/);
	assert.match(html, /<ol class="steps">/);
	assert.match(html, /<link rel="icon" href="\/favicon.svg"/);
});

/** A recording as the kit makes it: a heading rising in, overshooting on its way, and a frame a script held up. */
const RECORDING = {
	version: 1,
	url: "http://localhost:5173/",
	title: "Hero",
	fromStart: true,
	duration: 1200,
	sampledFrom: 0,
	reducedMotion: false,
	animations: [
		{
			kind: "css-animation",
			name: "rise",
			element: "e1",
			pseudo: null,
			start: 100,
			end: 700,
			duration: 600,
			delay: 0,
			endDelay: 0,
			iterations: 1,
			direction: "normal",
			easing: "linear",
			fill: "both",
			playbackRate: 1,
			keyframes: [
				{ offset: 0, easing: "ease-out", props: { transform: "translateY(24px)", opacity: "0" } },
				{ offset: 1, easing: "linear", props: { transform: "none", opacity: "1" } },
			],
			css: { rule: { selector: ".hero h1", file: "http://localhost:5173/src/hero.css" }, keyframes: { file: "http://localhost:5173/src/hero.css?t=1712" } },
			site: null,
		},
	],
	scripted: [],
	loops: [],
	longFrames: [{ at: 400, duration: 90, scripts: [{ url: "http://localhost:5173/src/main.js", fn: "hydrate", duration: 80 }] }],
	shifts: [],
	elements: [
		{
			id: "e1",
			name: 'the heading "Book a class"',
			selector: ".hero h1",
			samples: [
				[100, 0, 24, 1, 0, 0, 40, 80, 300, 40],
				[300, 0, -6, 1, 0, 0.8, 40, 50, 300, 40],
				[700, 0, 0, 1, 0, 1, 40, 56, 300, 40],
			],
		},
	],
};

test("a recording of a page's motion is kept with its board, read in words, and a mark on it carries what it covers", async () => {
	const cwd = "/projects/motion";
	const { data: board } = await call("/api/boards", { target: "demo", cwd });
	const stored = await call("/api/recordings", { board: board.id, trace: RECORDING }, "POST", { origin: HUB_PAGE });
	assert.equal(stored.status, 200);
	const { id } = stored.data;
	assert.match(id, /^r_[a-z0-9]+$/);

	const text = (await call(`/api/recordings/${id}?format=text`)).data;
	assert.match(text, /0\.10–0\.70 s · the heading "Book a class" \(css: \.hero h1\) — CSS animation "rise": 600 ms, easing ease-out \(on each keyframe\), once/);
	assert.match(text, /keyframes: 0% transform: translateY\(24px\); opacity: 0 \| 100% transform: none; opacity: 1/);
	assert.match(text, /translateY 24 px → -6 px at 0\.30 s \(past where it ends\) → 0 px/, "the overshoot, as it played");
	assert.match(text, /set by \.hero h1 in http:\/\/localhost:5173\/src\/hero\.css; its @keyframes in http:\/\/localhost:5173\/src\/hero\.css$/m, "files without a dev server's ?t=");
	assert.match(text, /0\.40 s: a frame took 90 ms, so the motion stuttered: hydrate in http:\/\/localhost:5173\/src\/main\.js \(80 ms\)/);
	assert.equal((await call(`/api/recordings/${id}`)).data.trace.title, "Hero", "and whole, for the page that reviews it");

	// A comment on a stretch of it: the mark carries what moved then, and how to read the rest.
	const mark = { board: board.id, id: "m_rec00001", n: 1, kind: "recording", reading: "commented on 0.20 s–0.50 s of the recording", note: "it bounces", recording: { id, from: 200, to: 500 } };
	assert.equal((await call("/api/marks", mark, "POST", { origin: HUB_PAGE })).status, 200);
	const block = (await call(`/api/marks?cwd=${encodeURIComponent(cwd)}&format=text`)).data;
	assert.match(block, new RegExp(`note: "it bounces"\\n {3}in the recording \\(all of it: record with recording ${id}, or contextpen recording ${id}\\):\\n {5}In 0\\.20–0\\.50 s:`));
	assert.match(block, / {5}- 0\.10–0\.70 s · the heading "Book a class"/);
	assert.match(block, /a frame took 90 ms/);

	assert.equal((await call("/api/recordings", { board: board.id, trace: { version: 2 } }, "POST", { origin: HUB_PAGE })).status, 400, "not a recording");
	assert.equal((await call("/api/recordings/r_nosuch00")).status, 404);
	const unopened = await call("/api/command", { board: board.id, cmd: { type: "record", reload: true } });
	assert.equal(unopened.status, 409);
	assert.match(unopened.data.error, /No page is showing/, "with no page open, Claude hears so at once");

	// A board keeps its newest twenty.
	for (let index = 0; index < 20; index += 1) await call("/api/recordings", { board: board.id, trace: RECORDING }, "POST", { origin: HUB_PAGE });
	assert.equal((await call(`/api/recordings/${id}`)).status, 404, "the oldest went");
});

test("a page Claude made gets the recorder's early part first, on the line of its <head>, so the page's lines stay where they are", async () => {
	const folder = join(HOME, "lines");
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, "index.html"), "<!doctype html>\n<html>\n<head>\n<title>Lines</title>\n<script>window.five = true</script>\n</head>\n<body><h1>Hi</h1></body>\n</html>\n");
	const { data: board } = await call("/api/boards", { target: folder, cwd: CWD });
	const lines = (await (await fetch(board.open)).text()).split("\n");
	assert.match(lines[2], /^<head><script>\(function \(\) \{ if \(window\.__contextpenEarly\) return;.*\}\)\(\);<\/script>$/);
	assert.equal(lines[4], "<script>window.five = true</script>");
});
