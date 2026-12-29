/**
 * The media viewers in a real browser, for what the fixes to them promise: a mark on the compared cut says which cut
 * and when (on a shorter cut's last frame too), typing after I and O writes a comment rather than running shortcuts,
 * Claude can mark a moment of a sound, F fits a 3D model, and a model that loads again waits for a comment (saying
 * so), keeps what the person was picking, typing and where the keyboard was, and gives a part lit in the list the new
 * export's look. Then: Compare is offered for videos alone, Space presses what the keyboard reached, the edit's panel
 * keeps the time, a file that's gone says so (a shader back with an error in it says that instead), the compared cut
 * stops where this one does, and shaders keep one loop, compile with their own Shadertoy uniforms and free what each
 * edit built. Last: the ruler's times have the decimals their ticks need, Claude can point at a model's part by its
 * name as well as its id, and a picture reads to Claude as a picture with no time, while a video and a sound read as
 * they did.
 * Runs Chrome headless through playwright-core; skipped where there's no Chrome, and each video test where there's
 * no ffmpeg to make its media.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { once } from "node:events";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../plugin");
const HOME = mkdtempSync(join(tmpdir(), "contextpen-media-"));
const CWD = join(HOME, "project");
mkdirSync(CWD, { recursive: true });

/**
 * A port nobody is using now, below the range the system hands out for outgoing connections: polling one in that
 * range before the hub listens can connect a socket to itself, and that request never answers.
 */
const freePort = async () => {
	for (let tries = 0; tries < 50; tries += 1) {
		const port = 41_000 + Math.floor(Math.random() * 7_000);
		const free = await new Promise((done) => {
			const probe = createServer();
			probe.once("error", () => done(false));
			probe.listen(port, "127.0.0.1", () => probe.close(() => done(true)));
		});
		if (free) return port;
	}
	throw new Error("No free port for the hub");
};
const PORT = await freePort();
const HUB = `http://127.0.0.1:${PORT}`;

let chromium = null;
try {
	({ chromium } = await import("playwright-core"));
} catch {
	// Not installed: every test here skips.
}

let hub = null;
let browser = null;
let why = chromium ? null : "playwright-core isn't installed (npm install --prefix test)";
const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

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

/** A plain colour as a short video, the way an edit's cut would be one. */
const makeVideo = (file, color, seconds = 3) =>
	spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `color=c=${color}:s=320x180:r=24:d=${seconds}`, "-c:v", "libvpx", file]).status === 0;

/** The page's marks as the kit holds them. */
const marksOn = (page) =>
	page.evaluate(() => [...window.__contextpen.state.marks.values()].map(({ mark }) => ({ id: mark.id, n: mark.n, author: mark.author, reading: mark.reading, context: mark.context, note: mark.note, targets: mark.targets, time: mark.time, ink: mark.ink })));

/** A box drawn with the box tool between two points of a rect, given as shares of it. */
const drawBox = async (page, rect, [x0, y0, x1, y1]) => {
	await page.locator('.dock [data-tool="box"]').click();
	await page.mouse.move(rect.x + rect.width * x0, rect.y + rect.height * y0);
	await page.mouse.down();
	await page.mouse.move(rect.x + rect.width * x1, rect.y + rect.height * y1, { steps: 8 });
	await page.mouse.up();
	await page.keyboard.press("Escape");
};

/** Where an element is on the screen. */
const rectOf = (page, selector) =>
	page.evaluate((one) => {
		const { x, y, width, height } = document.querySelector(one).getBoundingClientRect();
		return { x, y, width, height };
	}, selector);

/** The colour near the top left of the frame the hub keeps for a mark, away from the stroke on it. */
const frameColour = (page, id) =>
	page.evaluate(async (mark) => {
		for (let tries = 0; tries < 60; tries += 1) {
			const response = await fetch(`/frames/${mark}.jpg`);
			if (response.ok) {
				const bitmap = await createImageBitmap(await response.blob());
				const canvas = document.createElement("canvas");
				canvas.width = bitmap.width;
				canvas.height = bitmap.height;
				const context = canvas.getContext("2d");
				context.drawImage(bitmap, 0, 0);
				const [red, green, blue] = context.getImageData(Math.round(bitmap.width * 0.06), Math.round(bitmap.height * 0.08), 1, 1).data;
				return { red, green, blue };
			}
			await new Promise((done) => setTimeout(done, 100));
		}
		return null;
	}, id);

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
	await until(async () => (await fetch(`${HUB}/api/health`, { signal: AbortSignal.timeout(1_000) }).catch(() => null))?.ok, "the hub to start", 15_000);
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

test("a mark on the compared cut names the cut, keeps its own time and photo, and shows only while it's compared", { timeout: 90_000 }, async (t) => {
	if (why) return t.skip(why);
	if (!hasFfmpeg) return t.skip("no ffmpeg to make the test videos");
	const folder = join(CWD, "cuts");
	mkdirSync(folder, { recursive: true });
	// This cut is blue, the one it's compared with red.
	assert.ok(makeVideo(join(folder, "new.webm"), "0x2563eb") && makeVideo(join(folder, "old.webm"), "0xf52a65"));
	const { data: board } = await call("/api/boards", { target: "cuts/new.webm", compare: "cuts/old.webm", cwd: CWD });
	const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
	await page.goto(board.open);
	await page.locator(".versus .other-name", { hasText: "old.webm" }).waitFor();
	await page.waitForFunction(() => document.querySelector("#picture").readyState >= 2 && document.querySelector("#compared-cut")?.readyState >= 2);
	await connected(board.id);
	const compareId = await page.evaluate(() => document.querySelector("#compared-cut").dataset.board);

	// Playing, then a pen lands on the compared cut: both stop, so the stroke is on one frame of each.
	await page.locator(".play").click();
	await page.waitForFunction(() => !document.querySelector("#picture").paused && !document.querySelector("#compared-cut").paused);
	await page.waitForTimeout(400);
	await drawBox(page, await rectOf(page, "#compared-cut"), [0.3, 0.3, 0.7, 0.7]);
	assert.deepEqual(await page.evaluate(() => [document.querySelector("#picture").paused, document.querySelector("#compared-cut").paused]), [true, true]);

	// Side by side: the box on the left is on old.webm, at its own moment, with its id kept for Claude.
	let marks = await marksOn(page);
	assert.equal(marks.length, 1);
	const otherTime = await page.evaluate(() => document.querySelector("#compared-cut").currentTime);
	assert.match(marks[0].reading, /^boxed the middle of the frame of "old\.webm" at 0:0\d\.\d\d$/);
	assert.match(marks[0].context, /of the compared cut "old\.webm" at /);
	assert.equal(marks[0].targets[0].cut, compareId);
	assert.ok(Math.abs(marks[0].time.at - otherTime) < 0.01, `the mark's moment is the compared cut's own (${marks[0].time.at} vs ${otherTime})`);
	const sideColour = await frameColour(page, marks[0].id);
	assert.ok(sideColour && sideColour.red > sideColour.blue + 60, `the photo is of the red cut: ${JSON.stringify(sideColour)}`);

	// A box on the right is on this cut, in the same words as ever.
	await drawBox(page, await rectOf(page, "#picture"), [0.3, 0.3, 0.7, 0.7]);
	marks = await marksOn(page);
	const own = marks.find((mark) => mark.n === 2);
	assert.match(own.reading, /^boxed the middle of the frame at 0:0\d\.\d\d$/);
	assert.equal(own.targets[0].cut, undefined);
	const ownColour = await frameColour(page, own.id);
	assert.ok(ownColour && ownColour.blue > ownColour.red + 60, `the photo is of the blue cut: ${JSON.stringify(ownColour)}`);

	// Wiped: left of the handle is the compared cut, right of it this one.
	await page.locator('.modes [data-mode="wipe"]').click();
	await page.waitForTimeout(200);
	const picture = await rectOf(page, "#picture");
	await drawBox(page, picture, [0.1, 0.3, 0.3, 0.6]);
	await drawBox(page, picture, [0.7, 0.3, 0.9, 0.6]);
	marks = await marksOn(page);
	const left = marks.find((mark) => mark.n === 3);
	const right = marks.find((mark) => mark.n === 4);
	assert.match(left.reading, /the left of the frame of "old\.webm" at /);
	assert.equal(left.targets[0].cut, compareId);
	assert.match(right.reading, /^boxed the right of the frame at /);
	assert.equal(right.targets[0].cut, undefined);
	const wipedColour = await frameColour(page, left.id);
	assert.ok(wipedColour && wipedColour.red > wipedColour.blue + 60, `the wiped mark's photo is of the red cut: ${JSON.stringify(wipedColour)}`);

	// What Claude reads says which cut.
	await until(async () => /boxed the middle of the frame of the compared cut "old\.webm"/.test((await call(`/api/marks?board=${board.id}&format=text`)).data), "the mark to reach the hub");

	// Not compared, a mark on old.webm has nothing to show on; its card compares again and takes the playhead there.
	await page.locator(".toast.on").waitFor({ state: "hidden", timeout: 10_000 });
	await page.locator(".compare").click();
	await page.locator(".menu button", { hasText: "Stop comparing" }).click();
	const shown = () => page.evaluate((id) => window.__contextpen.state.isVisible(window.__contextpen.state.marks.get(id).mark), marks[0].id);
	assert.equal(await shown(), false);
	await page.locator(`.cards .card[data-id="${marks[0].id}"]`).click();
	await page.waitForFunction((id) => document.querySelector("#compared-cut")?.dataset.board === id, compareId);
	await until(shown, "the mark to show on its cut again");
	await page.close();
});

test("a mark on a shorter compared cut, drawn on its last frame, shows while that cut is there and lights its card", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	if (!hasFfmpeg) return t.skip("no ffmpeg to make the test videos");
	const folder = join(CWD, "shorter");
	mkdirSync(folder, { recursive: true });
	assert.ok(makeVideo(join(folder, "long.webm"), "0x2563eb", 3) && makeVideo(join(folder, "short.webm"), "0xf52a65", 1));
	const { data: board } = await call("/api/boards", { target: "shorter/long.webm", compare: "shorter/short.webm", cwd: CWD });
	const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
	await page.goto(board.open);
	await page.waitForFunction(() => document.querySelector("#picture")?.readyState >= 2 && document.querySelector("#compared-cut")?.readyState >= 2);
	await connected(board.id);

	// Two seconds in, the short cut waits on its last frame: a box drawn there is at that cut's own moment.
	await page.keyboard.press("Shift+ArrowRight");
	await page.keyboard.press("Shift+ArrowRight");
	await page.waitForFunction(() => {
		const picture = document.querySelector("#picture");
		const other = document.querySelector("#compared-cut");
		return Math.abs(picture.currentTime - 2) < 0.01 && !picture.seeking && other.ended && !other.seeking;
	});
	const end = await page.evaluate(() => document.querySelector("#compared-cut").currentTime);
	assert.ok(end > 0.9 && end < 1.1, `the short cut is at its end (${end})`);
	await drawBox(page, await rectOf(page, "#compared-cut"), [0.3, 0.3, 0.7, 0.7]);
	const [mark] = await marksOn(page);
	assert.match(mark.reading, /of "short\.webm" at /);
	assert.ok(Math.abs(mark.time.at - end) < 0.01, `the mark's moment is the short cut's (${mark.time.at})`);
	const shown = () => page.evaluate((id) => window.__contextpen.state.isVisible(window.__contextpen.state.marks.get(id).mark), mark.id);
	assert.equal(await shown(), true, "the mark shows on the frame it was drawn on");
	await page.locator(`.cards .card.now[data-id="${mark.id}"]`).waitFor();

	// Back at the start both cuts have moved on; its card takes them back to it.
	await page.keyboard.press("j");
	await until(async () => !(await shown()), "the mark to go as the cuts move on");
	await page.locator(`.cards .card[data-id="${mark.id}"]`).click();
	await until(shown, "the mark to show again at its moment");
	await page.close();
});

test("after I and O, typing writes the comment: no tool switches, no hover hold, no page cleared", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	if (!hasFfmpeg) return t.skip("no ffmpeg to make the test video");
	const folder = join(CWD, "keys");
	mkdirSync(folder, { recursive: true });
	assert.ok(makeVideo(join(folder, "take.webm"), "0x445566"));
	const { data: board } = await call("/api/boards", { target: "keys/take.webm", cwd: CWD });
	const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
	await page.goto(board.open);
	await page.waitForFunction(() => document.querySelector("#picture")?.duration > 2);
	await connected(board.id);
	// A mark already there, for X to take if it got the chance.
	await drawBox(page, await rectOf(page, "#picture"), [0.3, 0.3, 0.6, 0.6]);
	await until(async () => (await marksOn(page)).length === 1, "the first mark");
	const state = () =>
		page.evaluate(() => {
			const { state } = window.__contextpen;
			return { marks: state.marks.size, tool: state.tool, holding: Boolean(state.holding), inkHidden: Boolean(state.inkHidden), value: document.querySelector(".composer input").value };
		});

	await page.keyboard.press("Shift+ArrowRight");
	await page.keyboard.press("i");
	await page.keyboard.press("Shift+ArrowRight");
	await page.keyboard.press("o");
	await page.locator(".composer").waitFor();
	assert.equal(await page.locator(".selection .in b").textContent(), "0:01.00");
	assert.equal(await page.locator(".selection .out b").textContent(), "0:02.00");
	assert.equal(await page.locator(".composer input").getAttribute("placeholder"), "What should change here?");
	await page.keyboard.type("fix the cut here");
	assert.deepEqual(await state(), { marks: 1, tool: "pointer", holding: false, inkHidden: false, value: "fix the cut here" });
	assert.equal(await page.locator(".held-pill").isHidden(), true);
	await page.keyboard.press("Enter");
	await page.locator(".cards .card .note", { hasText: "fix the cut here" }).waitFor();

	// Once both ends are set the box has the keyboard, so even a comment starting with a viewer key (L plays) is words.
	await page.keyboard.press("j");
	await page.keyboard.press("Shift+ArrowRight");
	await page.keyboard.press("i");
	await page.keyboard.press("Shift+ArrowRight");
	await page.keyboard.press("o");
	await page.locator(".composer input:focus").waitFor();
	await page.keyboard.type("lower the music");
	assert.deepEqual(await state(), { marks: 2, tool: "pointer", holding: false, inkHidden: false, value: "lower the music" });
	assert.equal(await page.evaluate(() => document.querySelector("#picture").paused), true);
	await page.keyboard.press("Escape");

	// After a lone I the box waits without the keyboard (O can still follow), and the first letter typed goes into it.
	await page.keyboard.press("j");
	await page.keyboard.press("i");
	await page.locator(".composer").waitFor();
	assert.equal(await page.evaluate(() => document.activeElement === document.querySelector(".composer input")), false);
	await page.keyboard.type("watch the fade");
	assert.deepEqual(await state(), { marks: 2, tool: "pointer", holding: false, inkHidden: false, value: "watch the fade" });
	await page.keyboard.press("Escape");

	// Where the kit stands its letters down, even a kit letter starts the comment after a lone I.
	if (await page.evaluate(() => typeof window.__contextpen.claimKeys === "function")) {
		await page.keyboard.press("i");
		await page.locator(".composer").waitFor();
		await page.keyboard.type("extend this");
		assert.deepEqual(await state(), { marks: 2, tool: "pointer", holding: false, inkHidden: false, value: "extend this" });
	} else t.diagnostic("the kit has no claimKeys yet: a kit letter after a lone I still goes to the kit");
	await page.close();
});

test("Claude marks a moment of a sound: on its timeline, with no error and no stray mark", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	if (!hasFfmpeg) return t.skip("no ffmpeg to make the test sound");
	const folder = join(CWD, "sound");
	mkdirSync(folder, { recursive: true });
	assert.equal(spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=300:duration=3", join(folder, "voice.wav")]).status, 0);
	const { data: board } = await call("/api/boards", { target: "sound/voice.wav", cwd: CWD });
	const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
	await page.goto(board.open);
	await page.waitForFunction(() => document.querySelector("#picture")?.duration > 2);
	await connected(board.id);
	const drawn = await call("/api/command", { board: board.id, cmd: { type: "draw", kind: "circle", target: "@1.5", label: "Breath here" } });
	assert.equal(drawn.data.ok, true, JSON.stringify(drawn.data));
	assert.match(drawn.data.drew, /the moment 0:01\.50/);
	const marks = await marksOn(page);
	assert.equal(marks.length, 1);
	assert.equal(marks[0].ink.target.at, 1.5);
	assert.equal(await page.locator(".pins .pin").count(), 1);
	// The playhead went to the moment.
	assert.ok(Math.abs((await page.evaluate(() => document.querySelector("#picture").currentTime)) - 1.5) < 0.05);
	await page.close();
});

/** A small glTF: boxes with names and materials (each material the colour of its first box, else oak), its buffer inline. */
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
		for (const corner of corners) {
			positions.push(...corner.map((value) => value / 2));
			normals.push(...normal);
		}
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
		materials: materials.map((name) => ({ name, pbrMetallicRoughness: { baseColorFactor: boxes.find((box) => box.material === name).color ?? [0.6, 0.45, 0.3, 1] } })),
		meshes: materials.map((name, index) => ({ name, primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: index }] })),
		nodes: boxes.map((box) => ({ name: box.name, mesh: materials.indexOf(box.material), translation: box.at, scale: box.size })),
		scenes: [{ nodes: boxes.map((_, index) => index) }],
		scene: 0,
	});
};

const SEAT = { name: "Seat", material: "Oak", at: [0, 0.5, 0], size: [0.8, 0.1, 0.8] };
const LEG = { name: "Leg", material: "Steel", at: [0, 0.22, 0], size: [0.12, 0.45, 0.12] };
const BACK = { name: "Back", material: "Oak", at: [0, 0.85, -0.38], size: [0.8, 0.6, 0.06] };

/** How much of the 3D view the model covers: the share of its pixels unlike the background's corner. */
const modelShare = (page) =>
	page.evaluate(() => {
		const source = document.querySelector(".view canvas");
		const sample = document.createElement("canvas");
		sample.width = 160;
		sample.height = 100;
		const context = sample.getContext("2d", { willReadFrequently: true });
		context.drawImage(source, 0, 0, 160, 100);
		const data = context.getImageData(0, 0, 160, 100).data;
		const [red, green, blue] = data;
		let covered = 0;
		for (let index = 0; index < data.length; index += 4) {
			if (Math.abs(data[index] - red) + Math.abs(data[index + 1] - green) + Math.abs(data[index + 2] - blue) > 60) covered += 1;
		}
		return covered / (160 * 100);
	});

test("in the 3D view F fits the model (it holds no hover there), and the keys card lists the view's keys", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const folder = join(CWD, "fit");
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, "stool.gltf"), boxesGltf([SEAT, LEG]));
	const { data: board } = await call("/api/boards", { target: "fit/stool.gltf", cwd: CWD });
	const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
	await page.goto(board.open);
	await page.locator(".parts li").first().waitFor();
	await connected(board.id);
	const kit = await page.evaluate(() => ({ claimKeys: typeof window.__contextpen.claimKeys === "function", addKeys: typeof window.__contextpen.addKeys === "function" }));
	if (!kit.claimKeys) return t.skip("the kit has no claimKeys yet, so F still holds the hover");
	await page.locator(".tools .grid").click();
	await page.waitForTimeout(300);
	const fitted = await modelShare(page);
	assert.ok(fitted > 0.05, `the model fills some of the view (${fitted})`);

	// Zoomed far out, the model is small; F brings it back to fill the view, and no hover hold starts.
	const view = await rectOf(page, ".view canvas");
	await page.mouse.move(view.x + view.width / 2, view.y + view.height / 2);
	for (let turn = 0; turn < 8; turn += 1) await page.mouse.wheel(0, 600);
	await page.waitForTimeout(900);
	const away = await modelShare(page);
	assert.ok(away < fitted / 2, `zoomed out, the model is smaller (${away} against ${fitted})`);
	await page.keyboard.press("f");
	await page.waitForTimeout(1000);
	const back = await modelShare(page);
	assert.ok(Math.abs(back - fitted) < fitted * 0.35, `F fits the model again (${back} against ${fitted})`);
	assert.equal(await page.locator(".held-pill").isHidden(), true);
	assert.doesNotMatch((await page.locator(".toast").textContent()) ?? "", /hold|Held/);

	if (kit.addKeys) {
		await page.keyboard.press("?");
		await page.locator(".keys", { hasText: "Fit the whole model in the view" }).waitFor();
	}
	await page.close();
});

test("the pin of Claude's mark on a part follows the turning model without testing the whole model every frame", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const folder = join(CWD, "orbit");
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, "stool.gltf"), boxesGltf([SEAT, LEG]));
	const { data: board } = await call("/api/boards", { target: "orbit/stool.gltf", cwd: CWD });
	const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
	await page.goto(board.open);
	await page.locator(".parts li").first().waitFor();
	await connected(board.id);
	const drawn = await call("/api/command", { board: board.id, cmd: { type: "draw", kind: "circle", target: "thing:leg", label: "Thicker" } });
	assert.equal(drawn.data.ok, true, JSON.stringify(drawn.data));
	await page.waitForTimeout(600);
	// Every test of the model counted, by the same three.js the view uses.
	await page.evaluate(async () => {
		const THREE = await import("/vendor/three/three.js");
		const original = THREE.Raycaster.prototype.intersectObject;
		window.raycasts = 0;
		THREE.Raycaster.prototype.intersectObject = function (...args) {
			window.raycasts += 1;
			return original.apply(this, args);
		};
	});
	const view = await rectOf(page, ".view canvas");
	await page.mouse.move(view.x + view.width / 2, view.y + view.height / 2);
	await page.mouse.down();
	await page.mouse.move(view.x + view.width / 2 + 260, view.y + view.height / 2 + 30, { steps: 30 });
	const turning = await page.evaluate(() => window.raycasts);
	await page.mouse.up();
	assert.ok(turning <= 2, `a turn tests the model hardly at all while it moves (${turning} times)`);
	// Once it settles, the pin is placed on the leg as it shows, away from the view the mark was drawn from.
	await page.waitForTimeout(900);
	assert.ok((await page.evaluate(() => window.raycasts)) > turning, "the settled frame places the pin");
	assert.equal(await page.locator(".pin3d").first().isVisible(), true);
	await page.close();
});

test("a model that loads again waits for a comment being typed, then keeps the part picked and the view", { timeout: 90_000 }, async (t) => {
	if (why) return t.skip(why);
	const folder = join(CWD, "reload");
	mkdirSync(folder, { recursive: true });
	const file = join(folder, "chair.gltf");
	writeFileSync(file, boxesGltf([SEAT, LEG]));
	const { data: board } = await call("/api/boards", { target: "reload/chair.gltf", cwd: CWD });
	const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
	await page.goto(board.open);
	await page.locator(".parts li").first().waitFor();
	await connected(board.id);
	// How many parts the model has, whatever the list's search shows of them.
	const partCount = async () => Number(await page.locator(".parts .count").textContent());
	const focused = (selector) => page.evaluate((one) => document.activeElement === document.querySelector(one), selector);
	const marksText = async () => (await call(`/api/marks?board=${board.id}&format=text`)).data;

	// Mid-comment, Claude exports again: the words stay, the model waits for them, and the person hears why.
	await page.locator('.parts li[data-id="seat"]').click();
	await page.locator(".composer input:focus").waitFor();
	await page.keyboard.type("Round the corners");
	writeFileSync(file, boxesGltf([SEAT, LEG, BACK]));
	await page.locator(".toast", { hasText: "The model changed" }).waitFor({ timeout: 15_000 });
	await page.waitForTimeout(1000);
	assert.equal(await partCount(), 2, "the model waits while a comment is being typed");
	assert.equal(await page.locator(".composer input").inputValue(), "Round the corners");
	assert.equal(await focused(".composer input"), true, "the toast leaves the keyboard in the box");
	await page.keyboard.press("Enter");
	await until(async () => (await partCount()) === 3, "the model to load once the comment is added", 15_000);
	await until(async () => /note: "Round the corners"/.test(await marksText()), "the comment to reach the hub");

	// A part picked with nothing typed yet: after the export it's still picked, lit, and the box keeps the keyboard.
	await page.locator('.parts li[data-id="leg"]').click();
	await page.locator(".composer input:focus").waitFor();
	writeFileSync(file, boxesGltf([SEAT, LEG]));
	await until(async () => (await partCount()) === 2, "the model to load again without its back", 15_000);
	assert.equal(await page.locator(".parts li.chosen").getAttribute("data-id"), "leg");
	assert.equal(await page.locator(".composer").isVisible(), true);
	assert.match(await page.locator(".composer .what-words").textContent(), /Leg/);
	assert.equal(await focused(".composer input"), true);

	// Picked, then a search typed in the parts list: the export leaves the keyboard in the search, not in the box.
	await page.locator(".parts input").click();
	await page.keyboard.type("le");
	writeFileSync(file, boxesGltf([SEAT, LEG, BACK]));
	await until(async () => (await partCount()) === 3, "the model to load with its back again", 15_000);
	assert.equal(await focused(".parts input"), true, "the search keeps the keyboard");
	await page.keyboard.type("g");
	assert.equal(await page.locator(".parts input").inputValue(), "leg");
	assert.equal(await page.locator(".parts li.chosen").getAttribute("data-id"), "leg");
	assert.equal(await page.locator(".composer").isVisible(), true);
	await page.locator(".parts input").fill("");

	// Loaded at once from the toast, mid-comment, though the part went: the words stay in the box with the keyboard,
	// wait for a part to be picked, and go with it. (The first toast is gone first, so its button isn't the one.)
	await page.locator(".toast.on").waitFor({ state: "hidden", timeout: 10_000 });
	await page.locator('.parts li[data-id="back"]').click();
	await page.locator(".composer input:focus").waitFor();
	await page.keyboard.type("Thinner");
	writeFileSync(file, boxesGltf([SEAT, LEG]));
	await page.locator(".toast button", { hasText: "Load it now" }).click();
	await until(async () => (await partCount()) === 2, "the model to load at once without its back", 15_000);
	assert.equal(await page.locator(".composer input").inputValue(), "Thinner");
	assert.match(await page.locator(".composer .what-words").textContent(), /^The part changed/);
	assert.equal(await page.locator(".parts li.chosen").count(), 0);
	assert.equal(await focused(".composer input"), true, "the keyboard is back in the box");
	await page.keyboard.press("Enter");
	await page.locator(".toast", { hasText: "Click the part this is about first" }).waitFor();
	assert.equal(await page.locator(".composer input").inputValue(), "Thinner");
	await page.locator('.parts li[data-id="seat"]').click();
	await page.locator(".composer input:focus").waitFor();
	assert.equal(await page.locator(".composer input").inputValue(), "Thinner");
	await page.keyboard.press("Enter");
	await until(async () => /\[thing:seat\][^\n]*\n\s+note: "Thinner"/.test(await marksText()), "the words to reach the hub on the part picked");
	await page.close();
});

test("a part lit under the pointer in the list as the model loads again takes the new export's look", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const folder = join(CWD, "relit");
	mkdirSync(folder, { recursive: true });
	const file = join(folder, "stool.gltf");
	// The leg beside the seat, where the camera sees all of it: grey steel, then red in the next export.
	const leg = { ...LEG, at: [0.9, 0.22, 0], color: [0.5, 0.5, 0.5, 1] };
	writeFileSync(file, boxesGltf([SEAT, leg]));
	const { data: board } = await call("/api/boards", { target: "relit/stool.gltf", cwd: CWD });
	const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
	await page.goto(board.open);
	await page.locator(".parts li").first().waitFor();
	await connected(board.id);
	/** The share of the view that's red, as the new leg is and nothing else. */
	const redShare = () =>
		page.evaluate(() => {
			const sample = document.createElement("canvas");
			sample.width = 160;
			sample.height = 100;
			const context = sample.getContext("2d", { willReadFrequently: true });
			context.drawImage(document.querySelector(".view canvas"), 0, 0, 160, 100);
			const data = context.getImageData(0, 0, 160, 100).data;
			let red = 0;
			for (let index = 0; index < data.length; index += 4) if (data[index] > 120 && data[index] > 2 * data[index + 1] && data[index] > 2 * data[index + 2]) red += 1;
			return red / (160 * 100);
		});

	// The pointer on the leg in the list as the export comes: the old list goes from under it.
	await page.locator('.parts li[data-id="leg"]').hover();
	await page.evaluate(() => {
		for (const item of document.querySelectorAll(".parts li")) item.dataset.old = "yes";
	});
	writeFileSync(file, boxesGltf([SEAT, { ...leg, color: [0.9, 0.05, 0.05, 1] }]));
	await page.waitForFunction(() => document.querySelector(".parts li") && !document.querySelector(".parts li[data-old]"), null, { timeout: 15_000 });
	// Pointed at again and let go: the leg lights up and goes back to the new export's red.
	await page.locator('.parts li[data-id="seat"]').hover();
	await page.locator('.parts li[data-id="leg"]').hover();
	await page.locator(".file").hover();
	await page.waitForTimeout(400);
	const share = await redShare();
	assert.ok(share > 0.002, `the leg is the new export's red (${share} of the view)`);
	await page.close();
});

test("a model that didn't open, fixed and exported again, opens framed rather than out of view", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const folder = join(CWD, "broken");
	mkdirSync(folder, { recursive: true });
	const file = join(folder, "stool.gltf");
	writeFileSync(file, "{ this isn't glTF");
	const { data: board } = await call("/api/boards", { target: "broken/stool.gltf", cwd: CWD });
	const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
	await page.goto(board.open);
	await page.locator(".state.error").waitFor();
	await connected(board.id);
	// The grid off, so what covers the view is the model.
	await page.evaluate(() => document.querySelector(".tools .grid").classList.remove("on"));
	writeFileSync(file, boxesGltf([SEAT, LEG]));
	await page.locator(".parts li").first().waitFor({ timeout: 15_000 });
	await page.waitForTimeout(500);
	const share = await modelShare(page);
	assert.ok(share > 0.05, `the model is in view (${share} of it)`);
	await page.close();
});

test("a model whose file goes says so, and one without the file it keeps its buffer in names that file", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const folder = join(CWD, "vanished");
	mkdirSync(folder, { recursive: true });
	const file = join(folder, "stool.gltf");
	writeFileSync(file, boxesGltf([SEAT, LEG]));
	// Its buffer in a file of its own, which isn't beside it.
	writeFileSync(join(folder, "split.gltf"), JSON.stringify({ ...JSON.parse(boxesGltf([SEAT])), buffers: [{ byteLength: 648, uri: "split.bin" }] }));
	const { data: board } = await call("/api/boards", { target: "vanished/stool.gltf", cwd: CWD });
	const { data: split } = await call("/api/boards", { target: "vanished/split.gltf", cwd: CWD });
	const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
	await page.goto(board.open);
	await page.locator(".parts li").first().waitFor();
	await connected(board.id);

	// Deleted while it's open: the view says where it was, not what the loader said, and so does the outline.
	rmSync(file);
	await page.locator(".state.error").waitFor({ timeout: 15_000 });
	assert.match(await page.locator(".state.error").textContent(), /^stool\.gltf isn't (at .*stool\.gltf|there) any more: it was moved or deleted\. Open it again from where it is now\.$/);
	const outline = await call("/api/command", { board: board.id, cmd: { type: "outline" } });
	assert.match(outline.data.text, /didn't open\. stool\.gltf isn't/);

	await page.goto(split.open);
	await page.locator(".state.error").waitFor();
	assert.equal(await page.locator(".state.error").textContent(), "split.gltf needs split.bin beside it, and it isn't there: export the model again with its files, or as one .glb.");
	await page.close();
});

/** A short sine as a WAV, written by hand so a sound needs no ffmpeg. */
const sineWav = (seconds = 1, rate = 8_000) => {
	const samples = seconds * rate;
	const data = Buffer.alloc(samples * 2);
	for (let index = 0; index < samples; index += 1) data.writeInt16LE(Math.round(Math.sin((index / rate) * 2 * Math.PI * 300) * 8_000), index * 2);
	const head = Buffer.alloc(44);
	head.write("RIFF", 0);
	head.writeUInt32LE(36 + data.length, 4);
	head.write("WAVEfmt ", 8);
	head.writeUInt32LE(16, 16);
	head.writeUInt16LE(1, 20);
	head.writeUInt16LE(1, 22);
	head.writeUInt32LE(rate, 24);
	head.writeUInt32LE(rate * 2, 28);
	head.writeUInt16LE(2, 32);
	head.writeUInt16LE(16, 34);
	head.write("data", 36);
	head.writeUInt32LE(data.length, 40);
	return Buffer.concat([head, data]);
};

/** A one-pixel PNG. */
const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

const GLOW = ["// duration: 6", "void mainImage(out vec4 color, in vec2 coord) {", "\tcolor = vec4(coord / iResolution.xy, 0.5, 1.0);", "}"].join("\n");

test("Compare is offered for a video alone: not for a sound or a shader, even when the address asks for it", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const folder = join(CWD, "offered");
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, "voice.wav"), sineWav());
	writeFileSync(join(folder, "glow.frag"), GLOW);
	// A video's board for the address to ask for: its bytes don't matter, as nothing should load it.
	writeFileSync(join(folder, "clip.webm"), "a video, by its name");
	const { data: voice } = await call("/api/boards", { target: "offered/voice.wav", cwd: CWD });
	const { data: glow } = await call("/api/boards", { target: "offered/glow.frag", cwd: CWD });
	const { data: clip } = await call("/api/boards", { target: "offered/clip.webm", cwd: CWD });
	const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });

	await page.goto(voice.open);
	await page.waitForFunction(() => document.querySelector("#picture")?.duration > 0.5);
	assert.equal(await page.locator(".compare-wrap").isHidden(), true, "a sound has no Compare");

	await page.goto(`${glow.open}&compare=${clip.id}`);
	await page.waitForFunction(() => document.querySelector("#picture")?.readyState === 4);
	await page.waitForTimeout(400);
	assert.equal(await page.locator(".compare-wrap").isHidden(), true, "a shader has no Compare");
	assert.equal(await page.locator(".other").count(), 0, "nothing plays beside the shader");
	assert.doesNotMatch(page.url(), /compare=/);
	await page.close();
});

test("Space presses a button the keyboard reached, and still plays after one is clicked", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	if (!hasFfmpeg) return t.skip("no ffmpeg to make the test videos");
	const folder = join(CWD, "space");
	mkdirSync(folder, { recursive: true });
	assert.ok(makeVideo(join(folder, "take.webm"), "0x335577", 6) && makeVideo(join(folder, "other.webm"), "0x775533", 6));
	// Another video in the project, for the Compare menu to offer.
	await call("/api/boards", { target: "space/other.webm", cwd: CWD });
	const { data: board } = await call("/api/boards", { target: "space/take.webm", cwd: CWD });
	const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
	await page.goto(board.open);
	await page.waitForFunction(() => document.querySelector("#picture")?.readyState >= 2);
	await connected(board.id);
	const paused = () => page.evaluate(() => document.querySelector("#picture").paused);
	const playing = () => page.waitForFunction(() => !document.querySelector("#picture").paused);
	const stopped = () => page.waitForFunction(() => document.querySelector("#picture").paused);

	// Speed clicked with the mouse keeps the focus, but Space plays and pauses, as everywhere in the viewer.
	await page.locator(".speed").click();
	assert.equal(await page.locator(".speed").textContent(), "1.5×");
	await page.keyboard.press(" ");
	await playing();
	assert.equal(await page.locator(".speed").textContent(), "1.5×");
	await page.keyboard.press(" ");
	await stopped();

	// Reached with Tab, Space presses it, and the video stays still.
	await page.locator(".on-frame").focus();
	await page.keyboard.press("Tab");
	assert.equal(await page.evaluate(() => document.activeElement?.classList.contains("speed")), true);
	await page.keyboard.press(" ");
	assert.equal(await page.locator(".speed").textContent(), "2×");
	assert.equal(await paused(), true);

	// The Compare menu opened with the mouse, then Tab to the cut in it: Space picks the cut rather than playing.
	await page.locator(".compare").click();
	await page.locator('.menu button[role="menuitemradio"]').first().waitFor();
	await page.keyboard.press("Tab");
	assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("role")), "menuitemradio");
	await page.keyboard.press(" ");
	await page.locator(".versus .other-name", { hasText: "other.webm" }).waitFor();
	assert.equal(await paused(), true);

	// A mark's pin clicked with the mouse shows the mark; Space then plays, rather than showing it again.
	await drawBox(page, await rectOf(page, "#picture"), [0.6, 0.3, 0.8, 0.6]);
	await page.locator('.dock [data-tool="pointer"]').click();
	await page.locator(".pins .pin").first().click();
	await page.keyboard.press(" ");
	await playing();
	await page.keyboard.press(" ");
	await stopped();
	await page.close();
});

test("an edit's panel keeps the time at the playhead within a shot, and says where in its take when pointed at", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	if (!hasFfmpeg) return t.skip("no ffmpeg to make the test video");
	const folder = join(CWD, "now");
	mkdirSync(folder, { recursive: true });
	assert.ok(makeVideo(join(folder, "cut.webm"), "0x445566", 6));
	const shot = { id: "s01", start: 0, end: 6, label: "v-desk", source: "takes/desk.mov", in: 10 };
	writeFileSync(join(folder, "cut.timeline.json"), JSON.stringify({ contextpen: "timeline/1", title: "Cut", media: "cut.webm", tracks: [{ id: "shots", label: "Shots", kind: "video", items: [shot] }] }));
	const { data: board } = await call("/api/boards", { target: "now/cut.timeline.json", cwd: CWD });
	const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
	await page.goto(board.open);
	await page.waitForFunction(() => document.querySelector("#picture")?.duration > 5);
	await connected(board.id);
	await page.locator(".now h2", { hasText: "At 0:00.00" }).waitFor();

	// A second on, and another: the same shot is under the playhead, and the heading keeps up with it.
	await page.keyboard.press("Shift+ArrowRight");
	await page.locator(".now h2", { hasText: "At 0:01.00" }).waitFor();
	await page.keyboard.press("Shift+ArrowRight");
	await page.locator(".now h2", { hasText: "At 0:02.00" }).waitFor();

	// Pointed at, the shot says where in its take the playhead is now, not where it was when the shot came up.
	const row = page.locator(".now .row div").first();
	await row.hover();
	assert.equal(await row.getAttribute("title"), "s01 v-desk (desk.mov at 12.00 s)");
	await page.close();
});

test("a file that's gone says so rather than blame its format, plays nothing, takes no marks, and Claude hears of it", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const folder = join(CWD, "gone");
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, "clip.webm"), "a video, by its name");
	writeFileSync(join(folder, "photo.png"), PIXEL);
	writeFileSync(join(folder, "damaged.png"), "not a picture at all");
	const { data: clip } = await call("/api/boards", { target: "gone/clip.webm", cwd: CWD });
	const { data: photo } = await call("/api/boards", { target: "gone/photo.png", cwd: CWD });
	const { data: damaged } = await call("/api/boards", { target: "gone/damaged.png", cwd: CWD });
	rmSync(join(folder, "clip.webm"));
	rmSync(join(folder, "photo.png"));
	const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });

	await page.goto(clip.open);
	await page.locator(".media-error").waitFor();
	assert.match(await page.locator(".media-error").textContent(), /^clip\.webm isn't (at .*clip\.webm|there) any more: it was moved or deleted\. Open it again from where it is now\.$/);
	assert.equal(await page.locator(".play").isDisabled(), true);
	assert.equal(await page.locator(".compare-wrap").isHidden(), true);
	await connected(clip.id);
	const outline = await call("/api/command", { board: clip.id, cmd: { type: "outline" } });
	assert.match(outline.data.text, /\nIt can't be shown: clip\.webm isn't (at .*clip\.webm|there) any more/);
	// Nothing on the stage to mark, for the person or for Claude: words written on it make no mark of the page's either.
	const stage = await rectOf(page, ".frame");
	await drawBox(page, stage, [0.3, 0.3, 0.6, 0.6]);
	await page.locator('.dock [data-tool="text"]').click();
	await page.mouse.click(stage.x + stage.width / 2, stage.y + stage.height / 2);
	await page.locator(".ink-text.editing:focus").waitFor();
	await page.keyboard.type("too dark here");
	await page.keyboard.press("Enter");
	await page.waitForTimeout(300);
	assert.equal(await page.evaluate(() => window.__contextpen.state.marks.size), 0);
	const drawn = await call("/api/command", { board: clip.id, cmd: { type: "draw", kind: "circle", target: "@1" } });
	assert.notEqual(drawn.data.ok, true, JSON.stringify(drawn.data));
	assert.match(JSON.stringify(drawn.data), /nothing to draw on: clip\.webm isn't/);

	// A picture that's gone says the same; one that's there but can't be read says that instead.
	await page.goto(photo.open);
	await page.locator(".media-error").waitFor();
	assert.match(await page.locator(".media-error").textContent(), /^photo\.png isn't (at .*photo\.png|there) any more: it was moved or deleted\./);
	await page.goto(damaged.open);
	await page.locator(".media-error", { hasText: "This browser can't show damaged.png" }).waitFor();
	await page.close();
});

test("a shader whose file goes while it plays stops and says so, rather than fail to compile, and is back with the file, errors and all", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const folder = join(CWD, "vanishing");
	mkdirSync(folder, { recursive: true });
	const file = join(folder, "glow.frag");
	writeFileSync(file, GLOW);
	const { data: board } = await call("/api/boards", { target: "vanishing/glow.frag", cwd: CWD });
	const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
	await page.goto(board.open);
	await page.waitForFunction(() => document.querySelector("#picture")?.readyState === 4);
	await connected(board.id);
	await page.evaluate(() => document.querySelector("#picture").play());

	rmSync(file);
	await page.locator(".media-error").waitFor({ timeout: 15_000 });
	assert.match(await page.locator(".media-error").textContent(), /^glow\.frag isn't (at .*glow\.frag|there) any more: it was moved or deleted\./);
	assert.equal(await page.locator(".shader-errors").isHidden(), true, "not a compile error");
	assert.equal(await page.evaluate(() => document.querySelector("#picture").paused), true);
	assert.equal(await page.locator(".play").isDisabled(), true);
	assert.equal(await page.locator(".loop").isDisabled(), true);
	// Nor does a stretch selected and played from the comment box.
	await page.keyboard.press("i");
	await page.locator(".composer .play-sel").click();
	await page.waitForTimeout(300);
	assert.equal(await page.evaluate(() => document.querySelector("#picture").paused), true, "Play it plays nothing that's gone");
	await page.keyboard.press("Escape");

	// Back with an error in it: the stage is the shader's again, and says what the compiler said, not that it's gone.
	writeFileSync(file, GLOW.replace("0.5, 1.0", "0.8, oops"));
	await page.locator(".shader-errors", { hasText: "Line 3" }).waitFor({ timeout: 15_000 });
	assert.equal(await page.locator(".media-error").count(), 0);
	assert.equal(await page.locator(".play").isDisabled(), false);
	assert.equal(await page.locator(".loop").isDisabled(), false);
	const outline = (await call("/api/command", { board: board.id, cmd: { type: "outline" } })).data.text;
	assert.doesNotMatch(outline, /can't be shown/);
	assert.match(outline, /doesn't compile: line 3/);

	writeFileSync(file, GLOW.replace("0.5, 1.0", "0.8, 1.0"));
	await page.locator(".shader-errors").waitFor({ state: "hidden", timeout: 15_000 });
	assert.equal(await page.locator(".media-error").count(), 0);
	assert.equal(await page.locator(".play").isDisabled(), false);
	assert.match(await page.evaluate(() => document.querySelector("#picture").shader.source), /0\.8, 1\.0/);
	await page.close();
});

test("a compared cut that's gone says so and the compare stops, while this cut plays on", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	if (!hasFfmpeg) return t.skip("no ffmpeg to make the test videos");
	const folder = join(CWD, "lost");
	mkdirSync(folder, { recursive: true });
	assert.ok(makeVideo(join(folder, "new.webm"), "0x2563eb") && makeVideo(join(folder, "old.webm"), "0xf52a65"));
	const { data: board } = await call("/api/boards", { target: "lost/new.webm", compare: "lost/old.webm", cwd: CWD });
	rmSync(join(folder, "old.webm"));
	const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
	await page.goto(board.open);
	await page.locator(".toast", { hasText: "That cut isn't there any more" }).waitFor();
	await page.waitForFunction(() => !location.search.includes("compare="));
	assert.equal(await page.locator(".other").count(), 0);
	assert.equal(await page.locator(".versus").isHidden(), true);
	await page.waitForFunction(() => document.querySelector("#picture").readyState >= 2);
	assert.equal(await page.locator(".play").isDisabled(), false);
	assert.equal(await page.locator(".media-error").count(), 0);
	await page.close();
});

test("in Compare the other cut keeps in step: re-aligned as it plays and pauses, and eased back while it plays", { timeout: 90_000 }, async (t) => {
	if (why) return t.skip(why);
	if (!hasFfmpeg) return t.skip("no ffmpeg to make the test videos");
	const folder = join(CWD, "drift");
	mkdirSync(folder, { recursive: true });
	assert.ok(makeVideo(join(folder, "new.webm"), "0x2563eb", 12) && makeVideo(join(folder, "old.webm"), "0xf52a65", 12));
	const { data: board } = await call("/api/boards", { target: "drift/new.webm", compare: "drift/old.webm", cwd: CWD });
	const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
	await page.goto(board.open);
	await page.waitForFunction(() => document.querySelector("#picture")?.readyState >= 2 && document.querySelector("#compared-cut")?.readyState >= 2);
	/** How far apart the cuts are, once any seek of either is done, so each shows where it says it is. */
	const apart = () =>
		page.evaluate(async () => {
			const picture = document.querySelector("#picture");
			const other = document.querySelector("#compared-cut");
			for (let tries = 0; tries < 100 && (picture.seeking || other.seeking); tries += 1) await new Promise((done) => setTimeout(done, 20));
			return Math.abs(other.currentTime - picture.currentTime);
		});
	const FRAME = 1 / 24;
	const play = () => page.evaluate(() => document.querySelector("#picture").play());
	const pause = async () => {
		await page.evaluate(() => document.querySelector("#picture").pause());
		await page.waitForFunction(() => document.querySelector("#compared-cut").paused);
	};

	// The other cut a few frames off, as playing a while leaves it (under the 0.15 s a seek while playing takes up).
	await page.evaluate(() => (document.querySelector("#compared-cut").currentTime = 0.1));
	for (let cycle = 0; cycle < 8; cycle += 1) {
		await play();
		await page.waitForTimeout(160 + cycle * 30);
		await pause();
	}
	const stopped = await apart();
	assert.ok(stopped < FRAME / 2, `after 8 plays and pauses the cuts are ${(stopped * 1000).toFixed(1)} ms apart`);

	// Pushed off while playing: the other cut slows until it's back in step, then plays at this one's speed.
	await play();
	await page.waitForTimeout(300);
	await page.evaluate(() => (document.querySelector("#compared-cut").currentTime = document.querySelector("#picture").currentTime + 0.1));
	await page.waitForFunction(() => document.querySelector("#compared-cut").playbackRate < 1, null, { timeout: 3_000 });
	await page.waitForFunction(
		(frame) => {
			const picture = document.querySelector("#picture");
			const other = document.querySelector("#compared-cut");
			return !other.seeking && Math.abs(other.currentTime - picture.currentTime) < frame;
		},
		FRAME,
		{ timeout: 8_000 }
	);
	await pause();
	assert.ok((await apart()) < FRAME / 2, "paused, the cuts are within half a frame again");
	assert.equal(await page.evaluate(() => document.querySelector("#compared-cut").playbackRate), 1);
	await page.close();
});

test("a shader played again before its next frame keeps one loop going, in the shader and in the viewer", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const folder = join(CWD, "loops");
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, "glow.frag"), GLOW);
	const { data: board } = await call("/api/boards", { target: "loops/glow.frag", cwd: CWD });
	const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
	// Every animation frame the page asks for, counted.
	await page.addInitScript(() => {
		const ask = window.requestAnimationFrame.bind(window);
		window.frameRequests = 0;
		window.requestAnimationFrame = (callback) => {
			window.frameRequests += 1;
			return ask(callback);
		};
	});
	await page.goto(board.open);
	await page.waitForFunction(() => document.querySelector("#picture")?.readyState === 4);
	await connected(board.id);
	/** While it plays: the frames asked for in each animation frame, and the shader's steps in each. */
	const perFrame = () =>
		page.evaluate(async () => {
			await new Promise((done) => setTimeout(done, 300));
			const shader = document.querySelector("#picture");
			let steps = 0;
			const count = () => (steps += 1);
			shader.addEventListener("timeupdate", count);
			const asked = window.frameRequests;
			let frames = 0;
			await new Promise((done) => {
				const next = () => (++frames < 40 ? requestAnimationFrame(next) : done());
				requestAnimationFrame(next);
			});
			shader.removeEventListener("timeupdate", count);
			return { requests: (window.frameRequests - asked - frames) / frames, steps: steps / frames };
		});
	await page.evaluate(() => document.querySelector("#picture").play());
	const once = await perFrame();
	assert.ok(once.steps > 0.7 && once.steps < 1.3, `a step a frame while it plays (${once.steps})`);
	// Paused and played again five times in a row, before a frame comes.
	await page.evaluate(() => {
		const shader = document.querySelector("#picture");
		for (let turn = 0; turn < 5; turn += 1) {
			shader.pause();
			shader.play();
		}
	});
	const again = await perFrame();
	assert.ok(again.steps < 1.3, `still a step a frame (${again.steps}), so iFrame doesn't run fast`);
	assert.ok(again.requests - once.requests < 0.5, `no loop added: ${once.requests} frames asked for each frame, then ${again.requests}`);
	await page.close();
});

test("a Shadertoy shader with its own iTime and iResolution compiles, an error keeps its line, and edits free what they built", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const page = await browser.newPage();
	await page.goto(`${HUB}/`);
	const result = await page.evaluate(async () => {
		// Every shader and program made and let go, counted.
		const live = { shaders: 0, programs: 0 };
		for (const proto of [WebGL2RenderingContext.prototype, WebGLRenderingContext.prototype]) {
			for (const [name, key, step] of [
				["createShader", "shaders", 1],
				["deleteShader", "shaders", -1],
				["createProgram", "programs", 1],
				["deleteProgram", "programs", -1],
			]) {
				const original = proto[name];
				proto[name] = function (...args) {
					live[key] += step;
					return original.apply(this, args);
				};
			}
		}
		const { createShader } = await import("/shader.js");
		const shader = createShader({ width: 64, height: 36, duration: 4 });
		const lines = (...all) => all.join("\n");
		const compiled = (source) => ({ ok: shader.compile(source), errors: shader.shader.errors });
		const own = lines(
			"uniform vec3 iResolution;",
			"uniform float iTime;",
			"void mainImage(out vec4 color, in vec2 coord) {",
			"\tvec2 uv = coord / iResolution.xy;",
			"\tcolor = vec4(uv, 0.5 + 0.5 * sin(iTime), 1.0);",
			"}"
		);
		const results = { own: compiled(own) };
		results.ownError = compiled(own.replace("sin(iTime)", "sin(iTime) + oops"));
		results.list = compiled(lines("uniform highp vec4 iMouse, iDate;", "void mainImage(out vec4 color, in vec2 coord) {", "\tcolor = vec4(iMouse.xy + iDate.xy, 0.0, 1.0);", "}"));
		results.commented = compiled(lines("// uniform float iTime;", "/* uniform vec3 iResolution; */", "void mainImage(out vec4 color, in vec2 coord) {", "\tcolor = vec4(coord / iResolution.xy, fract(iTime), 1.0);", "}"));
		// A port that makes the size a vec2 still gets the size: the middle of the picture is half way along.
		results.vec2 = compiled(lines("uniform vec2 iResolution;", "void mainImage(out vec4 color, in vec2 coord) {", "\tcolor = vec4(coord / iResolution, 0.0, 1.0);", "}"));
		const sample = document.createElement("canvas");
		sample.width = 64;
		sample.height = 36;
		const context = sample.getContext("2d", { willReadFrequently: true });
		context.drawImage(shader, 0, 0);
		results.middle = [...context.getImageData(32, 18, 1, 1).data];
		// A blank line and its own #version before the error: still the person's own line number.
		results.versioned = compiled(lines("", "#version 300 es", "uniform float iTime;", "void mainImage(out vec4 color, in vec2 coord) {", "\tcolor = vec4(oops);", "}"));
		// One that compiles but doesn't link, then a good one again.
		results.unlinked = compiled(lines("precision mediump float;", "varying vec2 vUv;", "void main() { gl_FragColor = vec4(vUv, 0.0, 1.0); }"));
		results.again = compiled(own);
		results.live = live;
		return results;
	});
	assert.deepEqual(result.own, { ok: true, errors: [] });
	assert.equal(result.ownError.ok, false);
	assert.equal(result.ownError.errors[0]?.line, 5, JSON.stringify(result.ownError.errors));
	assert.equal(result.list.ok, true, JSON.stringify(result.list.errors));
	assert.equal(result.commented.ok, true, JSON.stringify(result.commented.errors));
	assert.equal(result.vec2.ok, true, JSON.stringify(result.vec2.errors));
	assert.ok(result.middle[0] > 105 && result.middle[0] < 155, `half way along is half red: ${result.middle}`);
	assert.equal(result.versioned.ok, false);
	assert.equal(result.versioned.errors[0]?.line, 5, JSON.stringify(result.versioned.errors));
	assert.equal(result.unlinked.ok, false);
	assert.equal(result.again.ok, true);
	// The program drawing now is the one thing left: no shader behind it, and none from the failed link.
	assert.deepEqual(result.live, { shaders: 0, programs: 1 });
	await page.close();
});

test("the ruler's times have the decimals their ticks need: quarter seconds read 0:00.25, halves 0:00.5", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const folder = join(CWD, "ruler");
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, "glow.frag"), GLOW.replace("duration: 6", "duration: 3"));
	const { data: board } = await call("/api/boards", { target: "ruler/glow.frag", cwd: CWD });
	const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
	await page.goto(board.open);
	await page.waitForFunction(() => document.querySelector("#picture")?.readyState === 4 && document.querySelector(".ruler span"));
	/** The ruler's times, whether any run into the next, and the track's pixels a second, which set the ticks' step. */
	const ruler = () =>
		page.evaluate(() => {
			const spans = [...document.querySelectorAll(".ruler span")];
			const boxes = spans.map((span) => span.getBoundingClientRect());
			return {
				perSecond: document.querySelector(".track").getBoundingClientRect().width / document.querySelector("#picture").duration,
				times: spans.map((span) => span.textContent),
				overlap: boxes.some((box, index) => index > 0 && box.left < boxes[index - 1].right),
			};
		});
	const resize = async (width, first) => {
		await page.setViewportSize({ width, height: 800 });
		await page.waitForFunction((second) => document.querySelector(".ruler span:nth-child(2)")?.textContent === second, first);
		return ruler();
	};
	const QUARTERS = ["0:00.00", "0:00.25", "0:00.50", "0:00.75", "0:01.00", "0:01.25", "0:01.50", "0:01.75", "0:02.00", "0:02.25", "0:02.50", "0:02.75", "0:03.00"];

	// From 256 to 640 pixels a second the ticks are a quarter second apart, and each says which quarter.
	let shown = await ruler();
	assert.ok(shown.perSecond >= 256 && shown.perSecond < 640, `quarter-second ticks: ${shown.perSecond} pixels a second`);
	assert.deepEqual(shown.times, QUARTERS);
	// As close as they come, 64 pixels apart, two decimals still have room.
	shown = await resize(810, "0:00.25");
	assert.ok(shown.perSecond >= 256 && shown.perSecond < 270, `the closest quarter-second ticks: ${shown.perSecond} pixels a second`);
	assert.deepEqual(shown.times, QUARTERS);
	assert.equal(shown.overlap, false, "the times don't run into each other");

	// Half seconds need one decimal, and whole seconds none.
	shown = await resize(600, "0:00.5");
	assert.deepEqual(shown.times, ["0:00.0", "0:00.5", "0:01.0", "0:01.5", "0:02.0", "0:02.5", "0:03.0"]);
	shown = await resize(400, "0:01");
	assert.deepEqual(shown.times, ["0:00", "0:01", "0:02", "0:03"]);
	await page.close();
});

test("Claude points at a model's part by its name as well as its id: in any case, in its own words, in any script", { timeout: 90_000 }, async (t) => {
	if (why) return t.skip(why);
	const folder = join(CWD, "named");
	mkdirSync(folder, { recursive: true });
	// Loading makes a name safe ("Front Leg" is Front_Leg), and a name in another script makes no id of its own, so
	// those take the stand-in, numbered (part, part-2).
	const FRONT = { ...LEG, name: "Front Leg", at: [0.3, 0.22, 0.3] };
	const SITTING = { ...SEAT, name: "Сидіння", at: [1.4, 0.5, 0] };
	const BACKREST = { ...BACK, name: "Спинка", at: [1.4, 0.85, -0.38] };
	writeFileSync(join(folder, "chair.gltf"), boxesGltf([SEAT, LEG, FRONT, SITTING, BACKREST]));
	const { data: board } = await call("/api/boards", { target: "named/chair.gltf", cwd: CWD });
	const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
	await page.goto(board.open);
	await page.locator(".parts li").first().waitFor();
	await connected(board.id);
	const listed = await page.locator(".parts li[data-id]").evaluateAll((items) => items.map((item) => item.dataset.id));
	assert.deepEqual(listed.sort(), ["front-leg", "leg", "part", "part-2", "seat"]);

	/** Claude circles thing:<said>: what it answers, and the part the mark keeps. */
	const circle = async (said) => {
		const { data } = await call("/api/command", { board: board.id, cmd: { type: "draw", kind: "circle", target: `thing:${said}` } });
		if (!data.ok) return { data };
		const marks = await marksOn(page);
		return { data, kept: marks.at(-1)?.ink?.target?.thing };
	};
	for (const [said, id] of [
		["leg", "leg"],
		["Seat", "seat"],
		["SEAT", "seat"],
		["Front_Leg", "front-leg"],
		["Front Leg", "front-leg"],
		["front leg", "front-leg"],
		["Спинка", "part-2"],
		["спинка", "part-2"],
		["Сидіння", "part"],
	]) {
		const { data, kept } = await circle(said);
		assert.equal(data.ok, true, `thing:${said}: ${JSON.stringify(data)}`);
		assert.ok(data.drew.includes(`[thing:${id}]`), `thing:${said} is ${id}: ${data.drew}`);
		assert.equal(kept, id, `the mark keeps the part's own id for thing:${said}`);
	}
	const { data: missing } = await circle("Armrest");
	assert.notEqual(missing.ok, true);
	assert.match(JSON.stringify(missing), /No part Armrest in this model/);
	await page.close();
});

/** Where a picture shows in its element, which fits it in whole (object-fit: contain): its own box on the screen. */
const pictureBox = (page) =>
	page.evaluate(() => {
		const image = document.querySelector("#picture");
		const box = image.getBoundingClientRect();
		const scale = Math.min(box.width / image.naturalWidth, box.height / image.naturalHeight);
		const [width, height] = [image.naturalWidth * scale, image.naturalHeight * scale];
		return { x: box.left + (box.width - width) / 2, y: box.top + (box.height - height) / 2, width, height };
	});

/** When each mark in the list is, as its card says it: "On the picture", "Claude · 0:01.00". */
const cardTimes = (page) =>
	page
		.locator(".cards .card .head")
		.evaluateAll((heads) => heads.map((head) => [...head.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent).join("")));

test("a picture reads to Claude as one, with no time: its outline, and Claude's marks on all or part of it read and list as the person's", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	const folder = join(CWD, "still");
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, "poster.png"), PIXEL);
	const { data: board } = await call("/api/boards", { target: "still/poster.png", cwd: CWD });
	const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
	await page.goto(board.open);
	await page.waitForFunction(() => document.querySelector("#picture")?.naturalWidth > 0);
	await connected(board.id);
	const outline = async () => (await call("/api/command", { board: board.id, cmd: { type: "outline" } })).data.text;
	const draw = (cmd) => call("/api/command", { board: board.id, cmd: { type: "draw", ...cmd } });

	// The outline names a picture by its size and says how to draw on all or part of it: no playhead, time or moment.
	let said = await outline();
	assert.match(said, /^Picture: poster\.png \(1×1\)\.\nDraw on all of it with the target picture, or on part of it with picture --region x,y,w,h \(each from 0 to 1\)\.\n/);
	assert.doesNotMatch(said, /playhead|\d:\d\d\.\d\d|moment|stretch/);

	// The person boxes the left of it, and Claude boxes the same part: by the picture's name, and at @0 as it once had to.
	await drawBox(page, await pictureBox(page), [0.05, 0.3, 0.3, 0.7]);
	const part = "boxed the left of the picture (x 5%–30%, y 30%–70% of the picture)";
	for (const target of ["picture", "@0"]) {
		const drawn = await draw({ kind: "box", target, region: "0.05,0.3,0.25,0.4" });
		assert.equal(drawn.data.ok, true, JSON.stringify(drawn.data));
		assert.equal(drawn.data.drew, part, target);
	}
	// All of it, by its name alone.
	const whole = await draw({ kind: "check", target: "picture" });
	assert.equal(whole.data.ok, true, JSON.stringify(whole.data));
	assert.equal(whole.data.drew, "ticked the whole picture");
	// A stretch of a picture is nothing to mark: Claude hears how to name it instead.
	const stretch = await draw({ kind: "range", target: "@0-1" });
	assert.notEqual(stretch.data.ok, true);
	assert.match(stretch.data.error, /^A picture has no time to mark a stretch of\. Draw on all of it with the target picture/);

	const marks = await marksOn(page);
	assert.deepEqual(
		marks.map((mark) => [mark.author, mark.reading]),
		[
			["person", "boxed the left of the picture"],
			["claude", "boxed the left of the picture"],
			["claude", "boxed the left of the picture"],
			["claude", "ticked the picture"],
		]
	);
	for (const mark of marks) assert.equal(mark.time, undefined, `#${mark.n} has no time`);
	// Named either way, Claude's box is kept as that part of the picture, where it's found again.
	const region = { x: 0.05, y: 0.3, width: 0.25, height: 0.4 };
	assert.deepEqual(
		marks.slice(1).map((mark) => mark.ink.target),
		[{ picture: true, region }, { picture: true, region }, { picture: true }]
	);

	// Listed as the person's mark is: on the picture, in the order they were made.
	await page.waitForFunction(() => [...document.querySelectorAll(".cards .card .num")].map((num) => num.textContent).join() === "1,2,3,4");
	assert.deepEqual(await cardTimes(page), ["On the picture", "Claude · On the picture", "Claude · On the picture", "Claude · On the picture"]);
	// And in the same words for Claude: in the outline, and with the marks it reads.
	said = await outline();
	assert.match(
		said,
		new RegExp(
			[
				"\nMarks:",
				"- #1 \\(theirs\\) boxed the left of the picture \\(x \\d+%–\\d+%, y \\d+%–\\d+% of the picture\\)",
				`- #2 \\(Claude's\\) ${part.replace(/[()]/g, "\\$&")}`,
				`- #3 \\(Claude's\\) ${part.replace(/[()]/g, "\\$&")}`,
				"- #4 \\(Claude's\\) ticked the whole picture\n",
			].join("\n")
		)
	);
	assert.doesNotMatch(said, /\d:\d\d\.\d\d/);
	const listed = (await call(`/api/marks?board=${board.id}&status=all&author=all&format=text`)).data;
	assert.ok(listed.includes(`② (Claude's) ${part}`), listed);
	assert.doesNotMatch(listed, /\d:\d\d\.\d\d/);
	await page.close();
});

test("a video and a sound read as they did: the playhead, marks at their moment, and no picture to name as one", { timeout: 60_000 }, async (t) => {
	if (why) return t.skip(why);
	if (!hasFfmpeg) return t.skip("no ffmpeg to make the test video");
	const folder = join(CWD, "moving");
	mkdirSync(folder, { recursive: true });
	assert.ok(makeVideo(join(folder, "clip.webm"), "0x335577", 3));
	writeFileSync(join(folder, "voice.wav"), sineWav(2));
	const { data: clip } = await call("/api/boards", { target: "moving/clip.webm", cwd: CWD });
	const { data: voice } = await call("/api/boards", { target: "moving/voice.wav", cwd: CWD });
	const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
	const outline = async (id) => (await call("/api/command", { board: id, cmd: { type: "outline" } })).data.text;
	const draw = (id, cmd) => call("/api/command", { board: id, cmd: { type: "draw", ...cmd } });
	const noMoment = "\nNo edit: draw on a moment (@21.4 with --region x,y,w,h) or a stretch (@18.6-25.1).\n";

	await page.goto(clip.open);
	await page.waitForFunction(() => document.querySelector("#picture")?.readyState >= 2);
	await connected(clip.id);
	let said = await outline(clip.id);
	assert.match(said, /^Media: clip\.webm \(0:0\d\.\d\d\), playhead at 0:00\.00, paused\.\n/);
	assert.ok(said.includes(noMoment), said);
	const drawn = await draw(clip.id, { kind: "box", target: "@1", region: "0.05,0.3,0.25,0.4" });
	assert.equal(drawn.data.ok, true, JSON.stringify(drawn.data));
	assert.equal(drawn.data.drew, "boxed the left of the frame at 0:01.00 (x 5%–30%, y 30%–70% of the frame)");
	const [mark] = await marksOn(page);
	assert.equal(mark.reading, "boxed the left of the frame at 0:01.00");
	assert.deepEqual(mark.time, { at: 1 });
	await page.waitForFunction(() => document.querySelector(".cards .card .num")?.textContent === "1");
	assert.deepEqual(await cardTimes(page), ["Claude · 0:01.00"]);
	assert.match(await outline(clip.id), /, playhead at 0:01\.00, paused\.\n/);
	// A video's picture changes as it plays, so the picture's name isn't one of its targets: Claude hears to name a moment.
	for (const region of ["0.1,0.1,0.2,0.2", undefined]) {
		const named = await draw(clip.id, { kind: "circle", target: "picture", region });
		assert.notEqual(named.data.ok, true);
		assert.equal(named.data.error, "A video's picture changes as it plays: name a moment of it, @21.4, with --region x,y,w,h for part of the frame.");
	}
	assert.equal((await marksOn(page)).length, 1, "nothing else was drawn");

	// A sound's outline is as it was, and it has no picture at all.
	await page.goto(voice.open);
	await page.waitForFunction(() => document.querySelector("#picture")?.duration > 1);
	await connected(voice.id);
	said = await outline(voice.id);
	assert.match(said, /^Media: voice\.wav \(0:02\.00\), playhead at 0:00\.00, paused\.\n/);
	assert.ok(said.includes(noMoment), said);
	const unheard = await draw(voice.id, { kind: "circle", target: "picture" });
	assert.notEqual(unheard.data.ok, true);
	assert.equal(unheard.data.error, "A sound has no picture: name a moment of it (@21.4) or a stretch (@18.6-25.1).");
	assert.equal((await marksOn(page)).length, 0);
	await page.close();
});
