/**
 * The pages in a real browser: a mark drawn on the demo reaches the hub as words, Claude's answer shows on it,
 * a page Claude made reloads and keeps its versions, the home page searches, and a page says when the hub is
 * gone. Runs Chrome headless through playwright-core (the tests' own dependency); skipped where there's no Chrome.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { once } from "node:events";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../plugin");
const PORT = 46_000 + Math.floor(Math.random() * 900);
const HUB = `http://127.0.0.1:${PORT}`;
const HOME = mkdtempSync(join(tmpdir(), "contextpen-browser-"));
const CWD = join(HOME, "project");
mkdirSync(CWD, { recursive: true });

let chromium = null;
try {
	({ chromium } = await import("playwright-core"));
} catch {
	// Not installed: every test here skips.
}

let hub = null;
let browser = null;
let why = chromium ? null : "playwright-core isn't installed (npm install --prefix test)";

const call = async (path, body, method = body ? "POST" : "GET") => {
	const response = await fetch(`${HUB}${path}`, {
		method,
		headers: body ? { "content-type": "application/json" } : {},
		body: body ? JSON.stringify(body) : undefined,
	});
	const type = response.headers.get("content-type") ?? "";
	return { status: response.status, data: type.includes("json") ? await response.json() : await response.text() };
};

/** Waits for a check to come true, as a page catches up. */
const until = async (check, what, ms = 8_000) => {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await check()) return;
		await new Promise((done) => setTimeout(done, 100));
	}
	assert.fail(`Timed out waiting for ${what}`);
};

const connected = (boardId) => until(async () => (await call("/api/boards?all=1")).data.boards.find((board) => board.id === boardId)?.connected, "the page to join its board");

before(async () => {
	if (!chromium) return;
	try {
		browser = await chromium.launch({ channel: "chrome", headless: true });
	} catch (error) {
		why = `no Chrome to run (${String(error.message).split("\n")[0]})`;
		return;
	}
	hub = spawn(process.execPath, [join(ROOT, "hub/server.mjs")], {
		env: { ...process.env, CONTEXTPEN_PORT: String(PORT), CONTEXTPEN_PAGE_PORT: "0", CONTEXTPEN_HOME: join(HOME, "data"), HOME: join(HOME, "user") },
		stdio: "ignore",
	});
	await until(async () => (await fetch(`${HUB}/api/health`).catch(() => null))?.ok, "the hub to start");
});

after(async () => {
	await browser?.close();
	if (hub && hub.exitCode === null && hub.signalCode === null) {
		const exited = once(hub, "exit");
		hub.kill();
		await exited;
	}
	rmSync(HOME, { recursive: true, force: true });
});

test("a box drawn on the demo reaches the hub as words; Claude's answer shows on it, and copies as Markdown", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const { data: board } = await call("/api/boards", { target: "demo", cwd: CWD });
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, permissions: ["clipboard-read", "clipboard-write"] });
	const page = await context.newPage();
	await page.goto(board.open);
	await connected(board.id);

	await page.locator('.dock [data-tool="box"]').click();
	const target = await page.getByRole("button", { name: "Book a free trial" }).first().boundingBox();
	await page.mouse.move(target.x - 14, target.y - 14);
	await page.mouse.down();
	await page.mouse.move(target.x + target.width + 14, target.y + target.height + 14, { steps: 10 });
	await page.mouse.up();
	await page.keyboard.press("Escape");
	await until(async () => /boxed the button "Book a free trial"/.test((await call(`/api/marks?board=${board.id}&format=text`)).data), "the mark to reach the hub");

	// Claude has it, does it, and says how.
	assert.equal((await call("/api/marks/take", { board: board.id })).data.count, 1);
	assert.equal((await call("/api/clear", { board: board.id, marks: [1], answer: "Matched the nav button" })).data.resolved, 1);
	await page.locator(".badge.resolved .answer", { hasText: "Matched the nav button" }).waitFor();

	await page.locator('.dock [data-action="tray"]').click();
	await page.locator(".tray footer button", { hasText: "Copy as Markdown" }).click();
	const copied = await page.evaluate(() => navigator.clipboard.readText());
	assert.match(copied, /- \[x\] #1 boxed the button "Book a free trial" — Claude: Matched the nav button/);
	await context.close();
});

test("⌫ in the empty note of a box just drawn erases it, ⌘Z brings it back, and words in the note keep it", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const { data: board } = await call("/api/boards", { target: "demo", cwd: join(HOME, "backspace") });
	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	await page.goto(board.open);
	await connected(board.id);
	const marks = () => page.evaluate(() => window.__contextpen.state.marks.size);
	const drawBox = async (target) => {
		await page.locator('.dock [data-tool="box"]').click();
		await page.mouse.move(target.x - 14, target.y - 14);
		await page.mouse.down();
		await page.mouse.move(target.x + target.width + 14, target.y + target.height + 14, { steps: 10 });
		await page.mouse.up();
		// The note takes the keyboard a frame after it opens.
		await page.locator(".ink-text.editing:focus").waitFor();
	};

	await drawBox(await page.getByRole("button", { name: "Book a free trial" }).first().boundingBox());
	// The box asks for a note; what the keys do is said beside it, with what the mark reads as.
	assert.equal(await page.locator(".ink-text.editing").getAttribute("data-placeholder"), "Add a note");
	assert.match(await page.locator(".ink-text.editing").getAttribute("data-caption"), /^Boxed the button "Book a free trial"\nEnter keeps it · ⌫ erases the mark/);
	await page.keyboard.press("Backspace");
	await until(async () => (await marks()) === 0, "the box to be erased");
	await page.keyboard.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
	await until(async () => (await marks()) === 1, "Undo to bring it back");

	// A note with words in it: ⌫ only takes the words, a letter at a time. (Somewhere else: the box that came back
	// is picked, and a stroke on its corner would resize it.)
	await drawBox(await page.getByRole("heading").first().boundingBox());
	await page.keyboard.type("ok");
	await page.keyboard.press("Backspace");
	await page.keyboard.press("Enter");
	assert.equal(await marks(), 2);
	await page.close();
});

test("a mark on a canvas reads as what the page says is there, or where on the canvas; Claude points at things by id", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const folder = join(CWD, "canvases");
	mkdirSync(folder, { recursive: true });
	writeFileSync(
		join(folder, "index.html"),
		`<!doctype html><title>Shapes</title><body style="margin:0">
		<canvas id="scene" aria-label="Scene" width="400" height="300" style="position:absolute;left:40px;top:40px;width:400px;height:300px"></canvas>
		<canvas id="plain" width="300" height="300" style="position:absolute;left:500px;top:40px;width:300px;height:300px"></canvas>
		<script>
			const shapes = [{ id: "red", name: "Red square", kind: "shape", detail: "fill red", x: 40, y: 60, width: 120, height: 120 },
				{ id: "blue", name: "Blue circle", kind: "shape", x: 240, y: 120, width: 120, height: 120 }];
			const g = document.getElementById("scene").getContext("2d");
			g.fillStyle = "red"; g.fillRect(40, 60, 120, 120); g.fillStyle = "blue"; g.fillRect(240, 120, 120, 120);
			window.contextpen = {
				describe: (x, y, canvas) => canvas.id === "scene" ? shapes.find((s) => x >= s.x && x <= s.x + s.width && y >= s.y && y <= s.y + s.height) ?? null : null,
				locate: (id, canvas) => canvas.id === "scene" ? shapes.find((s) => s.id === id) ?? null : null,
				things: (canvas) => canvas.id === "scene" ? shapes : [],
			};
		</script></body>`
	);
	const { data: board } = await call("/api/boards", { target: folder, cwd: CWD });
	const page = await browser.newPage({ viewport: { width: 1100, height: 700 } });
	await page.goto(board.open);
	await page.locator(".dock").waitFor();
	await connected(board.id);

	// A loop round the red square.
	await page.locator('.dock [data-tool="pen"]').click();
	const [cx, cy] = [40 + 100, 40 + 120];
	await page.mouse.move(cx + 80, cy);
	await page.mouse.down();
	for (let a = 0; a <= Math.PI * 2.15; a += 0.2) await page.mouse.move(cx + 80 * Math.cos(a), cy + 80 * Math.sin(a));
	await page.mouse.up();
	await page.keyboard.press("Escape");
	// A box on the canvas that names nothing.
	await page.locator('.dock [data-tool="box"]').click();
	await page.mouse.move(700, 60);
	await page.mouse.down();
	await page.mouse.move(790, 140, { steps: 6 });
	await page.mouse.up();
	await page.keyboard.press("Escape");

	const marks = () => call(`/api/marks?board=${board.id}&format=text`).then(({ data }) => data);
	await until(async () => /boxed the top right of the canvas/.test(await marks()), "both marks to reach the hub");
	const words = await marks();
	assert.match(words, /circled the shape Red square \(fill red\) \[thing:red\] in the canvas "Scene"/);
	assert.match(words, /frame: /, "a picture of the canvas with the stroke on it");

	const outline = await call("/api/command", { board: board.id, cmd: { type: "outline" } });
	assert.match(outline.data.text, /\[thing:blue\] shape Blue circle/);
	const drawn = await call("/api/command", { board: board.id, cmd: { type: "draw", kind: "circle", target: "thing:blue" } });
	assert.equal(drawn.data.ok, true, JSON.stringify(drawn.data));
	assert.match(drawn.data.description ?? JSON.stringify(drawn.data), /Blue circle/);
	await page.close();
});

test("a page Claude made runs its own scripts, reloads when changed, and keeps its versions", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const folder = join(CWD, "mockups");
	mkdirSync(folder, { recursive: true });
	const file = join(folder, "index.html");
	writeFileSync(file, "<!doctype html><title>Logo options</title><body><h1>Option A</h1><script>window.ran = true</script></body>");
	const { data: board } = await call("/api/boards", { target: folder, cwd: CWD });
	const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
	await page.goto(board.open);
	await page.locator(".dock").waitFor();
	assert.equal(await page.evaluate(() => window.ran), true, "the page's own script ran");
	await connected(board.id);

	writeFileSync(file, "<!doctype html><title>Logo options</title><body><h1>Option B</h1></body>");
	await page.waitForFunction(() => document.querySelector("h1")?.textContent === "Option B");
	await page.locator(".versions span", { hasText: "Version 2 of 2" }).waitFor();

	await page.locator(".versions button", { hasText: "‹" }).click();
	await page.waitForFunction(() => document.querySelector("h1")?.textContent === "Option A");
	assert.match(page.url(), /\?v=1$/);
	await page.locator(".versions span", { hasText: "Earlier version 1 of 2" }).waitFor();
	await page.close();
});

test("the home page finds boards by what they are and where", { timeout: 30_000 }, async (t) => {
	if (why) return t.skip(why);
	await call("/api/boards", { target: "canvas", cwd: CWD });
	const page = await browser.newPage();
	await page.goto(`${HUB}/`);
	await page.locator(".search input").fill("logo options");
	await until(async () => (await page.locator(".project li:not([hidden])").count()) === 1, "one board to match");
	assert.equal(await page.locator(".project li:not([hidden]) .what a").first().textContent(), "Logo options");
	await page.locator(".search input").fill("");
	await page.locator('.filters [data-filter="canvases"]').click();
	await until(async () => (await page.locator(".project li:not([hidden])").count()) === 1, "the canvas alone");
	await page.close();
});

test("the viewer: a stretch selected and commented on lists beside the picture, steps by frames, and compares with another cut", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const folder = join(CWD, "cuts");
	mkdirSync(folder, { recursive: true });
	for (const [name, color] of [
		["new.webm", "0x2563eb"],
		["old.webm", "0xf52a65"],
	]) {
		const made = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `color=c=${color}:s=320x180:r=24:d=3`, "-c:v", "libvpx", join(folder, name)]);
		if (made.status !== 0) return t.skip("no ffmpeg to make the test videos");
	}
	const { data: board } = await call("/api/boards", { target: "cuts/new.webm", compare: "cuts/old.webm", cwd: CWD });
	const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
	await page.goto(board.open);
	await page.locator(".versus .other-name", { hasText: "old.webm" }).waitFor();
	await page.waitForFunction(() => document.querySelector(".frame video").duration > 2 && document.querySelector(".other video").readyState >= 1);
	await connected(board.id);

	// A stretch dragged along the track is a selection, with its times, and a comment box on it: nothing is a mark
	// until the comment is added.
	const track = await page.locator(".track").boundingBox();
	const y = track.y + track.height / 2;
	await page.mouse.move(track.x + track.width * 0.2, y);
	await page.mouse.down();
	await page.mouse.move(track.x + track.width * 0.6, y, { steps: 8 });
	await page.mouse.up();
	await page.locator(".composer input:focus").waitFor();
	assert.equal(await page.locator(".selection .in b").textContent(), "0:00.60");
	assert.equal(await page.locator(".cards .card").count(), 0);
	await page.keyboard.type("Hold this shot longer");
	await page.keyboard.press("Enter");
	// Then a band, a numbered pin, and a card with the comment that waits for Send.
	await page.locator(".cards .card .note", { hasText: "Hold this shot longer" }).waitFor();
	assert.equal(await page.locator(".pins .pin").textContent(), "1");
	await page.locator(".cards .card .status.wait").waitFor();
	assert.equal(await page.locator(".composer").isHidden(), true);

	// Its card takes the playhead to it, and both cuts follow.
	await page.locator(".cards .card").click();
	await page.waitForFunction(() => Math.abs(document.querySelector(".frame video").currentTime - 0.6) < 0.1);
	await page.waitForFunction(() => Math.abs(document.querySelector(".other video").currentTime - document.querySelector(".frame video").currentTime) < 0.05);

	// One frame on, at the video's own rate.
	const before = await page.evaluate(() => document.querySelector(".frame video").currentTime);
	await page.locator(".on-frame").click();
	await page.waitForFunction((was) => document.querySelector(".frame video").currentTime > was, before);
	const step = (await page.evaluate(() => document.querySelector(".frame video").currentTime)) - before;
	assert.ok(Math.abs(step - 1 / 24) < 0.002, `a frame is 1/24 s, stepped ${step}`);

	await page.locator('.modes [data-mode="wipe"]').click();
	assert.equal(await page.locator(".stage").getAttribute("class"), "stage wipe");
	assert.equal(await page.locator(".handle").isVisible(), true);

	await page.locator(".compare").click();
	await page.locator(".menu button", { hasText: "Stop comparing" }).click();
	assert.equal(await page.locator(".other").count(), 0);
	assert.doesNotMatch(page.url(), /compare=/);
	await page.close();
});

test("an edit's timeline: compact to start, its tracks when expanded, and a comment on a clip names the clip", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const folder = join(CWD, "edit");
	mkdirSync(folder, { recursive: true });
	const made = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0x445566:s=320x180:r=24:d=6", "-c:v", "libvpx", join(folder, "cut.webm")]);
	if (made.status !== 0) return t.skip("no ffmpeg to make the test video");
	const edit = {
		contextpen: "timeline/1",
		title: "Cut",
		media: "cut.webm",
		tracks: [
			{ id: "shots", label: "Shots", kind: "video", items: [{ id: "s01", start: 0, end: 2.5, label: "v-desk" }, { id: "s02", start: 2.5, end: 6, label: "v-street" }] },
			{ id: "fx", label: "Effects", kind: "audio", items: [{ id: "fx1", start: 2.4, end: 3.1, label: "boom" }] },
		],
	};
	writeFileSync(join(folder, "cut.timeline.json"), JSON.stringify(edit));
	const { data: board } = await call("/api/boards", { target: "edit/cut.timeline.json", cwd: CWD });
	const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
	await page.goto(board.open);
	await page.waitForFunction(() => document.querySelector(".frame video")?.duration > 5);
	await connected(board.id);

	// Compact: one track, the cut between the shots on it, and no lanes.
	assert.equal(await page.locator(".lanes").isVisible(), false);
	assert.equal(await page.locator(".cuts span").count(), 1);
	assert.equal(await page.locator(".expand").textContent(), "Tracks2");

	// A double-click on the compact track selects the shot there.
	const track = await page.locator(".track").boundingBox();
	await page.mouse.dblclick(track.x + track.width * 0.8, track.y + track.height / 2);
	await page.locator(".composer .what-words", { hasText: "Shots · s02 · v-street" }).waitFor();
	await page.keyboard.press("Escape");

	// Expanded: the lanes, with their names; a click on a clip selects it, and the comment names it for Claude.
	await page.locator(".expand").click();
	await page.locator(".lanes").waitFor();
	assert.deepEqual(await page.locator(".gutter span").allTextContents(), ["Shots", "Effects"]);
	await page.locator('.clip[data-item="fx1"]').click();
	await page.locator(".composer .what-words", { hasText: "Effects · fx1 · boom" }).waitFor();
	assert.equal(await page.locator(".clip.chosen").getAttribute("data-item"), "fx1");
	await page.keyboard.type("Too loud");
	await page.keyboard.press("Enter");
	await page.locator(".cards .card .note", { hasText: "Too loud" }).waitFor();
	await until(async () => (await page.locator('.clip.marked[data-item="fx1"]').count()) === 1, "the clip to show it has a comment");
	// On the timeline a mark is a region with its comment, drawn by the viewer: no marker ink over the track.
	await page.locator(".band .label", { hasText: "Too loud" }).waitFor();
	assert.equal(await page.locator(".clip .tag").textContent(), "1");
	assert.equal(await page.evaluate(() => document.querySelectorAll("svg g[data-mark] *").length), 0);
	await until(async () => /\[item:fx1\]/.test((await call(`/api/marks?cwd=${encodeURIComponent(CWD)}&format=text`)).data), "the mark to reach the hub");
	const words = (await call(`/api/marks?cwd=${encodeURIComponent(CWD)}&format=text`)).data;
	assert.match(words, /commented on the sound fx1 boom \(0:02\.40–0:03\.10\) on the Effects track \[item:fx1\]/);
	assert.match(words, /note: "Too loud"/);

	// Zoomed in, the timeline is wider than its window, and Fit brings it back.
	await page.locator(".zoom-in").click();
	assert.ok((await page.locator(".sheet").evaluate((sheet) => sheet.scrollWidth)) > (await page.locator(".scroller").evaluate((box) => box.clientWidth)) * 1.5);
	await page.locator(".zoom-fit").click();
	assert.equal(await page.locator(".sheet").evaluate((sheet) => sheet.style.width), "");
	await page.close();
});

test("a shader plays on the timeline, its uniforms are controls, a mark says where in uv, and an edit compiles in place", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const folder = join(CWD, "shaders");
	mkdirSync(folder, { recursive: true });
	const file = join(folder, "glow.frag");
	const source = [
		"// duration: 6",
		"uniform float u_glow; // 0, 3, 1.5",
		"uniform vec3 u_tint; // color #ff8a3d",
		"void mainImage(out vec4 color, in vec2 coord) {",
		"\tvec2 uv = coord / iResolution.xy;",
		"\tcolor = vec4(u_tint * u_glow * uv.x, 1.0);",
		"}",
	].join("\n");
	writeFileSync(file, source);
	const { data: board } = await call("/api/boards", { target: "shaders/glow.frag", cwd: CWD });
	const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
	await page.goto(board.open);
	await page.waitForFunction(() => document.querySelector(".frame canvas.shader")?.readyState === 4);
	await connected(board.id);
	assert.deepEqual(await page.locator(".row.control span").allTextContents(), ["u_glow", "u_tint"]);
	assert.equal(await page.locator(".total").textContent(), "0:06.00");

	// A loop on the right of the picture: where it is in the shader's own terms, and the controls as they were.
	const frame = await page.locator(".frame canvas").boundingBox();
	await page.locator('.dock [data-tool="pen"]').click();
	const [cx, cy, r] = [frame.x + frame.width * 0.8, frame.y + frame.height * 0.5, 40];
	await page.mouse.move(cx + r, cy);
	await page.mouse.down();
	for (let a = 0; a <= Math.PI * 2.15; a += 0.2) await page.mouse.move(cx + r * Math.cos(a), cy + r * Math.sin(a));
	await page.mouse.up();
	await page.keyboard.press("Escape");
	await until(async () => /uv x/.test((await call(`/api/marks?board=${board.id}&format=text`)).data), "the mark to reach the hub");
	const words = (await call(`/api/marks?board=${board.id}&format=text`)).data;
	assert.match(words, /uv x 0\.\d\d–0\.\d\d, y 0\.\d\d–0\.\d\d; u_glow 1\.5, u_tint #ff8a3d; averages #[0-9a-f]{6} there/);

	// Claude changes the file: it compiles where it is, without the page loading again.
	await page.evaluate(() => (window.stayed = true));
	writeFileSync(file, source.replace("uv.x", "uv.y"));
	await until(async () => (await page.evaluate(() => document.querySelector(".frame canvas").shader.source)).includes("uv.y"), "the new source to compile");
	assert.equal(await page.evaluate(() => window.stayed), true, "the page didn't load again");
	// A broken change: what the compiler said, with the line in the file, and the last good one still drawing.
	writeFileSync(file, source.replace("uv.x", "uv.x + oops"));
	await page.locator(".shader-errors", { hasText: "Line 6" }).waitFor();
	const outline = await call("/api/command", { board: board.id, cmd: { type: "outline" } });
	assert.match(outline.data.text, /doesn't compile: line 6/);
	// Each version is kept: the bar steps back to the one before.
	await page.locator(".versions span", { hasText: "Version 3 of 3" }).waitFor();
	await page.close();
});

/** A small glTF: boxes with names and materials, its buffer inline. */
const boxesGltf = (boxes) => {
	const faces = [
		[[1, 0, 0], [[1, -1, -1], [1, 1, -1], [1, 1, 1], [1, -1, 1]]],
		[[-1, 0, 0], [[-1, -1, 1], [-1, 1, 1], [-1, 1, -1], [-1, -1, -1]]],
		[[0, 1, 0], [[-1, 1, -1], [-1, 1, 1], [1, 1, 1], [1, 1, -1]]],
		[[0, -1, 0], [[-1, -1, 1], [-1, -1, -1], [1, -1, -1], [1, -1, 1]]],
		[[0, 0, 1], [[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]]],
		[[0, 0, -1], [[1, -1, -1], [-1, -1, -1], [-1, 1, -1], [1, 1, -1]]],
	];
	const positions = [];
	const normals = [];
	const indices = [];
	for (const [normal, corners] of faces) {
		const base = positions.length / 3;
		for (const corner of corners) positions.push(...corner.map((value) => value / 2)), normals.push(...normal);
		indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
	}
	const bytes = Buffer.concat([Buffer.from(new Float32Array(positions).buffer), Buffer.from(new Float32Array(normals).buffer), Buffer.from(new Uint16Array(indices).buffer)]);
	const materials = [...new Set(boxes.map((box) => box.material))];
	return JSON.stringify({
		asset: { version: "2.0" },
		buffers: [{ byteLength: bytes.length, uri: `data:application/octet-stream;base64,${bytes.toString("base64")}` }],
		bufferViews: [
			{ buffer: 0, byteOffset: 0, byteLength: 288 },
			{ buffer: 0, byteOffset: 288, byteLength: 288 },
			{ buffer: 0, byteOffset: 576, byteLength: 72 },
		],
		accessors: [
			{ bufferView: 0, componentType: 5126, count: 24, type: "VEC3", min: [-0.5, -0.5, -0.5], max: [0.5, 0.5, 0.5] },
			{ bufferView: 1, componentType: 5126, count: 24, type: "VEC3" },
			{ bufferView: 2, componentType: 5123, count: 36, type: "SCALAR" },
		],
		materials: materials.map((name) => ({ name, pbrMetallicRoughness: { baseColorFactor: [0.6, 0.45, 0.3, 1] } })),
		meshes: materials.map((name, index) => ({ name, primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: index }] })),
		nodes: boxes.map((box) => ({ name: box.name, mesh: materials.indexOf(box.material), translation: box.at, scale: box.size })),
		scenes: [{ nodes: boxes.map((_, index) => index) }],
		scene: 0,
	});
};

test("a 3D model: its parts are named, a click on one comments on it from that view, and Claude points at parts by id", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const folder = join(CWD, "models");
	mkdirSync(folder, { recursive: true });
	writeFileSync(
		join(folder, "stool.gltf"),
		boxesGltf([
			{ name: "Seat", material: "Oak", at: [0, 0.5, 0], size: [0.8, 0.1, 0.8] },
			{ name: "Leg", material: "Steel", at: [0, 0.22, 0], size: [0.12, 0.45, 0.12] },
		])
	);
	const { data: board } = await call("/api/boards", { target: "models/stool.gltf", cwd: CWD });
	assert.match(board.open, /\/model\?board=/);
	const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
	await page.goto(board.open);
	await page.locator(".parts li").first().waitFor();
	await connected(board.id);
	assert.deepEqual(await page.locator(".parts li span").allTextContents(), ["Seat", "Leg"]);

	// A click on the seat (the model's middle, from above) picks it, and the comment names it for Claude.
	const view = await page.locator(".view canvas").boundingBox();
	await page.mouse.click(view.x + view.width / 2, view.y + view.height * 0.42);
	await page.locator(".composer .what-words", { hasText: "Seat" }).waitFor();
	await page.keyboard.type("Round the corners");
	await page.keyboard.press("Enter");
	await until(async () => /\[thing:seat\]/.test((await call(`/api/marks?board=${board.id}&format=text`)).data), "the comment to reach the hub");
	const words = (await call(`/api/marks?board=${board.id}&format=text`)).data;
	assert.match(words, /commented on the mesh Seat \(material Oak\) \[thing:seat\], from the front/);
	assert.match(words, /note: "Round the corners"/);
	await page.locator('.parts li[data-id="seat"] .tag', { hasText: "1" }).waitFor();

	const outline = await call("/api/command", { board: board.id, cmd: { type: "outline" } });
	assert.match(outline.data.text, /\[thing:leg\] mesh Leg — material Steel/);
	const drawn = await call("/api/command", { board: board.id, cmd: { type: "draw", kind: "circle", target: "thing:leg", label: "Thicker" } });
	assert.equal(drawn.data.ok, true, JSON.stringify(drawn.data));
	await page.locator('.parts li[data-id="leg"] .tag', { hasText: "2" }).waitFor();
	await page.close();
});

test("the viewer copes: a recording that doesn't say its length, a file this browser can't play, and a sound drawn on", { timeout: 90_000 }, async (t) => {
	if (why) return t.skip(why);
	const folder = join(CWD, "awkward");
	mkdirSync(folder, { recursive: true });
	// Written as a stream, the way a screen recorder writes: no length in the file.
	const streamed = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=red:s=160x90:r=10:d=3", "-c:v", "libvpx", "-f", "webm", "pipe:1"], { maxBuffer: 64 * 1024 * 1024 });
	const prores = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=blue:s=160x90:r=10:d=1", "-c:v", "prores", join(folder, "master.mov")]);
	const sound = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=300:duration=2", join(folder, "voice.wav")]);
	if (streamed.status !== 0 || prores.status !== 0 || sound.status !== 0) return t.skip("no ffmpeg to make the test media");
	writeFileSync(join(folder, "recording.webm"), streamed.stdout);
	const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });

	const { data: recording } = await call("/api/boards", { target: "awkward/recording.webm", cwd: CWD });
	await page.goto(recording.open);
	await page.waitForFunction(() => /^0:0[23]\.\d\d$/.test(document.querySelector(".total")?.textContent ?? ""), null, { timeout: 15_000 });
	assert.ok(await page.locator(".ruler span").count() < 200, "the ruler has a sensible number of ticks");

	const { data: master } = await call("/api/boards", { target: "awkward/master.mov", cwd: CWD });
	await page.goto(master.open);
	await page.locator(".media-error", { hasText: "can't play" }).waitFor({ timeout: 15_000 });

	const { data: voice } = await call("/api/boards", { target: "awkward/voice.wav", cwd: CWD });
	await page.goto(voice.open);
	await page.waitForFunction(() => document.querySelector(".frame video")?.duration > 1);
	await connected(voice.id);
	await page.locator('.dock [data-tool="pen"]').click();
	const stage = await page.locator(".stage").boundingBox();
	await page.mouse.move(stage.x + stage.width * 0.4, stage.y + stage.height * 0.4);
	await page.mouse.down();
	await page.mouse.move(stage.x + stage.width * 0.6, stage.y + stage.height * 0.5, { steps: 6 });
	await page.mouse.up();
	await page.waitForTimeout(500);
	assert.equal(await page.evaluate(() => window.__contextpen.state.marks.size), 0, "nothing marked where a sound has no picture");
	await page.close();
});

test("a 3D model from OBJ or STL opens with its parts, and one exported again loads in place", { timeout: 90_000 }, async (t) => {
	if (why) return t.skip(why);
	const folder = join(CWD, "more-models");
	mkdirSync(folder, { recursive: true });
	const cube = (name, dx) =>
		[`o ${name}`, ...[[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]].map(([x, y, z]) => `v ${x + dx} ${y} ${z}`)];
	const faces = (base) => ["1 2 3 4", "5 8 7 6", "1 5 6 2", "2 6 7 3", "3 7 8 4", "5 1 4 8"].map((face) => `f ${face.split(" ").map((index) => Number(index) + base).join(" ")}`);
	writeFileSync(join(folder, "blocks.obj"), [...cube("Block_A", 0), ...faces(0), ...cube("Block_B", 2), ...faces(8)].join("\n"));
	writeFileSync(
		join(folder, "wedge.stl"),
		"solid wedge\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nfacet normal 0 1 0\nouter loop\nvertex 0 0 0\nvertex 0 0 1\nvertex 1 0 0\nendloop\nendfacet\nendsolid wedge\n"
	);
	const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
	const { data: obj } = await call("/api/boards", { target: "more-models/blocks.obj", cwd: CWD });
	await page.goto(obj.open);
	await page.locator(".parts li").first().waitFor();
	assert.deepEqual(await page.locator(".parts li span").allTextContents(), ["Block_A", "Block_B"]);
	const { data: stl } = await call("/api/boards", { target: "more-models/wedge.stl", cwd: CWD });
	await page.goto(stl.open);
	await page.locator(".parts li span", { hasText: "wedge" }).waitFor();

	// Turned, then exported again: the model loads in place, with its new part, without the page loading again.
	await page.goto(obj.open);
	await page.locator(".parts li").first().waitFor();
	await connected(obj.id);
	const view = await page.locator(".view canvas").boundingBox();
	await page.mouse.move(view.x + view.width / 2, view.y + view.height / 2);
	await page.mouse.down();
	await page.mouse.move(view.x + view.width / 2 + 160, view.y + view.height / 2 + 40, { steps: 10 });
	await page.mouse.up();
	await page.waitForTimeout(800);
	const before = await page.evaluate(() => document.querySelector(".meta").textContent);
	const camera = () => page.evaluate(() => [...document.querySelectorAll(".parts li")].length);
	writeFileSync(join(folder, "blocks.obj"), [...cube("Block_A", 0), ...faces(0), ...cube("Block_B", 2), ...faces(8), ...cube("Block_C", 4), ...faces(16)].join("\n"));
	await until(async () => (await camera()) === 3, "the model to load again with its new part", 15_000);
	assert.notEqual(await page.evaluate(() => document.querySelector(".meta").textContent), before);
	await page.close();
});

test("your own page carrying the kit: it opens a board for itself, its marks reach the hub, and it offers no Send of its own", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	// A page of the person's own, on a port of its own, with the kit's script tag in it.
	const site = createServer((req, res) => {
		res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
		res.end(`<!doctype html><title>My app</title><body style="padding: 60px"><h1>Pricing</h1><button>Upgrade now</button>
			<script type="module" src="${HUB}/kit.js?cwd=${encodeURIComponent(CWD)}"></script></body>`);
	});
	await new Promise((done) => site.listen(0, "127.0.0.1", done));
	const address = `http://127.0.0.1:${site.address().port}/`;
	const page = await browser.newPage({ viewport: { width: 1100, height: 700 } });
	const sends = [];
	page.on("request", (request) => {
		if (new URL(request.url()).pathname === "/api/send") sends.push(request.url());
	});
	try {
		await page.goto(address);
		await page.waitForFunction(() => window.__contextpen?.state.connected, null, { timeout: 15_000 });
		const board = await page.evaluate(() => window.__contextpen.state.board);
		assert.equal(await page.evaluate(() => window.__contextpen.state.madeBy), "page");
		await page.locator('.dock [data-tool="box"]').click();
		const button = await page.getByRole("button", { name: "Upgrade now" }).boundingBox();
		await page.mouse.move(button.x - 10, button.y - 10);
		await page.mouse.down();
		await page.mouse.move(button.x + button.width + 10, button.y + button.height + 10, { steps: 8 });
		await page.mouse.up();
		await page.keyboard.press("Escape");
		await until(async () => /boxed the button "Upgrade now"/.test((await call(`/api/marks?board=${board}&format=text`)).data), "the mark to reach the hub");
		assert.match((await call(`/api/marks?board=${board}&format=text`)).data, /a page that carries the kit itself/);
		// A mark waits, and no Send promises it'll go now: not on the dock, the tray's row or the mark's menu.
		await page.locator(".dock .count", { hasText: "1" }).waitFor();
		assert.equal(await page.locator(".dock .send").isHidden(), true, "no Send on the dock");
		await page.locator('.dock [data-action="tray"]').click();
		await page.locator(".tray header span", { hasText: "they go with your next message, or press Send in Claude Code" }).waitFor();
		assert.equal(await page.locator(".tray .go").count(), 0, "no Send on the tray's row");
		await page.locator(".badge").first().click();
		await page.locator(".reading-pill").waitFor();
		assert.equal(await page.locator('.reading-pill [data-do="send"]').count(), 0, "no Send in the mark's menu");
		await page.keyboard.press("Escape");
		// ⌘↵ and the page's own call say where the marks go instead, and ask nothing of the hub.
		await page.mouse.click(600, 400);
		await page.keyboard.press(process.platform === "darwin" ? "Meta+Enter" : "Control+Enter");
		await page.locator(".toast", { hasText: "Send in Claude Code" }).waitFor();
		await page.evaluate(() => window.__contextpen.send());
		await page.locator(".toast", { hasText: "Send in Claude Code" }).waitFor();
		// With a session listening for the project, Claude on the dock says the same.
		await call("/api/inbox", { cwd: CWD });
		await page.locator('.dock .claude[title="Claude has this project open: your marks go with your next message, or press Send in Claude Code"]').waitFor();
		assert.equal(await page.locator(".dock .send").isHidden(), true, "still no Send on the dock");
		assert.deepEqual(sends, [], "nothing asked of /api/send");
	} finally {
		await page.close();
		site.close();
	}
});

/** A page that moves every way a page can: a CSS animation and a transition, element.animate(), a script's loop, a long task. */
const MOTION_PAGE = {
	"index.html": `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>Motion</title>
<link rel="stylesheet" href="motion.css">
</head>
<body>
<main>
<h1>Pricing</h1>
<article class="card"><h2>Regular</h2><p>$89.00/month</p><button class="toggle">Open drawer</button></article>
<aside class="drawer">Drawer</aside>
<span class="badge">New</span>
<div class="dot"></div>
</main>
<script src="motion.js"></script>
</body>
</html>
`,
	"motion.css": `body { font: 16px system-ui; margin: 40px; }
.card { width: 280px; padding: 20px; border: 1px solid #ddd; border-radius: 12px; animation: pop 450ms cubic-bezier(.34, 1.56, .64, 1) both; }
@keyframes pop { from { transform: scale(.8); opacity: 0 } to { transform: scale(1); opacity: 1 } }
.drawer { position: fixed; right: 0; top: 0; bottom: 0; width: 240px; background: #f4f4f4; transform: translateX(100%); transition: transform 300ms ease-in; }
.drawer.open { transform: none; }
.badge { display: inline-block; padding: 2px 8px; background: #2563eb; color: #fff; border-radius: 99px; }
.dot { width: 16px; height: 16px; border-radius: 50%; background: #e5484d; margin-top: 20px; }
`,
	"motion.js": `const badge = document.querySelector(".badge");
const dot = document.querySelector(".dot");

function slideBadge() {
	badge.animate([{ transform: "translateX(-40px)", opacity: 0 }, { transform: "none", opacity: 1 }], { duration: 600, easing: "ease-out" });
}

function moveDot(now) {
	const t = Math.min(now / 1500, 1);
	dot.style.transform = \`translateX(\${Math.round(t * 200)}px)\`;
	if (t < 1) requestAnimationFrame(moveDot);
}

function busyWork() {
	const end = performance.now() + 120;
	while (performance.now() < end) {}
}

slideBadge();
requestAnimationFrame(moveDot);
setTimeout(busyWork, 300);
document.querySelector(".toggle").addEventListener("click", () => document.querySelector(".drawer").classList.toggle("open"));
setTimeout(() => document.querySelector(".drawer").classList.add("open"), 1000);
`,
};

test("a recording of a page's motion: Claude's names each animation, its timing and its place in the code; the person's is commented on", { timeout: 90_000 }, async (t) => {
	if (why) return t.skip(why);
	const folder = join(CWD, "motion");
	mkdirSync(folder, { recursive: true });
	for (const [name, text] of Object.entries(MOTION_PAGE)) writeFileSync(join(folder, name), text);
	const { data: board } = await call("/api/boards", { target: folder, cwd: CWD });
	const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
	const errors = [];
	page.on("pageerror", (error) => errors.push(error.message));
	try {
		await page.goto(board.open);
		await page.locator(".dock").waitFor();
		await connected(board.id);

		// Claude records from the page's start: it loads again, and the recording comes back in words.
		const { status, data } = await call("/api/command", { board: board.id, cmd: { type: "record", reload: true, seconds: 2.5 } });
		assert.equal(status, 200, JSON.stringify(data));
		const text = data.text;
		const css = join(folder, "motion.css");
		const js = join(folder, "motion.js");
		assert.match(text, /from the page's start/);
		assert.match(text, /the card "Regular" \(css: [^)]+\) — CSS animation "pop": 450 ms, easing cubic-bezier\(0\.34, 1\.56, 0\.64, 1\)/);
		assert.match(text, /scale [\d.]+× → 1\.0\d× at [\d.]+ s \(past where it ends\) → 1×/, "the overshoot as it played");
		assert.ok(text.includes(`set by .card in ${css}; its @keyframes in ${css}`), "the rule and the @keyframes, by file");
		assert.match(text, /Web Animation: 600 ms, easing ease-out/);
		assert.ok(text.includes(`started by slideBadge at ${js}:5`), "where element.animate() was called");
		assert.match(text, /CSS transition of transform: 300 ms, easing ease-in/);
		assert.match(text, /translateX 240 px → 0(\.\d)? px, slow at first, quick at the end \(eases in\)/);
		assert.ok(text.includes(`set by .drawer in ${css}`));
		assert.match(text, /moved by a script \(no CSS or Web Animation\): translateX \d+ px → 200 px/);
		assert.ok(text.includes(`moveDot at ${js}:11`), "the requestAnimationFrame loop, by its line");
		assert.match(text, /a frame took \d+ ms, so the motion stuttered: busyWork in /);
		// The page is as it was, and has its recording; the hub has it too, in words or whole.
		await page.locator(".dock").waitFor();
		assert.equal((await call(`/api/recordings/${data.recording}?format=text`)).data, text);

		// The person records from now, opens the drawer, stops: the recording opens for review.
		await connected(board.id);
		await page.locator('.dock [data-action="record"]').click();
		await page.locator('.rec-menu [data-record="now"]').click();
		await page.locator('.dock [data-action="record"].recording').waitFor();
		await page.waitForTimeout(150);
		await page.locator("button.toggle").click();
		await page.waitForTimeout(500);
		await page.locator('.dock [data-action="record"]').click();
		await page.locator(".rec").waitFor();
		assert.match(await page.locator(".rec .meta").textContent(), /1 animation/);
		// Clips of what moved before recording (the card's pop, long over) aren't in it.
		assert.equal(await page.locator(".rec .clip", { hasText: "pop" }).count(), 0);

		// A click on the transition's clip shows the page as it was then; a comment on it is a mark with what it covers.
		await page.locator(".rec .clip.css-transition").click();
		assert.match(await page.locator(".rec .what").textContent(), /section "Drawer" · transform · 300 ms/);
		await page.locator(".rec form input").fill("should slide out with ease-out, not ease-in");
		await page.locator(".rec form input").press("Enter");
		await until(async () => /commented on the transition of transform/.test((await call(`/api/marks?board=${board.id}&format=text`)).data), "the comment to reach the hub");
		const block = (await call(`/api/marks?board=${board.id}&format=text`)).data;
		assert.match(block, /note: "should slide out with ease-out, not ease-in"/);
		assert.match(block, /in the recording \(all of it: record with recording r_[a-z0-9]+/);
		assert.match(block, /CSS transition of transform: 300 ms, easing ease-in/);
		assert.ok(block.includes(`set by .drawer in ${css}`));
		// The comment shows on the timeline.
		await page.locator(".rec .pin").waitFor({ timeout: 3_000 });

		// Drawn on the page while the recording is open: a mark at that moment of it.
		await page.locator(".rec .ruler").click({ position: { x: 4, y: 8 } });
		const drawer = await page.locator(".drawer").boundingBox();
		const middle = { x: Math.min(drawer.x + 60, 1060), y: 200 };
		const ring = Array.from({ length: 40 }, (_, i) => ({ x: middle.x + 50 * Math.cos((i / 39) * Math.PI * 2.1), y: middle.y + 40 * Math.sin((i / 39) * Math.PI * 2.1) }));
		const drawn = await page.evaluate((points) => window.__contextpen.stroke(points, "pen"), ring);
		assert.match(drawn.reading, /at 0\.0\d s of the recording$/);
		assert.equal(drawn.recording.id, (await call(`/api/marks?board=${board.id}`)).data.marks[0].recording.id);

		// Closed, the page is as it is again: nothing of the replay is left on it.
		await page.locator(".rec .close").click();
		assert.equal(await page.evaluate(() => document.getAnimations().filter((animation) => animation.id === "contextpen-replay").length), 0);
		assert.equal(await page.locator(".rec").count(), 0);
		// A mark on the recording, picked in the tray, opens it again at its place.
		await page.evaluate((id) => window.__contextpen.reveal(id), (await call(`/api/marks?board=${board.id}`)).data.marks[0].id);
		await page.locator(".rec").waitFor();
		assert.deepEqual(errors, []);
	} finally {
		await page.close();
	}
});

const CANVAS_PAGE = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Canvases</title>
<style>body { margin: 30px; font: 16px system-ui; min-height: 2400px; } canvas { display: block; margin-bottom: 20px; border: 1px solid #ddd; }</style>
</head>
<body>
<canvas id="spin" aria-label="Spinner" width="400" height="240"></canvas>
<canvas id="glow" aria-label="Glow" width="320" height="200"></canvas>
<p id="fade">Fades as the page scrolls</p>
<script>
// A fade that follows the scroll, as Motion's useScroll makes one: its progress is the scroll position, not time.
if (typeof ScrollTimeline !== "undefined") {
	window.scrolling = document.getElementById("fade").animate([{ opacity: 1 }, { opacity: 0 }], { duration: 1000, fill: "both", timeline: new ScrollTimeline({ source: document.documentElement }) });
}
const spin = document.getElementById("spin").getContext("2d");
const gl = document.getElementById("glow").getContext("webgl", { preserveDrawingBuffer: false });
window.glOk = Boolean(gl);
function frame(now) {
	window.ticks = (window.ticks ?? 0) + 1;
	const t = (now % 2000) / 2000;
	spin.fillStyle = "#fff";
	spin.fillRect(0, 0, 400, 240);
	spin.fillStyle = "#e5484d";
	spin.fillRect(20 + t * 300, 90, 60, 60);
	if (gl) {
		gl.clearColor(0.9, 0.15 + 0.3 * t, 0.15, 1);
		gl.clear(gl.COLOR_BUFFER_BIT);
	}
	requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
</script>
</body>
</html>
`;

test("a canvas's motion: filmed while recording, a sheet of its frames for Claude, and a mark on it carries a strip round its moment", { timeout: 120_000 }, async (t) => {
	if (why) return t.skip(why);
	const folder = join(CWD, "canvases");
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, "index.html"), CANVAS_PAGE);
	const { data: board } = await call("/api/boards", { target: folder, cwd: CWD });
	const page = await browser.newPage({ viewport: { width: 1000, height: 760 } });
	const errors = [];
	page.on("pageerror", (error) => errors.push(error.message));
	try {
		await page.goto(board.open);
		await page.locator(".dock").waitFor();
		await connected(board.id);
		const glOk = await page.evaluate(() => window.glOk);

		// Claude records: what's drawn in the canvases isn't in the layout, so they're filmed, and a sheet of each
		// film's frames is a picture Claude can open.
		const { status, data } = await call("/api/command", { board: board.id, cmd: { type: "record", seconds: 1.5 } });
		assert.equal(status, 200, JSON.stringify(data));
		assert.match(data.text, /the canvas "Spinner" \(css: #spin, 402×242\) — a canvas: what's drawn in it isn't in the page's layout, so it was filmed; a sheet of its frames, every [\d.]+ s: \S+-c1-sheet\.jpg/);
		const sheetPath = /a sheet of its frames, every [\d.]+ s: (\S+-c1-sheet\.jpg)/.exec(data.text)[1];
		const sheet = readFileSync(sheetPath);
		const scrollTimeline = await page.evaluate(() => Boolean(window.scrolling));
		if (scrollTimeline) assert.match(data.text, /- 0\.0\d–1\.5\d s · the text "Fades as the page scrolls" \(css: #fade\) — Web Animation: driven by scrolling: its progress follows the scroll position, not time/);
		assert.ok(sheet[0] === 0xff && sheet[1] === 0xd8 && sheet.length > 4000, "a JPEG with pictures in it");
		// The films themselves follow the recording to the hub; with nothing see-through in them, in H.264.
		await until(async () => (await call(`/api/recordings/${data.recording}`)).data.trace.films.every((film) => film.film), "the films to reach the hub", 15_000);
		if (await page.evaluate(() => MediaRecorder.isTypeSupported("video/mp4;codecs=avc1"))) {
			assert.match((await call(`/api/recordings/${data.recording}`)).data.trace.films[0].type, /^video\/mp4/, "an opaque canvas, filmed in H.264");
		}

		// The person records from now and stops: the review has a lane of frames for each canvas, and shows the
		// recorded frames over them.
		await page.locator('.dock [data-action="record"]').click();
		await page.locator('.rec-menu [data-record="now"]').click();
		await page.locator('.dock [data-action="record"].recording').waitFor();
		await page.waitForTimeout(600);
		// Scrolled down a little while recording.
		await page.mouse.move(500, 300);
		await page.mouse.wheel(0, 200);
		await page.waitForTimeout(800);
		await page.locator('.dock [data-action="record"]').click();
		await page.locator(".rec").waitFor({ timeout: 15_000 });
		assert.equal(await page.locator(".rec .clip.film").count(), glOk ? 2 : 1);
		// The review scrolls the page as it was then; scrolled by the person, it lets go (to show what was out of
		// sight) until they ask it to follow again; and it goes back where the person had it after.
		const scrolledTo = await page.evaluate(() => scrollY);
		assert.ok(scrolledTo < 5, `at the start, the page as it was then (${scrolledTo})`);
		const rulerBox = await page.locator(".rec .ruler").boundingBox();
		await page.locator(".rec .ruler").click({ position: { x: rulerBox.width - 4, y: 8 } });
		await until(async () => (await page.evaluate(() => scrollY)) > 150, "the page scrolled as it was at the end");
		await page.mouse.move(500, 200);
		await page.mouse.wheel(0, -300);
		await until(async () => (await page.evaluate(() => scrollY)) < 50, "the person's own scrolling");
		await page.locator(".rec .follow").waitFor();
		await page.locator(".rec .ruler").click({ position: { x: rulerBox.width / 2, y: 8 } });
		assert.ok((await page.evaluate(() => scrollY)) < 50, "let go, scrubbing leaves the page where the person scrolled it");
		await page.locator(".rec .follow").click();
		await page.locator(".rec .ruler").click({ position: { x: rulerBox.width - 4, y: 8 } });
		await until(async () => (await page.evaluate(() => scrollY)) > 150, "following the recording again");
		await page.locator(".rec .ruler").click({ position: { x: 2, y: 8 } });
		await until(async () => (await page.locator('[data-contextpen="film"]').first().evaluate((film) => getComputedStyle(film).display)) === "block", "the film's label over the canvas");
		// The page holds still meanwhile (its own loop waits), and the recorded frames are painted into the canvas
		// itself, which keeps its place and styles: scrubbed, it shows the square where it was then.
		const held = await page.evaluate(() => window.ticks);
		await page.waitForTimeout(400);
		assert.equal(await page.evaluate(() => window.ticks), held, "the page's requestAnimationFrame loop waits while reviewing");
		assert.equal(await page.locator('#spin + [data-contextpen="film"]').count(), 0, "painted into, not covered");
		// What follows the scroll isn't played as if in time: the page isn't scrolled, so it shows as it is.
		if (scrollTimeline) {
			assert.match(await page.locator(".rec .clip.scroll").first().textContent(), /follows scroll/);
			assert.equal(await page.locator("#fade").evaluate((element) => getComputedStyle(element).opacity), "1");
		}
		const squareAt = () =>
			page.locator("#spin").evaluate((canvas) => {
				const row = canvas.getContext("2d").getImageData(0, 120, 400, 1).data;
				for (let x = 0; x < 400; x += 1) if (row[x * 4] > 180 && row[x * 4 + 1] < 120) return x;
				return -1;
			});
		const ruler = await page.locator(".rec .ruler").boundingBox();
		await page.locator(".rec .ruler").click({ position: { x: ruler.width * 0.1, y: 8 } });
		await page.waitForTimeout(400);
		const early = await squareAt();
		await page.locator(".rec .ruler").click({ position: { x: ruler.width * 0.7, y: 8 } });
		await page.waitForTimeout(400);
		const later = await squareAt();
		assert.ok(early >= 0 && later >= 0 && early !== later, `the canvas shows the recording as it's scrubbed (${early} → ${later})`);

		// Drawn on the Spinner at a moment of the recording: the mark carries a strip of frames round that moment,
		// cut to what it goes round.
		await page.locator(".rec .ruler").click({ position: { x: 120, y: 8 } });
		const spinBox = await page.locator("#spin").boundingBox();
		const scroll = await page.evaluate(() => ({ x: scrollX, y: scrollY }));
		const centre = { x: spinBox.x + scroll.x + 160, y: spinBox.y + scroll.y + 120 };
		const ring = Array.from({ length: 40 }, (_, i) => ({ x: centre.x + 70 * Math.cos((i / 39) * Math.PI * 2.1), y: centre.y + 50 * Math.sin((i / 39) * Math.PI * 2.1) }));
		const drawn = await page.evaluate((points) => window.__contextpen.stroke(points, "pen"), ring);
		assert.match(drawn.reading, /the canvas "Spinner".* at [\d.]+ s of the recording$/);
		await until(async () => (await call(`/api/marks?board=${board.id}`)).data.marks.some((mark) => mark.strip && /Spinner/.test(mark.reading)), "the strip to reach the hub", 15_000);
		const block = (await call(`/api/marks?board=${board.id}&format=text`)).data;
		assert.match(block, /frames: \S+\.jpg \(a strip of the recording's frames, [\d.]+–[\d.]+ s, every 100 ms, cut to the mark: open it to see the motion\)/);
		const strip = readFileSync(/frames: (\S+\.jpg) \(a strip/.exec(block)[1]);
		assert.ok(strip[0] === 0xff && strip[1] === 0xd8 && strip.length > 4000);

		// A WebGL canvas's frames are its pictures, not blank: the strip of the Glow shows its red.
		if (glOk) {
			const glowBox = await page.locator("#glow").boundingBox();
			const at = { x: glowBox.x + scroll.x + 160, y: glowBox.y + scroll.y + 100 };
			await page.evaluate((points) => window.__contextpen.stroke(points, "pen"), Array.from({ length: 40 }, (_, i) => ({ x: at.x + 60 * Math.cos((i / 39) * Math.PI * 2.1), y: at.y + 40 * Math.sin((i / 39) * Math.PI * 2.1) })));
			await until(async () => (await call(`/api/marks?board=${board.id}`)).data.marks.some((mark) => mark.strip && /Glow/.test(mark.reading)), "the Glow's strip", 15_000);
			const glow = (await call(`/api/marks?board=${board.id}`)).data.marks.find((mark) => mark.strip && /Glow/.test(mark.reading));
			const red = await page.evaluate(async (src) => {
				const image = new Image();
				image.src = src;
				await image.decode();
				const canvas = Object.assign(document.createElement("canvas"), { width: image.width, height: image.height });
				const context = canvas.getContext("2d");
				context.drawImage(image, 0, 0);
				// The middle of the first frame, under the line on top.
				const [r, g, b] = context.getImageData(Math.round(image.width / 8), Math.round(image.height / 2), 1, 1).data;
				return { r, g, b };
			}, `data:image/jpeg;base64,${readFileSync(glow.frame).toString("base64")}`);
			assert.ok(red.r > 150 && red.b < 110, `the WebGL frames have their colour (${JSON.stringify(red)})`);
		}

		// A comment on a canvas's lane: what's drawn in it over that stretch, with a strip across it.
		await page.locator(".rec .clip.film").first().click();
		assert.match(await page.locator(".rec .what").textContent(), /canvas "Spinner" · frames/);
		await page.locator(".rec form input").fill("the square should ease to a stop");
		await page.locator(".rec form input").press("Enter");
		await until(async () => /commented on what's drawn in the canvas "Spinner"/.test((await call(`/api/marks?board=${board.id}&format=text`)).data), "the comment on the canvas");
		await until(async () => (await call(`/api/marks?board=${board.id}`)).data.marks.some((mark) => mark.strip && /commented on what's drawn/.test(mark.reading) && !mark.strip.cut), "its strip");

		// Closed: the films go, the canvases are as they were, the page is back where it was, and it runs on.
		await page.locator(".rec .close").click();
		assert.ok((await page.evaluate(() => scrollY)) > 150, "back where the person had it");
		assert.equal(await page.locator('[data-contextpen="film"]').count(), 0);
		const after = await page.evaluate(() => window.ticks);
		await until(async () => (await page.evaluate(() => window.ticks)) > after + 5, "the page's loop to go on");
		assert.deepEqual(errors, []);
	} finally {
		await page.close();
	}
});

const HERO_PAGE = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Hero</title>
<style>body { margin: 0; font: 16px system-ui; } #hero { position: relative; height: 420px; } #hero canvas { position: absolute; inset: 0; pointer-events: none; }</style>
</head>
<body>
<section id="hero">
<canvas id="stars" aria-label="Stars" width="900" height="420"></canvas>
<canvas id="smoke" aria-label="Smoke" width="900" height="420"></canvas>
<div style="position: absolute; inset: 0; padding: 40px;"><h1 style="margin: 0; font-size: 64px;">Studio</h1></div>
</section>
<script>
// A hero's scene: stars, smoke over them (see-through but for a drifting ember), a heading over both.
const stars = document.getElementById("stars").getContext("2d");
const smoke = document.getElementById("smoke").getContext("2d");
function frame(now) {
	const t = (now % 2000) / 2000;
	stars.fillStyle = "#1d3a8a";
	stars.fillRect(0, 0, 900, 420);
	smoke.clearRect(0, 0, 900, 420);
	smoke.fillStyle = "#f08a24";
	smoke.beginPath();
	smoke.arc(560 + t * 80, 220, 40, 0, Math.PI * 2);
	smoke.fill();
	requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
</script>
</body>
</html>
`;

test("a scene behind a hero's heading: a mark where the heading shows nothing reads as the canvas, its strip shows the canvases stacked there", { timeout: 90_000 }, async (t) => {
	if (why) return t.skip(why);
	const folder = join(CWD, "hero");
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, "index.html"), HERO_PAGE);
	const { data: board } = await call("/api/boards", { target: folder, cwd: CWD });
	const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
	const errors = [];
	page.on("pageerror", (error) => errors.push(error.message));
	try {
		await page.goto(board.open);
		await page.locator(".dock").waitFor();
		await connected(board.id);
		// On the heading's words, it's the heading.
		const words = await page.locator("h1").boundingBox();
		const onWords = await page.evaluate((points) => window.__contextpen.stroke(points, "pen"), Array.from({ length: 30 }, (_, i) => ({ x: words.x + 60 + 50 * Math.cos((i / 29) * Math.PI * 2.1), y: words.y + words.height / 2 + 25 * Math.sin((i / 29) * Math.PI * 2.1) })));
		assert.doesNotMatch(onWords.reading, /canvas/);
		await page.locator('.dock [data-action="record"]').click();
		await page.locator('.rec-menu [data-record="now"]').click();
		await page.locator('.dock [data-action="record"].recording').waitFor();
		await page.waitForTimeout(1500);
		await page.locator('.dock [data-action="record"]').click();
		await page.locator(".rec").waitFor({ timeout: 15_000 });
		assert.equal(await page.locator(".rec .clip.film").count(), 2);
		await page.locator(".rec .ruler").click({ position: { x: 60, y: 8 } });
		const scroll = await page.evaluate(() => ({ x: scrollX, y: scrollY }));
		// Behind a block that shows nothing of its own there (a hero's heading over a scene the page made deaf to the
		// pointer), a mark reads as the canvas; its strip shows the canvases stacked there, the stars through the smoke.
		const heroBox = await page.locator("#hero").boundingBox();
		const ember = { x: heroBox.x + scroll.x + 600, y: heroBox.y + scroll.y + 220 };
		const onHero = await page.evaluate((points) => window.__contextpen.stroke(points, "pen"), Array.from({ length: 40 }, (_, i) => ({ x: ember.x + 80 * Math.cos((i / 39) * Math.PI * 2.1), y: ember.y + 60 * Math.sin((i / 39) * Math.PI * 2.1) })));
		assert.match(onHero.reading, /the canvas "Smoke"/);
		await until(async () => (await call(`/api/marks?board=${board.id}`)).data.marks.some((mark) => mark.strip && /Smoke/.test(mark.reading)), "the Smoke's strip", 15_000);
		const onSmoke = (await call(`/api/marks?board=${board.id}`)).data.marks.find((mark) => mark.strip && /Smoke/.test(mark.reading));
		assert.equal(onSmoke.strip.under?.length, 1, "the stars' film under it");
		assert.match(onSmoke.context, /with a canvas under it showing through/);
		const through = await page.evaluate(async (src) => {
			const image = new Image();
			image.src = src;
			await image.decode();
			const canvas = Object.assign(document.createElement("canvas"), { width: image.width, height: image.height });
			const context = canvas.getContext("2d");
			context.drawImage(image, 0, 0);
			// The first frame's corner, away from the ember: the smoke is see-through there.
			const [r, g, b] = context.getImageData(14, 50, 1, 1).data;
			return { r, g, b };
		}, `data:image/jpeg;base64,${readFileSync(onSmoke.frame).toString("base64")}`);
		assert.ok(through.b > 100 && through.r < 80, `the stars show through the smoke in its strip (${JSON.stringify(through)})`);

		assert.deepEqual(errors, []);
	} finally {
		await page.close();
	}
});

const THREE_PAGE = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Showroom</title>
<style>body { margin: 0; } canvas { display: block; }</style>
</head>
<body>
<script type="module">
import * as THREE from "./three.js";
const renderer = new THREE.WebGLRenderer({ antialias: false });
renderer.setSize(800, 500);
renderer.domElement.setAttribute("aria-label", "Showroom");
document.body.append(renderer.domElement);
const scene = new THREE.Scene();
scene.background = new THREE.Color("#f4f4f5");
const camera = new THREE.PerspectiveCamera(50, 800 / 500, 0.1, 100);
camera.position.set(0, 2, 8);
camera.lookAt(0, 0.5, 0);
const floor = new THREE.Mesh(new THREE.PlaneGeometry(20, 20), new THREE.MeshBasicMaterial({ color: "#d4d4d8" }));
floor.name = "Floor";
floor.rotation.x = -Math.PI / 2;
scene.add(floor);
const car = new THREE.Group();
car.name = "Car";
scene.add(car);
const door = new THREE.Mesh(new THREE.BoxGeometry(1.6, 1.2, 0.2), new THREE.MeshBasicMaterial({ color: "#2563eb", name: "Paint" }));
door.name = "Door";
door.position.set(-1.6, 0.8, 0);
car.add(door);
const ball = new THREE.Mesh(new THREE.SphereGeometry(0.5, 16, 12), new THREE.MeshBasicMaterial({ color: "#e5484d" }));
ball.name = "Ball";
ball.position.set(2, 0.5, 0);
scene.add(ball);
// The ball's clip, as a glTF would bring it: a bounce, over and over.
const bounce = new THREE.AnimationClip("Bounce", 0.8, [new THREE.NumberKeyframeTrack(".position[y]", [0, 0.4, 0.8], [0.5, 1.8, 0.5])]);
const mixer = new THREE.AnimationMixer(ball);
mixer.clipAction(bounce).play();
// The door swings open past where it ends, and back: an overshoot, made by the page's own code.
const swing = (t) => 1 - Math.pow(1 - t, 3) * Math.cos(t * Math.PI * 2.4);
const clock = new THREE.Clock();
let opened = 0;
renderer.setAnimationLoop(() => {
	const delta = clock.getDelta();
	mixer.update(delta);
	opened = Math.min(opened + delta / 1.2, 1);
	door.rotation.y = -1.4 * swing(opened);
	renderer.render(scene, camera);
	if (opened >= 1) opened = 0;
});
// Where an object is on the screen, for the test to draw round it.
window.spot = (name) => {
	const at = scene.getObjectByName(name).getWorldPosition(new THREE.Vector3()).project(camera);
	const box = renderer.domElement.getBoundingClientRect();
	return { x: box.left + scrollX + ((at.x + 1) / 2) * box.width, y: box.top + scrollY + ((1 - at.y) / 2) * box.height };
};
window.ready = true;
</script>
</body>
</html>
`;

test("a three.js scene: a mark names the mesh under it, Claude's outline lists them, and a recording says how they moved and which clips played", { timeout: 90_000 }, async (t) => {
	if (why) return t.skip(why);
	const folder = join(CWD, "showroom");
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, "index.html"), THREE_PAGE);
	writeFileSync(join(folder, "three.js"), readFileSync(join(ROOT, "web/vendor/three/three.js")));
	const { data: board } = await call("/api/boards", { target: folder, cwd: CWD });
	const page = await browser.newPage({ viewport: { width: 900, height: 640 } });
	const errors = [];
	page.on("pageerror", (error) => errors.push(error.message));
	try {
		await page.goto(board.open);
		await page.locator(".dock").waitFor();
		await connected(board.id);
		await page.waitForFunction(() => window.ready === true);
		if (!(await page.evaluate(() => Boolean(document.querySelector("canvas")?.getContext("webgl2") ?? document.querySelector("canvas")?.getContext("webgl"))))) {
			return t.skip("no WebGL in this browser");
		}
		await page.waitForTimeout(300);

		// A ring round the ball reads as the mesh, by its name; a dab on the floor, the floor.
		const canvas = await page.locator("canvas").first().boundingBox();
		const circled = await page.evaluate(() => {
			const ball = window.spot("Ball");
			return window.__contextpen.stroke(Array.from({ length: 40 }, (_, i) => ({ x: ball.x + 34 * Math.cos((i / 39) * Math.PI * 2.1), y: ball.y + 34 * Math.sin((i / 39) * Math.PI * 2.1) })), "pen");
		});
		assert.match(circled.reading, /^circled the mesh Ball(, the mesh Floor)? in the canvas "Showroom"/);
		assert.match(circled.context, /the mesh Ball \(at x 2, y [\d.]+, z 0\) \[thing:Ball\]/);
		const floorAt = { x: canvas.x + 120, y: canvas.y + canvas.height - 30 };
		const floorMark = await page.evaluate((end) => window.__contextpen.stroke(Array.from({ length: 12 }, (_, i) => ({ x: end.x - 80 + (80 * i) / 11, y: end.y - 60 + (60 * i) / 11 })), "arrow"), floorAt);
		assert.match(floorMark.reading, /the mesh Floor/);

		// Claude's outline names what's in the scene, and points at a thing by its name.
		const outline = (await call("/api/command", { board: board.id, cmd: { type: "outline" } })).data.text;
		assert.match(outline, /\[thing:Door\] mesh Door — in Car; material Paint/);
		assert.match(outline, /\[thing:Ball\] mesh Ball/);
		const drawn = await call("/api/command", { board: board.id, cmd: { type: "draw", kind: "circle", target: "thing:Door", label: "this one" } });
		assert.equal(drawn.status, 200, JSON.stringify(drawn.data));
		assert.equal(drawn.data.ok, true, JSON.stringify(drawn.data));

		// Claude records: the clip that played, and how the door moved, past where it ends.
		const { data } = await call("/api/command", { board: board.id, cmd: { type: "record", seconds: 1.6 } });
		assert.match(data.text, /three\.js animation clip "Bounce" on Ball — 0\.8 s, repeating \(an AnimationMixer's\)/);
		assert.match(data.text, /the three\.js mesh Door \(in Car; material Paint; at x -1\.6, y 0\.8, z 0\) \[thing:Door\] — moved: rotation y -?[\d.]+° → -[\d.]+° at [\d.]+ s \(past where it ends\)/);
		assert.match(data.text, /the three\.js mesh Ball .* — moved: position y/);
		assert.doesNotMatch(data.text, /mesh Floor .* moved/, "what stood still isn't said");

		// The person records: the review has a lane for the clip and for each object that moved, and a comment on
		// the door's carries its motion in words and a strip of the scene's film.
		await page.locator('.dock [data-action="record"]').click();
		await page.locator('.rec-menu [data-record="now"]').click();
		await page.locator('.dock [data-action="record"].recording').waitFor();
		await page.waitForTimeout(1_400);
		await page.locator('.dock [data-action="record"]').click();
		await page.locator(".rec").waitFor({ timeout: 15_000 });
		assert.match(await page.locator(".rec .meta").textContent(), /1 film · 1 3D clip · 2 3D objects moved/);
		assert.equal(await page.locator(".rec .names", { hasText: 'clip "Bounce" (Ball)' }).count(), 1);
		await page.locator(".rec .lanes .clip.three-moved").first().click();
		assert.match(await page.locator(".rec .what").textContent(), /mesh (Door|Ball) · moved/);
		await page.locator(".rec form input").fill("this should settle without the bounce back");
		await page.locator(".rec form input").press("Enter");
		await until(async () => /commented on the three\.js mesh (Door|Ball) \[thing:(Door|Ball)\]/.test((await call(`/api/marks?board=${board.id}&format=text`)).data), "the comment on the mesh");
		const said = (await call(`/api/marks?board=${board.id}&format=text`)).data;
		assert.match(said, /in the recording \(all of it[^\n]*\n\s+- [\d.]+–[\d.]+ s · three\.js animation clip "Bounce"|— moved: (rotation y|position y)/);
		await until(async () => (await call(`/api/marks?board=${board.id}`)).data.marks.some((mark) => mark.strip && /three\.js mesh/.test(mark.reading)), "its strip of the scene");
		assert.deepEqual(errors, []);
	} finally {
		await page.close();
	}
});

test("a dev server on this machine opens live: its scripts run, its requests and hot-reload socket go through, its cookies are its own, and the kit is on it", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	// A small dev server: a page with a script, an API that answers only to its own host, a cookie, and a socket.
	const dev = createServer((req, res) => {
		if (req.url === "/app.js") {
			res.writeHead(200, { "content-type": "text/javascript" });
			res.end(`document.body.dataset.ran = "yes";
fetch("/api/hello").then((r) => r.json()).then((data) => { document.body.dataset.api = data.host; document.body.dataset.cookie = data.cookie; });
const socket = new WebSocket("ws://" + location.host + "/hmr");
socket.onmessage = (event) => { document.body.dataset.socket = event.data; };
let ticks = 0;
const tick = () => { window.ticks = ++ticks; requestAnimationFrame(tick); };
requestAnimationFrame(tick);`);
			return;
		}
		if (req.url === "/api/hello") {
			res.writeHead(200, { "content-type": "application/json", "set-cookie": "seen=1; Path=/" });
			res.end(JSON.stringify({ host: req.headers.host, cookie: req.headers.cookie ?? "" }));
			return;
		}
		res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": "script-src 'self'" });
		res.end(`<!doctype html><html><head><title>Dev app</title></head><body><h1>Dev app</h1><a href="http://localhost:${dev.address().port}/about">About</a><script src="/app.js"></script></body></html>`);
	});
	dev.on("upgrade", (req, socket) => {
		const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
		socket.write(["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${accept}`, "", ""].join("\r\n"));
		const text = Buffer.from(`hello from ${req.headers.host}`);
		socket.write(Buffer.concat([Buffer.from([0x81, text.length]), text]));
	});
	await new Promise((done) => dev.listen(0, "127.0.0.1", done));
	const port = dev.address().port;
	const page = await browser.newPage();
	const errors = [];
	page.on("pageerror", (error) => errors.push(error.message));
	try {
		const { data: board } = await call("/api/boards", { target: `http://localhost:${port}/`, cwd: CWD });
		assert.equal(board.live, true);
		assert.match(board.open, /^http:\/\/localhost:\d+\/$/);
		assert.notEqual(new URL(board.open).port, String(port));
		await page.goto(board.open);
		await page.locator(".dock").waitFor();
		await connected(board.id);
		// Its own script ran, its API saw its own host, its cookie came back, and its socket went through.
		await until(async () => (await page.evaluate(() => document.body.dataset.socket)) !== undefined, "the page's socket");
		const seen = await page.evaluate(() => ({ ...document.body.dataset }));
		assert.equal(seen.ran, "yes");
		assert.equal(seen.api, `localhost:${port}`);
		assert.equal(seen.socket, `hello from localhost:${port}`);
		await page.evaluate(() => fetch("/api/hello").then((r) => r.json()).then((data) => (document.body.dataset.cookie = data.cookie)));
		assert.equal(await page.evaluate(() => document.body.dataset.cookie), "seen=1");
		// The page's links to itself stay on the live port; early.js is there for recordings and three.js.
		assert.equal(await page.locator("a").getAttribute("href"), `${new URL(board.open).origin}/about`);
		assert.equal(await page.evaluate(() => typeof window.__contextpenEarly), "object");
		// Opened again, it's the same board on the same port.
		const again = (await call("/api/boards", { target: `http://localhost:${port}/`, cwd: CWD })).data;
		assert.equal(again.id, board.id);
		assert.equal(again.open, board.open);
		// Another site is still shown without its scripts.
		assert.notEqual((await call("/api/boards", { target: "https://example.com/", cwd: CWD })).data.live, true);
		// Reviewed, the page's own loop waits but the kit's don't, though early.js runs at the dev server's origin
		// and the kit at the hub's: a note by a mark takes what's typed.
		await recordFromStart(page);
		await page.waitForTimeout(100);
		const held = await page.evaluate(() => window.ticks);
		await page.waitForTimeout(300);
		assert.equal(await page.evaluate(() => window.ticks), held);
		await page.locator('.dock [data-tool="pen"]').click();
		await page.mouse.move(200, 60);
		await page.mouse.down();
		for (let i = 1; i <= 12; i += 1) await page.mouse.move(200 + i * 12, 60 + Math.sin(i / 2) * 18);
		await page.mouse.up();
		// The note by the mark takes the keys once it's open, as it does for a person. Polled on a timer: the review
		// holds the page's frames, which is what Playwright would poll on.
		await page.waitForFunction(() => document.activeElement?.shadowRoot?.activeElement?.isContentEditable === true, null, { timeout: 5_000, polling: 100 });
		await page.keyboard.type("hold this", { delay: 20 });
		await page.keyboard.press("Enter");
		await until(async () => /hold this/.test((await call(`/api/marks?board=${board.id}&format=text`)).data), "the note typed during review");
		assert.deepEqual(errors, []);
	} finally {
		await page.close();
		dev.close();
	}
});

test("a site shown without its scripts shows what they'd have shown: a motion library's first frame and a scroll library's waiting blocks, not a see-through overlay", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	// A site's markup as a motion library sends it: blocks at their first frame, to fade in once its scripts run.
	const site = createServer((req, res) => {
		res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
		res.end(`<!doctype html><html><head><title>Studio</title><style>[data-aos]{opacity:0}[data-aos].aos-animate{opacity:1}</style></head><body>
<h1>Studio</h1>
<section id="fade" style="opacity:0;transform:translateY(20px)"><h2>Launch and grow</h2><p>Everything in one place.</p></section>
<div id="aos" data-aos="fade-up"><p>Trusted by many</p></div>
<div id="overlay" style="position:fixed;inset:0;opacity:0;background:#000"></div>
<script>document.body.dataset.ran = "yes";</script>
</body></html>`);
	});
	await new Promise((done) => site.listen(0, "127.0.0.1", done));
	const page = await browser.newPage();
	try {
		const { data: board } = await call("/api/boards", { target: `http://127.0.0.1:${site.address().port}/`, cwd: CWD, live: false });
		assert.match(board.open, /\/proxy\?board=/);
		await page.goto(board.open);
		await page.locator(".dock").waitFor();
		const shown = await page.evaluate(() => ({
			ran: document.body.dataset.ran ?? null,
			fade: getComputedStyle(document.querySelector("#fade")).opacity,
			aos: getComputedStyle(document.querySelector("#aos")).opacity,
			overlay: getComputedStyle(document.querySelector("#overlay")).opacity,
		}));
		assert.deepEqual(shown, { ran: null, fade: "1", aos: "1", overlay: "0" });
	} finally {
		await page.close();
		site.close();
	}
});

/** A recording made by the person from the page's start (it records until Stop), open for review. */
const recordFromStart = async (page) => {
	await page.locator('.dock [data-action="record"]').click();
	await page.locator('.rec-menu [data-record="start"]').click();
	await page.locator('.dock [data-action="record"].recording').waitFor({ timeout: 15_000 });
	// Loaded again, it says so until it's recording: early.js's sign has gone by now.
	assert.equal(await page.locator('style[data-contextpen="preparing"]').count(), 0);
	await page.waitForTimeout(2_500);
	await page.locator('.dock [data-action="record"]').click();
	await page.locator(".rec").waitFor({ timeout: 15_000 });
};

test("an animation's easing: picked, drawn, played on the page and asked for in numbers; a change is heard and checked, and compared", { timeout: 120_000 }, async (t) => {
	if (why) return t.skip(why);
	const { easeAt } = await import("../plugin/web/recording-words.js");
	const folder = join(CWD, "easing");
	mkdirSync(folder, { recursive: true });
	for (const [name, text] of Object.entries(MOTION_PAGE)) writeFileSync(join(folder, name), text);
	const { data: board } = await call("/api/boards", { target: folder, cwd: CWD });
	const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
	const errors = [];
	page.on("pageerror", (error) => errors.push(error.message));
	const block = async () => (await call(`/api/marks?board=${board.id}&format=text`)).data;
	try {
		await page.goto(board.open);
		await page.locator(".dock").waitFor();
		await connected(board.id);
		await recordFromStart(page);

		// A click on the card's clip opens its easing: as it played, as it is, and the person's.
		await page.locator(".rec .clip", { hasText: "pop" }).click();
		await page.locator(".rec .ease").waitFor();
		assert.equal(await page.locator(".rec .ease .text").textContent(), "cubic-bezier(0.34, 1.56, 0.64, 1)", "it starts as it is");
		assert.ok((await page.locator(".rec .ease .measured circle").count()) > 3, "the frames as they played");
		await page.locator(".rec .ease .presets button", { hasText: "Gentle" }).click();
		assert.equal(await page.locator(".rec .ease .text").textContent(), "cubic-bezier(0.25, 1, 0.5, 1)");
		assert.ok(await page.evaluate(() => document.getAnimations().some((animation) => animation.id === "contextpen-replay" && animation.playState === "running")), "it plays on the page");
		await page.locator(".rec .ease .ms").fill("300");
		await page.locator(".rec form input").fill("calmer, and quicker");
		await page.locator(".rec .ease .ask").click();
		await until(async () => /wants the animation "pop"/.test(await block()), "the curve to reach the hub");
		assert.match(await block(), /wants the animation "pop" on the card "Regular" to ease as cubic-bezier\(0\.25, 1, 0\.5, 1\) over 300 ms \(now: cubic-bezier\(0\.34, 1\.56, 0\.64, 1\) over 450 ms, 10% past its end\)\n {3}note: "calmer, and quicker"/);

		// Drawn by hand, slow at first and quick at the end: it's fitted to a cubic-bezier that does that.
		const graph = await page.locator(".rec .ease .graph").boundingBox();
		const [startY, endY] = await page.locator(".rec .ease .graph .axis").evaluateAll((lines) => lines.slice(0, 2).map((line) => Number(line.getAttribute("y1"))));
		const at = (x, y) => ({ x: graph.x + (graph.width * (30 + x * 218)) / 260, y: graph.y + (graph.height * (startY + (endY - startY) * y)) / 176 });
		const first = at(0, 0);
		await page.mouse.move(first.x, first.y);
		await page.mouse.down();
		for (let step = 1; step <= 20; step += 1) {
			const point = at(step / 20, (step / 20) ** 2.5);
			await page.mouse.move(point.x, point.y);
		}
		await page.mouse.up();
		const fitted = (await page.locator(".rec .ease .text").textContent()).match(/-?\d*\.?\d+/g).map(Number);
		assert.ok(easeAt(fitted, 0.5) < 0.3 && easeAt(fitted, 0.9) > 0.6, `eases in: ${fitted}`);
		await page.locator(".rec .close").click();

		// Claude makes the change. Recorded again, it hears what changed since, and its checks hold.
		writeFileSync(join(folder, "motion.css"), MOTION_PAGE["motion.css"].replace("pop 450ms cubic-bezier(.34, 1.56, .64, 1)", "pop 300ms cubic-bezier(0.25, 1, 0.5, 1)"));
		await page.waitForFunction(() => getComputedStyle(document.querySelector(".card")).animationDuration === "0.3s", null, { timeout: 15_000 });
		await connected(board.id);
		const checks = [{ on: ".card", animation: "pop", maxOvershoot: "2%", maxDuration: 400 }, { on: ".drawer", easing: "ease-out" }];
		const { data } = await call("/api/command", { board: board.id, cmd: { type: "record", reload: true, seconds: 1.5, checks } });
		assert.equal(data.ok, true, JSON.stringify(data));
		assert.match(data.text, /Since the recording before \(r_[a-z0-9]+, [\d:]+\):\n- the card "Regular" "pop": 450 → 300 ms; easing cubic-bezier\(0\.34, 1\.56, 0\.64, 1\) → cubic-bezier\(0\.25, 1, 0\.5, 1\); overshoot 10% → none/);
		assert.match(data.text, /Checks: some failed\n✓ the card "Regular" "pop": overshoot 0% \(at most 2%\); 300 ms \(at most 400 ms\)\n✗ the section "Drawer" \(transition of transform\): easing ease-in \(should be ease-out\)/);
		assert.equal(data.passed, false);

		// The person compares the newest recording with their first: what changed, and the clips as they were.
		await page.locator(".dock").waitFor();
		await connected(board.id);
		await recordFromStart(page);
		const versus = page.locator(".rec .versus");
		await versus.waitFor();
		const options = await versus.locator("option").evaluateAll((all) => all.map((option) => option.value).filter(Boolean));
		assert.equal(options.length, 2, "the two recordings before it");
		await versus.selectOption(options.at(-1));
		await page.locator(".rec .diff", { hasText: "450 → 300 ms" }).waitFor();
		assert.ok((await page.locator(".rec .clip.ghost").count()) >= 3, "the clips as they were");
		await page.locator(".rec .clip:not(.ghost)", { hasText: "pop" }).click();
		await page.locator(".rec .ease .k-before:not([hidden])").waitFor();
		// Record again: the new recording opens compared with this one, and nothing in the motion changed.
		await page.locator(".rec .again").click();
		await page.locator('.dock [data-action="record"].recording').waitFor({ timeout: 15_000 });
		await page.waitForTimeout(2_500);
		await page.locator('.dock [data-action="record"]').click();
		await page.locator(".rec .diff", { hasText: "nothing in the motion changed" }).waitFor({ timeout: 15_000 });
		assert.deepEqual(errors, []);
	} finally {
		await page.close();
	}
});

test("a hover held with F stays as the pointer goes to the pen: a CSS menu, a menu a script closes, and the mark says the rule", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const folder = join(CWD, "states");
	mkdirSync(folder, { recursive: true });
	writeFileSync(
		join(folder, "index.html"),
		`<!doctype html><html><head><title>States</title><style>
body { font: 16px system-ui; margin: 40px; } nav { display: flex; gap: 24px; } .shop, .account { position: relative; }
.shop .menu, .account .panel { display: none; position: absolute; top: 24px; left: 0; padding: 8px 12px; background: #fff; border: 1px solid #ddd; }
.shop:hover .menu, .account.open .panel { display: block; }
</style></head><body><nav><div class="shop">Shop<div class="menu"><a href="#">Shoes</a><br><a href="#">Bags</a></div></div>
<div class="account">Account<div class="panel"><a href="#">Sign out</a></div></div></nav>
<script>const account = document.querySelector(".account");
account.addEventListener("mouseenter", () => account.classList.add("open"));
account.addEventListener("mouseleave", () => account.classList.remove("open"));</script></body></html>`
	);
	const { data: board } = await call("/api/boards", { target: folder, cwd: CWD });
	const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
	try {
		await page.goto(board.open);
		await page.locator(".dock").waitFor();
		await connected(board.id);
		const shown = (selector) => page.locator(selector).evaluate((element) => getComputedStyle(element).display);

		const shop = await page.locator(".shop").boundingBox();
		await page.mouse.move(shop.x + 8, shop.y + 8);
		await page.keyboard.press("f");
		await page.mouse.move(600, 500, { steps: 4 });
		assert.equal(await shown(".shop .menu"), "block", "the hover menu stays open");
		await page.locator(".held-pill", { hasText: 'Holding the hover of "Shop"' }).waitFor();
		const menu = await page.locator(".shop .menu").boundingBox();
		const mark = await page.evaluate((box) => window.__contextpen.stroke([{ x: box.x - 6, y: box.y - 6 }, { x: box.x + box.width + 6, y: box.y + box.height + 6 }], "box"), menu);
		assert.equal(mark.reading, 'boxed the card "Shoes Bags", with "Shop" held hovered');
		await until(async () => /\.shop:hover \.menu in a <style> in the page/.test((await call(`/api/marks?board=${board.id}&format=text`)).data), "the mark with the rule");
		await page.keyboard.press("f");
		assert.equal(await shown(".shop .menu"), "none", "let go, it's as it is");
		assert.equal(await page.locator(".held-pill").isHidden(), true);

		// A menu a script closes when the pointer leaves: held, the page isn't told it left.
		const account = await page.locator(".account").boundingBox();
		await page.mouse.move(account.x + 8, account.y + 8);
		await page.keyboard.press("f");
		await page.mouse.move(600, 500, { steps: 4 });
		assert.equal(await shown(".account .panel"), "block");
		await page.keyboard.press("f");
		await page.mouse.move(account.x + 8, account.y + 8, { steps: 3 });
		await page.mouse.move(600, 500, { steps: 3 });
		assert.equal(await shown(".account .panel"), "none", "let go, the page hears the pointer again");
	} finally {
		await page.close();
	}
});

test("a page says when the hub has gone, and what to do", { timeout: 30_000 }, async (t) => {
	if (why) return t.skip(why);
	const { data: board } = await call("/api/boards", { target: "demo", cwd: CWD });
	const page = await browser.newPage();
	await page.goto(board.open);
	await connected(board.id);
	assert.equal(await page.locator(".offline").isVisible(), false);
	await call("/api/shutdown", {});
	const gone = Date.now();
	await page.locator(".offline", { hasText: "ContextPen isn't running" }).waitFor({ timeout: 10_000 });
	// Within a few seconds of the line going, however often the page tries it again meanwhile.
	assert.ok(Date.now() - gone < 7_000, `the banner took ${Date.now() - gone} ms`);
	// What to do, where it can be done: Claude Code's own command, not a CLI the person may not have.
	assert.match(await page.locator(".offline").textContent(), /ask Claude to open this again, or type \/contextpen start in Claude Code\.$/);
	await page.close();
});
